import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { AnimationMixer, BufferGeometry, Vector3, DataTexture } from 'three';
import { USDFiles, loadUSDScene } from '@/core/addons/archives/usd/index.js';
import { posedAttributes } from '@/core/scene/MeshPose.js';
import { encodeSceneGraph } from '@/core/addons/archives/SceneGraphCodec.js';

const fixture = name => new Uint8Array( readFileSync( new URL( `./fixtures/${name}`, import.meta.url ) ) );

function load( source, { others = [], ...options } = {} ) {

	const [ entryPath, bytes ] = typeof source === 'string' ? [ 'a.usda', new TextEncoder().encode( source ) ] : [ 'a.usdc', source ];
	const files = new USDFiles( [ entryPath, ...others ], async path => ( path === entryPath ? bytes : null ) );
	return loadUSDScene( { files, entryPath, resolveImage: async () => null, resolveEnvironment: async () => null, ...options } );

}

function pose( { group, animations: [ clip ] }, time ) {

	const mixer = new AnimationMixer( group );
	mixer.clipAction( clip ).play();
	mixer.setTime( Math.min( time, clip.duration - 1e-9 ) );
	group.updateMatrixWorld( true );

}

const meshes = ( { group } ) => {

	const out = [];
	group.updateMatrixWorld( true );
	group.traverse( o => o.isMesh && out.push( o ) );
	return out;

};

const points = mesh => Array.from( { length: mesh.geometry.attributes.position.count }, ( _, i ) => mesh.getVertexPosition( i, new Vector3() ).applyMatrix4( mesh.matrixWorld ) );

const ONE = '(1,0,0,0),(0,1,0,0),(0,0,1,0),(0,0,0,1)';
const at = ( x, y, z ) => `( (1,0,0,0),(0,1,0,0),(0,0,1,0),(${x},${y},${z},1) )`;

/** A sheet of two quads, x 0 to 2, on joints `a` (at the origin) and `a/b` (at x 1). */
const rig = ( { mesh = '', skel = '', anim = '', rest = '', root = '', between = '', type = 'Mesh' } = {} ) => `#usda 1.0
( defaultPrim = "W"
startTimeCode = 0
endTimeCode = 24
timeCodesPerSecond = 24
upAxis = "Y" )
def Xform "W" { ${between} def SkelRoot "R" ( prepend apiSchemas = ["SkelBindingAPI"] ) {
	rel skel:skeleton = </W/R/S>
	rel skel:animationSource = </W/R/A>
	${root}
	def Skeleton "S" {
		uniform token[] joints = ["a", "a/b"]
		uniform matrix4d[] bindTransforms = [${at( 0, 0, 0 )}, ${at( 1, 0, 0 )}]
		uniform matrix4d[] restTransforms = [${at( 0, 0, 0 )}, ${at( 1, 0, 0 )}]
		${skel}
	}
	def SkelAnimation "A" { ${anim || `
		uniform token[] joints = ["a/b"]
		float3[] translations = [(1, 0, 0)]
		half3[] scales = [(1, 1, 1)]
		quatf[] rotations.timeSamples = { 0: [(1, 0, 0, 0)], 24: [(0.7071068, 0, 0, 0.7071068)] }`} }
	def ${type} "M" ( prepend apiSchemas = ["SkelBindingAPI"] ) {
		int[] faceVertexCounts = [4, 4]
		int[] faceVertexIndices = [0, 1, 4, 3, 1, 2, 5, 4]
		point3f[] points = [(0, 0, 0), (1, 0, 0), (2, 0, 0), (0, 0, -1), (1, 0, -1), (2, 0, -1)]
		${mesh || `
		int[] primvars:skel:jointIndices = [0, 0, 1, 0, 0, 1] ( elementSize = 1
		interpolation = "vertex" )
		float[] primvars:skel:jointWeights = [1, 1, 1, 1, 1, 1] ( elementSize = 1
		interpolation = "vertex" )`}
	}
	${rest}
} }
`;

const near = ( points, expected ) => points.forEach( ( p, i ) => p.toArray().forEach( ( v, c ) => expect( v ).toBeCloseTo( expected[ i ][ c ], 5 ) ) );
const FLAT = [[ 0, 0, 0 ], [ 1, 0, 0 ], [ 2, 0, 0 ], [ 0, 0, - 1 ], [ 1, 0, - 1 ], [ 2, 0, - 1 ]];

describe( 'USD skeletons', () => {

	// skel.usdc: rigs with a moving root, an animation bound above, joints reordered or left out, a bind transform, five
	// influences, a rigid part, two materials, blend shapes with an in-between, a rig instanced thrice, a rest pose.
	// skel-openusd.json: each mesh's points in the world as OpenUSD 25.08 poses them (Blender 5.1's pxr).
	it( 'poses every mesh as OpenUSD does, on the keys and between them', async () => {

		const built = await load( fixture( 'skel.usdc' ) ), truth = JSON.parse( new TextDecoder().decode( fixture( 'skel-openusd.json' ) ) );
		truth.times.forEach( ( code, i ) => {

			pose( built, ( code - 1 ) / 24 );
			const ours = meshes( built ).flatMap( points );
			for ( const poses of Object.values( truth.meshes ) ) for ( let k = 0; k < poses[ i ].length; k += 3 ) {

				const v = new Vector3().fromArray( poses[ i ], k );
				expect( Math.min( ...ours.map( o => o.distanceTo( v ) ) ) ).toBeLessThan( 3e-5 );

			}

		} );
		expect( Object.keys( truth.meshes ) ).toHaveLength( 8 );

	} );

	it( 'shares one geometry and one animation between the copies of a rig', async () => {

		const built = await load( fixture( 'skel.usdc' ) );
		const all = meshes( built ).filter( m => m.isSkinnedMesh );
		const [ men ] = all.map( m => all.filter( ( { geometry } ) => geometry === m.geometry ) ).filter( same => same.length > 1 );
		expect( men ).toHaveLength( 3 );
		expect( new Set( men.map( m => m.skeleton ) ).size ).toBe( 3 );
		const keys = men.map( ( { skeleton } ) => built.animations[ 0 ].tracks.filter( t => skeleton.bones.some( b => t.name === `${b.uuid}.quaternion` ) ).map( t => t.values ) );
		expect( keys[ 0 ] ).toHaveLength( 2 );
		for ( const own of keys ) own.forEach( ( values, i ) => expect( values ).toBe( keys[ 0 ][ i ] ) );

	} );

	it( 'opens in its first pose, and keeps it with animation off', async () => {

		const bent = rig( { anim: `uniform token[] joints = ["a/b"]
			float3[] translations = [(1, 0, 0)]
			half3[] scales = [(1, 1, 1)]
			quatf[] rotations.timeSamples = { 0: [(0.7071068, 0, 0, 0.7071068)], 24: [(1, 0, 0, 0)] }` } );
		for ( const animation of [ undefined, false ] ) {

			const built = await load( bent, { animation } );
			near( points( meshes( built )[ 0 ] ), FLAT.map( ( [ x, y, z ] ) => ( x === 2 ? [ 1, 1, z ] : [ x, y, z ] ) ) );
			expect( built.animations ).toHaveLength( animation === false ? 0 : 1 );

		}

	} );

	it( 'plays an animation of one joint of two', async () => {

		const built = await load( rig() );
		near( points( meshes( built )[ 0 ] ), FLAT );
		pose( built, 0.5 );
		near( points( meshes( built )[ 0 ] ), FLAT.map( ( [ x, y, z ] ) => ( x === 2 ? [ 1 + Math.SQRT1_2, Math.SQRT1_2, z ] : [ x, y, z ] ) ) );
		expect( built.animations[ 0 ].tracks ).toHaveLength( 1 );
		expect( built.warnings ).toEqual( [] );

	} );

	it( 'rests where the animation lacks a part, and finds a rest pose in the bind one', async () => {

		const lacking = await load( rig( { anim: 'uniform token[] joints = ["a/b"]\nfloat3[] translations = [(5, 5, 5)]' } ) );
		near( points( meshes( lacking )[ 0 ] ), FLAT );
		expect( lacking.warnings.join() ).toMatch( /lacks a translation, rotation or scale/ );
		expect( lacking.animations ).toHaveLength( 0 );

		const unrested = await load( rig().replace( /uniform matrix4d\[\] restTransforms.*/, '' ) );
		near( points( meshes( unrested )[ 0 ] ), FLAT );

	} );

	it( 'leaves a mesh as modelled where nothing sound binds it', async () => {

		for ( const [ source, warning ] of [
			[ rig().replace( /uniform matrix4d\[\] bindTransforms.*/, `uniform matrix4d[] bindTransforms = [( ${ONE} )]` ), /2 joints, 1 bind transforms/ ],
			[ rig( { mesh: 'int[] primvars:skel:jointIndices = [0, 0, 1, 0] ( interpolation = "vertex" )\nfloat[] primvars:skel:jointWeights = [1, 1, 1, 1] ( interpolation = "vertex" )' } ), /do not match its points/ ],
			[ rig().replace( '</W/R/S>', '</W/R/Gone>' ), null ],
			[ rig().replace( 'SkelRoot', 'Xform' ), null ],
		] ) {

			const built = await load( source ), [ mesh ] = meshes( built );
			expect( mesh.isSkinnedMesh ).toBeFalsy();
			near( points( mesh ), FLAT );
			if ( warning ) expect( built.warnings.join() ).toMatch( warning );
			else expect( built.warnings ).toEqual( [] );

		}

	} );

	it( 'keeps the four strongest of more joints, as parts of one', async () => {

		const built = await load( rig( { mesh: `int[] primvars:skel:jointIndices = [0, 0, 1, 0, 1, 1] ( elementSize = 6 )
			float[] primvars:skel:jointWeights = [0.05, 0.05, 0.3, 0.2, 0.2, 0.2] ( elementSize = 6 )` } ) );
		const { skinIndex, skinWeight } = meshes( built )[ 0 ].geometry.attributes;
		const weights = [ 0, 1, 2, 3 ].map( k => skinWeight.getComponent( 4, k ) );
		expect( weights.reduce( ( a, b ) => a + b ) ).toBeCloseTo( 1, 6 );
		expect( weights[ 0 ] ).toBeCloseTo( 1 / 3, 6 );
		expect( [ 0, 1, 2, 3 ].filter( k => skinIndex.getComponent( 4, k ) === 0 ) ).toHaveLength( 1 );
		expect( built.warnings.join() ).toMatch( /keep the 4 strongest/ );

	} );

	it( 'reads indexed influences and says dual quaternions are blended linearly', async () => {

		const built = await load( rig( { mesh: `int[] primvars:skel:jointIndices = [0, 1] ( elementSize = 1
			interpolation = "vertex" )
			int[] primvars:skel:jointIndices:indices = [0, 0, 1, 0, 0, 1]
			float[] primvars:skel:jointWeights = [1] ( elementSize = 1
			interpolation = "vertex" )
			int[] primvars:skel:jointWeights:indices = [0, 0, 0, 0, 0, 0]
			uniform token primvars:skel:skinningMethod = "dualQuaternion"` } ) );
		expect( Array.from( { length: 6 }, ( _, i ) => meshes( built )[ 0 ].geometry.attributes.skinIndex.getX( i ) ) ).toEqual( [ 0, 0, 1, 0, 0, 1 ] );
		expect( built.warnings.join() ).toMatch( /dual-quaternion/ );

	} );

	it( 'says what it leaves unbent', async () => {

		const curve = await load( rig( { type: 'BasisCurves' } ).replace( 'int[] faceVertexCounts = [4, 4]', 'int[] curveVertexCounts = [6]\nuniform token type = "linear"\nfloat[] widths = [0.1] ( interpolation = "constant" )' ) );
		expect( curve.warnings.join() ).toMatch( /only meshes bend/ );
		expect( ( await load( rig( { type: 'Points' } ) ) ).warnings.join() ).toMatch( /only meshes bend/ );

		const copies = await load( rig().replace( 'def Xform "W" {', 'def Xform "W" { def PointInstancer "P" { rel prototypes = </W/P/R>\nint[] protoIndices = [0, 0]\npoint3f[] positions = [(0, 0, 0), (0, 0, 5)]' ).replaceAll( '/W/R', '/W/P/R' ) + '}' );
		expect( copies.warnings.join() ).toMatch( /stand as modelled/ );
		expect( copies.animations ).toHaveLength( 0 );

	} );

	// What an instance is cut at: the SkelRoot itself, or something below one.
	const men = ( instanced, own = () => '' ) => rig().replace( 'def Xform "W" { ', instanced === 'root' ? 'def Xform "W" { ' : 'def Xform "W" { def SkelRoot "Crowd" { ' )
		.replace( ...instanced === 'root' ? [ 'def SkelRoot "R"', 'class SkelRoot "R"' ] : [ 'def SkelRoot "R"', 'class Xform "R"' ] )
		.replaceAll( '/W/R', instanced === 'root' ? '/W/R' : '/W/Crowd/R' )
		.replace( /\} \}\n$/, `} ${[ 0, 5 ].map( ( z, i ) => `def "Man${i}" ( inherits = <${instanced === 'root' ? '/W/R' : '/W/Crowd/R'}>
			instanceable = true ) { double3 xformOp:translate = (0, 0, ${z})
			uniform token[] xformOpOrder = ["xformOp:translate"]
			${own( i )} }` ).join( '\n' )} ${instanced === 'root' ? '' : '}'} }\n` );

	it( 'bends instances that are the SkelRoot, or lie below one', async () => {

		for ( const instanced of [ 'root', 'below' ] ) {

			const built = await load( men( instanced ) );
			pose( built, 0.5 );
			const all = meshes( built );
			expect( all ).toHaveLength( 2 );
			expect( new Set( all.map( ( { geometry } ) => geometry ) ).size ).toBe( 1 );
			all.forEach( ( mesh, i ) => near( points( mesh ), FLAT.map( ( [ x, y, z ] ) => ( x === 2 ? [ 1 + Math.SQRT1_2, Math.SQRT1_2, z + 5 * i ] : [ x, y, z + 5 * i ] ) ) ) );

		}

	} );

	const TURNED = `uniform token[] joints = ["a/b"]
			float3[] translations = [(1, 0, 0)]
			half3[] scales = [(1, 1, 1)]
			quatf[] rotations = [(0.7071068, 0, 0, 0.7071068)]`;

	it( 'opens on a pose between two samples, moved from the rest one', async () => {

		const built = await load( rig( { anim: `uniform token[] joints = ["a/b"]
			float3[] translations = [(3, 0, 0)]
			half3[] scales = [(1, 1, 1)]
			quatf[] rotations.timeSamples = { -24: [(1, 0, 0, 0)], 24: [(0, 0, 0, 1)] }` } ), { animation: false } );
		near( points( meshes( built )[ 0 ] ), FLAT.map( ( [ x, y, z ] ) => ( x === 2 ? [ 3, 1, z ] : [ x, y, z ] ) ) );

	} );

	it( 'finds a joint\'s rest place from the bind ones of it and its parent', async () => {

		const built = await load( rig( { anim: 'uniform token[] joints = []' } ).replace( /uniform matrix4d\[\] restTransforms.*/, '' ).replace( at( 0, 0, 0 ), at( 0.5, 0, 0 ) ) );
		near( points( meshes( built )[ 0 ] ), FLAT );

	} );

	it( 'keeps copies apart that name their joints in another order, and an instance outside any SkelRoot', async () => {

		const swapped = await load( men( 'root', ( i ) => ( i ? 'uniform token[] skel:joints = ["a/b", "a"]\nrel skel:animationSource = </W/Other>' : '' ) ).replace( 'def Xform "W" {', `def Xform "W" { def SkelAnimation "Other" { ${TURNED} }` ) );
		near( points( meshes( swapped )[ 1 ] ), FLAT.map( ( [ x, , z ] ) => ( x === 2 ? [ 2, 0, z + 5 ] : [ 1, x - 1, z + 5 ] ) ) );

		const out = await load( men( 'below' ).replace( 'def Xform "W" {', 'def Xform "W" { def Xform "Out" { def "Man" ( inherits = </W/Crowd/R>\ninstanceable = true ) { } }' ) );
		pose( out, 1 );
		expect( meshes( out ).filter( ( mesh ) => ! mesh.isSkinnedMesh ).map( ( mesh ) => mesh.geometry.morphAttributes.position ) ).toEqual( [ undefined ] );
		expect( meshes( out ) ).toHaveLength( 3 );

	} );

	it( 'counts the triangles of every copy, as each has its own', async () => {

		const { triangleCount, warnings } = await load( men( 'root' ), { maxTriangles: 7 } );
		expect( triangleCount ).toBe( 8 );
		expect( warnings.join() ).toMatch( /budget/ );

	} );

	it( 'shares a mesh between copies that play an animation each, if only joints bend it', async () => {

		const all = meshes( await load( men( 'root', ( i ) => ( i ? 'rel skel:animationSource = </W/Other>' : '' ) ).replace( 'def Xform "W" {', `def Xform "W" { def SkelAnimation "Other" { ${TURNED} }` ) ) );
		expect( all ).toHaveLength( 2 );
		expect( all[ 0 ].geometry ).toBe( all[ 1 ].geometry );
		near( points( all[ 1 ] ), FLAT.map( ( [ x, y, z ] ) => ( x === 2 ? [ 1, 1, z + 5 ] : [ x, y, z + 5 ] ) ) );

	} );

	it( 'takes shares that do not add up to 1 as parts of one', async () => {

		const built = await load( rig( { root: 'double3 xformOp:translate = (100, 0, 0)\nuniform token[] xformOpOrder = ["xformOp:translate"]', mesh: `
			int[] primvars:skel:jointIndices = [0, 0, 1, 0, 0, 1] ( elementSize = 1
			interpolation = "vertex" )
			float[] primvars:skel:jointWeights = [0.9, 0.5, 2, 0, 1, 1] ( elementSize = 1
			interpolation = "vertex" )` } ) );
		near( points( meshes( built )[ 0 ] ), FLAT.map( ( [ x, y, z ] ) => [ x + 100, y, z ] ) );

	} );

	it( 'leaves unbent what OpenUSD refuses: joints that are not there, one value a point not said to be so', async () => {

		const each = ( joints, tail = '( interpolation = "vertex" )' ) => `int[] primvars:skel:jointIndices = [${joints}] ${tail}
			float[] primvars:skel:jointWeights = [1, 1, 1, 1, 1, 1] ${tail}`;
		for ( const mesh of [ each( '0, 0, 7, 0, 0, 1' ), each( '0, 0, -1, 0, 0, 1' ), each( '0, 0, 1, 0, 0, 1', '' ), each( '0, 0, 1, 0, 0, 1' ) + '\nuniform token[] skel:joints = []' ] ) {

			const built = await load( rig( { mesh } ) );
			expect( meshes( built )[ 0 ].isSkinnedMesh ).toBeFalsy();
			near( points( meshes( built )[ 0 ] ), FLAT );
			expect( built.warnings.join() ).toMatch( /do not match its points or its joints/ );

		}

	} );

	it( 'does not play an animation that is switched off, nor follow a skeleton that is', async () => {

		const off = ( type ) => rig().replace( `def ${type}`, `def ${type}` ).replace( new RegExp( `(def ${type} "\\w") \\{` ), '$1 ( active = false ) {' );
		for ( const source of [ rig( { skel: 'rel skel:animationSource = None' } ), off( 'SkelAnimation' ), off( 'Skeleton' ) ] ) {

			const built = await load( source );
			expect( built.animations ).toHaveLength( 0 );
			near( points( meshes( built )[ 0 ] ), FLAT );

		}

		expect( meshes( await load( off( 'Skeleton' ) ) )[ 0 ].isSkinnedMesh ).toBeFalsy();

	} );

	it( 'says that a mesh that bends is not textured with Ptex', async () => {

		const source = rig( { mesh: `rel material:binding = </W/R/Skin>
			int[] primvars:skel:jointIndices = [0]
			float[] primvars:skel:jointWeights = [1]
			color3f[] primvars:displayColor = [(1, 0, 0)]`, rest: `def Material "Skin" { token outputs:ri:surface.connect = </W/R/Skin/s.outputs:out>
			def Shader "s" { uniform token info:id = "PxrSurface"
				color3f inputs:diffuseColor.connect = </W/R/Skin/t.outputs:resultRGB> }
			def Shader "t" { uniform token info:id = "PxrPtexture"
				asset inputs:filename = @a.ptx@ } }` } );
		expect( ( await load( source, { others: [ 'a.ptx' ] } ) ).warnings.join() ).toMatch( /not textured with Ptex/ );

	} );

	it( 'moves with the skeleton, never with the mesh', async () => {

		const built = await load( rig( { skel: 'double3 xformOp:translate.timeSamples = { 0: (0, 0, 0), 24: (0, 8, 0) }\nuniform token[] xformOpOrder = ["xformOp:translate"]' } )
			.replace( 'int[] faceVertexCounts', 'double3 xformOp:translate = (9, 9, 9)\nuniform token[] xformOpOrder = ["xformOp:translate"]\nint[] faceVertexCounts' ) );
		near( points( meshes( built )[ 0 ] ), FLAT );
		pose( built, 0.5 );
		near( points( meshes( built )[ 0 ] ).slice( 0, 2 ), [[ 0, 4, 0 ], [ 1, 4, 0 ]] );

	} );

	it( 'is not stored', async () => {

		const built = await load( rig() );
		expect( () => encodeSceneGraph( built.group, { animations: built.animations } ) ).toThrow();

	} );

} );

describe( 'USD blend shapes', () => {

	const shaped = ( shape, { mesh = '', names = '["up"]', weights = '{ 0: [0], 24: [1] }' } = {} ) => rig( {
		anim: `uniform token[] blendShapes = ["up"]\nfloat[] blendShapeWeights.timeSamples = ${weights}`,
		mesh: `uniform token[] skel:blendShapes = ${names}\nrel skel:blendShapeTargets = </W/R/M/Up>\n${mesh}\ndef BlendShape "Up" { ${shape} }`,
	} );

	it( 'bends a mesh no joint moves, some of its points by index', async () => {

		const built = await load( shaped( 'uniform vector3f[] offsets = [(0, 2, 0)]\nuniform int[] pointIndices = [4]' ) );
		const [ mesh ] = meshes( built );
		expect( mesh.isSkinnedMesh ).toBeFalsy();
		near( points( mesh ), FLAT );
		pose( built, 0.25 );
		near( points( mesh ), FLAT.map( ( p, i ) => ( i === 4 ? [ 1, 0.5, - 1 ] : p ) ) );

	} );

	it( 'turns a smooth surface\'s normals with it, and takes the file\'s own', async () => {

		const normals = async ( shape, mesh ) => {

			const built = await load( shaped( shape, { mesh, weights: '{ 0: [1], 24: [0] }' } ) );
			return { mesh: meshes( built )[ 0 ], N: posedAttributes( meshes( built )[ 0 ] ).normal.array };

		};

		const own = await normals( 'uniform vector3f[] offsets = [(0, 0, 0), (0, 0, 0), (0, 2, 0), (0, 0, 0), (0, 0, 0), (0, 1, 0)]' );
		const bent = new BufferGeometry().setFromPoints( points( own.mesh ) ).setIndex( own.mesh.geometry.index );
		bent.computeVertexNormals();
		own.N.forEach( ( v, i ) => expect( v ).toBeCloseTo( bent.attributes.normal.array[ i ], 5 ) );

		const UP = 'normal3f[] normals = [(0, 1, 0), (0, 1, 0), (0, 1, 0), (0, 1, 0), (0, 1, 0), (0, 1, 0)] ( interpolation = "vertex" )';
		const given = await normals( 'uniform vector3f[] offsets = [(0, 2, 0)]\nuniform vector3f[] normalOffsets = [(1, 0, 0)]\nuniform int[] pointIndices = [2]', UP );
		expect( Array.from( given.N.slice( 3, 6 ) ) ).toEqual( [ 0, 1, 0 ] );
		expect( given.N[ 6 ] ).toBeCloseTo( Math.SQRT1_2, 5 );
		const silent = await normals( 'uniform vector3f[] offsets = [(0, 2, 0)]\nuniform int[] pointIndices = [2]', UP );
		expect( Array.from( silent.N ) ).toEqual( FLAT.flatMap( () => [ 0, 1, 0 ] ) );

	} );

	it( 'bends a mesh over UDIM tiles as one surface, joints and shapes alike', async () => {

		const tiled = `texCoord2f[] primvars:st = [(0, 0), (1, 0), (2, 0), (0, 1), (1, 1), (2, 1)] ( interpolation = "vertex" )
			rel material:binding = </W/L>
			int[] primvars:skel:jointIndices = [0, 0, 1, 0, 0, 1] ( elementSize = 1\ninterpolation = "vertex" )
			float[] primvars:skel:jointWeights = [1, 1, 1, 1, 1, 1] ( elementSize = 1\ninterpolation = "vertex" )`;
		const material = `def Material "L" { token outputs:surface.connect = </W/L/S.outputs:surface>
			def Shader "S" { uniform token info:id = "UsdPreviewSurface"\ncolor3f inputs:diffuseColor.connect = </W/L/T.outputs:rgb>\ntoken outputs:surface }
			def Shader "T" { uniform token info:id = "UsdUVTexture"\nasset inputs:file = @t.<UDIM>.png@\nfloat3 outputs:rgb } }`;
		const source = ( mesh ) => rig( { between: material, mesh: `${mesh}
			uniform token[] skel:blendShapes = ["up"]\nrel skel:blendShapeTargets = </W/R/M/Up>
			def BlendShape "Up" { uniform vector3f[] offsets = [(0, 0, 0), (0, 0, 0), (0, 2, 0), (0, 0, 0), (0, 0, 0), (0, 1, 0)] }`,
		anim: `uniform token[] joints = ["a/b"]\nfloat3[] translations.timeSamples = { 0: [(1, 0, 0)], 24: [(1, 0, 3)] }
			half3[] scales = [(1, 1, 1)]\nquatf[] rotations = [(1, 0, 0, 0)]
			uniform token[] blendShapes = ["up"]\nfloat[] blendShapeWeights.timeSamples = { 0: [0], 24: [1] }` } );
		const options = { others: [ 't.1001.png', 't.1002.png' ], resolveImage: async () => new DataTexture( new Uint8Array( 4 ), 1, 1 ) };
		const whole = await load( source( tiled.replace( 'rel material:binding = </W/L>', '' ) ), options );
		const split = await load( source( tiled ), options );
		expect( meshes( split ) ).toHaveLength( 2 );
		const vertices = ( mesh ) => points( mesh ).map( ( p, i ) => [ ...p.toArray(), ...posedAttributes( mesh ).normal.array.slice( i * 3, i * 3 + 3 ) ].map( ( v ) => ( Math.round( v * 1e4 ) / 1e4 + 0 ).toFixed( 4 ) ).join() );
		for ( const time of [ 0.5, 0.999 ] ) {

			pose( whole, time );
			pose( split, time );
			const once = meshes( whole ).flatMap( vertices ), parts = meshes( split ).map( vertices );
			expect( new Set( once ).size ).toBe( 6 );
			for ( const part of parts ) expect( part.length ).toBe( 4 );
			expect( new Set( parts.flat() ) ).toEqual( new Set( once ) );

		}

	} );

	it( 'skips shapes nothing weighs, or that name points the mesh lacks', async () => {

		const lift = 'uniform vector3f[] offsets = [(0, 2, 0)]\nuniform int[] pointIndices = [4]';
		for ( const source of [ shaped( lift, { names: '["other"]' } ), shaped( lift, { weights: '{ 0: [0], 24: [0] }' } ) ] ) {

			const built = await load( source );
			expect( meshes( built )[ 0 ].geometry.morphAttributes.position ).toBeUndefined();
			expect( built.warnings ).toEqual( [] );

		}

		const wrong = await load( shaped( lift.replace( '[4]', '[6]' ) ) );
		near( points( meshes( wrong )[ 0 ] ), FLAT );
		expect( wrong.warnings.join() ).toMatch( /does not match its mesh's points/ );

	} );

	it( 'drops the parts of a shape that do not fit, and keeps the rest', async () => {

		const lift = 'uniform vector3f[] offsets = [(0, 2, 0)]\nuniform int[] pointIndices = [4]', long = Array( 7 ).fill( '(0, 1, 0)' ).join();
		const heights = async ( shape ) => {

			const built = await load( shaped( shape ) );
			if ( built.animations.length ) pose( built, 0.5 );
			return { built, y: points( meshes( built )[ 0 ] ).map( ( p ) => p.y ) };

		};

		const bad = [ '[(0, 2, 0), (0, 2, 0)]\nuniform int[] pointIndices = [4]', '[(0, 2, 0)]\nuniform int[] pointIndices = [-1]', `[${long}]` ];
		for ( const offsets of bad ) {

			const { built, y } = await heights( `uniform vector3f[] offsets = ${offsets}` );
			expect( y ).toEqual( [ 0, 0, 0, 0, 0, 0 ] );
			expect( built.animations ).toHaveLength( 0 );
			expect( built.warnings.join() ).toMatch( /does not match its mesh's points/ );

		}

		for ( const extra of [ `uniform vector3f[] normalOffsets = [${long}]`, `uniform vector3f[] inbetweens:half = [${long}] ( weight = 0.5 )` ] ) {

			const { built, y } = await heights( `${lift}\n${extra}` );
			expect( y[ 4 ] ).toBeCloseTo( 1, 5 );
			expect( built.warnings.join() ).toMatch( /does not match its mesh's points/ );

		}

	} );

	it( 'skips a shape whose full offsets do not fit, in-betweens and all', async () => {

		const built = await load( shaped( 'uniform vector3f[] offsets = [(0, 1, 0), (0, 1, 0)]\nuniform int[] pointIndices = [4]\nuniform vector3f[] inbetweens:half = [(0, 1, 0)] ( weight = 0.5 )' ) );
		expect( meshes( built )[ 0 ].geometry.morphAttributes.position ).toBeUndefined();

	} );

	it( 'passes through an in-between between two frames', async () => {

		const built = await load( shaped( 'uniform vector3f[] offsets = [(0, 1, 0)]\nuniform int[] pointIndices = [4]\nuniform vector3f[] inbetweens:half = [(0, 6, 0)] ( weight = 0.5 )', { weights: '{ 0: [0], 1: [1], 24: [1] }' } ) );
		pose( built, 0.5 / 24 );
		expect( points( meshes( built )[ 0 ] )[ 4 ].y ).toBeCloseTo( 6, 4 );

	} );

	it( 'weighs the shapes of each copy by its own animation', async () => {

		const mesh = `uniform token[] skel:blendShapes = ["up"]
			rel skel:blendShapeTargets = </W/R/M/Up>
			def BlendShape "Up" { uniform vector3f[] offsets = [(0, 2, 0)]
			uniform int[] pointIndices = [4] }`, still = ( name, weight ) => `def SkelAnimation "${name}" { uniform token[] blendShapes = ["up"]\nfloat[] blendShapeWeights = [${weight}] }`;
		const source = rig( { mesh } ).replace( 'def Xform "W" { ', `def Xform "W" { ${still( 'Half', 0.5 )} ${still( 'All', 1 )} ` ).replace( 'def SkelRoot', 'class SkelRoot' )
			.replace( /\} \}\n$/, `} ${[ 'Half', 'All' ].map( ( name ) => `def "${name}Man" ( inherits = </W/R>\ninstanceable = true ) { rel skel:animationSource = </W/${name}> }` ).join( '\n' )} }\n` );
		expect( meshes( await load( source ) ).map( ( copy ) => points( copy )[ 4 ].y ) ).toEqual( [ 1, 2 ] );

	} );

	it( 'reads a shape of a great many points', async () => {

		const n = 150000, list = ( make ) => Array.from( { length: n }, ( _, i ) => make( i ) ).join();
		const built = await load( shaped( `uniform vector3f[] offsets = [${list( () => '(0, 1, 0)' )}]\nuniform int[] pointIndices = [${list( String )}]` )
			.replace( /point3f\[\] points = .*/, `point3f[] points = [${list( ( i ) => `(${i % 3}, 0, ${- ( i % 2 )})` )}]` ) );
		pose( built, 0.5 );
		expect( points( meshes( built )[ 0 ] )[ n - 1 ].y ).toBeCloseTo( 0.5, 5 );

	} );

} );
