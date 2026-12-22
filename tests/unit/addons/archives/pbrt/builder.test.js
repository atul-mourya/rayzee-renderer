import { describe, it, expect } from 'vitest';
import { BufferGeometry, DataTexture, DoubleSide, EquirectangularReflectionMapping, Float32BufferAttribute, FloatType, FrontSide, Matrix4, Mesh, NoColorSpace, OrthographicCamera, PerspectiveCamera, RGBAFormat, SRGBColorSpace, Texture, Vector3, RepeatWrapping, ClampToEdgeWrapping } from 'three';
import { loadPBRTScene, pickEntryPath, PBRTParser, PBRTSceneBuilder, sceneText } from '@/core/addons/archives/pbrt/index.js';
import { deriveAlphaMode } from '@/core/scene/GeometryExtractor.js';
import { viewMatrixOf } from '@/core/scene/ViewCamera.js';
import { srgbToLinear, linearToSRGB } from '@/core/addons/archives/pbrt/PBRTTextureBake.js';
import { fbm, insidePolkaDot, marble, turbulence, windy } from '@/core/addons/archives/pbrt/PBRTMath.js';

const enc = new TextEncoder();

const SCENE = `
	LookAt 0 0 5   0 0 0   0 1 0
	Camera "perspective" "float fov" 40
	Film "rgb" "integer xresolution" 800 "integer yresolution" 600
	WorldBegin
	LightSource "infinite" "rgb L" [ 0.4 0.5 0.6 ]
	AttributeBegin
		AreaLightSource "diffuse" "rgb L" [ 8 8 8 ]
		Material "diffuse" "rgb reflectance" [ 0.2 0.3 0.4 ]
		Shape "trianglemesh" "point3 P" [ -1 0 0  1 0 0  0 1 0 ] "integer indices" [ 0 1 2 ]
	AttributeEnd
	Material "diffuse" "rgb reflectance" [ 0.8 0.8 0.8 ]
	Translate 0 -1 0
	Shape "sphere" "float radius" 0.5
`;

function buildArgs( extra = {} ) {

	return {
		vfs: { 'scene.pbrt': enc.encode( SCENE ) },
		plyParser: () => null,
		imageFromBytes: async () => null,
		...extra
	};

}

describe( 'PBRT scene builder', () => {

	it( 'auto-detects the entry .pbrt', () => {

		expect( pickEntryPath( { 'a/deep/foo.pbrt': enc.encode( '' ), 'scene.pbrt': enc.encode( '' ) } ) ).toBe( 'scene.pbrt' );

	} );

	it( 'picks the scene over its shorter-named Include fragments', () => {

		const entries = {
			'contemporary-bathroom.pbrt': enc.encode( 'WorldBegin\nInclude "materials.pbrt"\nInclude "geometry.pbrt"\n' ),
			'geometry.pbrt': enc.encode( 'AttributeBegin\n NamedMaterial "wood"\nAttributeEnd\n' ),
			'materials.pbrt': enc.encode( 'MakeNamedMaterial "wood" "string type" [ "diffuse" ]\n' )
		};

		expect( pickEntryPath( entries ) ).toBe( 'contemporary-bathroom.pbrt' );

	} );

	it( 'finds WorldBegin and Include at a line start anywhere, the last bytes included, past near misses', () => {

		// A shorter name wins a tie: each pick below is the content's.
		expect( pickEntryPath( {
			'b.pbrt': enc.encode( 'x WorldBegin\nWorldBegi' ),
			'zz-scene.pbrt': enc.encode( '# WWorldBegin World\n  WorldBegin' )
		} ) ).toBe( 'zz-scene.pbrt' );
		expect( pickEntryPath( {
			'x.pbrt': enc.encode( 'WorldBegin\n' ),
			'zz-scene.pbrt': enc.encode( 'WorldBegin\nIInclude "y.pbrt"\nInclude "x.pbrt"' )
		} ) ).toBe( 'zz-scene.pbrt' );

	} );

	it( 'builds meshes, a camera, and an environment', async () => {

		const { group, camera, environment, warnings } = await loadPBRTScene( buildArgs() );

		const meshes = group.children.filter( c => c instanceof Mesh );
		const cameras = group.children.filter( c => c instanceof PerspectiveCamera );

		expect( meshes ).toHaveLength( 2 );
		expect( cameras ).toHaveLength( 1 );
		expect( camera ).toBe( cameras[ 0 ] );
		expect( environment.texture ).toBeTruthy();
		// constant infinite light radiance baked into the float texture (float32)
		const px = environment.texture.image.data;
		expect( px[ 0 ] ).toBeCloseTo( 0.4, 5 );
		expect( px[ 1 ] ).toBeCloseTo( 0.5, 5 );
		expect( px[ 2 ] ).toBeCloseTo( 0.6, 5 );
		expect( warnings ).toEqual( [] );

	} );

	// pbrt's camera space is left-handed, so a bare LookAt already means a left-right
	// flip against three's lookAt(); `Scale -1 1 1` cancels that rather than adding one.
	// Both expectations are anchored on the published reference renders.
	it( 'mirrors a plain LookAt camera to match pbrt (killeroo-simple)', async () => {

		const { camera } = await loadPBRTScene( buildArgs() );
		expect( camera.scale.x ).toBe( - 1 );
		expect( camera.matrixWorld.determinant() ).toBeLessThan( 0 );

	} );

	it( 'leaves a "Scale -1 1 1" camera alone (contemporary-bathroom)', async () => {

		const scaled = `Scale -1 1 1\n${SCENE}`;
		const { camera } = await loadPBRTScene( buildArgs( { vfs: { 'scene.pbrt': enc.encode( scaled ) } } ) );

		expect( camera.scale.x ).toBe( 1 );
		expect( camera.matrixWorld.determinant() ).toBeGreaterThan( 0 );

		// Same eye and same view direction either way — only the left/right sense differs.
		const plain = ( await loadPBRTScene( buildArgs() ) ).camera;
		expect( camera.position.distanceTo( plain.position ) ).toBeLessThan( 1e-6 );

		const forward = m => new Vector3( 0, 0, - 1 ).applyMatrix4( m ).sub( new Vector3().setFromMatrixPosition( m ) );
		expect( forward( camera.matrixWorld ).angleTo( forward( plain.matrixWorld ) ) ).toBeLessThan( 1e-6 );

	} );

	it( 'builds an orthographic camera, [-1, 1] along the shorter axis unless a screen window says', async () => {

		const scene = ( camera, x, y ) => enc.encode( SCENE
			.replace( 'Camera "perspective" "float fov" 40', camera )
			.replace( '"integer xresolution" 800 "integer yresolution" 600', `"integer xresolution" ${x} "integer yresolution" ${y}` ) );
		const load = async ( ...args ) => ( await loadPBRTScene( buildArgs( { vfs: { 'scene.pbrt': scene( ...args ) } } ) ) ).camera;

		const landscape = await load( 'Camera "orthographic"', 800, 600 );
		expect( landscape ).toBeInstanceOf( OrthographicCamera );
		expect( [ landscape.top, landscape.right ] ).toEqual( [ 1, 800 / 600 ] );

		const portrait = await load( 'Camera "orthographic"', 600, 800 );
		expect( portrait.top ).toBeCloseTo( 800 / 600, 9 );
		expect( portrait.right ).toBeCloseTo( 1, 9 );

		// A window pbrt stretches onto the film keeps its height, reported; one of the film's shape is exact.
		const stretched = await loadPBRTScene( buildArgs( { vfs: { 'scene.pbrt': scene( 'Camera "orthographic" "float screenwindow" [ -3 3 -2 2 ]', 800, 600 ) } } ) );
		expect( stretched.camera.top ).toBe( 2 );
		expect( Object.keys( stretched.parameters.approximated ) ).toEqual( [ 'Camera orthographic: screenwindow' ] );
		const fitted = await loadPBRTScene( buildArgs( { vfs: { 'scene.pbrt': scene( 'Camera "orthographic" "float screenwindow" [ -4 4 -3 3 ]', 800, 600 ) } } ) );
		expect( [ fitted.camera.top, fitted.camera.right ] ).toEqual( [ 3, 4 ] );
		expect( fitted.parameters.approximated ).toEqual( {} );

	} );

	it( 'frames a perspective camera by pbrt\'s screen window, its fov spanning screen space\'s [-1, 1]', async () => {

		// Marker spheres where pbrt-v4 rendered them (480 × 201, centroids of its own render): the island's window puts
		// the fov across the frame, 32.4° tall where the fov alone gave 69.5°.
		const scene = ( window, x = 480, y = 201 ) => `LookAt 0 0 0  0 0 1  0 1 0
			Camera "perspective" "float fov" 69.50461 ${window}
			Film "rgb" "integer xresolution" ${x} "integer yresolution" ${y}
			WorldBegin
			AttributeBegin Translate 1.2 0.4 3 Shape "sphere" "float radius" 0.02 AttributeEnd
			AttributeBegin Translate -0.3 -0.25 2 Shape "sphere" "float radius" 0.02 AttributeEnd`;
		const load = ( ...args ) => loadPBRTScene( buildArgs( { vfs: { 'scene.pbrt': enc.encode( scene( ...args ) ) } } ) );
		const pixels = ( { group, camera }, [ w, h ] = [ 480, 201 ] ) => {

			group.updateMatrixWorld( true );
			const view = viewMatrixOf( camera, new Matrix4() );
			return group.children.filter( ( c ) => c.isMesh ).map( ( mesh ) => {

				mesh.geometry.computeBoundingSphere();
				const p = mesh.geometry.boundingSphere.center.clone().applyMatrix4( mesh.matrixWorld ).applyMatrix4( view ).applyMatrix4( camera.projectionMatrix );
				return [ ( p.x + 1 ) / 2 * w, ( 1 - p.y ) / 2 * h ];

			} );

		};

		const island = await load( '"float screenwindow" [ -1 1 -0.418945 0.418945 ] "float frameaspectratio" 2.386946' );
		expect( island.camera.fov ).toBeCloseTo( 32.414, 3 );
		const PBRT = [[ 378.41, 54.42 ], [ 188.12, 143.73 ]];
		pixels( island ).forEach( ( [ x, y ], i ) => expect( [ x, y ] ).toEqual( [ expect.closeTo( PBRT[ i ][ 0 ], 0 ), expect.closeTo( PBRT[ i ][ 1 ], 0 ) ] ) );
		// Stretched 0.05 % onto the film (2.387 against 2.388), under the 0.1 % reported.
		expect( island.parameters.approximated ).toEqual( {} );
		expect( Object.keys( island.parameters.unused ).filter( ( key ) => key.startsWith( 'Camera' ) ) ).toEqual( [] );

		// No window: the fov spans the shorter side, landscape or portrait.
		expect( ( await load( '' ) ).camera.fov ).toBeCloseTo( 69.50461, 9 );
		const portrait = await load( '', 201, 480 );
		expect( Math.tan( portrait.camera.fov * Math.PI / 360 ) ).toBeCloseTo( Math.tan( 69.50461 * Math.PI / 360 ) * 480 / 201, 9 );
		// frameaspectratio alone sets the default window, then the film stretches it: the height is kept, and reported.
		const square = await load( '"float frameaspectratio" 1' );
		expect( square.camera.fov ).toBeCloseTo( 69.50461, 9 );
		expect( Object.keys( square.parameters.approximated ) ).toEqual( [ 'Camera perspective: frameaspectratio' ] );
		// Off centre (pbrt draws [-0.5, 1.5]): drawn centred, its height kept, and reported.
		const shifted = await load( '"float screenwindow" [ -0.5 1.5 -0.5 0.5 ]', 480, 240 );
		expect( shifted.camera.fov ).toBeCloseTo( 2 * Math.atan( 0.5 * Math.tan( 69.50461 * Math.PI / 360 ) ) * 180 / Math.PI, 9 );
		expect( Object.keys( shifted.parameters.approximated ) ).toEqual( [ 'Camera perspective: screenwindow' ] );
		// A portrait film's window, explicit: the fov across its width, twice that tall.
		const tall = await load( '"float screenwindow" [ -1 1 -2 2 ]', 200, 400 );
		expect( Math.tan( tall.camera.fov * Math.PI / 360 ) ).toBeCloseTo( 2 * Math.tan( 69.50461 * Math.PI / 360 ), 9 );
		expect( tall.parameters.approximated ).toEqual( {} );
		// Flipped: drawn upright, reported.
		const flipped = await load( '"float screenwindow" [ -1 1 0.418945 -0.418945 ]' );
		expect( flipped.camera.fov ).toBeCloseTo( island.camera.fov, 9 );
		expect( Object.keys( flipped.parameters.approximated ) ).toEqual( [ 'Camera perspective: screenwindow' ] );
		// pbrt's spherical and realistic cameras have no window: not read, so reported unused, and the fov unchanged.
		for ( const type of [ 'spherical', 'realistic' ] ) {

			const other = await loadPBRTScene( buildArgs( { vfs: { 'scene.pbrt': enc.encode( scene( '"float screenwindow" [ -1 1 -0.25 0.25 ]' ).replace( 'Camera "perspective"', `Camera "${type}"` ) ) } } ) );
			expect( other.camera.fov ).toBeCloseTo( 69.50461, 9 );
			expect( Object.keys( other.parameters.unused ) ).toContain( `Camera ${type}: screenwindow` );

		}

	} );

	it( 'splits a mesh under a directionmix texture into the faces along its direction (tex1) and across (tex2)', async () => {

		// A unit cube, 12 triangles; its top and bottom face +y and -y.
		const P = '-1 -1 -1  1 -1 -1  1 1 -1  -1 1 -1  -1 -1 1  1 -1 1  1 1 1  -1 1 1';
		const I = '0 2 1  0 3 2  4 5 6  4 6 7  0 1 5  0 5 4  3 6 2  3 7 6  0 4 7  0 7 3  1 2 6  1 6 5';
		const cube = `Shape "trianglemesh" "point3 P" [ ${P} ] "integer indices" [ ${I} ] "point2 uv" [ 0 0 1 0 1 1 0 1 0 0 1 0 1 1 0 1 ]`;
		const scene = ( texture, shapes = cube ) => `LookAt 0 0 5  0 0 0  0 1 0
			Camera "perspective" "float fov" 40
			WorldBegin
			${texture}
			Material "diffuse" "texture reflectance" "mix"
			${shapes}`;
		const MIX = 'Texture "mix" "spectrum" "directionmix" "rgb tex1" [ 0.8 0 0 ] "rgb tex2" [ 0 0 0.8 ] "vector3 dir" [ 0 1 0 ]';
		const load = async ( ...args ) => {

			const result = await loadPBRTScene( buildArgs( { vfs: { 'scene.pbrt': enc.encode( scene( ...args ) ) } } ) );
			const meshes = [];
			result.group.traverse( ( o ) => o.isMesh && meshes.push( o ) );
			const faces = ( colour ) => meshes.filter( ( m ) => m.material.color.r > 0.5 === colour ).reduce( ( n, m ) => n + ( m.isInstancedMesh ? m.count : 1 ) * ( m.geometry.index ? m.geometry.index.count : m.geometry.attributes.position.count ) / 3, 0 );
			return { ...result, red: faces( true ), blue: faces( false ), meshes };

		};

		const up = await load( MIX );
		expect( [ up.red, up.blue ] ).toEqual( [ 4, 8 ] );
		expect( up.warnings.some( ( w ) => /directionmix/.test( w ) ) ).toBe( false );
		expect( up.parameters.approximated ).toEqual( {} );
		expect( Object.keys( up.parameters.unused ).filter( ( key ) => /directionmix/.test( key ) ) ).toEqual( [] );
		// Each part keeps only its own vertices, its uvs with them.
		for ( const mesh of up.meshes ) expect( mesh.geometry.attributes.uv.count ).toBe( mesh.geometry.attributes.position.count );

		// The direction is in the texture's space: turned onto x, the ±x sides take tex1.
		const turned = await load( `AttributeBegin Rotate 90 0 0 1 ${MIX} AttributeEnd` );
		expect( [ turned.red, turned.blue ] ).toEqual( [ 4, 8 ] );
		// Every tex1 triangle lies in a plane x = ±1.
		const sides = turned.meshes.find( ( m ) => m.material.color.r > 0.5 ).geometry;
		const corner = ( t, k ) => sides.attributes.position.getX( sides.index ? sides.index.getX( t * 3 + k ) : t * 3 + k );
		for ( let t = 0; t < 4; t ++ ) expect( [ corner( t, 1 ), corner( t, 2 ) ] ).toEqual( [ corner( t, 0 ), corner( t, 0 ) ] );

		// As pbrt's: tex1 defaults to 0 (black), tex2 to 1, dir to +y.
		const plain = await load( 'Texture "mix" "spectrum" "directionmix" "rgb tex2" [ 0 0 0.8 ]' );
		const countOf = ( result, test ) => result.meshes.filter( ( m ) => test( m.material.color ) ).reduce( ( n, m ) => n + m.geometry.index.count / 3, 0 );
		expect( countOf( plain, ( c ) => c.r + c.g + c.b === 0 ) ).toBe( 4 );
		expect( countOf( plain, ( c ) => c.b > 0.5 ) ).toBe( 8 );
		// Inside an object, placed twice. A tilted direction leaves faces between: each goes to its larger part, reported.
		const placed = await load( MIX, `ObjectBegin "box" ${cube} ObjectEnd ObjectInstance "box" Translate 3 0 0 ObjectInstance "box"` );
		expect( [ placed.red, placed.blue ] ).toEqual( [ 8, 16 ] );
		const tilted = await load( MIX.replace( '"vector3 dir" [ 0 1 0 ]', '"vector3 dir" [ 0 1 0.2 ]' ) );
		expect( [ tilted.red, tilted.blue ] ).toEqual( [ 4, 8 ] );
		expect( Object.keys( tilted.parameters.approximated ) ).toEqual( [ 'Texture directionmix: dir' ] );
		// pbrt reads the face's own normal, never the mesh's: corner normals on a box flattened tenfold all lean up, where
		// its faces stay square to the axes.
		const flat = `AttributeBegin Scale 1 0.1 1 ${cube} AttributeEnd`;
		const N = '"normal N" [ -1 -1 -1  1 -1 -1  1 1 -1  -1 1 -1  -1 -1 1  1 -1 1  1 1 1  -1 1 1 ]';
		const box = await load( MIX, flat );
		expect( [ box.red, box.blue ] ).toEqual( [ 4, 8 ] );
		const smooth = await load( MIX, flat.replace( '"integer indices"', `${N} "integer indices"` ) );
		expect( [ smooth.red, smooth.blue ] ).toEqual( [ 4, 8 ] );
		// A normal list not one a vertex is dropped from each part, as the whole mesh drops it.
		const short = await load( MIX, cube.replace( '"integer indices"', '"normal N" [ 0 1 0  0 1 0  0 1 0  0 1 0  0 1 0  0 1 0  0 1 0 ] "integer indices"' ) );
		expect( [ short.red, short.blue ] ).toEqual( [ 4, 8 ] );
		for ( const mesh of short.meshes ) expect( Array.from( mesh.geometry.attributes.normal.array ).every( Number.isFinite ) ).toBe( true );
		// An object turned at its placement splits as placed: turned onto x, its ±x sides face +y.
		const turnedObject = await load( MIX, `ObjectBegin "box" ${cube} ObjectEnd AttributeBegin Rotate 90 0 0 1 ObjectInstance "box" AttributeEnd` );
		expect( [ turnedObject.red, turnedObject.blue ] ).toEqual( [ 4, 8 ] );
		const top = turnedObject.meshes.find( ( m ) => m.material.color.r > 0.5 ).geometry;
		const x = ( t, k ) => top.attributes.position.getX( top.index.getX( t * 3 + k ) );
		for ( let t = 0; t < 4; t ++ ) expect( Math.abs( x( t, 0 ) ) ).toBe( 1 );
		expect( turnedObject.parameters.approximated ).toEqual( {} );
		// Placements turned apart: one split for both, reported.
		const apart = await load( MIX, `ObjectBegin "box" ${cube} ObjectEnd ObjectInstance "box" AttributeBegin Rotate 90 0 0 1 ObjectInstance "box" AttributeEnd` );
		expect( Object.keys( apart.parameters.approximated ) ).toEqual( [ 'Texture directionmix: dir' ] );
		// A float directionmix as a mix's amount: tops 0 (the first material), sides 1, as pbrt mixes them.
		const mixed = await loadPBRTScene( buildArgs( { vfs: { 'scene.pbrt': enc.encode( `LookAt 0 0 5  0 0 0  0 1 0\nCamera "perspective"\nWorldBegin\n` +
			'Texture "amt" "float" "directionmix"\nMakeNamedMaterial "a" "string type" "diffuse" "rgb reflectance" [ 0.8 0 0 ]\n' +
			'MakeNamedMaterial "b" "string type" "diffuse" "rgb reflectance" [ 0 0 0.8 ]\n' +
			`Material "mix" "string materials" [ "a" "b" ] "texture amount" "amt"\n${cube}` ) } } ) );
		const mixedMeshes = [];
		mixed.group.traverse( ( o ) => o.isMesh && mixedMeshes.push( o ) );
		const facesOf = ( test ) => mixedMeshes.filter( ( m ) => test( m.material.color ) ).reduce( ( n, m ) => n + m.geometry.index.count / 3, 0 );
		expect( [ facesOf( ( c ) => c.r > 0.5 ), facesOf( ( c ) => c.b > 0.5 ) ] ).toEqual( [ 4, 8 ] );
		// A second directionmix on another slot of another direction follows the first's split, reported.
		const two = await loadPBRTScene( buildArgs( { vfs: { 'scene.pbrt': enc.encode( `LookAt 0 0 5  0 0 0  0 1 0\nCamera "perspective"\nWorldBegin\n${MIX}\n` +
			'Texture "rough" "float" "directionmix" "float tex1" 0.1 "float tex2" 0.9 "vector3 dir" [ 1 0 0 ]\n' +
			`Material "conductor" "texture reflectance" "mix" "texture roughness" "rough"\n${cube}` ) } } ) );
		expect( Object.keys( two.parameters.approximated ) ).toContain( 'Texture directionmix: dir' );
		// A shape other than a triangle mesh keeps the old path: warned, not split.
		const sphere = await load( MIX, 'Shape "sphere" "float radius" 1' );
		expect( sphere.warnings.some( ( w ) => /texture class "directionmix" not supported/.test( w ) ) ).toBe( true );

	} );

	it( 'reports what the scene asks the renderer for: its integrator, depth, samples and film size', async () => {

		const scene = 'Integrator "volpath" "integer maxdepth" 15\nSampler "zsobol" "integer pixelsamples" 1024\n' + SCENE;
		const { render, camera } = await loadPBRTScene( buildArgs( { vfs: { 'scene.pbrt': enc.encode( scene ) } } ) );
		// maxdepth is the glass budget too; both at most what a path's bits hold.
		expect( render ).toEqual( { integrator: 'path', maxBounces: 15, transmissiveBounces: 15, samples: 1024, width: 800, height: 600, pixelFilter: 'gaussian', pixelFilterRadius: 1.5 } );
		const deep = await loadPBRTScene( buildArgs( { vfs: { 'scene.pbrt': enc.encode( 'Integrator "volpath" "integer maxdepth" 256\n' + SCENE ) } } ) );
		expect( [ deep.render.maxBounces, deep.render.transmissiveBounces ] ).toEqual( [ 254, 255 ] );
		expect( camera.userData.aspect ).toBe( 800 / 600 );
		for ( const [ pbrt, engine ] of [[ 'bdpt', 'bidirectional' ], [ 'sppm', 'vcm' ], [ 'mlt', undefined ]] ) {

			const asked = await loadPBRTScene( buildArgs( { vfs: { 'scene.pbrt': enc.encode( `Integrator "${pbrt}"\n` + SCENE ) } } ) );
			expect( asked.render.integrator ).toBe( engine );

		}

		const bare = 'WorldBegin\nShape "sphere"\n';
		// Even a bare file asks for pbrt's own filter.
		expect( ( await loadPBRTScene( buildArgs( { vfs: { 'scene.pbrt': enc.encode( bare ) } } ) ) ).render ).toEqual( { pixelFilter: 'gaussian', pixelFilterRadius: 1.5 } );

	} );

	it( 'reports an attribute\'s parameter unused only where it is the directive\'s own (pbrt\'s mayBeUnused)', async () => {

		// The directive's own bogus is its own; the attribute's, read by no shape, is the Attribute's (once); radius is read.
		const scene = SCENE.replace( 'WorldBegin', 'WorldBegin\n\tAttribute "shape" "float bogus" 1 "float radius" 0.5\n\tShape "sphere"\n\tShape "sphere" "float bogus" 2' );
		const { parameters } = await loadPBRTScene( buildArgs( { vfs: { 'scene.pbrt': enc.encode( scene ) } } ) );
		expect( parameters.unused[ 'Shape sphere: bogus' ] ).toBe( 1 );
		expect( Object.keys( parameters.unused ).filter( ( key ) => key.startsWith( 'Attribute' ) ) ).toEqual( [ 'Attribute shape: bogus' ] );

	} );

	it( 'gives each shape its own copy of an attribute\'s array, which the build frees after merging it', async () => {

		const mesh = ( x ) => `Shape "trianglemesh" "point3 P" [ ${x} 0 0  ${x + 1} 0 0  ${x + 1} 1 0  ${x} 1 0  ${x} 2 0  ${x + 1} 2 0 ] "integer indices" [ 0 1 2  0 2 3  3 2 5  3 5 4 ]`;
		const uv = '0 0  1 0  1 0.5  0 0.5  0 1  1 1';
		const scene = SCENE.replace( 'WorldBegin', `WorldBegin\n\tAttribute "shape" "point2 uv" [ ${uv} ]\n\t${mesh( 5 )}\n\t${mesh( 8 )}` );
		const { group } = await loadPBRTScene( buildArgs( { vfs: { 'scene.pbrt': enc.encode( scene ) } } ) );
		const uvs = [];
		group.traverse( ( o ) => {

			const a = o.isMesh && o.geometry.getAttribute( 'uv' );
			if ( a ) for ( let i = 0; i < a.count; i ++ ) uvs.push( a.getY( i ) );

		} );
		// Both meshes keep their v up to 1 (a freed array reads as nothing, or zeros).
		expect( uvs.filter( ( v ) => v === 1 ).length ).toBeGreaterThanOrEqual( 2 * 2 );

	} );

	it( 'asks for the panorama a spherical camera is, turned as pbrt\'s image runs, or its equal-area square', async () => {

		const load = async ( camera ) => loadPBRTScene( buildArgs( { vfs: { 'scene.pbrt': enc.encode( SCENE.replace( /Camera "perspective"[^\n]*/, camera ) ) } } ) );
		const PANORAMA = { cameraProjection: 'equirectangular', panoramaLonRange: [ 90, - 270 ], panoramaLatRange: [ - 90, 90 ], panoramaLevelHorizon: false };
		const lat = await load( 'Camera "spherical" "string mapping" "equirectangular"' );
		expect( lat.render ).toMatchObject( PANORAMA );
		expect( lat.parameters.approximated ).toEqual( {} );
		expect( Object.keys( lat.parameters.unused ).filter( ( key ) => key.startsWith( 'Camera' ) ) ).toEqual( [] );
		expect( lat.warnings.some( ( w ) => /spherical camera/.test( w ) ) ).toBe( false );

		// pbrt's default is the equal-area square: the engine's equal-area projection, which has no framing of its own.
		for ( const camera of [ 'Camera "spherical"', 'Camera "spherical" "string mapping" "equalarea"' ] ) {

			const square = await load( camera );
			expect( square.render ).toMatchObject( { cameraProjection: 'equalArea' } );
			expect( square.render.panoramaLonRange ).toBeUndefined();
			expect( square.parameters.approximated ).toEqual( {} );
			expect( Object.keys( square.parameters.unused ).filter( ( key ) => key.startsWith( 'Camera' ) ) ).toEqual( [] );

		}

		expect( ( await load( 'Camera "perspective"' ) ).render?.cameraProjection ).toBeUndefined();

	} );

	it( 'reports the Film\'s maxcomponentvalue as the sample clamp before exposure, and none where pbrt\'s sppm ignores it', async () => {

		const load = async ( head ) => loadPBRTScene( buildArgs( { vfs: { 'scene.pbrt': enc.encode( head + SCENE.replace( /Film "rgb"/, 'Film "rgb" "float maxcomponentvalue" 10' ).replace( /Film[^\n]*\n/, ( film ) => film.replace( '\n', ' "float iso" 400\n' ) ) ) } } ) );
		const path = await load( 'Integrator "volpath"\n' );
		expect( path.render.sampleClamp ).toBeCloseTo( 10 / 4, 9 );
		expect( path.render.exposure ).toBe( 4 );
		expect( Object.keys( path.parameters.unused ).filter( ( key ) => key.startsWith( 'Film' ) ) ).toEqual( [] );
		expect( ( await load( 'Integrator "bdpt"\n' ) ).render.sampleClamp ).toBeCloseTo( 2.5, 9 );
		expect( ( await load( 'Integrator "sppm"\n' ) ).render.sampleClamp ).toBeUndefined();
		expect( ( await loadPBRTScene( buildArgs( { vfs: { 'scene.pbrt': enc.encode( SCENE ) } } ) ) ).render?.sampleClamp ).toBeUndefined();

	} );

	it( 'asks for a box, triangle or Gaussian PixelFilter other than the plain pixel, pbrt-v4\'s Gaussian where none is named, and reports the rest', async () => {

		const load = async ( filter ) => loadPBRTScene( buildArgs( { vfs: { 'scene.pbrt': enc.encode( `PixelFilter ${filter}\n` + SCENE ) } } ) );
		const unused = ( { parameters } ) => Object.keys( parameters.unused ).filter( ( key ) => key.startsWith( 'PixelFilter' ) );

		// The catalog's.
		const catalog = await load( '"triangle" "float xradius" [ 1 ] "float yradius" [ 1 ]' );
		expect( catalog.render ).toMatchObject( { pixelFilter: 'triangle', pixelFilterRadius: 1 } );
		expect( unused( catalog ) ).toEqual( [] );
		expect( ( await load( '"triangle"' ) ).render ).toMatchObject( { pixelFilter: 'triangle', pixelFilterRadius: 2 } );
		expect( ( await load( '"box" "float xradius" 1' ) ).render ).toMatchObject( { pixelFilter: 'box', pixelFilterRadius: 1 } );
		expect( ( await load( '"box"' ) ).render?.pixelFilter ).toBeUndefined();

		// One radius for both axes.
		const oblong = await load( '"triangle" "float xradius" 1 "float yradius" 2' );
		expect( oblong.render ).toMatchObject( { pixelFilter: 'triangle', pixelFilterRadius: 1 } );
		expect( Object.keys( oblong.parameters.approximated ?? {} ).filter( ( key ) => key.startsWith( 'PixelFilter' ) ) ).toEqual( [ 'PixelFilter triangle: yradius' ] );

		// Under bdpt and sppm the engine's bidirectional integrators draw the plain pixel: nothing asked, nothing ignored later.
		for ( const integrator of [ 'bdpt', 'sppm' ] ) {

			const scene = await loadPBRTScene( buildArgs( { vfs: { 'scene.pbrt': enc.encode( `Integrator "${integrator}"\nPixelFilter "triangle" "float xradius" 1\n` + SCENE ) } } ) );
			expect( scene.render.pixelFilter ).toBeUndefined();

		}

		// A name that is only an object's own property elsewhere.
		expect( ( await load( '"toString"' ) ).render?.pixelFilter ).toBeUndefined();

		// pbrt's Gaussian, named or not: σ is the engine's radius / 3 (pbrt's 0.5 at 1.5), another reported approximated.
		const approximatedOf = ( { parameters } ) => Object.keys( parameters.approximated ?? {} ).filter( ( key ) => key.startsWith( 'PixelFilter' ) );
		const gaussian = await load( '"gaussian" "float sigma" 0.5' );
		expect( gaussian.render ).toMatchObject( { pixelFilter: 'gaussian', pixelFilterRadius: 1.5 } );
		expect( [ unused( gaussian ), approximatedOf( gaussian ) ] ).toEqual( [[], []] );
		expect( approximatedOf( await load( '"gaussian" "float sigma" 0.3' ) ) ).toEqual( [ 'PixelFilter gaussian: sigma' ] );
		expect( approximatedOf( await load( '"gaussian" "float xradius" 2' ) ) ).toEqual( [ 'PixelFilter gaussian: xradius' ] );
		const unnamed = await loadPBRTScene( buildArgs( { vfs: { 'scene.pbrt': enc.encode( SCENE ) } } ) );
		expect( unnamed.render ).toMatchObject( { pixelFilter: 'gaussian', pixelFilterRadius: 1.5 } );

		// Filters the engine does not draw: the plain pixel, their parameters reported.
		const mitchell = await load( '"mitchell" "float B" 0.3' );
		expect( mitchell.render?.pixelFilter ).toBeUndefined();
		expect( unused( mitchell ) ).toEqual( [ 'PixelFilter mitchell: B' ] );

	} );

	it( 'reports regularize as path regularization, and sppm\'s radius as the merge radius, in scene units', async () => {

		const load = async ( integrator ) => loadPBRTScene( buildArgs( { vfs: { 'scene.pbrt': enc.encode( `Integrator ${integrator}\n` + SCENE ) } } ) );
		const unused = ( { parameters } ) => Object.keys( parameters.unused ).filter( ( key ) => key.startsWith( 'Integrator' ) );

		// The BMW M6's, written without brackets, and Cornell Caustic's.
		const bmw = await load( '"volpath" "integer maxdepth" [ 8 ] "bool regularize" true' );
		expect( bmw.render ).toMatchObject( { integrator: 'path', maxBounces: 8, pathRegularization: true } );
		expect( unused( bmw ) ).toEqual( [] );
		const caustic = await load( '"sppm" "float radius" [ 0.01 ] "integer maxdepth" [ 9 ]' );
		expect( caustic.render ).toMatchObject( { integrator: 'vcm', maxBounces: 9, mergeRadius: 0.01 } );
		expect( unused( caustic ) ).toEqual( [] );

		expect( ( await load( '"bdpt" "bool regularize" [ "true" ]' ) ).render.pathRegularization ).toBe( true );
		expect( ( await load( '"path" "bool regularize" false' ) ).render.pathRegularization ).toBeUndefined();
		expect( ( await load( '"sppm"' ) ).render.mergeRadius ).toBeUndefined();
		// Neither is sppm's or path's to take: left unread, so reported.
		expect( unused( await load( '"sppm" "bool regularize" true' ) ) ).toEqual( [ 'Integrator sppm: regularize' ] );
		expect( unused( await load( '"path" "float radius" 2' ) ) ).toEqual( [ 'Integrator path: radius' ] );

	} );

	it( 'reports the film\'s imaging ratio, shutter time × ISO / 100, as exposure', async () => {

		const load = async ( camera, film ) => ( await loadPBRTScene( buildArgs( { vfs: { 'scene.pbrt': enc.encode( SCENE
			.replace( 'Camera "perspective" "float fov" 40', camera )
			.replace( 'Film "rgb"', film ) ) } } ) ) ).render;

		expect( ( await load( 'Camera "perspective" "float fov" 40', 'Film "rgb" "float iso" 110' ) ).exposure ).toBeCloseTo( 1.1, 9 );
		const timed = await load( 'Camera "perspective" "float fov" 40 "float shutteropen" 0 "float shutterclose" 0.5', 'Film "rgb" "float iso" 400' );
		expect( timed.exposure ).toBe( 2 );
		expect( ( await load( 'Camera "perspective" "float fov" 40', 'Film "rgb"' ) ).exposure ).toBeUndefined();

	} );

	it( 'reports the film\'s white balance, 6500 K under a camera\'s own sensor as pbrt has it, and the sensor approximated', async () => {

		const load = async ( film ) => loadPBRTScene( buildArgs( { vfs: { 'scene.pbrt': enc.encode( SCENE.replace( 'Film "rgb"', film ) ) } } ) );
		const film = ( { parameters } ) => [ ...Object.keys( parameters.unused ), ...Object.keys( parameters.approximated ) ].filter( ( key ) => key.startsWith( 'Film' ) );

		// The landscape's and Zero-Day's.
		const landscape = await load( 'Film "rgb" "float whitebalance" 9000' );
		expect( landscape.render.whiteBalance ).toBe( 9000 );
		expect( film( landscape ) ).toEqual( [] );
		const zeroDay = await load( 'Film "rgb" "string sensor" "canon_eos_100d" "float whitebalance" 5500' );
		expect( zeroDay.render.whiteBalance ).toBe( 5500 );
		expect( film( zeroDay ) ).toEqual( [ 'Film rgb: sensor' ] );
		// The Crown's: a sensor alone balances for 6500 K.
		expect( ( await load( 'Film "rgb" "string sensor" "canon_eos_5d_mkiv"' ) ).render.whiteBalance ).toBe( 6500 );
		expect( ( await load( 'Film "rgb" "string sensor" "cie1931"' ) ).render?.whiteBalance ).toBeUndefined();
		expect( ( await load( 'Film "rgb"' ) ).render?.whiteBalance ).toBeUndefined();

	} );

	it( 'gives a thin-lens camera its own depth of field: the same aperture radius in both DOF modes', async () => {

		const scene = SCENE.replace( 'Camera "perspective" "float fov" 40', 'Camera "perspective" "float fov" 40 "float lensradius" 0.05 "float focaldistance" 4' );
		const { camera } = await loadPBRTScene( buildArgs( { vfs: { 'scene.pbrt': enc.encode( scene ) } } ) );
		const effects = camera.userData.__rayzeeEffects;
		const tanHalf = Math.tan( camera.fov * Math.PI / 360 );

		expect( effects ).toMatchObject( { enableDOF: true, focusDistance: 4, autoFocusMode: 'manual', apertureScale: 1 } );
		expect( effects.dofBlur * effects.focusDistance * tanHalf ).toBeCloseTo( 0.05, 9 );
		expect( effects.focalLength / ( 2 * effects.aperture ) * 0.001 ).toBeCloseTo( 0.05, 9 );
		// Without a lens radius the camera keeps whatever the viewer has.
		expect( ( await loadPBRTScene( buildArgs() ) ).camera.userData.__rayzeeEffects ).toBeUndefined();

	} );

	it( 'maps area-light L onto an emissive material', async () => {

		const { group } = await loadPBRTScene( buildArgs() );
		const triMesh = group.children.find( c => c instanceof Mesh && c.geometry.getAttribute( 'position' ).count === 3 );

		expect( triMesh.material.emissive.r ).toBeCloseTo( 8, 5 );
		expect( triMesh.material.emissiveIntensity ).toBe( 1 );

	} );

	it( 'resolves a `scale` texture (tint × inner) and a `mix` material', async () => {

		const enc2 = new TextEncoder();
		const scene = `
			Camera "perspective" "float fov" 30
			Film "rgb" "integer xresolution" 800 "integer yresolution" 600
			WorldBegin
			Texture "base" "spectrum" "imagemap" "string filename" "wood.png"
			Texture "tinted" "spectrum" "scale" "texture tex" "base" "rgb scale" [ 0.5 0.2 0.1 ]
			MakeNamedMaterial "Red" "string type" "diffuse" "rgb reflectance" [ 1 0 0 ]
			MakeNamedMaterial "Blue" "string type" "diffuse" "rgb reflectance" [ 0 0 1 ]
			MakeNamedMaterial "Glossy" "string type" "diffuse" "texture reflectance" "tinted"
			NamedMaterial "Glossy"
			Shape "sphere" "float radius" 1
			Material "mix" "string materials" [ "Red" "Blue" ] "float amount" 0.2
			Shape "sphere" "float radius" 1
			Material "mix" "string materials" [ "Red" "Blue" ] "float amount" 0.8
			Shape "sphere" "float radius" 1
		`;
		// Stub image: any Texture so the texture path resolves; each named texture gets a copy sharing its image.
		const stubTex = new Texture();
		const r = await loadPBRTScene( {
			vfs: { 'scene.pbrt': enc2.encode( scene ), 'wood.png': enc2.encode( 'x' ) },
			plyParser: () => null,
			imageFromBytes: async () => stubTex
		} );

		expect( r.warnings.filter( w => /not supported/.test( w ) ) ).toEqual( [] );
		const spheres = r.group.children.filter( c => c instanceof Mesh );
		expect( spheres ).toHaveLength( 3 );

		// 1) scale texture: map = inner texture, color = scale tint (0.5, 0.2, 0.1)
		expect( spheres[ 0 ].material.map.source ).toBe( stubTex.source );
		expect( spheres[ 0 ].material.color.r ).toBeCloseTo( 0.5, 5 );
		expect( spheres[ 0 ].material.color.g ).toBeCloseTo( 0.2, 5 );
		expect( spheres[ 0 ].material.color.b ).toBeCloseTo( 0.1, 5 );

		// 2) mix(amount=0.2): lerp(Red, Blue, 0.2) → (0.8, 0, 0.2)
		expect( spheres[ 1 ].material.color.r ).toBeCloseTo( 0.8, 5 );
		expect( spheres[ 1 ].material.color.b ).toBeCloseTo( 0.2, 5 );

		// 3) mix(amount=0.8): lerp(Red, Blue, 0.8) → (0.2, 0, 0.8)
		expect( spheres[ 2 ].material.color.r ).toBeCloseTo( 0.2, 5 );
		expect( spheres[ 2 ].material.color.b ).toBeCloseTo( 0.8, 5 );

	} );

	it( 'clamps an imagemap whose wrap is clamp, per texture, and reports black as approximated', async () => {

		const enc = new TextEncoder();
		const scene = `
			Camera "perspective" "float fov" 30
			Film "rgb" "integer xresolution" 64 "integer yresolution" 64
			WorldBegin
			Texture "label" "spectrum" "imagemap" "string filename" "wood.png" "string wrap" "clamp"
			Texture "tile" "spectrum" "imagemap" "string filename" "wood.png"
			Texture "dark" "spectrum" "imagemap" "string filename" "wood.png" "string wrap" "black"
			Material "diffuse" "texture reflectance" "label"
			Shape "sphere" "float radius" 1
			Material "diffuse" "texture reflectance" "tile"
			Shape "sphere" "float radius" 2
			Material "diffuse" "texture reflectance" "dark"
			Shape "sphere" "float radius" 3
		`;
		const stubTex = new Texture();
		stubTex.wrapS = stubTex.wrapT = RepeatWrapping;
		const r = await loadPBRTScene( {
			vfs: { 'scene.pbrt': enc.encode( scene ), 'wood.png': enc.encode( 'x' ) },
			plyParser: () => null,
			imageFromBytes: async () => stubTex
		} );

		const maps = r.group.children.filter( c => c instanceof Mesh ).map( ( m ) => m.material.map );
		expect( maps.map( ( map ) => [ map.wrapS, map.wrapT ] ) ).toEqual( [
			[ ClampToEdgeWrapping, ClampToEdgeWrapping ], [ RepeatWrapping, RepeatWrapping ], [ RepeatWrapping, RepeatWrapping ],
		] );
		expect( maps.every( ( map ) => map.source === stubTex.source ) ).toBe( true );
		expect( r.parameters.approximated ).toEqual( { 'Texture imagemap: wrap': 1 } );
		expect( Object.keys( r.parameters.unused ).filter( ( key ) => /wrap/.test( key ) ) ).toEqual( [] );

	} );

	it( 'drops the map on a UV-less mesh without corrupting the shared textured material', async () => {

		// Two shapes share one NamedMaterial that carries a texture. One shape has
		// UVs, the other doesn't. The UV-less shape must NOT strip the map from the
		// shared cached material instance the UV'd shape relies on.
		const enc2 = new TextEncoder();
		const scene = `
			Camera "perspective" "float fov" 30
			Film "rgb" "integer xresolution" 64 "integer yresolution" 64
			WorldBegin
			Texture "wood" "spectrum" "imagemap" "string filename" "wood.png"
			MakeNamedMaterial "Wood" "string type" "diffuse" "texture reflectance" "wood"
			NamedMaterial "Wood"
			Shape "trianglemesh" "point3 P" [ 0 0 0 1 0 0 0 1 0 ] "point2 uv" [ 0 0 1 0 0 1 ] "integer indices" [ 0 1 2 ]
			Shape "trianglemesh" "point3 P" [ 0 0 0 1 0 0 0 1 0 ] "integer indices" [ 0 1 2 ]
		`;
		const stubTex = new Texture();
		const r = await loadPBRTScene( {
			vfs: { 'scene.pbrt': enc2.encode( scene ), 'wood.png': enc2.encode( 'x' ) },
			plyParser: () => null,
			imageFromBytes: async () => stubTex
		} );

		const meshes = r.group.children.filter( c => c instanceof Mesh );
		expect( meshes ).toHaveLength( 2 );
		const withUV = meshes.find( m => m.geometry.getAttribute( 'uv' ) );
		const noUV = meshes.find( m => ! m.geometry.getAttribute( 'uv' ) );

		// The UV'd mesh keeps its texture; the UV-less one drops it on a clone.
		expect( withUV.material.map.source ).toBe( stubTex.source );
		expect( noUV.material.map ).toBe( null );
		// Distinct instances — the shared material was not mutated.
		expect( noUV.material ).not.toBe( withUV.material );

	} );

	it( 'maps diffuse reflectance onto base color', async () => {

		const { group } = await loadPBRTScene( buildArgs() );
		const sphere = group.children.find( c => c instanceof Mesh && c.name === 'shape_1' );

		expect( sphere.material.color.r ).toBeCloseTo( 0.8, 5 );
		expect( sphere.material.roughness ).toBe( 1 );
		expect( sphere.material.metalness ).toBe( 0 );

	} );

	it( 'defaults to no handedness flip (camera in pbrt coords)', async () => {

		// Default: convertHandedness false → camera eye z=5 stays at 5.
		const defaulted = await loadPBRTScene( buildArgs() );
		expect( defaulted.camera.position.z ).toBeCloseTo( 5, 4 );

		// Opt-in flip: eye z=5 → -5 after the mirror.
		const flipped = await loadPBRTScene( buildArgs( { convertHandedness: true } ) );
		expect( flipped.camera.position.z ).toBeCloseTo( - 5, 4 );

	} );

	it( 'records the sphere translate in its baked matrix', async () => {

		const { group } = await loadPBRTScene( buildArgs() );
		const sphere = group.children.find( c => c instanceof Mesh && c.name === 'shape_1' );
		const t = sphere.matrix.elements.slice( 12, 15 );
		expect( t[ 0 ] ).toBeCloseTo( 0, 5 );
		expect( t[ 1 ] ).toBeCloseTo( - 1, 5 );
		expect( t[ 2 ] ).toBeCloseTo( 0, 5 );

	} );


	it( 'recovers a colour for an unreadable ptex texture from the like-named material', async () => {

		// The Moana conversion binds colour through ptex and leaves the matching
		// MakeNamedMaterial behind; the .ptx files ship separately, so without this the
		// whole scene renders the default grey.
		const scene = `
			WorldBegin
			MakeNamedMaterial "el:bark" "rgb reflectance" [ 0.24 0.2 0.17 ] "string type" [ "diffuse" ]
			MakeNamedMaterial "el:leaf" "rgb reflectance" [ 0.3 0.38 0.16 ] "string type" [ "diffuse" ]
			AttributeBegin
				Texture "el:bark_Color" "spectrum" "ptex" "string filename" [ "../textures/bark.ptx" ]
				Material "diffuse" "texture reflectance" "el:bark_Color"
				Shape "trianglemesh" "point3 P" [ 0 0 0  1 0 0  0 1 0 ] "integer indices" [ 0 1 2 ]
			AttributeEnd
			AttributeBegin
				Texture "el:leaf0001_Color-renamed-3" "spectrum" "ptex" "string filename" [ "../textures/leaf.ptx" ]
				Material "diffuse" "texture reflectance" "el:leaf0001_Color-renamed-3"
				Shape "trianglemesh" "point3 P" [ 0 0 1  1 0 1  0 1 1 ] "integer indices" [ 0 1 2 ]
			AttributeEnd
		`;

		const { group, warnings } = await loadPBRTScene( buildArgs( { vfs: { 'scene.pbrt': enc.encode( scene ) } } ) );
		const meshes = group.children.filter( c => c instanceof Mesh );

		expect( meshes[ 0 ].material.color.r ).toBeCloseTo( 0.24, 5 );
		expect( meshes[ 0 ].material.color.g ).toBeCloseTo( 0.2, 5 );
		expect( meshes[ 1 ].material.color.r ).toBeCloseTo( 0.3, 5 );
		expect( meshes[ 1 ].material.color.b ).toBeCloseTo( 0.16, 5 );

		// One summary line, not one warning per texture.
		expect( warnings.filter( w => /not supported/.test( w ) ) ).toEqual( [] );
		expect( warnings.some( w => /fell back to the like-named material/.test( w ) ) ).toBe( true );

	} );

	it( 'still warns when an unsupported texture has no material to fall back on', async () => {

		const scene = `
			WorldBegin
			AttributeBegin
				Texture "orphan_Color" "spectrum" "uv"
				Material "diffuse" "texture reflectance" "orphan_Color"
				Shape "trianglemesh" "point3 P" [ 0 0 0  1 0 0  0 1 0 ] "integer indices" [ 0 1 2 ]
			AttributeEnd
		`;

		const { warnings } = await loadPBRTScene( buildArgs( { vfs: { 'scene.pbrt': enc.encode( scene ) } } ) );
		expect( warnings.some( w => /texture class "uv" not supported/.test( w ) ) ).toBe( true );

	} );

	it( 'parses a scene handed over as bytes, never as one string', async () => {

		// Ironwood scene files run to 800 MB — past the longest string V8 will build — so the
		// loader must hand the lexer bytes and never decode the file whole.
		const body = Array.from( { length: 4000 }, ( _, i ) =>
			`Shape "trianglemesh" "point3 P" [ ${i} 0 0  ${i + 1} 0 0  ${i} 1 0 ] "integer indices" [ 0 1 2 ]`
		).join( '\n' );
		const bytes = enc.encode( `WorldBegin\nMaterial "diffuse" "rgb reflectance" [ 1 1 1 ]\n${body}\n` );

		const { group, triangleCount } = await loadPBRTScene( buildArgs( { vfs: { 'scene.pbrt': bytes } } ) );
		// 4000 small shapes merge into one mesh; what has to survive is every triangle.
		expect( triangleCount ).toBe( 4000 );
		const merged = group.children.filter( c => c instanceof Mesh );
		expect( merged ).toHaveLength( 1 );
		expect( merged[ 0 ].geometry.index.count / 3 ).toBe( 4000 );

	} );


	it( 'shares one geometry across every placement of an instanced object', async () => {

		// Moana places a single 208-triangle leaf 2.25 million times; rebuilding it per
		// placement is the difference between seconds and minutes, and between MB and GB.
		const scene = `
			WorldBegin
			AttributeBegin
				ObjectBegin "leaf"
					Shape "trianglemesh" "point3 P" [ 0 0 0  1 0 0  0 1 0 ] "integer indices" [ 0 1 2 ]
				ObjectEnd
			AttributeEnd
			AttributeBegin Translate 1 0 0  ObjectInstance "leaf" AttributeEnd
			AttributeBegin Translate 2 0 0  ObjectInstance "leaf" AttributeEnd
			AttributeBegin Translate 3 0 0  ObjectInstance "leaf" AttributeEnd
		`;

		const { group, triangleCount } = await loadPBRTScene( buildArgs( { vfs: { 'scene.pbrt': enc.encode( scene ) } } ) );
		const batches = group.children.filter( c => c.isInstancedMesh );

		// One object carrying three transforms, not three objects.
		expect( batches ).toHaveLength( 1 );
		expect( group.children.filter( c => c instanceof Mesh && ! c.isInstancedMesh ) ).toHaveLength( 0 );
		expect( batches[ 0 ].count ).toBe( 3 );
		// Storage counts the geometry once however many placements use it.
		expect( triangleCount ).toBe( 1 );

		const m = new Matrix4();
		const placed = [ 0, 1, 2 ].map( i => {

			batches[ 0 ].getMatrixAt( i, m );
			return m.elements[ 12 ];

		} );
		expect( placed ).toEqual( [ 1, 2, 3 ] );

	} );

	it( 'places a template\'s shapes as one object: one matrix list, one placement a copy', async () => {

		const scene = `
			WorldBegin
			AttributeBegin
				ObjectBegin "tree"
					Material "diffuse" "rgb reflectance" [ 0.4 0.2 0.1 ]
					Shape "trianglemesh" "point3 P" [ 0 0 0  1 0 0  0 1 0 ] "integer indices" [ 0 1 2 ]
					Material "diffuse" "rgb reflectance" [ 0.1 0.5 0.1 ]
					Shape "trianglemesh" "point3 P" [ 0 2 0  1 2 0  0 3 0 ] "integer indices" [ 0 1 2 ]
				ObjectEnd
			AttributeEnd
			${Array.from( { length: 6 }, ( _, i ) => `AttributeBegin Translate ${i} 0 0 ObjectInstance "tree" AttributeEnd` ).join( '\n' )}
		`;

		const { group, placementCount } = await loadPBRTScene( buildArgs( { vfs: { 'scene.pbrt': enc.encode( scene ) } } ) );
		const parts = group.children.filter( c => c.isInstancedMesh );

		expect( parts ).toHaveLength( 2 );
		expect( parts[ 0 ].material ).not.toBe( parts[ 1 ].material );
		expect( parts[ 1 ].instanceMatrix ).toBe( parts[ 0 ].instanceMatrix );
		expect( placementCount ).toBe( 6 );

	} );

	it( 'decodes a .ply once when two shapes name it', async () => {

		let decodes = 0;
		const scene = `
			WorldBegin
			Shape "plymesh" "string filename" "m.ply"
			Shape "plymesh" "string filename" "m.ply"
		`;

		const { group } = await loadPBRTScene( buildArgs( {
			vfs: { 'scene.pbrt': enc.encode( scene ), 'm.ply': enc.encode( 'ply' ) },
			plyParser: () => {

				decodes ++;
				const g = new BufferGeometry();
				g.setAttribute( 'position', new Float32BufferAttribute( [ 0, 0, 0, 1, 0, 0, 0, 1, 0 ], 3 ) );
				return g;

			}
		} ) );

		expect( decodes ).toBe( 1 );
		expect( group.children.filter( c => c instanceof Mesh ) ).toHaveLength( 2 );

	} );


	describe( 'a plymesh with a displacement texture (pbrt-v4 Displace)', () => {

		// bench/pbrt/scenes/displacement-bumps' plane: 2×2 quads in y = 0, uv over [0, 1]², no normals.
		const plane = () => {

			const position = [], uv = [], index = [];
			for ( let j = 0; j < 3; j ++ ) for ( let i = 0; i < 3; i ++ ) {

				position.push( i - 1, 0, j - 1 );
				uv.push( i / 2, j / 2 );

			}

			for ( let j = 0; j < 2; j ++ ) for ( let i = 0; i < 2; i ++ ) index.push( j * 3 + i, j * 3 + i + 3, j * 3 + i + 4, j * 3 + i, j * 3 + i + 4, j * 3 + i + 1 );
			const g = new BufferGeometry();
			g.setAttribute( 'position', new Float32BufferAttribute( position, 3 ) );
			g.setAttribute( 'uv', new Float32BufferAttribute( uv, 2 ) );
			g.setIndex( index );
			return g;

		};

		const grey = ( v ) => new DataTexture( new Uint8Array( [ v, v, v, 255 ] ), 1, 1 );
		const load = ( scene, { images = {}, geometry = plane, ...extra } = {} ) => {

			const vfs = { 'scene.pbrt': enc.encode( 'WorldBegin\n' + scene ), 'plane.ply': enc.encode( 'ply' ) };
			for ( const name of Object.keys( images ) ) vfs[ name ] = enc.encode( 'x' );
			return loadPBRTScene( buildArgs( { vfs, plyParser: geometry, imageFromBytes: async ( bytes, name ) => images[ name ] ?? null, ...extra } ) );

		};

		const meshes = ( group ) => group.children.filter( ( c ) => c instanceof Mesh );
		const triangles = ( mesh ) => mesh.geometry.index.count / 3;
		const heights = ( mesh ) => Array.from( mesh.geometry.getAttribute( 'position' ).array ).filter( ( _, i ) => i % 3 === 1 );
		const SHAPE = 'Shape "plymesh" "string filename" "plane.ply"';

		it( 'dices to pbrt\'s count through the shape\'s transform and moves every vertex along its normal', async () => {

			const { group, parameters } = await load( `
				Texture "h" "float" "imagemap" "string filename" "h.png" "float scale" 0.25
				Rotate 20 0 1 0
				Scale 1.2 1 0.8
				${SHAPE} "texture displacement" "h" "float edgelength" 0.045
			`, { images: { 'h.png': grey( 255 ) } } );

			const [ mesh ] = meshes( group );
			// pbrt-v4 --stats on the bench scene: "Triangles added from displacement mapping 16384".
			expect( triangles( mesh ) ).toBe( 16384 );
			expect( new Set( heights( mesh ) ) ).toEqual( new Set( [ 0.25 ] ) );
			const normal = mesh.geometry.getAttribute( 'normal' );
			for ( let i = 0; i < normal.count; i += 97 ) expect( [ normal.getX( i ), normal.getY( i ), normal.getZ( i ) ] ).toEqual( [ 0, 1, 0 ] );
			expect( Object.keys( parameters.unused ).filter( ( k ) => k.startsWith( 'Shape' ) ) ).toEqual( [] );
			expect( parameters.approximated ).toEqual( {} );

		} );

		it( 'gives a shape naming the same .ply without a texture the file\'s own mesh, and pbrt reads its edgelength', async () => {

			const { group, parameters } = await load( `
				Texture "h" "float" "imagemap" "string filename" "h.png"
				${SHAPE} "texture displacement" "h" "float edgelength" 0.3
				${SHAPE} "float edgelength" 0.3
			`, { images: { 'h.png': grey( 255 ) } } );

			const counts = meshes( group ).map( triangles ).sort( ( a, b ) => a - b );
			expect( counts[ 0 ] ).toBe( 8 );
			expect( counts[ 1 ] ).toBeGreaterThan( 8 );
			const plain = meshes( group ).find( ( m ) => triangles( m ) === 8 );
			expect( new Set( heights( plain ) ) ).toEqual( new Set( [ 0 ] ) );
			expect( parameters.unused[ 'Shape plymesh: edgelength' ] ).toBeUndefined();

		} );

		it( 'reads an image through its encoding, and a scale or mix of one exactly', async () => {

			const linear = srgbToLinear( 128 / 255 );
			const height = async ( textures, name ) => {

				const { group } = await load( `${textures}\n${SHAPE} "texture displacement" "${name}" "float edgelength" 5`, { images: { 'h.png': grey( 128 ) } } );
				return heights( meshes( group )[ 0 ] )[ 0 ];

			};

			const image = 'Texture "img" "float" "imagemap" "string filename" "h.png"';
			expect( await height( image, 'img' ) ).toBeCloseTo( linear, 6 );
			expect( await height( `${image}\nTexture "s" "float" "scale" "texture tex" "img" "float scale" -2`, 's' ) ).toBeCloseTo( - 2 * linear, 6 );
			expect( await height( `${image}\nTexture "m" "float" "mix" "texture tex1" "img" "float tex2" 1 "float amount" 0.25`, 'm' ) ).toBeCloseTo( 0.75 * linear + 0.25, 6 );
			expect( await height( 'Texture "c" "float" "constant" "float value" 0.4', 'c' ) ).toBeCloseTo( 0.4, 6 );

		} );

		it( 'reads the image through its uv scale and offset', async () => {

			const stripes = new DataTexture( new Uint8Array( [ 255, 255, 255, 255, 0, 0, 0, 255 ] ), 2, 1 );
			const { group } = await load( `Texture "h" "float" "imagemap" "string filename" "h.png" "string encoding" "linear" "float udelta" 0.25
				${SHAPE} "texture displacement" "h" "float edgelength" 5`, { images: { 'h.png': stripes } } );
			const { geometry } = meshes( group )[ 0 ];
			const uv = geometry.getAttribute( 'uv' ), position = geometry.getAttribute( 'position' );
			// u 0 reads texel 0 (1), u ½ texel 1 (0), as pbrt's s = u + ¼; read at u they would all be ½.
			for ( let i = 0; i < uv.count; i ++ ) expect( position.getY( i ) ).toBeCloseTo( uv.getX( i ) === 0.5 ? 0 : 1, 6 );

		} );

		it( 'moves a mesh without normals along pbrt\'s, each triangle counted once whatever its area', async () => {

			// A big triangle in y = 0 and a sliver standing up along +z, meeting at the origin.
			const corner = () => {

				const g = new BufferGeometry();
				g.setAttribute( 'position', new Float32BufferAttribute( [ 0, 0, 0, 0, 0, 10, 10, 0, 0, 0, 0.01, 0, 0.01, 0, 0 ], 3 ) );
				g.setAttribute( 'uv', new Float32BufferAttribute( [ 0, 0, 1, 0, 0, 1, 0, 0, 1, 0 ], 2 ) );
				g.setIndex( [ 0, 1, 2, 0, 3, 4 ] );
				return g;

			};

			const { group } = await load( `Texture "h" "float" "constant" "float value" 1\n${SHAPE} "texture displacement" "h" "float edgelength" 50`, { geometry: corner } );
			const position = meshes( group )[ 0 ].geometry.getAttribute( 'position' );
			// Area-weighted (three's) the origin would move almost straight up; pbrt's, half way to the sliver's −z.
			expect( [ position.getX( 0 ), position.getY( 0 ), position.getZ( 0 ) ].map( ( v ) => Math.round( v * 1e5 ) / 1e5 ) ).toEqual( [ 0, Math.round( Math.SQRT1_2 * 1e5 ) / 1e5, - Math.round( Math.SQRT1_2 * 1e5 ) / 1e5 ] );

		} );

		it( 'reads past the image\'s edge as its wrap says, and reports a texture it can only bake approximated', async () => {

			const edge = new DataTexture( new Uint8Array( [ 255, 255, 255, 255, 0, 0, 0, 255 ] ), 2, 1 );
			const height = async ( wrap ) => {

				const { group, parameters } = await load( `Texture "h" "float" "imagemap" "string filename" "h.png" "string encoding" "linear" "string wrap" "${wrap}"
					${SHAPE} "texture displacement" "h" "float edgelength" 5`, { images: { 'h.png': edge } } );
				const { geometry } = meshes( group )[ 0 ];
				const at = geometry.getAttribute( 'uv' ).array.findIndex( ( u, i ) => i % 2 === 0 && u === 0 && geometry.getAttribute( 'uv' ).array[ i + 1 ] === 0.5 ) / 2;
				return { y: geometry.getAttribute( 'position' ).getY( at ), parameters };

			};

			// u 0 reads half a texel past the left edge: the right texel (0) wrapped, the left (1) clamped, black (0).
			expect( ( await height( 'repeat' ) ).y ).toBeCloseTo( 0.5, 6 );
			expect( ( await height( 'clamp' ) ).y ).toBeCloseTo( 1, 6 );
			expect( ( await height( 'black' ) ).y ).toBeCloseTo( 0.5, 6 );
			expect( ( await height( 'clamp' ) ).parameters.unused[ 'Texture imagemap: wrap' ] ).toBeUndefined();

			const { parameters } = await load( `Texture "c" "float" "checkerboard" "float tex1" 0 "float tex2" 1\n${SHAPE} "texture displacement" "c"` );
			expect( parameters.approximated[ 'Shape plymesh: displacement' ] ).toBe( 1 );

		} );

		it( 'refines the rest on the page when a worker fails, and the load goes on', async () => {

			const { PBRTSceneBuilder: Builder } = await import( '@/core/addons/archives/pbrt/PBRTSceneBuilder.js' );
			const { refineMesh } = await import( '@/core/addons/archives/pbrt/LoopSubdivision.js' );
			const build = Builder.prototype._build;
			let jobs = 0, closed = 0;
			Builder.prototype._build = function ( ir ) {

				// As workerPool: closing it fails the jobs still out.
				const out = new Set();
				this._refinePool = {
					run: ( { mesh, options } ) => new Promise( ( resolve, reject ) => {

						if ( jobs ++ === 0 ) return setTimeout( () => reject( new Error( 'worker died' ) ) );
						const job = { reject };
						out.add( job );
						setTimeout( () => out.has( job ) && resolve( { refined: refineMesh( mesh, options ) } ), 20 );

					} ),
					close: () => {

						closed ++;
						for ( const job of out ) job.reject( new Error( 'workers closed' ) );
						out.clear();

					},
				};
				return build.call( this, ir );

			};

			try {

				const { group } = await load( `Texture "h" "float" "imagemap" "string filename" "h.png"
					${[ 0, 1, 2 ].map( ( i ) => `AttributeBegin Translate ${i} 0 0 ${SHAPE} "texture displacement" "h" "float edgelength" 0.3 AttributeEnd` ).join( '\n' )}`, { images: { 'h.png': grey( 255 ) } } );
				expect( meshes( group ).map( triangles ).every( ( n ) => n > 8 ) ).toBe( true );
				expect( closed ).toBe( 1 );

			} finally {

				Builder.prototype._build = build;

			}

		} );

		it( 'leaves a mesh without uv as it is, and reports the texture approximated', async () => {

			const bare = () => {

				const g = plane();
				g.deleteAttribute( 'uv' );
				return g;

			};

			const { group, parameters, warnings } = await load( `Texture "h" "float" "imagemap" "string filename" "h.png"\n${SHAPE} "texture displacement" "h"`, { images: { 'h.png': grey( 255 ) }, geometry: bare } );
			expect( triangles( meshes( group )[ 0 ] ) ).toBe( 8 );
			expect( parameters.approximated[ 'Shape plymesh: displacement' ] ).toBe( 1 );
			expect( warnings.some( ( w ) => /no uv/.test( w ) ) ).toBe( true );

		} );

		it( 'grows the edge length past displacementTriangles and reports it approximated', async () => {

			const { group, parameters } = await load( `Texture "h" "float" "imagemap" "string filename" "h.png"\n${SHAPE} "texture displacement" "h" "float edgelength" 0.01`, {
				images: { 'h.png': grey( 255 ) }, displacementTriangles: 2000
			} );

			const count = triangles( meshes( group )[ 0 ] );
			expect( count ).toBeLessThanOrEqual( 2000 );
			expect( count ).toBeGreaterThan( 1000 );
			expect( parameters.approximated[ 'Shape plymesh: edgelength' ] ).toBe( 1 );

		} );

	} );


	it( 'stops expanding instances at the placement budget and says how many it dropped', async () => {

		const scene = `
			WorldBegin
			AttributeBegin
				ObjectBegin "quad"
					Shape "trianglemesh" "point3 P" [ 0 0 0  1 0 0  0 1 0  1 1 0 ] "integer indices" [ 0 1 2  1 3 2 ]
				ObjectEnd
			AttributeEnd
			${Array.from( { length: 20 }, ( _, i ) => `AttributeBegin Translate ${i} 0 0 ObjectInstance "quad" AttributeEnd` ).join( '\n' )}
		`;

		const { group, warnings } = await loadPBRTScene( buildArgs( {
			vfs: { 'scene.pbrt': enc.encode( scene ) },
			maxPlacements: 5
		} ) );

		const batches = group.children.filter( c => c.isInstancedMesh );
		const placed = batches.reduce( ( n, b ) => n + b.count, 0 );
		expect( placed ).toBeGreaterThan( 0 );
		expect( placed ).toBeLessThan( 20 );
		expect( warnings.some( w => /placement\(s\) skipped/.test( w ) ) ).toBe( true );

	} );


	it( 'gives a trianglemesh a real index attribute, not a bare typed array', async () => {

		// setIndex() only wraps a plain Array. Handing it the parser's Int32Array put a raw
		// buffer on geometry.index, where .count reads undefined and every triangle count
		// downstream became NaN — with nothing thrown.
		const scene = `
			WorldBegin
			Shape "trianglemesh" "point3 P" [ 0 0 0  1 0 0  0 1 0  1 1 0 ] "integer indices" [ 0 1 2  1 3 2 ]
		`;

		const { group, triangleCount } = await loadPBRTScene( buildArgs( { vfs: { 'scene.pbrt': enc.encode( scene ) } } ) );
		const geometry = group.children.find( c => c instanceof Mesh ).geometry;

		expect( geometry.index.isBufferAttribute ).toBe( true );
		expect( geometry.index.count ).toBe( 6 );
		expect( triangleCount ).toBe( 2 );

	} );


	it( 'charges storage once for a shared geometry, and placements separately', async () => {

		// The two budgets measure different things: a million placements of one leaf cost a
		// million TLAS leaves but only one leaf's worth of triangles.
		const scene = `
			WorldBegin
			AttributeBegin
				ObjectBegin "leaf"
					Shape "trianglemesh" "point3 P" [ 0 0 0  1 0 0  0 1 0  1 1 0 ] "integer indices" [ 0 1 2  1 3 2 ]
				ObjectEnd
			AttributeEnd
			${Array.from( { length: 50 }, ( _, i ) => `AttributeBegin Translate ${i} 0 0 ObjectInstance "leaf" AttributeEnd` ).join( '\n' )}
		`;

		const { triangleCount, placementCount, skippedForBudget } = await loadPBRTScene(
			buildArgs( { vfs: { 'scene.pbrt': enc.encode( scene ) }, maxTriangles: 10 } )
		);

		expect( triangleCount ).toBe( 2 ); // the quad, stored once
		expect( placementCount ).toBe( 50 ); // well under the triangle budget of 10
		expect( skippedForBudget ).toBe( 0 );

	} );

	it( 'merges small non-instanced shapes into one mesh, in world space', async () => {

		const body = Array.from( { length: 300 }, ( _, i ) =>
			`AttributeBegin Translate ${i} 0 0 Shape "trianglemesh" "point3 P" [ 0 0 0  1 0 0  0 1 0 ] "integer indices" [ 0 1 2 ] AttributeEnd`
		).join( '\n' );

		const { group, triangleCount, mergedShapes } = await loadPBRTScene( buildArgs( {
			vfs: { 'scene.pbrt': enc.encode( `WorldBegin\nMaterial "diffuse" "rgb reflectance" [ 1 1 1 ]\n${body}\n` ) }
		} ) );

		const meshes = group.children.filter( c => c instanceof Mesh );
		expect( meshes ).toHaveLength( 1 );
		expect( mergedShapes ).toBe( 300 );
		expect( triangleCount ).toBe( 300 );

		const mesh = meshes[ 0 ];
		expect( mesh.position.x ).toBe( 0 ); // the transform lives in the vertices now
		const position = mesh.geometry.getAttribute( 'position' );
		expect( position.count ).toBe( 900 );
		expect( position.getX( 299 * 3 ) ).toBeCloseTo( 299, 4 );
		expect( position.getX( 299 * 3 + 1 ) ).toBeCloseTo( 300, 4 );

	} );

	it( 'frees a merged shape\'s arrays once its triangles are in the batch', async () => {

		const leaf = i => `Translate ${i} 0 0 Shape "trianglemesh" "point3 P" [ 0 0 0  1 0 0  0 1 0 ] "integer indices" [ 0 1 2 ]`;
		const src = `WorldBegin\nMaterial "diffuse"\nObjectBegin "tree"\n${[ 0, 1, 2 ].map( leaf ).join( '\n' )}\nObjectEnd\n`
			+ 'ObjectInstance "tree"\nTranslate 0 5 0\nObjectInstance "tree"\n';
		const ir = await new PBRTParser().parse( enc.encode( src ) );
		const leaves = ir.objects.get( 'tree' );
		const { group } = await new PBRTSceneBuilder( { resolvePLY: async () => null } ).build( ir );

		for ( const shape of leaves ) expect( shape.params.P.value.byteLength ).toBe( 0 );
		const merged = group.children.find( c => c.isInstancedMesh );
		expect( merged.count ).toBe( 2 );
		expect( merged.geometry.getAttribute( 'position' ).count ).toBe( 9 );
		expect( merged.geometry.getAttribute( 'position' ).getX( 8 ) ).toBeCloseTo( 3, 5 );

	} );

	it( 'bakes merged normals through the inverse transpose', async () => {

		const n = ( 1 / Math.SQRT2 ).toFixed( 6 );
		const body = Array.from( { length: 300 }, () =>
			'AttributeBegin Scale 2 1 1 Shape "trianglemesh" "point3 P" [ 0 0 0  1 0 0  0 0 1 ] ' +
			`"normal N" [ ${n} ${n} 0  ${n} ${n} 0  ${n} ${n} 0 ] "integer indices" [ 0 1 2 ] AttributeEnd`
		).join( '\n' );

		const { group } = await loadPBRTScene( buildArgs( {
			vfs: { 'scene.pbrt': enc.encode( `WorldBegin\n${body}\n` ) }
		} ) );

		const normal = group.children.find( c => c instanceof Mesh ).geometry.getAttribute( 'normal' );
		// Scaling x by 2 tilts the normal AWAY from x: (0.447, 0.894, 0), not (0.894, 0.447, 0).
		expect( normal.getX( 0 ) ).toBeCloseTo( 0.4472, 3 );
		expect( normal.getY( 0 ) ).toBeCloseTo( 0.8944, 3 );

	} );

	it( 'keeps merged batches apart per material, and leaves big shapes standalone', async () => {

		const big = [];
		for ( let i = 0; i < 5000; i ++ ) big.push( i, 0, 0, i, 1, 0, i, 0, 1 );

		const body = Array.from( { length: 300 }, ( _, i ) =>
			`AttributeBegin Material "diffuse" "rgb reflectance" [ ${i % 2} 0 0 ] ` +
			'Shape "trianglemesh" "point3 P" [ 0 0 0  1 0 0  0 1 0 ] "integer indices" [ 0 1 2 ] AttributeEnd'
		).join( '\n' );

		const { group } = await loadPBRTScene( buildArgs( {
			vfs: { 'scene.pbrt': enc.encode(
				`WorldBegin\n${body}\nShape "trianglemesh" "point3 P" [ ${big.join( ' ' )} ]\n`
			) }
		} ) );

		const meshes = group.children.filter( c => c instanceof Mesh );
		expect( meshes.filter( m => m.name.startsWith( 'merged_' ) ) ).toHaveLength( 2 );
		const standalone = meshes.find( m => ! m.name.startsWith( 'merged_' ) );
		expect( standalone.geometry.getAttribute( 'position' ).count ).toBe( 15000 );

	} );

	it( 'leaves shapes alone below the merge threshold', async () => {

		const body = Array.from( { length: 300 }, ( _, i ) =>
			`AttributeBegin Translate ${i} 0 0 Shape "trianglemesh" "point3 P" [ 0 0 0  1 0 0  0 1 0 ] "integer indices" [ 0 1 2 ] AttributeEnd`
		).join( '\n' );

		const { group, mergedShapes } = await loadPBRTScene( buildArgs( {
			vfs: { 'scene.pbrt': enc.encode( `WorldBegin\n${body}\n` ) },
			mergeShapesAbove: Infinity
		} ) );

		expect( group.children.filter( c => c instanceof Mesh ) ).toHaveLength( 300 );
		expect( mergedShapes ).toBe( 0 );

	} );


	it( 'reads a gzip-compressed included scene file as its text, as pbrt-v4 does (the hair scenes\' geometry)', async () => {

		const { gzipSync } = await import( 'node:zlib' );
		const mesh = 'Shape "trianglemesh" "point3 P" [ 0 0 0 1 0 0 0 1 0 ] "integer indices" [ 0 1 2 ]\n';
		const vfs = {
			'scene.pbrt': enc.encode( 'WorldBegin\nInclude "geometry/hair.pbrt.gz"\n' ),
			'geometry/hair.pbrt.gz': new Uint8Array( gzipSync( enc.encode( mesh ) ) ),
		};
		const { group, warnings } = await loadPBRTScene( { ...buildArgs(), vfs } );
		expect( warnings ).toEqual( [] );
		expect( group.children.filter( ( c ) => c instanceof Mesh ) ).toHaveLength( 1 );
		// Text is text: bytes that do not start as gzip's do are read as they are.
		const plain = enc.encode( mesh );
		expect( await sceneText( plain ) ).toBe( plain );
		// A damaged one fails the load naming the file, as pbrt fails on it.
		const damaged = new Uint8Array( gzipSync( enc.encode( mesh ) ) );
		damaged.fill( 0xff, 10, 30 );
		await expect( loadPBRTScene( { ...buildArgs(), vfs: { 'scene.pbrt': enc.encode( 'WorldBegin\nInclude "geometry/hair.pbrt.gz"\n' ), 'geometry/hair.pbrt.gz': damaged } } ) ).rejects.toThrow( /geometry\/hair\.pbrt\.gz is not readable gzip/ );

	} );

	describe( 'runs of one-segment curves (hair: a strand a Shape directive)', () => {

		let seed = 7;
		const rand = () => ( seed = ( seed * 16807 ) % 2147483647 ) / 2147483647;
		const strands = Array.from( { length: 40 }, ( _, i ) => {

			const P = Array.from( { length: 12 }, ( _, k ) => ( k % 3 === 1 ? k / 3 : i * 0.1 ) + rand() * 0.05 );
			return { P, w0: 0.01 + rand() * 0.01, w1: 0.002 + rand() * 0.002 };

		} );
		const curve = ( { P, w0, w1 }, extra = '' ) => `Shape "curve" "string type" [ "cylinder" ] "point3 P" [ ${P.join( ' ' )} ] "float width0" [ ${w0} ] "float width1" [ ${w1} ]${extra}`;
		const load = async ( lines ) => loadPBRTScene( { ...buildArgs(), vfs: { 'scene.pbrt': enc.encode( `WorldBegin\nMaterial "diffuse"\n${lines.join( '\n' )}\n` ) } } );
		// Every triangle's corners in order, as positions: the same triangles whatever the vertices' numbering.
		const positions = ( group ) => group.children.filter( ( c ) => c instanceof Mesh ).flatMap( ( m ) => {

			const p = m.geometry.getAttribute( 'position' ).array, index = m.geometry.index.array;
			return Array.from( index ).flatMap( ( i ) => [ p[ 3 * i ], p[ 3 * i + 1 ], p[ 3 * i + 2 ] ] );

		} );

		it( 'parses a run as one batch and builds the same triangles as the curves one by one', async () => {

			const parser = new PBRTParser( {} );
			const ir = await parser.parse( enc.encode( `WorldBegin\n${strands.map( ( s ) => curve( s ) ).join( '\n' )}\n` ), '' );
			expect( ir.shapes ).toHaveLength( 1 );
			expect( ir.shapes[ 0 ].batch.count ).toBe( 40 );

			// A parameter the batch does not take ( pbrt's splitdepth ) keeps each curve a shape of its own.
			const batched = await load( strands.map( ( s ) => curve( s ) ) );
			const single = await load( strands.map( ( s ) => curve( s, ' "integer splitdepth" 3' ) ) );
			expect( batched.group.children.filter( ( c ) => c instanceof Mesh ) ).toHaveLength( 1 );
			expect( positions( batched.group ) ).toEqual( positions( single.group ) );
			expect( batched.parameters.unused ).toEqual( {} );
			// A width an Attribute sets is read by the batch, as by a curve alone.
			const attributed = await load( [ 'Attribute "shape" "float width" 0.02', ...strands.slice( 0, 3 ).map( ( { P } ) => `Shape "curve" "point3 P" [ ${P.join( ' ' )} ]` ) ] );
			expect( attributed.parameters.unused ).toEqual( {} );

		} );

		it( 'starts a new batch where the state, the kind or an include changes', async () => {

			const parse = ( text, files = {} ) => new PBRTParser( { resolveInclude: async ( p ) => files[ p ] ?? null } ).parse( enc.encode( `WorldBegin\n${text}\n` ), '' );
			const [ a, b, c ] = strands;
			const counts = ( ir ) => ir.shapes.map( ( s ) => s.batch?.count ?? 1 );
			expect( counts( await parse( [ curve( a ), curve( b ), 'Material "conductor"', curve( c ) ].join( '\n' ) ) ) ).toEqual( [ 2, 1 ] );
			expect( counts( await parse( [ curve( a ), curve( b ), 'Translate 1 0 0', curve( c ) ].join( '\n' ) ) ) ).toEqual( [ 2, 1 ] );
			expect( counts( await parse( [ curve( a ), curve( b ).replace( 'cylinder', 'flat' ), curve( c ).replace( 'cylinder', 'flat' ) ].join( '\n' ) ) ) ).toEqual( [ 1, 2 ] );
			expect( counts( await parse( [ curve( a ), 'Include "more.pbrt"', curve( c ) ].join( '\n' ), { 'more.pbrt': enc.encode( curve( b ) ) } ) ) ).toEqual( [ 1, 1, 1 ] );
			expect( counts( await parse( [ curve( a ), curve( b, ' "integer splitdepth" 3' ), curve( c ) ].join( '\n' ) ) ) ).toEqual( [ 1, 1, 1 ] );
			// Widths a curve leaves out are pbrt's: width, else 1.
			const [ shape ] = ( await parse( 'Shape "curve" "point3 P" [ 0 0 0 1 0 0 2 0 0 3 0 0 ] "float width" 0.5\nShape "curve" "point3 P" [ 0 1 0 1 1 0 2 1 0 3 1 0 ]' ) ).shapes;
			expect( [ ...shape.batch.width0.subarray( 0, 2 ), ...shape.batch.width1.subarray( 0, 2 ) ] ).toEqual( [ 0.5, 1, 0.5, 1 ] );

		} );

	} );

	it( 'empties the archive as it consumes it', async () => {

		// Nulling only the loader's own copy frees nothing while the caller still holds the
		// entries object — and that object is every byte of the scene.
		const vfs = {
			'scene.pbrt': enc.encode( 'WorldBegin\nInclude "geo.pbrt"\n' ),
			'geo.pbrt': enc.encode( 'Shape "plymesh" "string filename" "mesh.ply"\n' ),
			'mesh.ply': enc.encode( 'ply' )
		};

		const geometry = new BufferGeometry();
		geometry.setAttribute( 'position', new Float32BufferAttribute( [ 0, 0, 0, 1, 0, 0, 0, 1, 0 ], 3 ) );

		const { group } = await loadPBRTScene( { ...buildArgs(), vfs, plyParser: () => geometry } );

		expect( group.children.filter( c => c instanceof Mesh ) ).toHaveLength( 1 );
		expect( Object.keys( vfs ) ).toEqual( [] );

	} );


	describe( 'one .ply named by many shapes', () => {

		const triangle = () => {

			const geometry = new BufferGeometry();
			geometry.setAttribute( 'position', new Float32BufferAttribute( [ 0, 0, 0, 1, 0, 0, 0, 1, 0 ], 3 ) );
			return geometry;

		};

		const shapes = ( count ) => Array.from( { length: count }, ( _, i ) =>
			`AttributeBegin Translate ${i} 0 0 Shape "plymesh" "string filename" "shared.ply" AttributeEnd`
		).join( '\n' );

		it( 'merges every one of them, decoding the file once', async () => {

			// Zero-Day names one .ply from up to 320 shapes; the first merge freed it for the rest.
			let decoded = 0;
			const { group, mergedShapes } = await loadPBRTScene( buildArgs( {
				vfs: { 'scene.pbrt': enc.encode( `WorldBegin\n${shapes( 300 )}\n` ), 'shared.ply': enc.encode( 'ply' ) },
				plyParser: () => ( decoded ++, triangle() ),
				mergeShapesAbove: 2,
			} ) );

			expect( decoded ).toBe( 1 );
			expect( mergedShapes ).toBe( 300 );
			const merged = group.children.filter( c => c instanceof Mesh && c.name.startsWith( 'merged_' ) );
			expect( merged.reduce( ( n, m ) => n + m.geometry.getAttribute( 'position' ).count, 0 ) ).toBe( 900 );

		} );

		it( 'leaves it whole for a template that places it too', async () => {

			const { group } = await loadPBRTScene( buildArgs( {
				vfs: {
					'scene.pbrt': enc.encode( `WorldBegin\nObjectBegin "kit"\nShape "plymesh" "string filename" "shared.ply"\nObjectEnd\n${shapes( 300 )}\nObjectInstance "kit"\n` ),
					'shared.ply': enc.encode( 'ply' ),
				},
				plyParser: triangle,
				mergeShapesAbove: 2,
			} ) );

			const placed = [];
			group.traverse( ( o ) => o.isMesh && ! o.name.startsWith( 'merged_' ) && placed.push( o ) );
			expect( placed.length ).toBeGreaterThan( 0 );
			for ( const mesh of placed ) expect( mesh.geometry.getAttribute( 'position' ).array.byteLength ).toBe( 36 );

		} );

	} );


	it( 'never resolves an ambiguous basename to the wrong file', async () => {

		// Every Moana element ships its own objects.pbrt, and an element's own Include joined
		// against its directory makes a doubled path that matches no suffix. Guessing the first
		// entry handed each element the FIRST one's templates, so its placements vanished.
		const shape = 'Shape "trianglemesh" "point3 P" [ 0 0 0  1 0 0  0 1 0 ] "integer indices" [ 0 1 2 ]';
		const vfs = {
			'scene.pbrt': enc.encode( 'WorldBegin\nInclude "a/a.pbrt"\nInclude "b/b.pbrt"\n' ),
			'a/a.pbrt': enc.encode( 'Include "a/objects.pbrt"\nObjectInstance "shapeA"\n' ),
			'b/b.pbrt': enc.encode( 'Include "b/objects.pbrt"\nObjectInstance "shapeB"\n' ),
			'a/objects.pbrt': enc.encode( `ObjectBegin "shapeA"\n${shape}\nObjectEnd\n` ),
			'b/objects.pbrt': enc.encode( `ObjectBegin "shapeB"\n${shape}\nObjectEnd\n` )
		};

		const { triangleCount, droppedNoTemplate } = await loadPBRTScene( buildArgs( { vfs } ) );

		expect( droppedNoTemplate ).toBe( 0 );
		expect( triangleCount ).toBe( 2 );

	} );

	it( 'counts placements dropped for a missing template', async () => {

		const vfs = { 'scene.pbrt': enc.encode(
			'WorldBegin\nAttributeBegin ObjectInstance "ghost" AttributeEnd\nAttributeBegin ObjectInstance "ghost" AttributeEnd\n'
		) };

		const { droppedNoTemplate, warnings } = await loadPBRTScene( buildArgs( { vfs } ) );

		expect( droppedNoTemplate ).toBe( 2 );
		expect( warnings.some( w => /has no template/.test( w ) ) ).toBe( true );

	} );

	describe( 'repeated includes', () => {

		const leaf = x => `AttributeBegin Translate 0 ${x} 0 Shape "trianglemesh" "point3 P" [ 0 0 0  1 0 0  0 1 0 ] "integer indices" [ 0 1 2 ] AttributeEnd`;
		const tree = [ leaf( 0 ), leaf( 1 ), leaf( 2 ) ].join( '\n' );
		const scene = 'WorldBegin\nMaterial "diffuse"\n' + [ 1, 2, 3, 4 ].map( x =>
			`AttributeBegin Translate ${x * 10} 0 0 Rotate ${x * 30} 0 1 0 Include "tree.pbrt" AttributeEnd`
		).join( '\n' );

		const worldVertices = group => {

			const out = [];
			const p = new Vector3(), m = new Matrix4();
			group.updateMatrixWorld( true );
			for ( const mesh of group.children ) {

				if ( ! mesh.isMesh ) continue;
				const pos = mesh.geometry.getAttribute( 'position' );
				const count = mesh.isInstancedMesh ? mesh.count : 1;
				for ( let i = 0; i < count; i ++ ) {

					if ( mesh.isInstancedMesh ) mesh.getMatrixAt( i, m );
					else m.identity();
					m.premultiply( mesh.matrixWorld );
					for ( let v = 0; v < pos.count; v ++ ) out.push( p.fromBufferAttribute( pos, v ).applyMatrix4( m ).toArray().map( c => c.toFixed( 4 ) ).join( ',' ) );

				}

			}

			return out.sort();

		};

		it( 'stores a tree placed four times once, merged, with the same world geometry', async () => {

			const vfs = () => ( { 'scene.pbrt': enc.encode( scene ), 'tree.pbrt': enc.encode( tree ) } );
			const shared = await loadPBRTScene( buildArgs( { vfs: vfs() } ) );
			const copied = await loadPBRTScene( buildArgs( { vfs: vfs(), instanceIncludes: false } ) );

			expect( copied.triangleCount ).toBe( 12 );
			expect( shared.triangleCount ).toBe( 3 );

			const batches = shared.group.children.filter( c => c.isInstancedMesh );
			expect( batches ).toHaveLength( 1 );
			expect( batches[ 0 ].count ).toBe( 4 );
			expect( batches[ 0 ].geometry.index.count ).toBe( 9 );

			expect( worldVertices( shared.group ) ).toEqual( worldVertices( copied.group ) );

		} );

		it( 'makes the files included at the same transforms one instance, not one each', async () => {

			const scene = 'WorldBegin\nMaterial "diffuse"\n' + [ 1, 2, 3 ].map( x =>
				`AttributeBegin Translate ${x * 10} 0 0 Include "a.pbrt" Include "b.pbrt" AttributeEnd`
			).join( '\n' );
			const vfs = { 'scene.pbrt': enc.encode( scene ), 'a.pbrt': enc.encode( tree ), 'b.pbrt': enc.encode( tree ) };
			const { group, triangleCount } = await loadPBRTScene( buildArgs( { vfs } ) );

			const batches = group.children.filter( c => c.isInstancedMesh );
			expect( batches ).toHaveLength( 1 );
			expect( batches[ 0 ].count ).toBe( 3 );
			expect( triangleCount ).toBe( 6 );

		} );

	} );

} );

describe( 'PBRT scene builder: pbrt-v4 fidelity', () => {

	const meshesOf = async ( scene, files = {}, images = {} ) => {

		const vfs = { 'scene.pbrt': enc.encode( 'WorldBegin\n' + scene ) };
		for ( const name of Object.keys( files ) ) vfs[ name ] = enc.encode( files[ name ] );
		for ( const name of Object.keys( images ) ) vfs[ name ] = enc.encode( 'x' );
		const result = await loadPBRTScene( buildArgs( { vfs, imageFromBytes: async ( bytes, name ) => images[ name ] ?? null } ) );
		return { ...result, meshes: result.group.children.filter( ( c ) => c instanceof Mesh ) };

	};

	const TRI = '"point3 P" [ 0 0 0  1 0 0  0 1 0 ] "integer indices" [ 0 1 2 ]';
	// One row, `values` 0–255 in every channel.
	const image = ( ...values ) => new DataTexture( new Uint8Array( values.flatMap( ( v ) => [ v, v, v, 255 ] ) ), values.length, 1 );

	// A tetrahedron's four faces.
	const TETRA = '"point3 P" [ 1 1 1  -1 -1 1  -1 1 -1  1 -1 -1 ] "integer indices" [ 0 1 2  0 3 1  0 2 3  1 3 2 ]';
	const triangles = ( mesh ) => ( mesh.geometry.index ? mesh.geometry.index.count : mesh.geometry.attributes.position.count ) / 3;

	it( 'subdivides a loopsubdiv shape pbrt\'s three levels by default, each quadrupling its faces, inside its cage', async () => {

		const levels = async ( extra = '' ) => {

			const { meshes, warnings } = await meshesOf( `Shape "loopsubdiv" ${extra} ${TETRA}` );
			return { count: meshes.length ? triangles( meshes[ 0 ] ) : 0, mesh: meshes[ 0 ], warnings };

		};

		expect( ( await levels() ).count ).toBe( 4 * 64 );
		expect( ( await levels( '"integer levels" 1' ) ).count ).toBe( 16 );
		const zero = await levels( '"integer levels" 0' );
		expect( zero.count ).toBe( 4 );
		// Pushed to Loop's limit surface: a corner of valence 3 (γ 1/5) lands at a fifth of its distance, √3 / 5, at any level.
		for ( const level of [ 1, 2, 3 ] ) {

			const p = ( await levels( `"integer levels" ${level}` ) ).mesh.geometry.attributes.position;
			let largest = 0;
			for ( let i = 0; i < p.count; i ++ ) largest = Math.max( largest, Math.hypot( p.getX( i ), p.getY( i ), p.getZ( i ) ) );
			expect( largest ).toBeCloseTo( Math.sqrt( 3 ) / 5, 5 );

		}

		expect( ( await meshesOf( 'Shape "loopsubdiv" "integer levels" 1' ) ).warnings.some( ( w ) => /loopsubdiv missing P/.test( w ) ) ).toBe( true );

	} );

	it( 'sweeps a pbrt curve along its control points at its width, refusing too few points or a Bézier of other than 3n + 1', async () => {

		const curve = async ( params ) => {

			const { meshes, warnings } = await meshesOf( `Shape "curve" ${params}` );
			return { mesh: meshes[ 0 ], warnings };

		};

		// A straight cubic Bézier from x 0 to 3: the ribbon stays within half its width of the axis, end to end.
		const { mesh } = await curve( '"point3 P" [ 0 0 0  1 0 0  2 0 0  3 0 0 ] "float width" 0.2' );
		expect( triangles( mesh ) ).toBeGreaterThan( 0 );
		const p = mesh.geometry.attributes.position;
		let minX = Infinity, maxX = - Infinity, off = 0;
		for ( let i = 0; i < p.count; i ++ ) {

			minX = Math.min( minX, p.getX( i ) );
			maxX = Math.max( maxX, p.getX( i ) );
			off = Math.max( off, Math.hypot( p.getY( i ), p.getZ( i ) ) );

		}

		expect( minX ).toBeCloseTo( 0, 3 );
		expect( maxX ).toBeCloseTo( 3, 3 );
		expect( off ).toBeLessThanOrEqual( 0.1 + 1e-6 );
		expect( off ).toBeGreaterThan( 0.05 );

		// A uniform B-spline of five points is two segments spanning x 1 to 3 (each starts at its points' (p0 + 4p1 + p2) / 6).
		const spline = ( await curve( '"point3 P" [ 0 0 0  1 0 0  2 0 0  3 0 0  4 0 0 ] "string basis" "bspline" "float width" 0.1' ) ).mesh.geometry.attributes.position;
		let lo = Infinity, hi = - Infinity;
		for ( let i = 0; i < spline.count; i ++ ) {

			lo = Math.min( lo, spline.getX( i ) );
			hi = Math.max( hi, spline.getX( i ) );

		}

		expect( [ lo, hi ] ).toEqual( [ expect.closeTo( 1, 1 ), expect.closeTo( 3, 1 ) ] );
		// pbrt's default width is 1: half a unit either side.
		const wide = ( await curve( '"point3 P" [ 0 0 0  1 0 0  2 0 0  3 0 0 ]' ) ).mesh.geometry.attributes.position;
		let reach = 0;
		for ( let i = 0; i < wide.count; i ++ ) reach = Math.max( reach, Math.hypot( wide.getY( i ), wide.getZ( i ) ) );
		expect( reach ).toBeCloseTo( 0.5, 3 );
		// A cylinder takes more sides than a flat ribbon.
		const flat = triangles( ( await curve( '"point3 P" [ 0 0 0  1 1 0  2 0 0  3 0 0 ] "float width" 0.1' ) ).mesh );
		const round = triangles( ( await curve( '"point3 P" [ 0 0 0  1 1 0  2 0 0  3 0 0 ] "float width" 0.1 "string type" "cylinder"' ) ).mesh );
		expect( round ).toBeGreaterThan( flat );

		expect( ( await curve( '"point3 P" [ 0 0 0  1 0 0  2 0 0 ]' ) ).warnings.some( ( w ) => /at least 4 control points/.test( w ) ) ).toBe( true );
		// Like pbrt, a Bézier needs 3n + 1 points; unlike pbrt (a known gap), degree 2 is refused.
		const five = await curve( '"point3 P" [ 0 0 0  1 0 0  2 0 0  3 0 0  4 0 0 ]' );
		expect( [ five.mesh, five.warnings.some( ( w ) => /pbrt needs 3n \+ 1/.test( w ) ) ] ).toEqual( [ undefined, true ] );
		expect( ( await curve( '"point3 P" [ 0 0 0  1 0 0  2 0 0  3 0 0  4 0 0  5 0 0  6 0 0 ]' ) ).mesh ).toBeTruthy();
		expect( ( await curve( '"point3 P" [ 0 0 0  1 0 0  2 0 0  3 0 0 ] "integer degree" 2' ) ).warnings.some( ( w ) => /degree 2 not supported/.test( w ) ) ).toBe( true );

	} );

	it( 'lights only the side a one-sided area light faces: its vertex normals', async () => {

		const { meshes } = await meshesOf( `
			AreaLightSource "diffuse" "rgb L" [ 1 1 1 ]
			Shape "trianglemesh" ${TRI} "normal N" [ 0 0 -1  0 0 -1  0 0 -1 ]
		` );

		// Its back is a dark surface, as in pbrt, never a hole a camera sees through.
		expect( meshes[ 0 ].material.emissiveSide ).toBe( FrontSide );
		expect( meshes[ 0 ].material.side ).toBe( DoubleSide );
		// Wound +z, normals −z: the triangle is turned to face its normals.
		expect( Array.from( meshes[ 0 ].geometry.index.array ) ).toEqual( [ 0, 2, 1 ] );

	} );

	it( 'turns a one-sided light without normals over for ReverseOrientation, and leaves a twosided one alone', async () => {

		const { meshes } = await meshesOf( `
			AttributeBegin
				AreaLightSource "diffuse" "rgb L" [ 1 1 1 ]
				ReverseOrientation
				Shape "trianglemesh" ${TRI}
			AttributeEnd
			AttributeBegin
				AreaLightSource "diffuse" "rgb L" [ 1 1 1 ] "bool twosided" true
				Shape "trianglemesh" ${TRI} "normal N" [ 0 0 -1  0 0 -1  0 0 -1 ]
			AttributeEnd
		` );

		expect( Array.from( meshes[ 0 ].geometry.index.array ) ).toEqual( [ 0, 2, 1 ] );
		expect( meshes[ 0 ].material.emissiveSide ).toBe( FrontSide );
		expect( Array.from( meshes[ 1 ].geometry.index.array ) ).toEqual( [ 0, 1, 2 ] );
		expect( meshes[ 1 ].material.emissiveSide ).toBe( DoubleSide );
		expect( meshes.map( ( m ) => m.material.side ) ).toEqual( [ DoubleSide, DoubleSide ] );

	} );

	it( 'places a template defined under a transform where pbrt does', async () => {

		const { meshes, group } = await meshesOf( `
			AttributeBegin
				Translate 300 0 -400
				ObjectBegin "cushion"
					Shape "trianglemesh" ${TRI}
				ObjectEnd
				Identity
				ObjectInstance "cushion"
			AttributeEnd
		` );

		const placed = meshes.length ? meshes[ 0 ] : group.children.find( ( c ) => c.isInstancedMesh );
		placed.updateMatrixWorld( true );
		const m = new Matrix4();
		if ( placed.isInstancedMesh ) placed.getMatrixAt( 0, m );
		else m.copy( placed.matrixWorld );
		expect( new Vector3().setFromMatrixPosition( m ).toArray() ).toEqual( [ 300, 0, - 400 ] );

	} );

	it( 'reads a medium\'s sampled σ as a coefficient, past 1, never clamped as a colour', async () => {

		const { meshes } = await meshesOf( `
			MakeNamedMedium "ink" "string type" "homogeneous" "spectrum sigma_a" [ 400 4 700 4 ] "spectrum sigma_s" [ 400 0 700 0 ]
			Material "dielectric"
			AttributeBegin
				MediumInterface "ink" ""
				Shape "trianglemesh" ${TRI}
			AttributeEnd
		` );

		// σt 4 a unit, flat: distance 1/4 (clamped as a colour it would be 1).
		expect( meshes[ 0 ].material.attenuationDistance ).toBeCloseTo( 0.25, 2 );

	} );

	it( 'fills glass with its interior medium as attenuation', async () => {

		const { meshes } = await meshesOf( `
			MakeNamedMedium "red" "string type" "homogeneous" "rgb sigma_a" [ 0.002 0.025 0.025 ] "rgb sigma_s" [ 0.002 0.025 0.025 ] "float scale" 200
			Material "dielectric"
			AttributeBegin
				MediumInterface "red" ""
				Shape "trianglemesh" ${TRI}
			AttributeEnd
			Shape "trianglemesh" ${TRI}
		` );

		// σt = (0.8, 10, 10) per unit: distance 1/10, colour e^(−σt/10).
		const red = meshes[ 0 ].material;
		expect( red.attenuationDistance ).toBeCloseTo( 0.1, 6 );
		expect( red.attenuationColor.toArray().map( ( v ) => + v.toFixed( 4 ) ) ).toEqual( [ + Math.exp( - 0.08 ).toFixed( 4 ), + Math.exp( - 1 ).toFixed( 4 ), + Math.exp( - 1 ).toFixed( 4 ) ] );
		expect( meshes[ 1 ].material.attenuationDistance ).toBe( Infinity );

	} );

	it( 'gives pbrt materials a relative IOR', async () => {

		const { meshes } = await meshesOf( `
			Material "dielectric" "float eta" 1.13
			Shape "trianglemesh" ${TRI}
			Material "diffuse"
			Shape "trianglemesh" ${TRI}
		` );

		expect( meshes.map( ( m ) => [ m.material.ior, m.material.relativeIOR ] ) ).toEqual( [[ 1.13, true ], [ 1.5, true ]] );

	} );

	it( 'turns over glass with its medium outside, so the medium is inside and every crossing bends as before', async () => {

		const { meshes } = await meshesOf( `
			MakeNamedMedium "tea" "string type" "homogeneous" "rgb sigma_a" [ 0.1 0.2 0.4 ] "rgb sigma_s" [ 0 0 0 ]
			Material "dielectric" "float eta" 1.13
			AttributeBegin
				MediumInterface "" "tea"
				Shape "trianglemesh" ${TRI} "normal N" [ 0 0 1  0 0 1  0 0 1 ]
			AttributeEnd
			Shape "trianglemesh" ${TRI} "normal N" [ 0 0 1  0 0 1  0 0 1 ]
		` );

		const [ turned, plain ] = meshes;
		expect( turned.material.ior ).toBeCloseTo( 1 / 1.13, 6 );
		expect( turned.material.attenuationDistance ).toBeCloseTo( 2.5, 6 );
		expect( plain.material.ior ).toBe( 1.13 );
		expect( plain.material.attenuationDistance ).toBe( Infinity );

		const facing = ( mesh ) => {

			const g = mesh.geometry, p = g.getAttribute( 'position' ), [ a, b, c ] = g.index ? g.index.array : [ 0, 1, 2 ];
			const v = ( i ) => new Vector3().fromBufferAttribute( p, i );
			const winding = new Vector3().crossVectors( v( b ).sub( v( a ) ), v( c ).sub( v( a ) ) ).z;
			return [ Math.sign( winding ), Math.sign( g.getAttribute( 'normal' ).getZ( a ) ) ];

		};

		expect( facing( turned ) ).toEqual( [ - 1, - 1 ] );
		expect( facing( plain ) ).toEqual( [ 1, 1 ] );

	} );

	it( 'leaves a surface with the same medium on both sides clear, and says so', async () => {

		const { meshes, warnings } = await meshesOf( `
			MakeNamedMedium "fog" "string type" "homogeneous" "rgb sigma_a" [ 1 1 1 ]
			Material "dielectric"
			MediumInterface "fog"
			Shape "trianglemesh" ${TRI}
		` );

		expect( meshes[ 0 ].material.attenuationDistance ).toBe( Infinity );
		expect( warnings.filter( ( w ) => /fog/.test( w ) ) ).toHaveLength( 1 );

	} );

	it( 'bakes a mix texture whose amount is an image', async () => {

		const { meshes, warnings } = await meshesOf( `
			Texture "dots" "float" "imagemap" "string filename" "dots.png"
			Texture "paint" "spectrum" "mix" "texture amount" "dots" "rgb tex1" [ 1 0 0 ] "rgb tex2" [ 0 0 1 ]
			Material "diffuse" "texture reflectance" "paint"
			Shape "trianglemesh" ${TRI} "point2 uv" [ 0 0 1 0 0 1 ]
		`, {}, { 'dots.png': image( 0, 255 ) } );

		expect( warnings.filter( ( w ) => /mix/.test( w ) ) ).toEqual( [] );
		const map = meshes[ 0 ].material.map;
		expect( Array.from( map.image.data ) ).toEqual( [ 255, 0, 0, 255, 0, 0, 255, 255 ] );
		expect( meshes[ 0 ].material.color.toArray() ).toEqual( [ 1, 1, 1 ] );

	} );

	it( 'clamps each albedo before mixing it, as pbrt does (kroken\'s floor: an image scaled 4×)', async () => {

		const { meshes } = await meshesOf( `
			Texture "concrete" "spectrum" "imagemap" "string filename" "c.png" "float scale" 4
			Texture "floor" "spectrum" "mix" "texture tex1" "concrete" "rgb tex2" [ 0 0 0 ] "float amount" 0.5
			Material "diffuse" "texture reflectance" "floor"
			Shape "trianglemesh" ${TRI} "point2 uv" [ 0 0 1 0 0 1 ]
		`, {}, { 'c.png': image( 255 ) } );

		// min( 4 · 1, 1 ) / 2 = 0.5 linear, not min( 4 / 2, 1 ) = 1.
		expect( meshes[ 0 ].material.map.image.data[ 0 ] ).toBe( 188 );

	} );

	it( 'bakes a scale texture whose multiplier is an image (kroken\'s bricks: colour × dirt)', async () => {

		const { meshes } = await meshesOf( `
			Texture "dirt" "float" "imagemap" "string filename" "dirt.png"
			Texture "color" "spectrum" "imagemap" "string filename" "color.png"
			Texture "muddled" "spectrum" "scale" "texture tex" "color" "texture scale" "dirt"
			Material "diffuse" "texture reflectance" "muddled"
			Shape "trianglemesh" ${TRI} "point2 uv" [ 0 0 1 0 0 1 ]
		`, {}, { 'dirt.png': image( 255, 0 ), 'color.png': image( 255, 255 ) } );

		expect( Array.from( meshes[ 0 ].material.map.image.data ) ).toEqual( [ 255, 255, 255, 255, 0, 0, 0, 255 ] );

	} );

	it( 'gives an image texture pbrt\'s uv scale and offset', async () => {

		const { meshes } = await meshesOf( `
			Texture "wood" "spectrum" "imagemap" "string filename" "w.png" "float uscale" 5 "float vscale" 2 "float udelta" 0.25
			Material "diffuse" "texture reflectance" "wood"
			Shape "trianglemesh" ${TRI} "point2 uv" [ 0 0 1 0 0 1 ]
		`, {}, { 'w.png': image( 128 ) } );

		const map = meshes[ 0 ].material.map;
		expect( [ map.repeat.x, map.repeat.y, map.offset.x, map.offset.y ] ).toEqual( [ 5, 2, 0.25, 0 ] );

	} );

	it( 'decodes a PNG colour map by its `encoding`, and any other 8-bit image as sRGB whatever it says', async () => {

		const shape = ( z ) => `Shape "trianglemesh" "point3 P" [ 0 0 ${z}  1 0 ${z}  0 1 ${z} ] "integer indices" [ 0 1 2 ] "point2 uv" [ 0 0 1 0 0 1 ]`;
		const { meshes } = await meshesOf( `
			Texture "linear" "spectrum" "imagemap" "string filename" "a.png" "string encoding" "linear"
			Texture "gamma" "spectrum" "imagemap" "string filename" "a.png" "string encoding" "gamma 2"
			Texture "srgb" "spectrum" "imagemap" "string filename" "a.png"
			Texture "jpeg" "spectrum" "imagemap" "string filename" "b.jpg" "string encoding" "linear"
			Material "diffuse" "texture reflectance" "linear"
			${shape( 0 )}
			Material "diffuse" "texture reflectance" "gamma"
			${shape( 1 )}
			Material "diffuse" "texture reflectance" "srgb"
			${shape( 2 )}
			Material "diffuse" "texture reflectance" "jpeg"
			${shape( 3 )}
			Texture "rough" "float" "imagemap" "string filename" "b.jpg" "string encoding" "linear"
			Texture "roughAsSRGB" "float" "imagemap" "string filename" "b.jpg"
			Material "conductor" "texture roughness" "rough"
			${shape( 4 )}
			Material "conductor" "texture roughness" "roughAsSRGB"
			${shape( 5 )}
		`, {}, { 'a.png': image( 0, 64, 255 ), 'b.jpg': image( 0, 64, 255 ) } );

		const reds = ( mesh ) => Array.from( mesh.material.map.image.data.filter( ( _, i ) => i % 4 === 0 ) );
		const srgb = ( v ) => Math.round( 255 * ( v <= 0.0031308 ? 12.92 * v : 1.055 * v ** ( 1 / 2.4 ) - 0.055 ) );
		// The map is sampled as sRGB: a linear or gamma PNG is decoded, then encoded as sRGB.
		expect( reds( meshes[ 0 ] ) ).toEqual( [ 0, srgb( 64 / 255 ), 255 ] );
		expect( reds( meshes[ 1 ] ) ).toEqual( [ 0, srgb( ( 64 / 255 ) ** 2 ), 255 ] );
		expect( reds( meshes[ 2 ] ) ).toEqual( [ 0, 64, 255 ] );
		expect( reds( meshes[ 3 ] ) ).toEqual( [ 0, 64, 255 ] );
		// Baked as data too, a JPEG's "linear" is read as sRGB.
		const greens = ( map ) => Array.from( map.image.data.filter( ( _, i ) => i % 4 === 1 ) );
		expect( greens( meshes[ 4 ].material.roughnessMap ) ).toEqual( greens( meshes[ 5 ].material.roughnessMap ) );
		expect( greens( meshes[ 4 ].material.roughnessMap )[ 1 ] ).not.toBe( 128 );

	} );

	// One row of RGBA texels.
	const rgba = ( ...texels ) => new DataTexture( new Uint8Array( texels.flat() ), texels.length, 1 );

	it( 'passes rays through a shape by its alpha texture: the colour map\'s own alpha, decoded as pbrt reads it', async () => {

		const { meshes, warnings } = await meshesOf( `
			Texture "leaf" "spectrum" "imagemap" "string filename" "leaf.png"
			Texture "leaf-alpha" "float" "imagemap" "string filename" "leaf.png"
			Material "diffuse" "texture reflectance" "leaf"
			Shape "trianglemesh" ${TRI} "point2 uv" [ 0 0 1 0 0 1 ] "texture alpha" "leaf-alpha"
			Shape "trianglemesh" "point3 P" [ 0 0 1  1 0 1  0 1 1 ] "integer indices" [ 0 1 2 ] "point2 uv" [ 0 0 1 0 0 1 ]
		`, {}, { 'leaf.png': rgba( [ 200, 100, 50, 255 ], [ 10, 20, 30, 0 ], [ 10, 20, 30, 128 ] ) } );

		expect( warnings.filter( ( w ) => /alpha/.test( w ) ) ).toEqual( [] );
		const [ cut, solid ] = meshes.map( ( m ) => m.material );
		expect( cut.transparent ).toBe( true );
		expect( deriveAlphaMode( cut ) ).toBe( 2 );
		// Colour as it was; alpha through the sRGB curve, as pbrt decodes every channel of an 8-bit image.
		expect( Array.from( cut.map.image.data ) ).toEqual( [ 200, 100, 50, 255, 10, 20, 30, 0, 10, 20, 30, 55 ] );
		expect( deriveAlphaMode( solid ) ).toBe( 0 );

	} );

	// An archive's images arrive sRGB, as ArchiveImporter flags them.
	const srgb = ( texture ) => Object.assign( texture, { colorSpace: SRGBColorSpace } );
	const UV = '"point2 uv" [ 0 0 1 0 0 1 ]';

	it( 'transmits a textured transmittance through its image, a leaf card cut out by the same image', async () => {

		// The Grey & White Room's leaves: R and T one image, × 0.5.
		const { meshes, warnings } = await meshesOf( `
			Texture "leaf" "spectrum" "imagemap" "string filename" "leaf.png"
			Texture "leaf-alpha" "float" "imagemap" "string filename" "leaf.png"
			Material "diffusetransmission" "texture reflectance" "leaf" "texture transmittance" "leaf" "float scale" 0.5
			Shape "trianglemesh" ${TRI} ${UV} "texture alpha" "leaf-alpha"
			Shape "trianglemesh" "point3 P" [ 0 0 1  1 0 1  0 1 1 ] "integer indices" [ 0 1 2 ] ${UV}
		`, {}, { 'leaf.png': srgb( rgba( [ 200, 100, 50, 255 ], [ 10, 20, 30, 0 ] ) ) } );

		expect( warnings.filter( ( w ) => /transmittance/.test( w ) ) ).toEqual( [] );
		const [ cut, solid ] = meshes.map( ( m ) => m.material );
		// dt is T's peak: the brightest texel, 200 decoded (0.578), × 0.5. At every texel, reflected (1 − dt) · colour ·
		// image = 0.5 R and transmitted dt · colour · image = 0.5 T, per channel.
		expect( solid.diffuseTransmission ).toBeCloseTo( 0.5 * 0.578, 3 );
		const most = [ 200, 100, 50 ].map( ( v ) => srgbToLinear( v / 255 ) );
		expect( solid.color.toArray().map( ( c, k ) => c * ( 1 - solid.diffuseTransmission ) * most[ k ] ) ).toEqual( most.map( ( v ) => expect.closeTo( 0.5 * v, 6 ) ) );
		expect( solid.diffuseTransmissionColor.toArray().map( ( c, k ) => c * solid.diffuseTransmission * most[ k ] ) ).toEqual( most.map( ( v ) => expect.closeTo( 0.5 * v, 6 ) ) );
		expect( solid.diffuseTransmissionColorMap ).toBe( solid.map );
		// Cut out, both read the copy carrying the alpha.
		expect( cut.map ).not.toBe( solid.map );
		expect( cut.diffuseTransmissionColorMap ).toBe( cut.map );

	} );

	it( 'keeps a textured transmittance\'s tint and scale in its colour, materials with other images apart, and flat without uv', async () => {

		const { meshes } = await meshesOf( `
			Texture "a" "spectrum" "imagemap" "string filename" "a.png"
			Texture "b" "spectrum" "imagemap" "string filename" "b.png"
			Texture "tinted" "spectrum" "scale" "texture tex" "a" "rgb scale" [ 0.2 0.4 0.1 ]
			Material "diffusetransmission" "rgb reflectance" [ 0.3 0.3 0.3 ] "texture transmittance" "tinted"
			Shape "trianglemesh" ${TRI} ${UV}
			Material "diffusetransmission" "rgb reflectance" [ 0.3 0.3 0.3 ] "texture transmittance" "b"
			Shape "trianglemesh" "point3 P" [ 0 0 1  1 0 1  0 1 1 ] "integer indices" [ 0 1 2 ] ${UV}
			Texture "c" "spectrum" "imagemap" "string filename" "c.png"
			Material "diffusetransmission" "rgb reflectance" [ 0.3 0.3 0.3 ] "texture transmittance" "c"
			Shape "trianglemesh" "point3 P" [ 0 0 2  1 0 2  0 1 2 ] "integer indices" [ 0 1 2 ] ${UV}
			Shape "trianglemesh" "point3 P" [ 0 0 3  1 0 3  0 1 3 ] "integer indices" [ 0 1 2 ]
		`, {}, { 'a.png': srgb( image( 255 ) ), 'b.png': srgb( image( 128 ) ), 'c.png': srgb( image( 128, 0 ) ) } );

		const [ tinted, plain, other, noUV ] = meshes.map( ( m ) => m.material );
		expect( tinted ).not.toBe( plain );
		// The same numbers, another image.
		expect( other ).not.toBe( plain );
		expect( other.diffuseTransmissionColorMap ).not.toBe( plain.diffuseTransmissionColorMap );
		expect( tinted.diffuseTransmission ).toBeCloseTo( 0.4, 6 );
		expect( tinted.diffuseTransmissionColor.toArray() ).toEqual( [ 0.5, 1, 0.25 ].map( ( v ) => expect.closeTo( v, 6 ) ) );
		expect( tinted.diffuseTransmissionColorMap ).toBeTruthy();
		// R still exact: (1 − dt) · colour = 0.3.
		expect( tinted.color.r * ( 1 - tinted.diffuseTransmission ) ).toBeCloseTo( 0.3, 6 );
		// A dim image (128, 0.216 decoded) splits at its own brightest texel, its colour making up the rest: T is the image.
		expect( plain.diffuseTransmission ).toBeCloseTo( 0.216, 3 );
		expect( plain.diffuseTransmissionColor.r * plain.diffuseTransmission ).toBeCloseTo( 1, 6 );
		expect( plain.color.r * ( 1 - plain.diffuseTransmission ) ).toBeCloseTo( 0.3, 6 );
		// No uv: one texel would stand for the whole surface, so T is flat at its brightest.
		expect( noUV.diffuseTransmissionColorMap ).toBeNull();
		expect( noUV.diffuseTransmissionColor.r * noUV.diffuseTransmission ).toBeCloseTo( 0.216, 3 );

	} );

	it( 'bakes an alpha from another image into the colour map, reading the mean of its colour where it has no alpha', async () => {

		const { meshes } = await meshesOf( `
			Texture "paint" "spectrum" "imagemap" "string filename" "paint.png"
			Texture "mask" "float" "imagemap" "string filename" "mask.png"
			Material "diffuse" "texture reflectance" "paint"
			Shape "trianglemesh" ${TRI} "point2 uv" [ 0 0 1 0 0 1 ] "texture alpha" "mask"
		`, {}, { 'paint.png': image( 255, 255 ), 'mask.png': rgba( [ 255, 0, 0, 255 ], [ 255, 255, 255, 255 ] ) } );

		// Mean of red alone, decoded: 1/3; all three: 1.
		expect( Array.from( meshes[ 0 ].material.map.image.data ) ).toEqual( [ 255, 255, 255, 85, 255, 255, 255, 255 ] );

	} );

	// Each triangle's winding normal · its vertex normals: positive when it faces them.
	const facing = ( geometry ) => {

		const p = geometry.getAttribute( 'position' ), n = geometry.getAttribute( 'normal' ), index = geometry.index.array;
		const at = ( k ) => new Vector3().fromBufferAttribute( p, k );
		const out = [];
		for ( let t = 0; t < index.length; t += 3 ) {

			const [ a, b, c ] = [ index[ t ], index[ t + 1 ], index[ t + 2 ] ];
			const w = at( b ).sub( at( a ) ).cross( at( c ).sub( at( a ) ) );
			out.push( w.dot( new Vector3().fromBufferAttribute( n, a ).add( new Vector3().fromBufferAttribute( n, b ) ).add( new Vector3().fromBufferAttribute( n, c ) ) ) );

		}

		return out;

	};

	it( 'builds pbrt\'s quadrics whole or in part, in pbrt\'s uv, facing their normals', async () => {

		const { meshes, warnings } = await meshesOf( `
			Shape "sphere" "float radius" 2 "float zmin" 0 "float phimax" 90
			Shape "cylinder" "float radius" 0.5 "float zmin" -1 "float zmax" 3
			Shape "disk" "float radius" 1 "float innerradius" 0.5 "float height" 2 "float phimax" 180
		` );

		expect( warnings.filter( ( w ) => /not supported/.test( w ) ) ).toEqual( [] );
		const [ sphere, cylinder, disk ] = meshes.map( ( m ) => m.geometry );
		for ( const geometry of [ sphere, cylinder, disk ] ) expect( Math.min( ...facing( geometry ) ) ).toBeGreaterThan( 0 );

		// A quarter of the upper hemisphere: x, y ≥ 0, z from 0 to the pole; v runs from zmin up.
		sphere.computeBoundingBox();
		expect( sphere.boundingBox.min.toArray().map( ( v ) => Math.round( v * 1e4 ) / 1e4 ) ).toEqual( [ 0, 0, 0 ] );
		expect( sphere.boundingBox.max.toArray().map( ( v ) => Math.round( v * 1e4 ) / 1e4 ) ).toEqual( [ 2, 2, 2 ] );
		const top = sphere.getAttribute( 'uv' ).count - 1;
		expect( sphere.getAttribute( 'position' ).getZ( top ) ).toBeCloseTo( 2, 6 );
		expect( sphere.getAttribute( 'uv' ).getY( top ) ).toBe( 1 );

		cylinder.computeBoundingBox();
		expect( [ cylinder.boundingBox.min.z, cylinder.boundingBox.max.z ] ).toEqual( [ - 1, 3 ] );
		expect( cylinder.getAttribute( 'normal' ).getZ( 0 ) ).toBe( 0 );

		// Half an annulus at z = 2, facing +z; v = 0 on the outer edge.
		disk.computeBoundingBox();
		expect( disk.boundingBox.min.y ).toBeCloseTo( 0, 6 );
		expect( disk.boundingBox.min.z ).toBe( 2 );
		expect( Math.hypot( disk.getAttribute( 'position' ).getX( 0 ), disk.getAttribute( 'position' ).getY( 0 ) ) ).toBeCloseTo( 1, 6 );

	} );

	it( 'builds a bilinear patch from pbrt\'s corner order, needing no indices for one, its uv its own', async () => {

		const { meshes } = await meshesOf( `
			Shape "bilinearmesh" "point3 P" [ 0 0 0  1 0 0  0 1 0  1 1 0 ]
			Shape "bilinearmesh" "point3 P" [ 0 0 1  1 0 1  0 1 1  1 1 1 ] "integer indices" [ 0 1 2 3 ] "point2 uv" [ 0 1  1 1  0 0  1 0 ]
		` );

		const [ own, given ] = meshes.map( ( m ) => m.geometry );
		// p00 p10 p01 p11: the square, not a bow tie; both triangles face +z.
		expect( facing( own ).every( ( f ) => f > 0 ) ).toBe( true );
		own.computeBoundingBox();
		expect( own.boundingBox.max.toArray() ).toEqual( [ 1, 1, 0 ] );
		const area = ( g ) => {

			const p = g.getAttribute( 'position' ), index = g.index.array;
			let sum = 0;
			for ( let t = 0; t < index.length; t += 3 ) {

				const a = new Vector3().fromBufferAttribute( p, index[ t ] );
				sum += new Vector3().fromBufferAttribute( p, index[ t + 1 ] ).sub( a ).cross( new Vector3().fromBufferAttribute( p, index[ t + 2 ] ).sub( a ) ).length() / 2;

			}

			return sum;

		};

		expect( area( own ) ).toBeCloseTo( 1, 9 );
		expect( Array.from( own.getAttribute( 'uv' ).array ) ).toEqual( [ 0, 0, 1, 0, 0, 1, 1, 1 ] );
		expect( Array.from( given.getAttribute( 'uv' ).array ) ).toEqual( [ 0, 1, 1, 1, 0, 0, 1, 0 ] );
		expect( area( given ) ).toBeCloseTo( 1, 9 );

	} );

	it( 'leaves no sliver at a pole or a centre', async () => {

		const { meshes } = await meshesOf( `
			Shape "sphere" "float radius" 1
			Shape "disk" "float radius" 1
		` );

		const [ sphere, disk ] = meshes.map( ( m ) => m.geometry );
		expect( Math.min( ...facing( sphere ) ) ).toBeGreaterThan( 0 );
		// A fan: one triangle a segment.
		expect( disk.index.count / 3 ).toBe( 48 );

	} );

	it( 'scales an area light given as power to its shape\'s area', async () => {

		const { meshes } = await meshesOf( `
			AttributeBegin
				AreaLightSource "diffuse" "float power" 100
				Shape "disk" "float radius" 2
			AttributeEnd
			AttributeBegin
				Scale 2 2 2
				AreaLightSource "diffuse" "float power" 100 "bool twosided" true "float scale" 3
				Shape "trianglemesh" ${TRI}
			AttributeEnd
		` );

		const [ disk, triangle ] = meshes.map( ( m ) => m.material );
		expect( disk.emissiveIntensity ).toBeCloseTo( 100 / ( Math.PI * Math.PI * 4 ), 9 );
		// Scaled 2×: an area of 2, both sides.
		expect( triangle.emissiveIntensity ).toBeCloseTo( 3 * 100 / ( Math.PI * 2 * 2 ), 9 );

	} );

	// pbrt-v4 makes one light a mesh triangle, each given the whole power.
	it( 'gives every triangle of a mesh light pbrt\'s whole power, saying so when their areas differ', async () => {

		const quad = '"point3 P" [ 0 0 0  2 0 0  2 2 0  0 2 0 ] "integer indices" [ 0 1 2  0 2 3 ]';
		const { meshes, parameters } = await meshesOf( `AreaLightSource "diffuse" "float power" 10\nShape "trianglemesh" ${quad}` );
		expect( meshes[ 0 ].material.emissiveIntensity ).toBeCloseTo( 10 / ( Math.PI * 2 ), 9 );
		expect( parameters.approximated ).toEqual( {} );

		const uneven = '"point3 P" [ 0 0 0  4 0 0  4 1 0  0 1 0  0 3 0 ] "integer indices" [ 0 1 2  0 2 4 ]';
		const odd = await meshesOf( `AreaLightSource "diffuse" "float power" 10\nShape "trianglemesh" ${uneven}` );
		expect( odd.meshes[ 0 ].material.emissiveIntensity ).toBeCloseTo( 10 / ( Math.PI * 4 ), 9 );
		expect( odd.parameters.approximated ).toEqual( { 'AreaLightSource diffuse: power': 1 } );

	} );

	it( 'emits an area light\'s image: its map on a white emission, a float one over its peak, `power` over its mean', async () => {

		const quad = '"point3 P" [ 0 0 0  1 0 0  1 1 0  0 1 0 ] "point2 uv" [ 0 0  1 0  1 1  0 1 ] "integer indices" [ 0 1 2  0 2 3 ]';
		const png = image( 255, 0, 255, 0 );
		const bright = new DataTexture( new Float32Array( [ 8, 0, 0, 1, 0, 2, 0, 1 ] ), 2, 1, RGBAFormat, FloatType );
		const built = await meshesOf( `
			AttributeBegin AreaLightSource "diffuse" "string filename" "glow.png" "rgb L" [ 9 9 9 ] "float scale" 3 Shape "trianglemesh" ${quad} AttributeEnd
			AttributeBegin AreaLightSource "diffuse" "string filename" "hot.pfm" Shape "trianglemesh" ${quad} AttributeEnd
			AttributeBegin AreaLightSource "diffuse" "string filename" "gone.png" "rgb L" [ 0.5 0.25 1 ] Shape "trianglemesh" ${quad} AttributeEnd
			AttributeBegin AreaLightSource "diffuse" "string filename" "glow.png" "float power" 10 Shape "trianglemesh" ${quad} AttributeEnd
		`, {}, { 'glow.png': png, 'hot.pfm': bright } );
		const [ glow, hot, gone, powered ] = built.meshes.map( ( m ) => m.material );

		expect( glow.emissiveMap?.image ).toBe( png.image );
		expect( [ glow.emissive.toArray(), glow.emissiveIntensity ] ).toEqual( [[ 1, 1, 1 ], 3 ] );
		// pbrt refuses L beside an image: it is not read.
		expect( built.parameters.unused[ 'AreaLightSource diffuse: L' ] ).toBe( 1 );

		// Stored over its peak, 8, as 8-bit sRGB: the red texel full, the green a quarter of it.
		expect( hot.emissiveIntensity ).toBe( 8 );
		expect( Array.from( hot.emissiveMap.image.data.slice( 0, 7 ) ) ).toEqual( [ 255, 0, 0, 255, 0, Math.round( 255 * linearToSRGB( 0.25 ) ), 0 ] );

		expect( gone.emissiveMap ).toBeNull();
		expect( gone.emissive.toArray() ).toEqual( [ 0.5, 0.25, 1 ] );
		expect( built.warnings.some( ( w ) => /area light image not found: gone\.png/.test( w ) ) ).toBe( true );

		// Mean luminance: half the texels white.
		expect( powered.emissiveIntensity ).toBeCloseTo( 10 / ( Math.PI * 0.5 * 0.5 ), 6 );

		// Two lights alike but for their images stay two materials; a coloured image's power is over its luminance.
		const red = new DataTexture( new Uint8Array( [ 255, 0, 0, 255 ] ), 1, 1 );
		const green = new DataTexture( new Uint8Array( [ 0, 255, 0, 255 ] ), 1, 1 );
		const pair = await meshesOf( `
			AttributeBegin AreaLightSource "diffuse" "string filename" "red.png" Shape "trianglemesh" ${quad} AttributeEnd
			AttributeBegin AreaLightSource "diffuse" "string filename" "green.png" Shape "trianglemesh" ${quad} AttributeEnd
			AttributeBegin AreaLightSource "diffuse" "string filename" "green.png" "float power" 10 Shape "trianglemesh" ${quad} AttributeEnd
		`, {}, { 'red.png': red, 'green.png': green } );
		expect( pair.meshes.map( ( m ) => m.material.emissiveMap.image ) ).toEqual( [ red.image, green.image, green.image ] );
		expect( pair.meshes[ 2 ].material.emissiveIntensity ).toBeCloseTo( 10 / ( Math.PI * 0.5 * 0.7152 ), 5 );

	} );

	it( 'bakes pbrt\'s 2D checkerboard and bilerp textures in their uv mapping', async () => {

		const { meshes, warnings } = await meshesOf( `
			Texture "checks" "spectrum" "checkerboard" "float uscale" 8 "float vscale" 4 "rgb tex1" [ 1 0 0 ] "rgb tex2" [ 0 0 1 ]
			Material "diffuse" "texture reflectance" "checks"
			Shape "trianglemesh" ${TRI} "point2 uv" [ 0 0 1 0 0 1 ]
			Texture "ramp" "spectrum" "bilerp" "rgb v00" [ 0 0 0 ] "rgb v10" [ 1 1 1 ] "rgb v01" [ 0 0 0 ] "rgb v11" [ 1 1 1 ]
			Material "diffuse" "texture reflectance" "ramp"
			Shape "trianglemesh" "point3 P" [ 0 0 1  1 0 1  0 1 1 ] "integer indices" [ 0 1 2 ] "point2 uv" [ 0 0 1 0 0 1 ]
		` );

		expect( warnings.filter( ( w ) => /not supported/.test( w ) ) ).toEqual( [] );
		const checks = meshes[ 0 ].material.map;
		// One period, two checks each way: st = 8u spans four periods of the tile.
		expect( [ checks.repeat.x, checks.repeat.y ] ).toEqual( [ 4, 2 ] );
		const texel = ( map, x, y ) => Array.from( map.image.data.slice( ( y * map.image.width + x ) * 4, ( y * map.image.width + x ) * 4 + 3 ) );
		expect( texel( checks, 0, 0 ) ).toEqual( [ 255, 0, 0 ] );
		expect( texel( checks, checks.image.width - 1, 0 ) ).toEqual( [ 0, 0, 255 ] );
		expect( texel( checks, checks.image.width - 1, checks.image.height - 1 ) ).toEqual( [ 255, 0, 0 ] );

		// Black along s = 0, white along s = 1, whatever t.
		const ramp = meshes[ 1 ].material.map;
		expect( texel( ramp, 0, 10 )[ 0 ] ).toBeLessThan( 40 );
		expect( texel( ramp, ramp.image.width - 1, 50 )[ 0 ] ).toBeGreaterThan( 250 );

	} );

	it( 'places pbrt\'s polka dots as its own InsidePolkaDot does', () => {

		// ( s, t, inside ) from pbrt-v4's textures.cpp compiled in float; the port agrees at all of 200,000 such points.
		for ( const [ s, t, inside ] of [[ - 30, - 20, 1 ], [ 43.9467163, 34.0101929, 1 ], [ - 1.92114258, 32.7567139, 1 ], [ 61.9511719, 62.3635254, 1 ], [ 23.8554688, - 3.06323242, 1 ], [ - 22.7567139, - 6.11962891, 1 ], [ - 29.8442097, - 19.6226292, 0 ], [ - 15.836792, 41.159729, 0 ], [ 6.92950439, 40.1586914, 0 ], [ 23.8796387, 25.0690918, 0 ], [ 45.2611084, 20.713623, 0 ], [ 63.769043, 9.39794922, 0 ]] ) expect( insidePolkaDot( s, t ) ).toBe( inside === 1 );

	} );

	it( 'evaluates pbrt\'s fbm, wrinkled, windy and marble as its own code does', () => {

		// x y z, footprint (len2), octaves, roughness (omega), marble scale and variation; then pbrt-v4's FBm, Turbulence,
		// windy and marble rgb, compiled in float. The port agrees within 2e-6 at all of 3,000 such points.
		for ( const [ x, y, z, len2, octaves, omega, scale, variation, f, t, w, r, g, b ] of [
			[ - 3.0999999, - 2, 1, 0, 1, 0.300000012, 0.5, 0.100000001, 0.0914394855, 0.151439488, 0.0356232114, 0.857091546, 0.857091546, 0.883864582 ],
			[ 3.00498939, - 1.45949554, - 3.62594938, 0.000300000014, 5, 0.400000006, 1.5, 0.550000012, - 0.0336552002, 0.0667444691, - 0.00502113905, 0.751647413, 0.751647413, 0.752059221 ],
			[ 1.80997872, - 0.918991089, - 8.25189877, 0.0500000007, 9, 0.5, 1.25, 0.400000006, - 0.0616287626, 0.360847533, - 0.0104478216, 0.868636608, 0.868636608, 0.89829576 ],
			[ 0.614967942, - 0.378486633, - 3.17781138, 4, 4, 0.600000024, 1, 0.25, 0, 0.635200083, 0, 0.860199809, 0.849573374, 0.839930356 ],
			[ - 0.580042839, 0.162017822, - 7.80379772, 9.99999997e-07, 8, 0.350000024, 0.75, 0.100000001, - 0.285699099, 0.315985084, - 0.0061851549, 0.863570213, 0.857577205, 0.864994407 ],
			[ - 1.77505362, 0.702541351, - 2.72971034, 0.00200000009, 3, 0.450000018, 0.5, 0.550000012, - 0.158899978, 0.288061082, - 0.121664099, 0.84264195, 0.839257479, 0.868982792 ],
			[ - 2.9700644, 1.24302673, - 7.35562277, 0.699999988, 7, 0.550000012, 1.5, 0.400000006, 0, 0.637678087, 0, 0.70310849, 0.70310849, 0.781419277 ],
		] ) {

			expect( fbm( x, y, z, len2, omega, octaves ) ).toBeCloseTo( f, 5 );
			expect( turbulence( x, y, z, len2, omega, octaves ) ).toBeCloseTo( t, 5 );
			expect( windy( x, y, z, len2 ) ).toBeCloseTo( w, 5 );
			marble( x, y, z, len2, { octaves, omega, scale, variation } ).forEach( ( v, c ) => expect( v ).toBeCloseTo( [ r, g, b ][ c ], 5 ) );

		}

	} );

	// A 4 × 4 square in z = 0, its uvs the unit square.
	const SQUARE = '"point3 P" [ 0 0 0  4 0 0  4 4 0  0 4 0 ] "integer indices" [ 0 1 2  0 2 3 ] "point2 uv" [ 0 0  1 0  1 1  0 1 ]';

	it( 'bakes a marble texture onto the shape that reads it, at each texel\'s point in the texture\'s space', async () => {

		const { meshes, warnings } = await meshesOf( `
			AttributeBegin
				Translate 0 3 0
				Texture "stone" "spectrum" "marble" "float scale" 0.75 "float variation" 0.4 "integer octaves" 6
			AttributeEnd
			Material "diffuse" "texture reflectance" "stone"
			Shape "trianglemesh" ${SQUARE}
		` );
		expect( warnings.filter( ( w ) => /stone|marble/.test( w ) ) ).toEqual( [] );
		const map = meshes[ 0 ].material.map;
		// Two texels a cycle of the finest octave: 1.99⁵ × 0.75 cycles a unit, 4 units a side → 189 → 256.
		expect( [ map.image.width, map.image.height, map.colorSpace ] ).toEqual( [ 256, 256, SRGBColorSpace ] );
		// A texel's point is 4 (u, v, 0) in the world, y − 3 in the texture's space; a texel spans 4/256 along u and v.
		const out = [ 0, 0, 0 ];
		for ( const [ x, y ] of [[ 25, 50 ], [ 175, 75 ], [ 128, 225 ], [ 250, 5 ]] ) {

			marble( 4 * ( x + 0.5 ) / 256, 4 * ( y + 0.5 ) / 256 - 3, 0, ( 4 / 256 ) ** 2, { octaves: 6, omega: 0.5, scale: 0.75, variation: 0.4 }, out );
			const o = 4 * ( y * 256 + x );
			expect( Array.from( map.image.data.slice( o, o + 3 ) ) ).toEqual( out.map( ( v ) => Math.round( 255 * linearToSRGB( v ) ) ) );

		}

	} );

	it( 'bakes fbm into a roughness map and wrinkled into a bump, through a scale texture too, unclamped', async () => {

		const { meshes } = await meshesOf( `
			Texture "noise" "float" "fbm" "float roughness" 0.6
			Texture "softer" "float" "scale" "texture tex" "noise" "float scale" 0.5
			Texture "creases" "float" "wrinkled"
			Texture "deep" "float" "scale" "texture tex" "creases" "float scale" 0.1
			Material "conductor" "texture roughness" "softer"
			Shape "trianglemesh" ${SQUARE}
			Material "diffuse" "texture displacement" "deep"
			Shape "trianglemesh" ${SQUARE}
		` );
		const [ metal, bumped ] = meshes.map( ( m ) => m.material );
		// 1.99⁷ cycles a unit over 4 units: past the largest bake. pbrt's remap: the engine's roughness is r^¼, r here
		// half of fbm (0 below 0).
		const rough = metal.roughnessMap.image;
		expect( rough.width ).toBe( 1024 );
		let positive = 0;
		for ( const [ x, y ] of [[ 37, 911 ], [ 500, 500 ], [ 777, 123 ], [ 1000, 40 ], [ 64, 64 ], [ 900, 700 ]] ) {

			const r = 0.5 * fbm( 4 * ( x + 0.5 ) / 1024, 4 * ( y + 0.5 ) / 1024, 0, ( 4 / 1024 ) ** 2, 0.6, 8 );
			positive += r > 0;
			expect( Math.abs( rough.data[ 4 * ( y * 1024 + x ) + 1 ] - Math.round( 255 * Math.max( 0, r ) ** 0.25 ) ) ).toBeLessThanOrEqual( 1 );

		}

		expect( positive ).toBeGreaterThan( 1 );
		// Turbulence over the texels' points: the map spans its whole range, which the distance carries (× 0.1).
		const { bumpMap, bumpDistance } = bumped;
		expect( [ bumpMap.image.width, bumpMap.colorSpace ] ).toEqual( [ 1024, NoColorSpace ] );
		let low = 255, high = 0, highest = - Infinity, lowest = Infinity;
		for ( let i = 0; i < bumpMap.image.data.length; i += 4 ) {

			low = Math.min( low, bumpMap.image.data[ i ] );
			high = Math.max( high, bumpMap.image.data[ i ] );

		}

		for ( let y = 0; y < 1024; y += 4 ) for ( let x = 0; x < 1024; x += 4 ) {

			const v = turbulence( 4 * ( x + 0.5 ) / 1024, 4 * ( y + 0.5 ) / 1024, 0, ( 4 / 1024 ) ** 2, 0.5, 8 );
			highest = Math.max( highest, v );
			lowest = Math.min( lowest, v );

		}

		expect( [ low, high ] ).toEqual( [ 0, 255 ] );
		expect( bumpDistance / 0.1 ).toBeGreaterThan( 0.98 * ( highest - lowest ) );
		expect( bumpDistance / 0.1 ).toBeLessThan( 1.02 * ( highest - lowest ) );

	} );

	it( 'bakes only uvs that hold one point each, the rest of the map its mean, a shape\'s own cut-out too', async () => {

		const { meshes, warnings } = await meshesOf( `
			Texture "stone" "spectrum" "marble" "float scale" 2
			Material "diffuse" "texture reflectance" "stone"
			Shape "trianglemesh" "point3 P" [ 0 0 0  4 0 0  4 4 0  0 4 0 ] "integer indices" [ 0 1 2  0 2 3 ] "point2 uv" [ 0 0  2 0  2 2  0 2 ]
			Shape "trianglemesh" "point3 P" [ 0 0 0  4 0 0  4 4 0  0 4 0 ] "integer indices" [ 0 1 2  0 2 3 ] "point2 uv" [ 0 0  1 0  1 1  1 0 ]
			Shape "trianglemesh" "point3 P" [ 0 0 0  4 0 0  0 4 0 ] "integer indices" [ 0 1 2 ] "point2 uv" [ 0 0  1 0  0 1 ]
			Texture "creases" "float" "wrinkled"
			Material "diffuse" "rgb reflectance" [ 0.5 0.5 0.5 ]
			Shape "trianglemesh" ${SQUARE} "texture alpha" "creases"
		` );
		const [ tiled, folded, half, cut ] = meshes.map( ( m ) => m.material );
		expect( tiled.map ).toBeNull();
		expect( folded.map ).toBeNull();
		expect( warnings.some( ( w ) => /"stone": marble on a shape whose uvs leave the unit square is its mean/.test( w ) ) ).toBe( true );
		expect( warnings.some( ( w ) => /"stone": marble on a shape whose uvs lie over each other is its mean/.test( w ) ) ).toBe( true );
		// Half the square drawn: the far corner, past the filled rings, is the drawn half's mean, not black.
		const { data, width } = half.map.image;
		let sum = 0, n = 0;
		for ( let y = 0; y < width; y ++ ) for ( let x = 0; x + y < width - 8; x ++ ) {

			sum += data[ 4 * ( y * width + x ) ];
			n ++;

		}

		expect( Math.abs( data[ 4 * ( width * width - 1 ) ] - sum / n ) ).toBeLessThan( 12 );
		// wrinkled as the shape's alpha: the colour map's alpha varies over the surface.
		let low = 255, high = 0;
		for ( let i = 3; i < cut.map.image.data.length; i += 4 ) {

			low = Math.min( low, cut.map.image.data[ i ] );
			high = Math.max( high, cut.map.image.data[ i ] );

		}

		expect( high - low ).toBeGreaterThan( 100 );

	} );

	it( 'mixes by an fbm below 0 as pbrt does, past its first colour, through a scale texture', async () => {

		const { meshes } = await meshesOf( `
			Texture "noise" "float" "fbm"
			Texture "amount" "float" "scale" "texture tex" "noise" "float scale" 1.5
			Texture "paint" "spectrum" "mix" "rgb tex1" [ 0.5 0.5 0.5 ] "rgb tex2" [ 1 1 1 ] "texture amount" "amount"
			Material "diffuse" "texture reflectance" "paint"
			Shape "trianglemesh" ${SQUARE}
		` );
		const { data } = meshes[ 0 ].material.map.image;
		let darkest = 255, brightest = 0;
		for ( let i = 0; i < data.length; i += 4 ) {

			darkest = Math.min( darkest, data[ i ] );
			brightest = Math.max( brightest, data[ i ] );

		}

		// 0.5 + 0.5 · 1.5 · fbm: below 0.5 (sRGB 188) where the noise is negative, which a map's 0 → 1 would have lost.
		expect( darkest ).toBeLessThan( 150 );
		expect( brightest ).toBeGreaterThan( 220 );

	} );

	it( 'takes a solid texture\'s mean on a shape without uvs, past 32 shapes, and bakes an object as its first placement has it', async () => {

		const plain = await meshesOf( `
			Texture "stone" "spectrum" "marble"
			Material "diffuse" "texture reflectance" "stone"
			Shape "trianglemesh" ${TRI}
		` );
		expect( plain.meshes[ 0 ].material.map ).toBeNull();
		expect( plain.warnings.some( ( w ) => /"stone": marble on a shape without uvs is its mean/.test( w ) ) ).toBe( true );
		// The mean colour of pbrt's marble: greys of its spline, never black.
		const c = plain.meshes[ 0 ].material.color;
		expect( Math.min( c.r, c.g, c.b ) ).toBeGreaterThan( 0.5 );
		expect( Math.max( c.r, c.g, c.b ) ).toBeLessThan( 0.95 );

		const corner = `${TRI} "point2 uv" [ 0 0  1 0  0 1 ]`;
		const many = await meshesOf( `
			Texture "noise" "float" "windy"
			Material "conductor" "texture roughness" "noise"
			${Array.from( { length: 33 }, () => `Shape "trianglemesh" ${corner}` ).join( '\n' )}
		` );
		expect( many.meshes.length ).toBe( 33 );
		expect( many.meshes.filter( ( m ) => m.material.roughnessMap ).length ).toBe( 32 );
		// A unit of the texture's space a uv unit, windy's six octaves: 2 × 1.99⁵ = 63 → the smallest bake.
		expect( many.meshes[ 0 ].material.roughnessMap.image.width ).toBe( 64 );
		expect( many.warnings.some( ( w ) => /"noise": windy is its mean where it is not baked onto a shape \(past 32 shapes/.test( w ) ) ).toBe( true );

		// The first placement (moved 0.3 in x) and the shape's own transform (0.2 in y) place its points in the world; the
		// texture's (1 in z, then halved) takes them into its space: 2 ( p − ( 0, 0, 1 ) ). An object never placed takes
		// no bake.
		const placed = await meshesOf( `
			AttributeBegin
				Translate 0 0 1
				Scale 0.5 0.5 0.5
				Texture "stone" "spectrum" "marble" "integer octaves" 3
			AttributeEnd
			ObjectBegin "tile"
				Material "diffuse" "texture reflectance" "stone"
				Translate 0 0.2 0
				Shape "trianglemesh" ${SQUARE}
			ObjectEnd
			ObjectBegin "unused"
				Material "diffuse" "texture reflectance" "stone"
				Shape "trianglemesh" ${SQUARE}
			ObjectEnd
			AttributeBegin
				Translate 0.3 0 0
				ObjectInstance "tile"
			AttributeEnd
			Translate 9 0 0
			ObjectInstance "tile"
		` );
		expect( placed.warnings.some( ( w ) => /object "tile": its solid textures are baked as its first of 2 placements has them/.test( w ) ) ).toBe( true );
		expect( placed.warnings.some( ( w ) => /object "unused"/.test( w ) ) ).toBe( false );
		const tile = placed.group.getObjectsByProperty( 'isMesh', true ).find( ( m ) => m.material.map );
		const { image } = tile.material.map;
		const out = [ 0, 0, 0 ];
		for ( const [ x, y ] of [[ 10, 20 ], [ image.width - 5, image.height / 2 ]] ) {

			marble( 2 * ( 4 * ( x + 0.5 ) / image.width + 0.3 ), 2 * ( 4 * ( y + 0.5 ) / image.height + 0.2 ), - 2, ( 8 / image.width ) ** 2, { octaves: 3 }, out );
			const o = 4 * ( y * image.width + x );
			expect( Array.from( image.data.slice( o, o + 3 ) ) ).toEqual( out.map( ( v ) => Math.round( 255 * linearToSRGB( v ) ) ) );

		}

	} );

	it( 'bakes a dots texture over its uv tile, pbrt\'s inside and outside as pbrt draws them', async () => {

		const { meshes, warnings } = await meshesOf( `
			Texture "spots" "spectrum" "dots" "float uscale" 6 "float vscale" 3 "float udelta" 0.3 "rgb inside" [ 1 0 0 ] "rgb outside" [ 0 0 1 ]
			Material "diffuse" "texture reflectance" "spots"
			Shape "trianglemesh" ${TRI} "point2 uv" [ 0 0 1 0 0 1 ]
		` );
		expect( warnings.filter( ( w ) => /not supported/.test( w ) ) ).toEqual( [] );
		const map = meshes[ 0 ].material.map;
		// 32 texels a cell, the tile mapped whole: 6 × 3 cells.
		expect( [ map.image.width, map.image.height, map.repeat.x, map.repeat.y ] ).toEqual( [ 192, 96, 1, 1 ] );
		const texel = ( x, y ) => Array.from( map.image.data.slice( ( y * map.image.width + x ) * 4, ( y * map.image.width + x ) * 4 + 3 ) );
		let dots = 0;
		for ( let y = 0; y < 96; y += 7 ) for ( let x = 0; x < 192; x += 7 ) {

			const inside = insidePolkaDot( 6 * ( x + 0.5 ) / 192 + 0.3, 3 * ( y + 0.5 ) / 96 );
			// pbrt-v4 hands `inside` to the constructor's outside: its dots are `outside`'s colour.
			expect( texel( x, y ) ).toEqual( inside ? [ 0, 0, 255 ] : [ 255, 0, 0 ] );
			dots += inside;

		}

		expect( dots ).toBeGreaterThan( 20 );

	} );

	it( 'bakes a textured roughness into a roughness map, pbrt\'s remap included', async () => {

		const { meshes } = await meshesOf( `
			Texture "rough" "float" "imagemap" "string filename" "rough.png" "string encoding" "linear"
			Material "conductor" "texture roughness" "rough"
			Shape "trianglemesh" ${TRI} "point2 uv" [ 0 0 1 0 0 1 ]
			Material "coateddiffuse" "texture roughness" "rough" "bool remaproughness" false
			Shape "trianglemesh" "point3 P" [ 0 0 1  1 0 1  0 1 1 ] "integer indices" [ 0 1 2 ] "point2 uv" [ 0 0 1 0 0 1 ]
		`, {}, { 'rough.png': image( 0, 16, 255 ) } );

		const [ metal, coated ] = meshes.map( ( m ) => m.material );
		// Remapped: engine roughness = √α = roughness^¼; 16/255 → 0.5005.
		expect( metal.roughness ).toBe( 1 );
		expect( Array.from( metal.roughnessMap.image.data.filter( ( _, i ) => i % 4 === 1 ) ) ).toEqual( [ 0, 128, 255 ] );
		expect( metal.roughnessMap.colorSpace ).toBe( NoColorSpace );
		// remaproughness false: α is the value, √ of it.
		expect( coated.clearcoatRoughness ).toBe( 1 );
		expect( Array.from( coated.clearcoatRoughnessMap.image.data.filter( ( _, i ) => i % 4 === 1 ) ) ).toEqual( [ 0, 64, 255 ] );

	} );

	it( 'bakes one roughness image for every material reading the same image the same way, whatever its texture\'s name', async () => {

		const tri = ( z ) => `Shape "trianglemesh" "point3 P" [ 0 0 ${z}  1 0 ${z}  0 1 ${z} ] "integer indices" [ 0 1 2 ] "point2 uv" [ 0 0 1 0 0 1 ]`;
		const result = await meshesOf( `
			Texture "rough" "float" "imagemap" "string filename" "rough.png" "string encoding" "linear"
			Texture "same" "float" "imagemap" "string filename" "rough.png" "string encoding" "linear"
			Texture "asSRGB" "float" "imagemap" "string filename" "rough.png"
			Texture "tiled" "float" "imagemap" "string filename" "rough.png" "string encoding" "linear" "float uscale" 2
			Texture "dimmer" "float" "imagemap" "string filename" "rough.png" "string encoding" "linear" "float scale" 0.5
			Texture "inverted" "float" "imagemap" "string filename" "rough.png" "string encoding" "linear" "bool invert" true
			Material "conductor" "texture roughness" "rough"
			${tri( 0 )}
			Material "conductor" "texture roughness" "rough" "rgb reflectance" [ 0.5 0.5 0.5 ]
			${tri( 1 )}
			Material "conductor" "texture roughness" "rough" "bool remaproughness" false
			${tri( 2 )}
			Material "conductor" "texture roughness" "same"
			${tri( 3 )}
			Material "conductor" "texture uroughness" "rough" "texture vroughness" "rough"
			${tri( 4 )}
			Material "conductor" "texture uroughness" "rough" "float vroughness" 0.5
			${tri( 5 )}
			Material "conductor" "texture uroughness" "rough" "float vroughness" 0.25
			${tri( 6 )}
			Material "conductor" "texture roughness" "asSRGB"
			${tri( 7 )}
			Material "conductor" "texture roughness" "tiled"
			${tri( 8 )}
			Material "conductor" "texture roughness" "dimmer"
			${tri( 9 )}
			Material "conductor" "texture roughness" "inverted"
			${tri( 10 )}
		`, {}, { 'rough.png': image( 0, 16, 255 ) } );

		const [ a, b, raw, same, uv, half, quarter, srgb, tiled, dimmer, inverted ] = result.meshes.map( ( m ) => m.material.roughnessMap );
		expect( result.meshes[ 0 ].material ).not.toBe( result.meshes[ 1 ].material );
		// Each material its own texture over one image: packed once, and materials stay apart.
		expect( b.source ).toBe( a.source );
		expect( same.source ).toBe( a.source );
		expect( new Set( [ a, b, same ] ).size ).toBe( 3 );
		expect( new Set( [ a, raw, uv, half, quarter, srgb, tiled, dimmer, inverted ].map( ( t ) => t.source ) ).size ).toBe( 9 );
		expect( [ tiled.repeat.x, a.repeat.x ] ).toEqual( [ 2, 1 ] );
		expect( dimmer.image.data ).not.toEqual( a.image.data );
		expect( inverted.image.data ).not.toEqual( a.image.data );
		expect( quarter.image.data ).not.toEqual( half.image.data );
		expect( srgb.image.data ).not.toEqual( a.image.data );
		// The second material's roughness was read too, though its map was already baked.
		expect( Object.keys( result.parameters.unused ).filter( ( key ) => key.startsWith( 'Material' ) ) ).toEqual( [] );

	} );

	it( 'reports a float roughness image\'s encoding unread, and reads what an unreadable one names', async () => {

		const result = await meshesOf( `
			Texture "missing" "float" "imagemap" "string filename" "nowhere.png" "float uscale" 2 "string encoding" "linear"
			Texture "hdr" "float" "imagemap" "string filename" "rough.pfm" "string encoding" "linear"
			Material "conductor" "texture roughness" "missing"
			${TRI}
			Material "conductor" "texture roughness" "hdr" "rgb reflectance" [ 0.5 0.5 0.5 ]
			Shape "trianglemesh" "point3 P" [ 0 0 1  1 0 1  0 1 1 ] "integer indices" [ 0 1 2 ] "point2 uv" [ 0 0 1 0 0 1 ]
		`, {}, { 'rough.pfm': Object.assign( new DataTexture( new Float32Array( [ 0.25, 0.25, 0.25, 1 ] ), 1, 1 ), { type: FloatType } ) } );

		// A float image takes no encoding (pbrt-v4 reads it for 8-bit images only); as before the shared layers.
		expect( result.meshes[ 0 ].material.roughnessMap ).toBeTruthy();
		expect( Object.keys( result.parameters.unused ) ).toEqual( [ 'Texture imagemap: encoding' ] );

	} );

	it( 'reads pbrt-v4\'s displacement as a bump map, a height in scene units stretched over the map\'s 8 bits', async () => {

		const shape = 'Shape "trianglemesh" "point3 P" [ 0 0 0  1 0 0  0 1 0 ] "integer indices" [ 0 1 2 ] "point2 uv" [ 0 0 1 0 0 1 ]';
		const { meshes } = await meshesOf( `
			Texture "bump" "float" "imagemap" "string filename" "bump.png" "string encoding" "linear"
			Texture "halved" "float" "imagemap" "string filename" "bump.png" "string encoding" "linear" "float scale" 0.5
			Texture "pressed" "float" "scale" "texture tex" "halved" "float scale" -0.05
			Material "diffuse" "texture displacement" "bump"
			${shape}
			Material "conductor" "texture displacement" "pressed"
			${shape}
		`, {}, { 'bump.png': image( 64, 96, 128 ) } );

		const [ plain, pressed ] = meshes.map( ( m ) => m.material );
		const bytes = ( map ) => Array.from( map.image.data.filter( ( _, i ) => i % 4 === 0 ) );
		// 64 → 128 of 255 becomes 0 → 255 over 64/255 scene units: a bump takes only height differences.
		expect( bytes( plain.bumpMap ) ).toEqual( [ 0, 127, 255 ] );
		expect( plain.bumpDistance ).toBeCloseTo( 64 / 255, 6 );
		expect( plain.bumpMap.colorSpace ).toBe( NoColorSpace );
		// The image's own scale and a scale texture's factor fold into the distance, sign and all.
		expect( bytes( pressed.bumpMap ) ).toEqual( [ 0, 127, 255 ] );
		expect( pressed.bumpDistance ).toBeCloseTo( - 0.05 * 0.5 * 64 / 255, 6 );

	} );

	it( 'reads a constant alpha as the chance a ray stops, and keeps the engine\'s own material properties', async () => {

		const { meshes, warnings } = await meshesOf( `
			Material "diffusetransmission" "rgb reflectance" [ 0.25 0.25 0.25 ] "rgb transmittance" [ 0.5 0.5 0.5 ]
			Shape "trianglemesh" ${TRI} "float alpha" 0.25
		` );

		const material = meshes[ 0 ].material;
		expect( warnings.filter( ( w ) => /alpha/.test( w ) ) ).toEqual( [] );
		expect( [ material.transparent, material.opacity ] ).toEqual( [ true, 0.25 ] );
		expect( deriveAlphaMode( material ) ).toBe( 2 );
		expect( material.diffuseTransmission ).toBeCloseTo( 0.5, 6 );

	} );

	it( 'bakes a mix material\'s colours and coat by its amount texture', async () => {

		const { meshes } = await meshesOf( `
			MakeNamedMaterial "blue" "string type" "coateddiffuse" "rgb reflectance" [ 0 0 1 ]
			MakeNamedMaterial "white" "string type" "diffuse" "rgb reflectance" [ 1 1 1 ]
			Texture "dots" "float" "imagemap" "string filename" "dots.png"
			Material "mix" "string materials" [ "blue" "white" ] "texture amount" "dots"
			Shape "trianglemesh" ${TRI} "point2 uv" [ 0 0 1 0 0 1 ]
		`, {}, { 'dots.png': image( 0, 0, 0, 255 ) } );

		const material = meshes[ 0 ].material;
		expect( Array.from( material.map.image.data.slice( 0, 4 ) ) ).toEqual( [ 0, 0, 255, 255 ] );
		expect( Array.from( material.map.image.data.slice( 12, 16 ) ) ).toEqual( [ 255, 255, 255, 255 ] );
		// The coat too: the blue's where the dots are dark, none where they are white.
		expect( [ material.clearcoat, material.clearcoatMap ] ).toEqual( [ 1, material.roughnessMap ] );
		expect( [ 0, 1, 2, 3 ].map( ( k ) => material.clearcoatMap.image.data[ k * 4 ] ) ).toEqual( [ 255, 255, 255, 0 ] );

	} );

	it( 'bakes a mix material\'s clear coat, roughness and metalness by its amount texture: gold only where the mask says', async () => {

		const { meshes } = await meshesOf( `
			MakeNamedMaterial "red" "string type" "coateddiffuse" "rgb reflectance" [ 0.6 0.025 0.025 ] "float roughness" 0.25
			MakeNamedMaterial "gold" "string type" "conductor" "spectrum eta" "metal-Au-eta" "spectrum k" "metal-Au-k"
			Texture "mask" "float" "imagemap" "string filename" "mask.png"
			AttributeBegin NamedMaterial "red" Shape "trianglemesh" ${TRI} AttributeEnd
			AttributeBegin NamedMaterial "gold" Shape "trianglemesh" ${TRI} AttributeEnd
			Material "mix" "string materials" [ "red" "gold" ] "texture amount" "mask"
			Shape "trianglemesh" ${TRI} "point2 uv" [ 0 0 1 0 0 1 ]
		`, {}, { 'mask.png': image( 0, 255, 128, 255 ) } );

		const [ red, gold, mix ] = meshes.map( ( mesh ) => mesh.material );
		const surface = mix.roughnessMap;
		expect( surface ).toBeTruthy();
		expect( mix.metalnessMap ).toBe( surface );
		expect( mix.clearcoatMap ).toBe( surface );
		expect( [ mix.roughness, mix.metalness, mix.clearcoat ] ).toEqual( [ 1, 1, 1 ] );
		expect( surface.colorSpace ).toBe( NoColorSpace );

		// Each texel: clear coat (R), roughness (G), metalness (B) of red, gold, or between, as three.js reads them.
		const at = ( m, t ) => [ m.clearcoat, m.roughness, m.metalness ].map( ( v, i ) => v + ( [ gold.clearcoat, gold.roughness, gold.metalness ][ i ] - v ) * t );
		const texel = ( k ) => Array.from( surface.image.data.slice( k * 4, k * 4 + 3 ) ).map( ( v ) => v / 255 );
		// An 8-bit image texture reads through the sRGB curve, as pbrt reads it: 128 is 0.216.
		for ( const [ k, t ] of [[ 0, 0 ], [ 1, 1 ], [ 2, ( ( 128 / 255 + 0.055 ) / 1.055 ) ** 2.4 ], [ 3, 1 ]] ) {

			texel( k ).forEach( ( v, i ) => expect( v ).toBeCloseTo( at( red, t )[ i ], 2 ) );

		}

		expect( red.metalness ).toBe( 0 );
		expect( gold.metalness ).toBe( 1 );
		expect( red.clearcoat ).toBeGreaterThan( 0 );

	} );

	it( 'leaves a mix\'s surface to the mean where a material has a map of its own, and bakes none where both agree', async () => {

		const { meshes } = await meshesOf( `
			MakeNamedMaterial "a" "string type" "diffuse" "rgb reflectance" [ 1 0 0 ]
			MakeNamedMaterial "b" "string type" "diffuse" "rgb reflectance" [ 0 0 1 ]
			Texture "mask" "float" "imagemap" "string filename" "mask.png"
			Texture "rough" "float" "imagemap" "string filename" "mask.png"
			MakeNamedMaterial "c" "string type" "conductor" "texture roughness" "rough"
			Material "mix" "string materials" [ "a" "b" ] "texture amount" "mask"
			Shape "trianglemesh" ${TRI} "point2 uv" [ 0 0 1 0 0 1 ]
			Material "mix" "string materials" [ "a" "c" ] "texture amount" "mask"
			Shape "trianglemesh" ${TRI} "point2 uv" [ 0 0 1 0 0 1 ]
		`, {}, { 'mask.png': image( 0, 255, 0, 255 ) } );

		const [ same, mapped ] = meshes.map( ( mesh ) => mesh.material );
		expect( [ same.roughnessMap, same.metalnessMap ] ).toEqual( [ null, null ] );
		// Two diffuse materials: no specular lobe, as neither has one (the material's own default is a full one).
		expect( same.specularIntensity ).toBe( 0 );
		expect( [ mapped.roughnessMap, mapped.metalnessMap ] ).toEqual( [ null, null ] );
		expect( mapped.metalness ).toBeCloseTo( 0.5, 6 );

	} );

	it( 'gives a mix\'s coat the roughness of the side that has one, and no coat map where neither side has a coat', async () => {

		const { meshes } = await meshesOf( `
			MakeNamedMaterial "red" "string type" "coateddiffuse" "rgb reflectance" [ 0.6 0.025 0.025 ] "float roughness" 0.25
			MakeNamedMaterial "white" "string type" "diffuse" "rgb reflectance" [ 0.7 0.7 0.7 ]
			MakeNamedMaterial "gold" "string type" "conductor" "spectrum eta" "metal-Au-eta" "spectrum k" "metal-Au-k"
			Texture "mask" "float" "imagemap" "string filename" "mask.png"
			AttributeBegin NamedMaterial "red" Shape "trianglemesh" ${TRI} AttributeEnd
			Material "mix" "string materials" [ "red" "gold" ] "texture amount" "mask"
			Shape "trianglemesh" ${TRI} "point2 uv" [ 0 0 1 0 0 1 ]
			Material "mix" "string materials" [ "white" "gold" ] "texture amount" "mask"
			Shape "trianglemesh" ${TRI} "point2 uv" [ 0 0 1 0 0 1 ]
		`, {}, { 'mask.png': image( 0, 255, 255, 255 ) } );

		const [ red, coated, bare ] = meshes.map( ( mesh ) => mesh.material );
		// The red's coat only, however little of it the mask leaves: pbrt's coat there is the red's.
		expect( coated.clearcoatRoughness ).toBeCloseTo( red.clearcoatRoughness, 6 );
		expect( [ bare.clearcoat, bare.clearcoatMap ] ).toEqual( [ 0, null ] );
		expect( bare.metalnessMap ).toBe( bare.roughnessMap );
		// pbrt's diffuse has no specular lobe: the white's texels none, the gold's full, in the surface map's alpha.
		expect( bare.specularIntensityMap ).toBe( bare.roughnessMap );
		expect( bare.specularIntensity ).toBe( 1 );
		expect( [ 0, 1, 2, 3 ].map( ( k ) => bare.specularIntensityMap.image.data[ k * 4 + 3 ] ) ).toEqual( [ 0, 255, 255, 255 ] );

	} );

	it( 'mixes an inner mix by its own values, not the 1s under its surface map', async () => {

		const { meshes } = await meshesOf( `
			MakeNamedMaterial "red" "string type" "coateddiffuse" "rgb reflectance" [ 0.6 0.025 0.025 ]
			MakeNamedMaterial "gold" "string type" "conductor" "spectrum eta" "metal-Au-eta" "spectrum k" "metal-Au-k"
			MakeNamedMaterial "white" "string type" "diffuse" "rgb reflectance" [ 1 1 1 ]
			Texture "mask" "float" "imagemap" "string filename" "mask.png"
			MakeNamedMaterial "inner" "string type" "mix" "string materials" [ "red" "gold" ] "texture amount" "mask"
			AttributeBegin NamedMaterial "inner" Shape "trianglemesh" ${TRI} "point2 uv" [ 0 0 1 0 0 1 ] AttributeEnd
			Material "mix" "string materials" [ "inner" "white" ] "float amount" 0.5
			Shape "trianglemesh" ${TRI} "point2 uv" [ 0 0 1 0 0 1 ]
		`, {}, { 'mask.png': image( 0, 0, 0, 255 ) } );

		const [ inner, outer ] = meshes.map( ( mesh ) => mesh.material );
		expect( inner.metalness ).toBe( 1 );
		expect( inner.userData.pbrtSurface.metalness ).toBeCloseTo( 0.25, 6 );
		expect( outer.metalness ).toBeCloseTo( 0.125, 6 );
		expect( outer.clearcoat ).toBeCloseTo( 0.375, 6 );

	} );

	it( 'leaves a mix\'s coat to its mean where the coat map would be read through another transform than it was baked in', async () => {

		const { meshes } = await meshesOf( `
			MakeNamedMaterial "red" "string type" "coateddiffuse" "texture reflectance" "paint"
			MakeNamedMaterial "gold" "string type" "conductor" "spectrum eta" "metal-Au-eta" "spectrum k" "metal-Au-k"
			Texture "paint" "spectrum" "imagemap" "string filename" "paint.png"
			Texture "mask" "float" "imagemap" "string filename" "mask.png" "float uscale" 4
			Material "mix" "string materials" [ "red" "gold" ] "texture amount" "mask"
			Shape "trianglemesh" ${TRI} "point2 uv" [ 0 0 1 0 0 1 ]
		`, {}, { 'mask.png': image( 0, 255, 0, 255 ), 'paint.png': image( ...Array.from( { length: 64 }, ( _, i ) => i * 4 ) ) } );

		const mix = meshes[ 0 ].material;
		expect( mix.metalnessMap ).toBeTruthy();
		expect( mix.map.repeat.x ).not.toBe( mix.metalnessMap.repeat.x );
		expect( mix.clearcoatMap ).toBeNull();
		expect( mix.clearcoat ).toBeCloseTo( 0.5, 6 );

	} );

} );

describe( 'PBRT scene builder: an infinite light\'s image', () => {

	const sky = ( width, height, at, channels = 4 ) => {

		const data = new Float32Array( width * height * channels ).fill( 0.5 );
		for ( const [ x, y, value ] of at ) for ( let c = 0; c < 3; c ++ ) data[ ( y * width + x ) * channels + c ] = value;
		return new DataTexture( data, width, height, channels === 4 ? RGBAFormat : undefined, FloatType );

	};

	const environment = async ( texture, params = '' ) => {

		const builder = new PBRTSceneBuilder( { resolvePLY: async () => null, resolveEnvironment: async () => texture } );
		const ir = await new PBRTParser().parse( enc.encode( `WorldBegin\nLightSource "infinite" "string filename" "sky.exr" ${params}` ) );
		const result = await builder._buildEnvironment( ir.lights );
		return { texture: result?.texture, warnings: builder.warnings };

	};

	const mean = ( t ) => {

		let sum = 0;
		for ( let i = 0; i < t.image.data.length; i += 4 ) sum += t.image.data[ i ];
		return sum / ( t.image.data.length / 4 );

	};

	it( 'resamples a square image from pbrt\'s equal-area layout into a float lat-long, `scale` applied', async () => {

		const { texture } = await environment( sky( 32, 32, [] ), '"float scale" 3' );
		expect( texture.image.width ).toBe( 32 );
		expect( texture.image.height ).toBe( 16 );
		expect( [ texture.type, texture.mapping ] ).toEqual( [ FloatType, EquirectangularReflectionMapping ] );
		// A constant sky stays constant, times the scale.
		expect( mean( texture ) ).toBeCloseTo( 1.5, 4 );

	} );

	it( 'turns pbrt\'s light frame by the light\'s transform: the square\'s centre (+z) on the horizon, up under Rotate -90 1 0 0', async () => {

		const rowMean = ( t, j ) => {

			const width = t.image.width;
			let sum = 0;
			for ( let i = 0; i < width; i ++ ) sum += t.image.data[ ( j * width + i ) * 4 ];
			return sum / width;

		};

		const bright = sky( 33, 33, [[ 16, 16, 100 ]] );
		const flat = ( await environment( bright ) ).texture;
		const rows = flat.image.height;
		expect( rowMean( flat, rows >> 1 ) ).toBeGreaterThan( 0.6 );
		// +z sits at three's equirect u of 0.75 (atan2( z, x ) / 2π + ½): a mirrored sky puts it at 0.25.
		const equator = rows >> 1, w = flat.image.width;
		let peak = 0;
		for ( let i = 1; i < w; i ++ ) if ( flat.image.data[ ( equator * w + i ) * 4 ] > flat.image.data[ ( equator * w + peak ) * 4 ] ) peak = i;
		expect( ( peak + 0.5 ) / w ).toBeCloseTo( 0.75, 1 );
		expect( rowMean( flat, 0 ) ).toBeCloseTo( 0.5, 3 );
		expect( rowMean( flat, rows - 1 ) ).toBeCloseTo( 0.5, 3 );

		const builder = new PBRTSceneBuilder( { resolvePLY: async () => null, resolveEnvironment: async () => bright } );
		const ir = await new PBRTParser().parse( enc.encode( 'WorldBegin\nAttributeBegin\nRotate -90 1 0 0\nLightSource "infinite" "string filename" "sky.exr"\nAttributeEnd' ) );
		const up = ( await builder._buildEnvironment( ir.lights ) ).texture;
		// Up is the lat-long's last row here (the first is down): an upside-down sky fails.
		expect( rowMean( up, rows - 1 ) ).toBeGreaterThan( 1.6 );
		expect( rowMean( up, 0 ) ).toBeCloseTo( 0.5, 3 );
		expect( rowMean( up, rows >> 1 ) ).toBeCloseTo( 0.5, 3 );

	} );

	it( 'reads a non-square image as a lat-long, saying pbrt would not, and leaves an image of two channels as it is', async () => {

		const wide = sky( 64, 32, [] );
		const { texture, warnings } = await environment( wide );
		expect( texture ).toBe( wide );
		expect( wide.mapping ).toBe( EquirectangularReflectionMapping );
		expect( warnings.some( ( w ) => /not square/.test( w ) ) ).toBe( true );

		const grey = sky( 16, 16, [], 2 );
		expect( ( await environment( grey ) ).texture ).toBe( grey );

	} );

	// pbrt adds every infinite light; the engine has one environment.
	it( 'sums every infinite light, and counts portal lights of one image once', async () => {

		const scene = async ( text ) => {

			const builder = new PBRTSceneBuilder( { resolvePLY: async () => null, resolveEnvironment: async () => sky( 32, 32, [] ) } );
			const ir = await new PBRTParser().parse( enc.encode( `WorldBegin\n${text}` ) );
			return { texture: ( await builder._buildEnvironment( ir.lights ) )?.texture, warnings: builder.warnings };

		};

		const image = 'LightSource "infinite" "string filename" "sky.exr" "float scale" 2';
		const glow = 'LightSource "infinite" "rgb L" [ 0.25 0.25 0.25 ]';
		const both = ( await scene( `${image}\n${glow}` ) ).texture;
		expect( [ both.image.width, both.image.height ] ).toEqual( [ 32, 16 ] );
		expect( mean( both ) ).toBeCloseTo( 1.25, 4 );
		expect( mean( ( await scene( `${glow}\n${glow}` ) ).texture ) ).toBeCloseTo( 0.5, 4 );

		const portal = ( y ) => `${image} "point3 portal" [ 0 ${y} 0  1 ${y} 0  1 ${y} 1  0 ${y} 1 ]`;
		expect( mean( ( await scene( `${portal( 0 )}\n${portal( 2 )}` ) ).texture ) ).toBeCloseTo( 1, 4 );
		expect( mean( ( await scene( `${portal( 0 )}\n${glow}` ) ).texture ) ).toBeCloseTo( 1.25, 4 );
		expect( ( await scene( '' ) ).texture ).toBeUndefined();

	} );

	// Each light's own image by name, in a scene of several.
	const skies = async ( text, images ) => {

		const builder = new PBRTSceneBuilder( { resolvePLY: async () => null, resolveEnvironment: async ( name ) => images[ name ] } );
		const ir = await new PBRTParser().parse( enc.encode( `WorldBegin\n${text}` ) );
		return { texture: ( await builder._buildEnvironment( ir.lights ) )?.texture, warnings: builder.warnings };

	};

	const glow = 'LightSource "infinite" "rgb L" [ 0.25 0.25 0.25 ]';
	const brightest = ( t ) => {

		let at = 0;
		for ( let i = 0; i < t.image.data.length; i += 4 ) if ( t.image.data[ i ] > t.image.data[ at ] ) at = i;
		return [ ( at / 4 ) % t.image.width, Math.floor( at / 4 / t.image.width ) ];

	};

	it( 'keeps every image where it is in the sum, rows flipped on upload or not', async () => {

		const plain = sky( 64, 32, [[ 40, 6, 9 ]] );
		const flipped = sky( 64, 32, [[ 40, 32 - 1 - 6, 9 ]] );
		flipped.flipY = true;
		const image = 'LightSource "infinite" "string filename" "sky.exr"';
		for ( const texture of [ plain, flipped ] ) {

			const { texture: sum } = await skies( `${image}\n${glow}`, { 'sky.exr': texture } );
			expect( brightest( sum ) ).toEqual( [ 40, 6 ] );
			expect( sum.image.data[ ( 6 * 64 + 40 ) * 4 ] ).toBeCloseTo( 9.25, 4 );
			expect( sum.image.data[ ( 20 * 64 + 10 ) * 4 ] ).toBeCloseTo( 0.75, 4 );

		}

	} );

	it( 'applies a lat-long image\'s `scale`, alone or summed, and reads an 8-bit one as sRGB', async () => {

		const image = 'LightSource "infinite" "string filename" "sky.png" "float scale" 4';
		const wide = sky( 64, 32, [] );
		const alone = ( await skies( image, { 'sky.png': wide } ) ).texture;
		expect( alone ).not.toBe( wide );
		expect( mean( alone ) ).toBeCloseTo( 2, 4 );
		expect( mean( ( await skies( `${image}\n${glow}`, { 'sky.png': wide } ) ).texture ) ).toBeCloseTo( 2.25, 4 );

		const bytes = new DataTexture( new Uint8Array( 64 * 32 * 4 ).fill( 188 ), 64, 32 );
		expect( mean( ( await skies( `${image}\n${glow}`, { 'sky.png': bytes } ) ).texture ) ).toBeCloseTo( 4 * 0.5029 + 0.25, 3 );

	} );

	it( 'leaves out an image it cannot read, naming it, and keeps the first when none can be read', async () => {

		const drawable = new DataTexture( null, 64, 32 );
		drawable.image = { width: 64, height: 32 };
		const image = 'LightSource "infinite" "string filename" "sky.png"';
		const { texture, warnings } = await skies( `${image}\n${glow}`, { 'sky.png': drawable } );
		expect( mean( texture ) ).toBeCloseTo( 0.25, 4 );
		expect( warnings.some( ( w ) => /"sky\.png".*left out/.test( w ) ) ).toBe( true );

		const other = new DataTexture( null, 64, 32 );
		other.image = { width: 64, height: 32 };
		const none = await skies( `${image}\nLightSource "infinite" "string filename" "b.png"`, { 'sky.png': drawable, 'b.png': other } );
		expect( none.texture ).toBe( drawable );

	} );

	it( 'keeps portal lights that differ in image, radiance, scale or transform', async () => {

		const portal = '"point3 portal" [ 0 0 0  1 0 0  1 0 1  0 0 1 ]';
		const images = { 'a.exr': sky( 32, 16, [] ), 'b.exr': sky( 32, 16, [[ 0, 0, 0.5 ]] ) };
		images[ 'b.exr' ].image.data.fill( 1 );
		const sum = async ( a, b ) => mean( ( await skies( `LightSource "infinite" ${a} ${portal}\nLightSource "infinite" ${b} ${portal}`, images ) ).texture );

		expect( await sum( '"string filename" "a.exr"', '"string filename" "b.exr"' ) ).toBeCloseTo( 1.5, 4 );
		expect( await sum( '"rgb L" [ 1 0 0 ]', '"rgb L" [ 0 0 1 ]' ) ).toBeCloseTo( 1, 4 );
		expect( await sum( '"string filename" "a.exr"', '"string filename" "a.exr" "float scale" 2' ) ).toBeCloseTo( 1.5, 4 );
		const light = `LightSource "infinite" "string filename" "a.exr" ${portal}`;
		expect( mean( ( await skies( `${light}\nAttributeBegin Rotate 90 0 1 0 ${light} AttributeEnd`, images ) ).texture ) ).toBeCloseTo( 1, 4 );
		expect( await sum( '"string filename" "a.exr"', '"string filename" "a.exr"' ) ).toBeCloseTo( 0.5, 4 );

	} );

	it( 'reads a square sky the HDR loader filled top-down (flipY) the same way up as an EXR', async () => {

		const exr = sky( 33, 33, [[ 20, 8, 100 ]] );
		const hdr = sky( 33, 33, [[ 20, 33 - 1 - 8, 100 ]] );
		hdr.flipY = true;
		const a = ( await environment( exr ) ).texture, b = ( await environment( hdr ) ).texture;
		expect( brightest( b ) ).toEqual( brightest( a ) );
		expect( Array.from( b.image.data ) ).toEqual( Array.from( a.image.data ) );

	} );

} );

describe( 'PBRT scene builder: float maps', () => {

	it( 'bakes a float map once for materials built at the same time', async () => {

		const builder = new PBRTSceneBuilder( { resolvePLY: async () => null } );
		const layer = { width: 4, height: 4 };
		builder._paramTerm = async () => ( { layer } );
		let bakes = 0, finish;
		builder._bakeFloatMap = () => {

			bakes ++;
			return new Promise( ( resolve ) => {

				finish = () => resolve( new DataTexture( new Uint8Array( 64 ), 4, 4 ) );

			} );

		};

		const a = builder._floatMap( {}, [ 'roughness' ], 'roughness', 'roughness' );
		const b = builder._floatMap( {}, [ 'roughness' ], 'roughness', 'roughness' );
		await new Promise( ( resolve ) => setTimeout( resolve, 0 ) );
		finish();
		const [ first, second ] = await Promise.all( [ a, b ] );

		expect( bakes ).toBe( 1 );
		expect( second ).not.toBe( first );
		expect( second.source ).toBe( first.source );

	} );

} );
