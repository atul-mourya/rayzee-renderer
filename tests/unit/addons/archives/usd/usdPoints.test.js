import { describe, it, expect, vi } from 'vitest';
import { AnimationMixer, Box3, DataTexture, Vector3 } from 'three';
import { USDFiles, loadUSDScene } from '@/core/addons/archives/usd/index.js';
import { USDSceneReader } from '@/core/addons/archives/usd/USDScene.js';
import { posedAttributes } from '@/core/scene/MeshPose.js';

function load( body, options = {} ) {

	const layers = { 'a.usda': `#usda 1.0\n( startTimeCode = 0\nendTimeCode = 24\ntimeCodesPerSecond = 24\nupAxis = "Y" )\n${body}`, ...options.layers };
	const files = new USDFiles( Object.keys( layers ), async path => ( layers[ path ] ? new TextEncoder().encode( layers[ path ] ) : null ) );
	return loadUSDScene( { files, entryPath: 'a.usda', resolveImage: async () => null, resolveEnvironment: async () => null, ...options } );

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

/** Each vertex, as [ x, y, z ] in the world, rounded. */
const points = mesh => Array.from( { length: mesh.geometry.attributes.position.count }, ( _, i ) => mesh.getVertexPosition( i, new Vector3() ).applyMatrix4( mesh.matrixWorld ).toArray().map( v => Number( v.toFixed( 5 ) ) + 0 ) );
/** The points' heights, lowest first. */
const heights = mesh => points( mesh ).map( p => p[ 1 ] ).sort( ( a, b ) => a - b );
const top = mesh => heights( mesh ).at( - 1 );
const normals = mesh => Array.from( ( posedAttributes( mesh ) ?? mesh.geometry.attributes ).normal.array, v => Number( v.toFixed( 4 ) ) + 0 );

/** The two quads' six points, x 0 to 2, the far edge (x 2) lifted by `y`. */
const sheet = ( y ) => `[(0, 0, 0), (1, 0, 0), (2, ${y}, 0), (0, 0, -1), (1, 0, -1), (2, ${y}, -1)]`;
const over = ( name, samples ) => `${name}.timeSamples = { ${Object.entries( samples ).map( ( [ t, v ] ) => `${t}: ${v}` ).join( ', ' )} }`;
const FACES = 'int[] faceVertexCounts = [4, 4]\nint[] faceVertexIndices = [0, 1, 4, 3, 1, 2, 5, 4]';
const LIFT = over( 'point3f[] points', { 0: sheet( 0 ), 12: sheet( 1 ), 24: sheet( 3 ) } );
const mesh = ( { points = LIFT, faces = FACES, more = '', kind = 'def', name = 'M' } = {} ) => `${kind} Mesh "${name}" { ${faces}\n${points}\n${more} }`;
const every = ( n, count ) => `[${Array( count ).fill( `(${n})` ).join()}]`;

// A material whose picture is in UDIM tiles.
const TILED = `def Material "L" { token outputs:surface.connect = </L/S.outputs:surface>
	def Shader "S" { uniform token info:id = "UsdPreviewSurface"\ncolor3f inputs:diffuseColor.connect = </L/T.outputs:rgb>\ntoken outputs:surface }
	def Shader "T" { uniform token info:id = "UsdUVTexture"\nasset inputs:file = @t.<UDIM>.png@\nfloat3 outputs:rgb } }`;
const TILES = { layers: { 't.1001.png': null, 't.1002.png': null }, resolveImage: async () => new DataTexture( new Uint8Array( 4 ), 1, 1 ) };

describe( 'USD meshes whose points move', () => {

	it( 'open at the first frame and go from sample to sample, as OpenUSD blends them', async () => {

		const built = await load( mesh() ), [ sheet ] = meshes( built );
		expect( heights( sheet ) ).toEqual( [ 0, 0, 0, 0, 0, 0 ] );
		for ( const [ time, y ] of [[ 0.25, 0.5 ], [ 0.5, 1 ], [ 0.75, 2 ], [ 1, 3 ]] ) {

			pose( built, time );
			expect( heights( sheet ) ).toEqual( [ 0, 0, 0, 0, y, y ] );

		}

		expect( built.warnings ).toEqual( [] );

	} );

	it( 'take the room their points reach, not the sum of every frame\'s', async () => {

		const down = over( 'point3f[] points', { 0: sheet( 1 ), 12: sheet( - 2 ), 18: sheet( - 1 ), 24: sheet( 4 ) } );
		const { min, max } = new Box3().setFromObject( ( await load( mesh( { points: down } ) ) ).group );
		expect( [ min.toArray(), max.toArray() ] ).toEqual( [[ 0, - 2, - 1 ], [ 2, 4, 0 ]] );

	} );

	it( 'hold their first and last samples, and start between two', async () => {

		const late = await load( mesh( { points: over( 'point3f[] points', { 6: sheet( 1 ), 18: sheet( 2 ) } ) } ) );
		for ( const [ time, y ] of [[ 0.1, 1 ], [ 0.5, 1.5 ], [ 0.9, 2 ]] ) {

			pose( late, time );
			expect( top( meshes( late )[ 0 ] ) ).toBeCloseTo( y, 4 );

		}

		const wide = await load( mesh( { points: over( 'point3f[] points', { '-24': sheet( 0 ), 24: sheet( 2 ), 48: sheet( 9 ) } ) } ) );
		expect( top( meshes( wide )[ 0 ] ) ).toBe( 1 );
		pose( wide, 0.5 );
		expect( top( meshes( wide )[ 0 ] ) ).toBeCloseTo( 1.5, 4 );

	} );

	it( 'stand still with animation off', async () => {

		const built = await load( mesh(), { animation: false } );
		expect( built.animations ).toHaveLength( 0 );
		expect( meshes( built )[ 0 ].geometry.morphAttributes.position ).toBeUndefined();
		expect( built.warnings ).toEqual( [] );

	} );

	it( 'turn a smooth surface\'s normals with it', async () => {

		const built = await load( mesh() ), [ sheet ] = meshes( built );
		expect( sheet.geometry.attributes.position.count ).toBe( 6 );
		pose( built, 0.5 );
		const N = normals( sheet );
		const at = ( x ) => points( sheet ).flatMap( ( p, i ) => ( p[ 0 ] === x ? [ N.slice( i * 3, i * 3 + 3 ) ] : [] ) );
		expect( at( 0 ) ).toEqual( Array( 2 ).fill( [ 0, 1, 0 ] ) );
		expect( at( 2 ) ).toEqual( Array( 2 ).fill( [ - 0.7071, 0.7071, 0 ] ) );

	} );

	it( 'take the file\'s normals over time, corners alike all along as one vertex', async () => {

		const corner = ( n ) => `[${[ 0, 0, 0, 0, 1, 1, 1, 1 ].map( ( quad ) => ( quad ? `(${n})` : '(0, 1, 0)' ) ).join()}]`;
		const given = ( last ) => mesh( { more: `${over( 'normal3f[] normals', { 0: every( '0, 1, 0', 8 ), 24: last } )} ( interpolation = "faceVarying" )` } );

		const smooth = await load( given( every( '1, 0, 0', 8 ) ) );
		expect( meshes( smooth )[ 0 ].geometry.attributes.position.count ).toBe( 6 );
		pose( smooth, 0.5 );
		expect( normals( meshes( smooth )[ 0 ] ).slice( 0, 3 ).map( v => v.toFixed( 3 ) ) ).toEqual( [ '0.707', '0.707', '0.000' ] );

		// The crease only opens later: its corners stay two vertices from the start.
		const creased = await load( given( corner( '1, 0, 0' ) ) );
		expect( meshes( creased )[ 0 ].geometry.attributes.position.count ).toBe( 8 );
		pose( creased, 0.5 );
		const N = normals( meshes( creased )[ 0 ] ), P = points( meshes( creased )[ 0 ] );
		expect( P.filter( ( [ x ] ) => x === 1 ) ).toHaveLength( 4 );
		expect( new Set( P.flatMap( ( [ x ], i ) => ( x === 1 ? [ N[ i * 3 ] ] : [] ) ) ).size ).toBe( 2 );

	} );

	it( 'keep normals that stand still, and uvs apart at a seam', async () => {

		const built = await load( mesh( { more: `normal3f[] normals = ${every( '0, 0, 1', 6 )} ( interpolation = "vertex" )
			texCoord2f[] primvars:st = [(0, 0), (1, 0), (1, 1), (0, 1), (0, 0), (1, 0), (1, 1), (0, 1)] ( interpolation = "faceVarying" )` } ) );
		const [ sheet ] = meshes( built );
		pose( built, 1 );
		expect( sheet.geometry.attributes.position.count ).toBe( 8 );
		expect( new Set( normals( sheet ) ) ).toEqual( new Set( [ 0, 1 ] ) );
		expect( normals( sheet ).slice( 0, 3 ) ).toEqual( [ 0, 0, 1 ] );

	} );

	it( 'stay flat where a surface without normals is flat', async () => {

		const uvs = 'texCoord2f[] primvars:st = [(0, 0), (1, 0), (1, 1), (0, 1), (1, 0), (2, 0), (2, 1), (1, 1)] ( interpolation = "faceVarying" )';
		const still = meshes( await load( mesh( { points: `point3f[] points = ${sheet( 1 )}`, more: uvs } ) ) )[ 0 ];
		const built = await load( mesh( { more: uvs } ) ), [ moving ] = meshes( built );
		pose( built, 0.5 );
		expect( points( moving ) ).toEqual( points( still ) );
		expect( normals( moving ) ).toEqual( Array.from( still.geometry.attributes.normal.array, v => Number( v.toFixed( 4 ) ) + 0 ) );

	} );

	it( 'give each material\'s part its own points only', async () => {

		const look = ( name ) => `def Material "${name}" { token outputs:surface.connect = </L/${name}/s.outputs:surface>\ndef Shader "s" { uniform token info:id = "UsdPreviewSurface"\ntoken outputs:surface } }`;
		const part = ( name, face ) => `def GeomSubset "${name}" { uniform token elementType = "face"\nuniform token familyName = "materialBind"\nint[] indices = [${face}]\nrel material:binding = </L/${name}> }`;
		const built = await load( `def Scope "L" { ${look( 'a' )} ${look( 'b' )} }\n${mesh( { more: part( 'a', 0 ) + '\n' + part( 'b', 1 ) } )}` );
		pose( built, 1 );
		const all = meshes( built );
		expect( all.map( m => m.geometry.attributes.position.count ) ).toEqual( [ 4, 4 ] );
		expect( all.map( heights ).map( ys => Math.max( ...ys ) ).sort() ).toEqual( [ 0, 3 ] );

	} );

	it( 'play in every copy, which share one geometry and one set of keys', async () => {

		const built = await load( `class Xform "C" { ${mesh()} }
			${[ 0, 5 ].map( ( z, i ) => `def "Copy${i}" ( inherits = </C>\ninstanceable = true ) { double3 xformOp:translate = (0, 0, ${z})\nuniform token[] xformOpOrder = ["xformOp:translate"] }` ).join( '\n' )}` );
		pose( built, 0.5 );
		const all = meshes( built );
		expect( all ).toHaveLength( 2 );
		expect( all[ 0 ].geometry ).toBe( all[ 1 ].geometry );
		expect( all.map( heights ) ).toEqual( Array( 2 ).fill( [ 0, 0, 0, 0, 1, 1 ] ) );
		expect( new Set( built.animations[ 0 ].tracks.map( t => t.values ) ).size ).toBe( 1 );
		expect( built.triangleCount ).toBe( 8 );

	} );

	it( 'follow the time of the layer they come from', async () => {

		const layers = { 'b.usda': `#usda 1.0\n( defaultPrim = "M" )\n${mesh()}` };
		const from = ( name, offset, scale ) => `def "${name}" ( references = @b.usda@ ( offset = ${offset}\nscale = ${scale} ) ) { }`;
		const built = await load( `${from( 'A', 0, 1 )}\n${from( 'B', 12, 0.5 )}`, { layers } );
		pose( built, 0.75 );
		expect( meshes( built ).map( m => top( m ) ).sort() ).toEqual( [ 1, 2 ] );

		// Held still, each copy at its own layer's frame.
		const still = await load( `def Xform "W" { ${from( 'A', 0, 1 )}\n${from( 'B', - 12, 1 )} }`, { layers, animation: false } );
		expect( meshes( still ).map( m => top( m ) ).sort() ).toEqual( [ 0, 1 ] );

	} );

	it( 'leave a still copy of the same mesh still, whichever comes first', async () => {

		const parts = 'def GeomSubset "s" { uniform token elementType = "face"\nuniform token familyName = "materialBind"\nint[] indices = [0]\nrel material:binding = </L> }';
		const scattered = 'def PointInstancer "P" { rel prototypes = </P/C>\nint[] protoIndices = [0]\npoint3f[] positions = [(0, 0, 0)]\ndef Xform "C" ( inherits = </K> ) { } }';
		const single = 'def Xform "Own" ( inherits = </K> ) { }';
		for ( const more of [ '', parts ] ) for ( const order of [[ scattered, single ], [ single, scattered ]] ) {

			const built = await load( `def Material "L" { }\nclass Xform "K" { ${mesh( { more } )} }\n${order.join( '\n' )}` );
			pose( built, 1 );
			const tops = meshes( built ).map( m => top( m ) );
			expect( tops.filter( y => y === 3 ) ).toHaveLength( 1 );
			expect( built.animations[ 0 ].tracks.every( t => built.group.getObjectByProperty( 'uuid', t.name.split( '.' )[ 0 ] ) ) ).toBe( true );
			expect( built.warnings.join() ).toMatch( /prototypes/ );

		}

	} );

	it( 'take normals written as a primvar over time too', async () => {

		const built = await load( mesh( { more: `${over( 'normal3f[] primvars:normals', { 0: every( '0, 1, 0', 6 ), 24: every( '1, 0, 0', 6 ) } )} ( interpolation = "vertex" )` } ) );
		pose( built, 1 );
		expect( normals( meshes( built )[ 0 ] ).slice( 0, 3 ) ).toEqual( [ 1, 0, 0 ] );

	} );

	it( 'count for the budget in every copy', async () => {

		const { triangleCount, warnings } = await load( `class Xform "C" { ${mesh()} }\ndef "A" ( inherits = </C>\ninstanceable = true ) { }\ndef "B" ( inherits = </C>\ninstanceable = true ) { }`, { maxTriangles: 7 } );
		expect( triangleCount ).toBe( 8 );
		expect( warnings.join() ).toMatch( /budget/ );

	} );

	it( 'stand still on a skeleton, which plays', async () => {

		const at = ( x ) => `( (1,0,0,0),(0,1,0,0),(0,0,1,0),(${x},0,0,1) )`;
		const built = await load( `def SkelRoot "R" ( prepend apiSchemas = ["SkelBindingAPI"] ) {
			rel skel:skeleton = </R/S>
			rel skel:animationSource = </R/A>
			def Skeleton "S" { uniform token[] joints = ["a"]\nuniform matrix4d[] bindTransforms = [${at( 0 )}]\nuniform matrix4d[] restTransforms = [${at( 0 )}] }
			def SkelAnimation "A" { uniform token[] joints = ["a"]\nfloat3[] translations.timeSamples = { 0: [(0, 0, 0)], 24: [(0, 7, 0)] }\nquatf[] rotations = [(1, 0, 0, 0)]\nhalf3[] scales = [(1, 1, 1)] }
			${mesh( { more: `int[] primvars:skel:jointIndices = [0, 0, 0, 0, 0, 0] ( elementSize = 1\ninterpolation = "vertex" )
			float[] primvars:skel:jointWeights = [1, 1, 1, 1, 1, 1] ( elementSize = 1\ninterpolation = "vertex" )` } )} }` );
		pose( built, 1 );
		expect( heights( meshes( built )[ 0 ] ) ).toEqual( Array( 6 ).fill( 7 ) );
		expect( built.warnings.join() ).toMatch( /change shape over time are held/ );

	} );

	it( 'move inside what moves', async () => {

		const built = await load( `def Xform "X" { double3 xformOp:translate.timeSamples = { 0: (0, 0, 0), 24: (0, 10, 0) }\nuniform token[] xformOpOrder = ["xformOp:translate"]\n${mesh()} }` );
		pose( built, 0.5 );
		expect( heights( meshes( built )[ 0 ] ) ).toEqual( [ 5, 5, 5, 5, 6, 6 ] );

	} );

	it( 'are held at the first frame, and said to be, where that cannot be played', async () => {

		const held = /change shape over time are held/;
		const faces = over( 'int[] faceVertexIndices', { 0: '[0, 1, 4, 3, 1, 2, 5, 4]', 24: '[0, 1, 4, 3, 1, 5, 2, 4]' } );
		for ( const source of [
			mesh( { faces: `int[] faceVertexCounts = [4, 4]\n${faces}` } ),
			mesh( { points: over( 'point3f[] points', { 0: sheet( 0 ), 24: '[(0, 0, 0), (1, 0, 0), (2, 0, 0), (0, 0, -1), (1, 0, -1), (2, 0, -1), (3, 0, 0)]' } ) } ),
			`def PointInstancer "P" { rel prototypes = </P/M>\nint[] protoIndices = [0, 0]\npoint3f[] positions = [(0, 0, 0), (0, 0, 5)]\n${mesh()} }`,
		] ) {

			const built = await load( source );
			expect( built.animations ).toHaveLength( 0 );
			expect( built.warnings.join() ).toMatch( held );
			expect( heights( meshes( built )[ 0 ] ) ).toEqual( [ 0, 0, 0, 0, 0, 0 ] );

		}

	} );

	describe( 'past what fits in memory', () => {

		// The room left when the first mesh is reached, in floats.
		const loadIn = async ( left, source, options ) => {

			const find = USDSceneReader.prototype.findMoving;
			const spy = vi.spyOn( USDSceneReader.prototype, 'findMoving' ).mockImplementation( function ( prim ) {

				if ( ! this._pointFloats ) this._pointFloats = 2 ** 27 - left;
				return find.call( this, prim );

			} );
			const built = await load( source, options );
			spy.mockRestore();
			return built;

		};

		const HELD = /1 moving object\(s\) past what fits in memory/;
		// Three samples of six points: a place and a normal each, and a weight a sample.
		const NEEDS = 3 * 6 * 6 + 3 * 3;

		it( 'are held, whole', async () => {

			expect( ( await loadIn( NEEDS, mesh() ) ).animations ).toHaveLength( 1 );
			const built = await loadIn( NEEDS - 1, mesh() );
			expect( built.animations ).toHaveLength( 0 );
			expect( heights( meshes( built )[ 0 ] ) ).toEqual( [ 0, 0, 0, 0, 0, 0 ] );
			expect( built.warnings.join() ).toMatch( HELD );

		} );

		it( 'are not torn: a mesh of two materials plays with both or neither', async () => {

			const two = `def Material "L" { }\n${mesh( { more: 'def GeomSubset "s" { uniform token elementType = "face"\nuniform token familyName = "materialBind"\nint[] indices = [0]\nrel material:binding = </L> }' } )}`;
			const needs = 2 * 3 * 4 * 6 + 9;
			expect( ( await loadIn( needs, two ) ).animations[ 0 ].tracks ).toHaveLength( 2 );
			const built = await loadIn( needs - 1, two );
			expect( meshes( built ) ).toHaveLength( 2 );
			expect( built.animations ).toHaveLength( 0 );
			expect( built.warnings.join() ).toMatch( HELD );

		} );

		it( 'leave room for the next only where there is some', async () => {

			const built = await loadIn( 2 * NEEDS - 9 - 1, `${mesh( { name: 'A' } )}\n${mesh( { name: 'B' } )}` );
			expect( built.animations[ 0 ].tracks ).toHaveLength( 1 );
			expect( built.warnings.join() ).toMatch( HELD );

		} );

		it.each( [[ 'instanced', 'instanceable = true' ], [ 'plain', '' ]] )( 'play in every copy once one does: %s references', async ( _, how ) => {

			const copies = `${[ 0, 1, 2 ].map( i => `def "I${i}" ( ${how}\nreferences = </K> ) { }` ).join( '\n' )}\nclass Xform "K" { ${mesh()} }`;
			const built = await loadIn( NEEDS, copies );
			expect( built.warnings ).toEqual( [] );
			expect( built.animations[ 0 ].tracks ).toHaveLength( 3 );

		} );

		it( 'are not read frame by frame first', async () => {

			const reads = vi.spyOn( USDSceneReader.prototype, 'meshParams' );
			const built = await loadIn( 3 * 6 * 6 - 1, mesh( { more: `${over( 'normal3f[] normals', { 0: every( '0, 1, 0', 8 ), 24: every( '1, 0, 0', 8 ) } )} ( interpolation = "faceVarying" )` } ) );
			expect( reads.mock.calls.map( ( args ) => args[ 4 ]?.moving ) ).toEqual( [ undefined ] );
			reads.mockRestore();
			expect( built.warnings.join() ).toMatch( HELD );
			expect( meshes( built )[ 0 ].geometry.attributes.position.count ).toBe( 8 );

		} );

		it( 'stop welding once they are past it', async () => {

			// Eight corners that never meet, where there is room for seven.
			const apart = `[${Array.from( { length: 8 }, ( _, i ) => `(${i}, 1, 0)` ).join()}]`;
			const source = mesh( { more: `${over( 'normal3f[] normals', { 0: apart, 24: every( '1, 0, 0', 8 ) } )} ( interpolation = "faceVarying" )` } );
			const built = await loadIn( 3 * 6 * 7 + 20, source );
			expect( built.animations ).toHaveLength( 0 );
			expect( built.warnings.join() ).toMatch( HELD );
			expect( points( meshes( built )[ 0 ] ) ).toHaveLength( 8 );

		} );

		it( 'count one list of weights for all with the same frames', async () => {

			const many = [ 0, 1, 2 ].map( i => mesh( { name: `M${i}` } ) ).join( '\n' );
			expect( ( await loadIn( 3 * 3 * 36 + 9, many ) ).animations[ 0 ].tracks ).toHaveLength( 3 );
			const { animations: [ clip ] } = await load( many );
			expect( new Set( clip.tracks.map( t => t.values ) ).size ).toBe( 1 );

		} );

	} );

	it( 'play thousands of samples', async () => {

		const reads = Object.fromEntries( Array.from( { length: 3000 }, ( _, i ) => [ i / 125, sheet( i / 1000 ) ] ) );
		const built = await load( mesh( { points: over( 'point3f[] points', reads ) } ) );
		pose( built, 0.5 );
		expect( top( meshes( built )[ 0 ] ) ).toBeCloseTo( 1.5, 4 );

	} );

	it( 'share their shapes between plain references too', async () => {

		const built = await load( `def Xform "W" { ${[ 0, 1 ].map( i => `def "I${i}" ( references = </K/M> ) { }` ).join( '\n' )} }\nclass Xform "K" { ${mesh()} }` );
		const all = meshes( built );
		expect( all ).toHaveLength( 2 );
		expect( all[ 0 ].geometry ).toBe( all[ 1 ].geometry );

	} );

	it( 'take each frame\'s own list of normals, where the file numbers them anew', async () => {

		const numbered = ( values, indices ) => mesh( { more: `${over( 'normal3f[] primvars:normals', values )} ( interpolation = "vertex" )\n${over( 'int[] primvars:normals:indices', indices )}` } );
		const built = await load( numbered( { 0: '[(0, 1, 0)]', 24: '[(0, 0, 1), (1, 0, 0)]' }, { 0: '[0, 0, 0, 0, 0, 0]', 24: '[1, 1, 1, 1, 1, 1]' } ) );
		expect( normals( meshes( built )[ 0 ] ).slice( 0, 3 ) ).toEqual( [ 0, 1, 0 ] );
		pose( built, 1 );
		expect( normals( meshes( built )[ 0 ] ).slice( 0, 3 ) ).toEqual( [ 1, 0, 0 ] );

	} );

	it( 'follow a list of indices alone, at its own times', async () => {

		const list = `normal3f[] primvars:normals = [(0, 1, 0), (0, 0, 1), (1, 0, 0)] ( interpolation = "vertex" )\n${over( 'int[] primvars:normals:indices', { 0: '[0, 0, 0, 0, 0, 0]', 12: '[2, 1, 0, 2, 1, 0]', 24: '[0, 0, 0, 0, 0, 0]' } )}`;
		const built = await load( mesh( { points: over( 'point3f[] points', { 0: sheet( 0 ), 24: sheet( 2 ) } ), more: list } ) );
		pose( built, 0.5 );
		const seen = normals( meshes( built )[ 0 ] );
		expect( [ ...new Set( Array.from( { length: 6 }, ( _, i ) => seen.slice( i * 3, i * 3 + 3 ).join() ) ) ].sort() ).toEqual( [ '0,0,1', '0,1,0', '1,0,0' ] );

	} );

	it( 'are kept apart where one is referenced later in time', async () => {

		const built = await load( `def "I0" ( references = </K/M> ) { }\ndef "I1" ( references = </K/M> ( offset = 12 ) ) { }\nclass Xform "K" { ${mesh( { points: over( 'point3f[] points', { 0: sheet( 0 ), 24: sheet( 2 ) } ) } )} }` );
		pose( built, 0.75 );
		expect( meshes( built ).map( top ) ).toEqual( [ 1.5, 0.5 ] );

	} );

	it( 'read normals at their own times, between those of the points', async () => {

		const built = await load( mesh( { points: over( 'point3f[] points', { 0: sheet( 0 ), 24: sheet( 2 ) } ), more: `${over( 'normal3f[] normals', { 0: every( '0, 1, 0', 6 ), 12: every( '1, 0, 0', 6 ), 24: every( '0, 1, 0', 6 ) } )} ( interpolation = "vertex" )` } ) );
		pose( built, 0.5 );
		expect( normals( meshes( built )[ 0 ] ).slice( 0, 3 ) ).toEqual( [ 1, 0, 0 ] );
		expect( top( meshes( built )[ 0 ] ) ).toBe( 1 );

	} );

	it( 'go without normals that do not match from frame to frame, as a mesh that has none', async () => {

		for ( const last of [ 'None', every( '1, 0, 0', 4 ) ] ) {

			const built = await load( mesh( { more: `${over( 'normal3f[] normals', { 0: every( '0, 0, 1', 6 ), 24: last } )} ( interpolation = "vertex" )` } ) );
			expect( normals( meshes( built )[ 0 ] ).slice( 0, 3 ) ).toEqual( [ 0, 1, 0 ] );
			pose( built, 1 );
			expect( top( meshes( built )[ 0 ] ) ).toBe( 3 );
			expect( normals( meshes( built )[ 0 ] ) ).toContain( - 0.9487 );

		}

	} );

	it( 'say nothing about a mesh whose samples are all alike', async () => {

		const built = await load( mesh( { points: over( 'point3f[] points', { 0: sheet( 1 ), 24: sheet( 1 ) } ) } ) );
		expect( built.warnings ).toEqual( [] );
		expect( built.animations ).toHaveLength( 0 );

	} );

	it( 'play without their Ptex map, and say so', async () => {

		const built = await load( `def Material "Skin" { token outputs:ri:surface.connect = </Skin/s.outputs:out>
			def Shader "s" { uniform token info:id = "PxrSurface"\ncolor3f inputs:diffuseColor.connect = </Skin/t.outputs:resultRGB> }
			def Shader "t" { uniform token info:id = "PxrPtexture"\nasset inputs:filename = @a.ptx@ } }
			${mesh( { more: 'rel material:binding = </Skin>' } )}`, { layers: { 'a.ptx': '' } } );
		expect( built.warnings.join() ).toMatch( /not textured with Ptex/ );
		expect( built.animations ).toHaveLength( 1 );

	} );

	it( 'keep the colours of their points and corners', async () => {

		const rows = [ '(1, 0, 0)', '(0, 1, 0)', '(0, 0, 1)' ];
		const byPoint = `color3f[] primvars:displayColor = [${[ ...rows, ...rows ].join()}] ( interpolation = "vertex" )`;
		const corners = [ 0, 1, 1, 0, 1, 2, 2, 1 ].map( i => rows[ i ] ).join();
		const flat = `normal3f[] normals = ${every( '0, 1, 0', 6 )} ( interpolation = "vertex" )`;
		for ( const [ more, count ] of [[ byPoint, 6 ], [ `${flat}\ncolor3f[] primvars:displayColor = [${corners}] ( interpolation = "faceVarying" )`, 6 ],
			[ `${flat}\ncolor3f[] primvars:displayColor = [(1, 0, 0), (0, 1, 0)] ( interpolation = "uniform" )`, 8 ]] ) {

			const built = await load( mesh( { more } ) ), [ made ] = meshes( built );
			const { color, position } = made.geometry.attributes;
			expect( [ position.count, color?.count ] ).toEqual( [ count, count ] );
			pose( built, 1 );
			expect( top( made ) ).toBe( 3 );
			if ( count === 6 ) for ( const [ v, [ x ]] of points( made ).entries() ) expect( color.getComponent( v, x ) ).toBeCloseTo( 1, 2 );

		}

	} );

	it( 'keep a copy in a UDIM tile apart from one whose picture has none', async () => {

		const more = 'texCoord2f[] primvars:st = [(1, 0), (1.5, 0), (2, 0), (1, 1), (1.5, 1), (2, 1)] ( interpolation = "vertex" )';
		const copy = ( name, binding ) => `def "${name}" ( references = </M> ) { ${binding} }`;
		const built = await load( `${TILED}\n${mesh( { more, kind: 'class' } )}\n${copy( 'A', 'rel material:binding = </L>' )}\n${copy( 'B', '' )}`, TILES );
		expect( meshes( built ).map( ( { geometry } ) => Math.max( ...geometry.attributes.uv.array ) ) ).toEqual( [ 1, 2 ] );

	} );

	it( 'play a mesh a UDIM tile, smooth from one to the next', async () => {

		const more = 'texCoord2f[] primvars:st = [(0, 0), (1, 0), (2, 0), (0, 1), (1, 1), (2, 1)] ( interpolation = "vertex" )\nrel material:binding = </L>';
		const built = await load( `${TILED}\n${mesh( { more } )}`, TILES );
		const parts = meshes( built );
		expect( parts ).toHaveLength( 2 );
		for ( const part of parts ) expect( Math.max( ...part.geometry.attributes.uv.array ) ).toBe( 1 );
		for ( const time of [ 0, 0.5, 1 ] ) {

			if ( time ) pose( built, time );
			const [ a, b ] = parts.map( part => points( part ).flatMap( ( [ x, y, z ], i ) => ( x === 1 && z === 0 ? [[ y, ...normals( part ).slice( i * 3, i * 3 + 3 ) ]] : [] ) )[ 0 ] );
			expect( a ).toEqual( b );
			if ( time === 1 ) expect( a[ 1 ] ).toBeLessThan( - 0.5 );

		}

		expect( parts.map( top ) ).toEqual( [ 0, 3 ] );
		expect( built.warnings ).toEqual( [] );

	} );

} );
