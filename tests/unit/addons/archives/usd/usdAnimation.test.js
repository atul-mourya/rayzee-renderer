import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { AnimationMixer, Euler, Group, Matrix4, Vector3 } from 'three';
import { USDFiles, loadUSDScene } from '@/core/addons/archives/usd/index.js';
import { placeBy, splitSkew } from '@/core/addons/archives/pbrt/PBRTSceneBuilder.js';
import { decodeSceneGraph, encodeSceneGraph } from '@/core/addons/archives/SceneGraphCodec.js';

const fixture = name => new Uint8Array( readFileSync( new URL( `./fixtures/${name}`, import.meta.url ) ) );

async function load( layers, options = {} ) {

	const entryPath = Object.keys( layers )[ 0 ];
	const files = new USDFiles( Object.keys( layers ), async path => ( typeof layers[ path ] === 'string' ? new TextEncoder().encode( layers[ path ] ) : layers[ path ] ?? null ) );
	return loadUSDScene( { files, entryPath, resolveImage: async () => null, resolveEnvironment: async () => null, ...options } );

}

/** `time` in seconds of the clip, posed as the engine's player poses it. */
function pose( { group, animations }, time ) {

	const mixer = new AnimationMixer( group );
	mixer.clipAction( animations[ 0 ] ).play();
	mixer.setTime( Math.min( time, animations[ 0 ].duration - 1e-9 ) );
	group.updateMatrixWorld( true );

}

const shown = object => ! object || ( object.visible && shown( object.parent ) );

function corners( group ) {

	const out = [], m = new Matrix4();
	group.traverse( mesh => {

		if ( ! mesh.isMesh || ! shown( mesh ) ) return;
		const position = mesh.geometry.getAttribute( 'position' ), index = mesh.geometry.index;
		for ( let i = 0; i < ( mesh.isInstancedMesh ? mesh.count : 1 ); i ++ ) {

			if ( mesh.isInstancedMesh ) mesh.getMatrixAt( i, m );
			else m.identity();
			m.premultiply( mesh.matrixWorld );
			for ( let k = 0; k < index.count; k ++ ) out.push( new Vector3().fromBufferAttribute( position, index.getX( k ) ).applyMatrix4( m ) );

		}

	} );
	return out;

}

/** The largest distance from one of `truth` to the nearest of `ours`, each taken once. */
function furthest( ours, truth ) {

	const left = ours.slice();
	let worst = 0;
	for ( const p of truth ) {

		const v = new Vector3( ...p );
		let best = - 1, near = Infinity;
		left.forEach( ( o, i ) => o.distanceTo( v ) < near && ( [ best, near ] = [ i, o.distanceTo( v ) ] ) );
		left.splice( best, 1 );
		worst = Math.max( worst, near );

	}

	return worst;

}

function stored( built ) {

	const { manifest, sections, byteLength } = encodeSceneGraph( built.group, { animations: built.animations } );
	const bytes = new Uint8Array( byteLength );
	for ( const { offset, array } of sections ) bytes.set( new Uint8Array( array.buffer, array.byteOffset, array.byteLength ), offset );
	return [ JSON.parse( JSON.stringify( manifest ) ), new Blob( [ bytes ] ) ];

}

describe( 'USD animation', () => {

	const layers = ( ext = 'usda' ) => Object.fromEntries( [ 'anim', 'anim-under', 'anim-deep', 'anim-part' ].map( n => [ `${n}.usda`, fixture( `${n}.${ext}` ) ] ) );
	const truth = JSON.parse( readFileSync( new URL( './fixtures/anim-openusd.json', import.meta.url ), 'utf8' ) );

	// `.usdc`: the same layers written by OpenUSD in its binary form, their samples read lazily.
	it.each( [ 'usda', 'usdc' ] )( 'poses every mesh, camera and light as OpenUSD does, through layers, references, copies and resets: %s', async ext => {

		const built = await load( layers( ext ) );
		expect( built.warnings ).toEqual( [] );
		expect( built.animations.map( a => [ a.name, a.duration ] ) ).toEqual( [[ 'Animation', 1 ]] );
		const camera = built.cameras[ 0 ], light = built.lights[ 0 ];
		const zoom = () => 1 / Math.tan( camera.fov * Math.PI / 360 );
		pose( built, 0.5 );
		const [ zoomHalf, lightHalf ] = [ zoom(), light.intensity ];
		for ( const [ code, frame ] of Object.entries( truth ) ) {

			pose( built, ( Number( code ) - 1 ) / 24 );
			const ours = corners( built.group );
			expect( ours.length, code ).toBe( frame.corners.length );
			expect( furthest( ours, frame.corners ), code ).toBeLessThan( 1e-5 );
			const { cam } = frame.cameras, { lamp } = frame.lights;
			expect( camera.getWorldPosition( new Vector3() ).distanceTo( new Vector3( ...cam ) ) ).toBeLessThan( 1e-5 );
			expect( new Vector3( 0, 0, - 1 ).transformDirection( camera.matrixWorld ).distanceTo( new Vector3( ...cam.slice( 3 ) ) ) ).toBeLessThan( 1e-5 );
			expect( zoom() / zoomHalf ).toBeCloseTo( cam[ 6 ] / truth[ '13.0' ].cameras.cam[ 6 ], 3 );
			expect( light.getWorldPosition( new Vector3() ).distanceTo( new Vector3( ...lamp ) ) ).toBeLessThan( 1e-5 );
			expect( light.intensity / lightHalf ).toBeCloseTo( lamp[ 3 ] / truth[ '13.0' ].lights.lamp[ 3 ], 4 );
			expect( light.color.toArray().map( ( c, i ) => Math.abs( c - lamp[ 4 + i ] ) < 1e-4 ) ).toEqual( [ true, true, true ] );

		}

	} );

	it( 'is stored and read back with its clip', async () => {

		const built = await load( layers() );
		const { root, animations } = await decodeSceneGraph( ...stored( built ), { loadTexture: async () => null } );
		pose( { group: root, animations }, 0.5 );
		expect( furthest( corners( root ), truth[ '13.0' ].corners ) ).toBeLessThan( 1e-3 );

	} );

	it( 'holds any transform in nodes: turned, mirrored, skewed, flattened, scaled to nothing', () => {

		const turn = ( ...a ) => new Matrix4().makeRotationFromEuler( new Euler( ...a ) );
		const linear = [];
		for ( const scale of [[ 1, 1, 1 ], [ 2, 0.5, 3 ], [ - 1, 1, 2 ], [ 0, 1, 2 ], [ 1, 0, 2 ], [ 1, 2, 0 ], [ 0, 0, 2 ], [ 0, 2, 0 ], [ 2, 0, 0 ], [ 0, 0, 0 ], [ 1e-7, 1, 1 ]] ) {

			const s = new Matrix4().makeScale( ...scale );
			linear.push( turn( 0.3, 1.1, - 0.7 ).multiply( s ), s, turn( 0.3, 1.1, - 0.7 ).multiply( s ).multiply( turn( 0.9, - 0.4, 0.2 ) ), new Matrix4().makeShear( 0.4, 0, 0, 0.2, 0, 0 ).multiply( s ) );

		}

		for ( const m of linear ) {

			m.setPosition( 3, - 2, 1 );
			const back = ( splitSkew( m ) ?? [ m ] ).reduce( ( out, part ) => {

				const node = placeBy( new Group(), part );
				node.updateMatrix();
				expect( node.quaternion.length() ).toBeCloseTo( 1, 9 );
				return out.multiply( node.matrix );

			}, new Matrix4() );
			back.elements.forEach( ( v, i ) => expect( v ).toBeCloseTo( m.elements[ i ], 8 ) );

		}

		expect( splitSkew( linear[ 0 ] ) ).toBeNull();

	} );

	const usda = ( body, meta = 'startTimeCode = 0\nendTimeCode = 24' ) => ( { 'a.usda': `#usda 1.0\n(\nupAxis = "Y"\n${meta}\n)\n${body}` } );
	const tri = ( name = 'tri', inside = '' ) => `def Mesh "${name}" {\npoint3f[] points = [(0, 0, 0), (1, 0, 0), (0, 1, 0)]\nint[] faceVertexCounts = [3]\nint[] faceVertexIndices = [0, 1, 2]\n${inside}\n}\n`;
	const op = ( type, value ) => `${type} ${value}\nuniform token[] xformOpOrder = ["${/xformOp:\w+/.exec( value )[ 0 ]}"]`;
	const slide = op( 'double3', 'xformOp:translate.timeSamples = { 0: (0, 0, 0), 24: (6, 0, 0) }' );
	const near = ( group, points ) => {

		group.updateMatrixWorld( true );
		expect( furthest( corners( group ), points ) ).toBeLessThan( 1e-5 );

	};

	it( 'moves everything below a prim with one track, copies as one object', async () => {

		const built = await load( usda( `class Xform "leaf" { ${tri( 'a' )} ${tri( 'b', op( 'double3', 'xformOp:translate = (0, 0, 1)' ) )} }
def Xform "tray" { ${slide}
	${tri( 'x' )} def Xform "inner" { ${op( 'double3', 'xformOp:translate = (0, 5, 0)' )} ${tri( 'y' )} }
	def "c1" ( instanceable = true
inherits = </leaf> ) { ${op( 'double3', 'xformOp:translate = (0, 10, 0)' )} }
	def "c2" ( instanceable = true
inherits = </leaf> ) { ${op( 'double3', 'xformOp:translate = (0, 20, 0)' )} }
	def PointInstancer "many" { rel prototypes = </tray/many/p>
int[] protoIndices = [0, 0, 0]
point3f[] positions = [(0, 30, 0), (0, 31, 0), (0, 32, 0)]
${tri( 'p' )} }
}` ) );
		expect( built.animations[ 0 ].tracks.map( t => t.name.split( '.' )[ 1 ] ) ).toEqual( [ 'position' ] );
		const copies = [];
		built.group.traverse( o => o.isInstancedMesh && copies.push( o.count ) );
		expect( copies.sort() ).toEqual( [ 2, 2, 3 ] );
		pose( built, 0.5 );
		expect( corners( built.group ).length ).toBe( 3 * ( 2 + 4 + 3 ) );
		near( built.group, [[ 3, 0, 0 ], [ 3, 5, 0 ], [ 4, 10, 0 ], [ 3, 10, 1 ], [ 3, 21, 1 ], [ 3, 30, 0 ], [ 4, 32, 0 ]] );

	} );

	it( 'shows nothing of what is scaled to nothing, still or until it grows', async () => {

		const still = await load( usda( tri( 'gone', op( 'float3', 'xformOp:scale = (0, 0, 0)' ) ) + tri( 'flat', op( 'float3', 'xformOp:scale = (2, 0, 1)' ) ) ) );
		near( still.group, [[ 0, 0, 0 ], [ 0, 0, 0 ], [ 0, 0, 0 ], [ 0, 0, 0 ], [ 2, 0, 0 ], [ 0, 0, 0 ]] );
		const grows = await load( usda( `def Xform "a" { ${op( 'float3', 'xformOp:rotateXYZ = (0, 0, 90)' )} ${tri( 'pop', op( 'float3', 'xformOp:scale.timeSamples = { 0: (0, 0, 0), 12: (0, 0, 0), 24: (2, 2, 2) }' ) )} }` ) );
		for ( const [ t, size ] of [[ 0, 0 ], [ 0.4, 0 ], [ 0.75, 1 ], [ 1, 2 ]] ) {

			pose( grows, t );
			near( grows.group, [[ 0, 0, 0 ], [ 0, size, 0 ], [ - size, 0, 0 ]] );

		}

	} );

	it( 'keeps a skewed object skewed, still or moving', async () => {

		const lean = '( (1, 0, 0, 0), (0.5, 1, 0, 0), (0, 0, 1, 0), (0, 0, 0, 1) )', leant = '( (1, 0, 0, 0), (0.5, 1, 0, 0), (0, 0, 1, 0), (6, 0, 0, 1) )';
		near( ( await load( usda( tri( 'a', op( 'matrix4d', `xformOp:transform = ${lean}` ) ) ) ) ).group, [[ 0, 0, 0 ], [ 1, 0, 0 ], [ 0.5, 1, 0 ]] );
		for ( const body of [ tri( 'a', op( 'matrix4d', `xformOp:transform.timeSamples = { 0: ${lean}, 24: ${leant} }` ) ), `def Xform "p" { ${slide} ${tri( 'a', op( 'matrix4d', `xformOp:transform = ${lean}` ) )} }`, `def Xform "p" { ${op( 'matrix4d', `xformOp:transform = ${lean}` )} ${tri( 'a', slide )} }` ] ) {

			const built = await load( usda( body ) );
			pose( built, 0.5 );
			near( built.group, [[ 3, 0, 0 ], [ 4, 0, 0 ], [ 3.5, 1, 0 ]] );

		}

	} );

	it( 'turns the way the file does over half turns and more, and holds a blocked sample', async () => {

		const turns = [[ 'Z', 540, 0 ], [ 'Y', - 360, 0 ]];
		for ( const axis of 'XYZ' ) for ( const from of [ 0, 17, 50, 111, 200, 305 ] ) turns.push( [ axis, 180, from ], [ axis, - 180, from ] );
		for ( const [ axis, angle, from ] of turns ) {

			const built = await load( usda( tri( 'a', op( 'float', `xformOp:rotate${axis}.timeSamples = { 0: ${from}, 24: ${from + angle} }` ) ) ) );
			for ( const t of [ 0.1, 0.25, 0.6, 0.9 ] ) {

				pose( built, t );
				const turn = new Matrix4()[ `makeRotation${axis}` ]( ( from + angle * t ) * Math.PI / 180 );
				const worst = furthest( corners( built.group ), [[ 0, 0, 0 ], [ 1, 0, 0 ], [ 0, 1, 0 ]].map( v => new Vector3( ...v ).applyMatrix4( turn ).toArray() ) );
				expect( worst, `${axis} ${angle} ${from} ${t}` ).toBeLessThan( 1e-3 );

			}

		}

		const blocked = await load( usda( tri( 'a', op( 'double3', 'xformOp:translate.timeSamples = { 0: (0, 0, 0), 12: (3, 0, 0), 18: None, 24: (6, 0, 0) }' ) ) ) );
		pose( blocked, 0.6 );
		near( blocked.group, [[ 3, 0, 0 ], [ 4, 0, 0 ], [ 3, 1, 0 ]] );
		// Blocked, an op has no value: no move at all.
		pose( blocked, 0.9 );
		near( blocked.group, [[ 0, 0, 0 ], [ 1, 0, 0 ], [ 0, 1, 0 ]] );
		const late = await load( usda( tri( 'a', op( 'quatf', 'xformOp:orient.timeSamples = { 0: None, 12: (0, 0, 0, 1), 24: (0, 0, 0, 1) }' ) + '\ntoken visibility.timeSamples = { 0: "invisible", 6: None }' ) ) );
		pose( late, 0.1 );
		expect( corners( late.group ) ).toEqual( [] );
		pose( late, 0.4 );
		near( late.group, [[ 0, 0, 0 ], [ 1, 0, 0 ], [ 0, 1, 0 ]] );
		pose( late, 0.9 );
		near( late.group, [[ 0, 0, 0 ], [ - 1, 0, 0 ], [ 0, - 1, 0 ]] );

		const half = await load( usda( tri( 'a', op( 'quatf', 'xformOp:orient.timeSamples = { 0: (1, 0, 0, 0), 6: (0, 0, 0, 1), 12: None }' ) ) ) );
		pose( half, 0.4 );
		near( half.group, [[ 0, 0, 0 ], [ - 1, 0, 0 ], [ 0, - 1, 0 ]] );
		// A camera's focal length falls back on UsdGeom's 50.
		const zoom = await load( usda( tri() + 'def Camera "c" { float horizontalAperture = 20\nfloat verticalAperture = 20\nfloat focalLength.timeSamples = { 0: 20, 12: None, 24: 20 } }' ) );
		pose( zoom, 0.75 );
		expect( zoom.cameras[ 0 ].fov ).toBeCloseTo( 2 * Math.atan( 10 / 50 ) * 180 / Math.PI, 3 );

		// A fan at 600 rpm: ten turns a second.
		const fan = await load( usda( tri( 'a', op( 'float', 'xformOp:rotateZ.timeSamples = { 0: 0, 240: 36000 }' ) ), 'startTimeCode = 0\nendTimeCode = 240' ) );
		pose( fan, 0.025 );
		expect( furthest( corners( fan.group ), [[ 0, 0, 0 ], [ 0, 1, 0 ], [ - 1, 0, 0 ]] ) ).toBeLessThan( 0.02 );

	} );

	it( 'hides what left its parents\' transform with them, and keeps moving shapes out of a merge', async () => {

		const reset = `double3 xformOp:translate = (0, 7, 0)\nuniform token[] xformOpOrder = ["!resetXformStack!", "xformOp:translate"]`;
		const built = await load( usda( `def Xform "p" { token visibility.timeSamples = { 0: "inherited", 12: "invisible" }\n${slide} ${tri( 'a', reset )} }` ) );
		pose( built, 0.25 );
		near( built.group, [[ 0, 7, 0 ], [ 1, 7, 0 ], [ 0, 8, 0 ]] );
		pose( built, 0.75 );
		expect( corners( built.group ) ).toEqual( [] );

		const merged = await load( usda( tri( 'x' ) + tri( 'y' ) + tri( 'z', slide ) ), { mergeShapesAbove: 1 } );
		pose( merged, 0.5 );
		expect( merged.group.children.length ).toBe( 2 );
		near( merged.group, [[ 0, 0, 0 ], [ 0, 0, 0 ], [ 3, 0, 0 ], [ 4, 0, 0 ], [ 3, 1, 0 ]] );

	} );

	it( 'takes the clip from the stage\'s start to its end, or from its first sample to its last', async () => {

		const body = tri( 'a', op( 'double3', 'xformOp:translate.timeSamples = { 10: (0, 0, 0), 20: (10, 0, 0) }' ) );
		const clip = async ( meta, options ) => {

			const built = await load( usda( body, meta ), options );
			if ( built.animations.length ) pose( built, 0 );
			built.group.updateMatrixWorld( true );
			return [ built.animations[ 0 ]?.duration, corners( built.group )[ 0 ].x ];

		};

		expect( await clip( '' ) ).toEqual( [ 10 / 24, 0 ] );
		expect( await clip( 'startTimeCode = 0\nendTimeCode = 48' ) ).toEqual( [ 2, 0 ] );
		expect( await clip( 'startTimeCode = 15\nendTimeCode = 18\ntimeCodesPerSecond = 30' ) ).toEqual( [ 3 / 30, 5 ] );
		expect( await clip( 'startTimeCode = 15\nendTimeCode = 15' ) ).toEqual( [ undefined, 5 ] );
		expect( await clip( 'startTimeCode = 30\nendTimeCode = 40' ) ).toEqual( [ undefined, 10 ] );
		expect( await clip( 'startTimeCode = 12\nendTimeCode = 20', { animation: false } ) ).toEqual( [ undefined, 2 ] );

	} );

	it( 'shows a child from when its parent shows, though it was to show before', async () => {

		const built = await load( usda( `def Xform "p" { token visibility.timeSamples = { 0: "invisible", 12: "inherited" }\n${tri( 'a', 'token visibility.timeSamples = { 0: "invisible", 6: "inherited" }' )} }` ) );
		for ( const [ t, count ] of [[ 0.1, 0 ], [ 0.4, 0 ], [ 0.6, 3 ], [ 0.9, 3 ]] ) {

			pose( built, t );
			expect( corners( built.group ), `${t}` ).toHaveLength( count );

		}

	} );

	it( 'gives a stage without a range a clip that ends, whatever stands still in it', async () => {

		const built = await load( usda( `def Xform "p" { ${slide} ${tri( 'a', 'double3 xformOp:translate = (0, 7, 0)\nuniform token[] xformOpOrder = ["!resetXformStack!", "xformOp:translate"]' )} ${tri( 'b' )} }`, '' ) );
		expect( built.animations[ 0 ].duration ).toBe( 1 );
		pose( built, 0.5 );
		near( built.group, [[ 0, 7, 0 ], [ 1, 7, 0 ], [ 0, 8, 0 ], [ 3, 0, 0 ], [ 4, 0, 0 ], [ 3, 1, 0 ]] );

	} );

	it( 'takes a number between samples at the stage\'s start', async () => {

		const camera = body => load( usda( tri() + `def Camera "c" { float horizontalAperture = 20\nfloat verticalAperture = 20\n${body} }`, 'startTimeCode = 5\nendTimeCode = 5' ) );
		const fov = focal => 2 * Math.atan( 10 / focal ) * 180 / Math.PI;
		expect( ( await camera( 'float focalLength.timeSamples = { 0: 35, 10: 70 }' ) ).cameras[ 0 ].fov ).toBeCloseTo( fov( 52.5 ), 6 );
		expect( ( await camera( 'float focalLength.timeSamples = { 0: 35, 5: 40, 10: 70 }' ) ).cameras[ 0 ].fov ).toBeCloseTo( fov( 40 ), 6 );
		// A name holds.
		const lit = await load( usda( tri( 'a', 'token visibility.timeSamples = { 0: "inherited", 10: "invisible" }' ), 'startTimeCode = 5\nendTimeCode = 5' ) );
		near( lit.group, [[ 0, 0, 0 ], [ 1, 0, 0 ], [ 0, 1, 0 ]] );

	} );

	it( 'stores a partly moving asset once, whatever its copies, their parts and their materials', async () => {

		const look = name => `def Material "${name}" { token outputs:surface.connect = <s.outputs:surface>\ndef Shader "s" { uniform token info:id = "UsdPreviewSurface"\ncolor3f inputs:diffuseColor = (0.8, 0.1, ${name === 'red' ? 0 : 1})\ntoken outputs:surface } }`;
		const looks = look( 'red' ).replace( '<s.', '</car/Looks/red/s.' ) + look( 'blue' ).replace( '<s.', '</car/Looks/blue/s.' );
		const car = `#usda 1.0\n( defaultPrim = "car" )\ndef Xform "car" {
			def Scope "Looks" { ${looks} }
			def Xform "wheel" { ${op( 'float', 'xformOp:rotateZ.timeSamples = { 0: 0, 24: 90 }' )} ${tri( 'rim', 'rel material:binding = </car/Looks/red>' )} }
			def Mesh "body" { point3f[] points = [(0, 0, 0), (1, 0, 0), (1, 1, 0), (0, 1, 0)]\nint[] faceVertexCounts = [3, 3]\nint[] faceVertexIndices = [0, 1, 2, 0, 2, 3]
				def GeomSubset "l" { uniform token elementType = "face"\nuniform token familyName = "materialBind"\nint[] indices = [0]\nrel material:binding = </car/Looks/red> }
				def GeomSubset "r" { uniform token elementType = "face"\nuniform token familyName = "materialBind"\nint[] indices = [1]\nrel material:binding = </car/Looks/blue> } }
			def Sphere "ball" { rel material:binding = </car/Looks/blue> }
			def BasisCurves "wire" { uniform token type = "linear"\nint[] curveVertexCounts = [2]\npoint3f[] points = [(0, 0, 0), (0, 3, 0)]\nfloat[] widths = [0.1] ( interpolation = "constant" ) }
		}`;
		const at = x => `def "car${x}" ( instanceable = true\nprepend references = @car.usda@ ) { ${op( 'double3', `xformOp:translate = (${x}, 0, 0)` )} }`;
		const read = async count => {

			const built = await load( { ...usda( Array.from( { length: count }, ( _, i ) => at( i * 5 ) ).join( '\n' ) ), 'car.usda': car } );
			const geometries = new Set(), materials = new Set();
			let meshes = 0;
			built.group.traverse( o => o.isMesh && ( meshes ++, geometries.add( o.geometry ), materials.add( o.material ) ) );
			return { built, meshes, geometries: geometries.size, materials: materials.size, triangles: built.triangleCount };

		};

		const one = await read( 1 ), three = await read( 3 );
		expect( one ).toMatchObject( { meshes: 5, geometries: 5 } );
		expect( three ).toMatchObject( { meshes: 15, geometries: 5, materials: one.materials, triangles: one.triangles } );
		expect( three.built.animations[ 0 ].tracks ).toHaveLength( 3 );
		pose( three.built, 1 );
		const rims = [];
		three.built.group.traverse( o => o.isMesh && o.parent.name === 'wheel' && rims.push( new Vector3( 1, 0, 0 ).applyMatrix4( o.matrixWorld ).toArray().map( Math.round ) ) );
		expect( rims.sort( ( a, b ) => a[ 0 ] - b[ 0 ] ) ).toEqual( [[ 0, 1, 0 ], [ 5, 1, 0 ], [ 10, 1, 0 ]] );

	} );

	it( 'carries a point cloud along, its sphere and materials stored once whatever the copies', async () => {

		const kite = `#usda 1.0\n( defaultPrim = "kite" )\ndef Xform "kite" {
			def Material "m" { token outputs:surface.connect = </kite/m/s.outputs:surface>
				def Shader "s" { uniform token info:id = "UsdPreviewSurface"\ncolor3f inputs:diffuseColor.connect = </kite/m/c.outputs:result>\ntoken outputs:surface }
				def Shader "c" { uniform token info:id = "UsdPrimvarReader_float3"\nstring inputs:varname = "displayColor"\nfloat3 outputs:result } }
			def Xform "tail" { ${op( 'double3', 'xformOp:translate.timeSamples = { 0: (0, 0, 0), 24: (0, 6, 0) }' )}
			def Points "dots" { rel material:binding = </kite/m>\npoint3f[] points = [(0, 0, 0), (0, 0, 3), (0, 0, 6)]\nfloat[] widths = [1, 1, 2] ( interpolation = "vertex" )
				color3f[] primvars:displayColor = [(1, 0, 0), (0, 0, 1), (1, 0, 0)] ( interpolation = "vertex" ) } } }`;
		const at = x => `def "k${x}" ( instanceable = true\nprepend references = @kite.usda@ ) { ${op( 'double3', `xformOp:translate = (${x}, 0, 0)` )} }`;
		const read = async count => {

			const built = await load( { ...usda( Array.from( { length: count }, ( _, i ) => at( i * 10 ) ).join( '\n' ) ), 'kite.usda': kite } );
			const geometries = new Set(), materials = new Set(), dots = [];
			pose( built, 0.5 );
			built.group.traverse( o => {

				if ( ! o.isMesh ) return;
				geometries.add( o.geometry );
				materials.add( o.material );
				for ( let i = 0, m = new Matrix4(); i < o.count; i ++ ) {

					o.getMatrixAt( i, m );
					m.premultiply( o.matrixWorld );
					dots.push( [ ...m.elements.slice( 12, 15 ), m.elements[ 0 ], o.material.color.r ].map( v => Math.round( v * 100 ) / 100 ) );

				}

			} );
			return { stored: [ geometries.size, materials.size ], dots: dots.sort( ( a, b ) => a[ 0 ] - b[ 0 ] || a[ 2 ] - b[ 2 ] ) };

		};

		const one = await read( 1 ), three = await read( 3 );
		expect( one.dots ).toEqual( [[ 0, 3, 0, 1, 1 ], [ 0, 3, 3, 1, 0 ], [ 0, 3, 6, 2, 1 ]] );
		expect( three.dots ).toEqual( [ 0, 10, 20 ].flatMap( x => one.dots.map( d => [ x, ...d.slice( 1 ) ] ) ) );
		expect( three.stored ).toEqual( one.stored );

	} );

	it( 'keeps copies apart whose layers start at other times', async () => {

		const door = `#usda 1.0\n( defaultPrim = "door" )\ndef Xform "door" { ${tri( 'leaf', op( 'double3', 'xformOp:translate.timeSamples = { 0: (0, 0, 0), 24: (0, 6, 0) }' ) )} }`;
		const at = ( x, offset ) => `def "d${x}" ( instanceable = true\nprepend references = @door.usda@${offset} ) { ${op( 'double3', `xformOp:translate = (${x}, 0, 0)` )} }`;
		const files = { ...usda( at( 10, ' (offset = -24)' ) + at( 20, '' ) ), 'door.usda': door };
		const built = await load( files );
		pose( built, 0.5 );
		near( built.group, [[ 10, 6, 0 ], [ 11, 6, 0 ], [ 10, 7, 0 ], [ 20, 3, 0 ], [ 21, 3, 0 ], [ 20, 4, 0 ]] );
		near( ( await load( files, { animation: false } ) ).group, [[ 10, 6, 0 ], [ 11, 6, 0 ], [ 10, 7, 0 ], [ 20, 0, 0 ], [ 21, 0, 0 ], [ 20, 1, 0 ]] );

	} );

	it( 'reads a shape at its own time in each reference', async () => {

		const built = await load( { ...usda( 'def Xform "top" { def Xform "p" { def "a" ( prepend references = @leaf.usda@ ) { }\ndef "b" ( prepend references = @leaf.usda@ (offset = -24) ) { } } }' ), 'leaf.usda': fixture( 'anim-leaf.usdc' ) } );
		near( built.group, [ 0, 5 ].flatMap( z => [[ 0, 0, z ], [ 1, 0, z ], [ 0, 1, z ]] ) );

	} );

	it( 'reads colours at their own time in each reference', async () => {

		const leaf = `#usda 1.0\n( defaultPrim = "leaf" )\ndef Mesh "leaf" { point3f[] points = [(0, 0, 0), (1, 0, 0), (0, 1, 0)]\nint[] faceVertexCounts = [3]\nint[] faceVertexIndices = [0, 1, 2]
			color3f[] primvars:displayColor ( interpolation = "vertex" )
			color3f[] primvars:displayColor.timeSamples = { 0: [(1, 0, 0), (1, 0, 0), (1, 0, 0.5)], 10: [(0, 1, 0), (0, 1, 0), (0, 1, 0.5)] } }`;
		const built = await load( { ...usda( 'def Xform "top" { def Xform "p" { def "a" ( prepend references = @leaf.usda@ ) { }\ndef "b" ( prepend references = @leaf.usda@ (offset = -10) ) { } } }' ), 'leaf.usda': leaf }, { vertexColors: true } );
		const first = [];
		built.group.traverse( o => {

			if ( o.isMesh ) for ( let i = 0; i < o.geometry.index.count; i += 3 ) first.push( [ 0, 1 ].map( c => Math.round( o.geometry.attributes.color.getComponent( o.geometry.index.getX( i ), c ) ) ) );

		} );
		expect( first.sort() ).toEqual( [[ 0, 1 ], [ 1, 0 ]] );

	} );

	it( 'merges the small shapes that move together', async () => {

		const many = Array.from( { length: 9 }, ( _, i ) => tri( `t${i}`, op( 'double3', `xformOp:translate = (0, ${i}, 0)` ) ) ).join( '' );
		const built = await load( usda( `def Xform "p" { ${slide.replace( '0: (0,', '0: (2,' ).replace( '24: (6,', '24: (4,' )} ${many} } ${many.replaceAll( '"t', '"s' )}` ), { mergeShapesAbove: 2 } );
		let meshes = 0;
		built.group.traverse( o => meshes += o.isMesh ? 1 : 0 );
		expect( meshes ).toBe( 2 );
		pose( built, 0.5 );
		near( built.group, [ 0, 3 ].flatMap( x => Array.from( { length: 9 }, ( _, y ) => [[ x, y, 0 ], [ x + 1, y, 0 ], [ x, y + 1, 0 ]] ).flat() ) );

	} );

	it( 'says when a slant that changes is left out, without keys for it at every step', async () => {

		const built = await load( usda( tri( 'a', 'float3 xformOp:scale = (2, 1, 1)\nfloat xformOp:rotateZ.timeSamples = { 0: 0, 24: 90 }\nuniform token[] xformOpOrder = ["xformOp:scale", "xformOp:rotateZ"]' ) ) );
		expect( built.warnings.join() ).toMatch( /slanted by a turn that changes/ );
		expect( built.animations[ 0 ].tracks[ 0 ].times.length ).toBeLessThan( 70 );
		pose( built, 0 );
		near( built.group, [[ 0, 0, 0 ], [ 2, 0, 0 ], [ 0, 1, 0 ]] );
		pose( built, 1 );
		near( built.group, [[ 0, 0, 0 ], [ 0, 1, 0 ], [ - 2, 0, 0 ]] );

	} );

	it( 'says what it holds still', async () => {

		const said = async body => ( await load( usda( body ) ) ).warnings.join( '\n' );
		expect( await said( 'def Sphere "s" { double radius.timeSamples = { 0: 1, 9: 2 } }' ) ).toMatch( /change shape over time/ );
		const instancer = ( positions, inner ) => `def PointInstancer "i" { rel prototypes = </i/p>\nint[] protoIndices = [0]\npoint3f[] positions${positions}\ndef Xform "p" { ${inner} ${tri()} } }`;
		expect( await said( instancer( '.timeSamples = { 0: [(0, 0, 0)], 9: [(1, 0, 0)] }', '' ) ) ).toMatch( /copies move on their own/ );
		expect( await said( instancer( ' = [(0, 0, 0)]', slide ) ) ).toMatch( /prototypes is held/ );
		expect( await said( tri() + 'def Camera "c" { float fStop = 2\nfloat focusDistance.timeSamples = { 0: 1, 24: 5 } }' ) ).toMatch( /focus and aperture are held/ );
		expect( await said( tri() + `def Xform "p" { ${slide} ${tri()} }` ) ).toBe( '' );

	} );

} );
