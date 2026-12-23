import { describe, it, expect, vi } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { Matrix4, Vector3 } from 'three';
import { USDFiles, loadUSDScene } from '@/core/addons/archives/usd/index.js';
import { volumeFromOpenVDB } from '@/core/loaders/OpenVDB.js';

vi.mock( '@/core/loaders/OpenVDBWorker.js?worker&inline', () => ( { default: class {} } ) );

const VDB = new URL( '../../../loaders/fixtures/vdb/', import.meta.url );
const vdbs = Object.fromEntries( readdirSync( VDB ).filter( ( f ) => f.endsWith( '.vdb' ) ).map( ( f ) => [ `vdb/${f}`, f ] ) );

async function load( body, meta = 'upAxis = "Y"', layers = {}, options = {} ) {

	const texts = { 'root.usda': `#usda 1.0\n(\n${meta}\n)\n${body}\n`, ...layers };
	const reads = {};
	const files = new USDFiles( [ ...Object.keys( texts ), ...Object.keys( vdbs ) ], async ( path ) => ( reads[ path ] = ( reads[ path ] ?? 0 ) + 1, texts[ path ] ? new TextEncoder().encode( texts[ path ] ) : new Uint8Array( readFileSync( new URL( vdbs[ path ], VDB ) ) ) ) );
	const { group, warnings, animations } = await loadUSDScene( { files, entryPath: 'root.usda', resolveImage: async () => null, resolveEnvironment: async () => null, ...options } );
	group.updateMatrixWorld( true );
	const volumes = [];
	group.traverse( ( o ) => o.isVolume && volumes.push( o ) );
	return { volumes, warnings, reads, animations };

}

const field = ( as, file, grid = as, type = 'OpenVDBAsset' ) => ( path ) => `
    rel field:${as} = <${path}/${as}_asset>
    def ${type} "${as}_asset"
    {
        ${grid === null ? '' : `token fieldName = "${grid}"`}
        asset filePath${file.includes( '\n' ) ? `.timeSamples = {${file}}` : ` = @${file}@`}
    }`;
const volume = ( name, fields, extra = '', parent = '' ) => `def Volume "${name}"
{
    ${extra}${fields.map( ( f ) => f( `${parent}/${name}` ) ).join( '' )}
}`;
const MANTA = 'vdb/mantaflow.vdb';
const direct = ( file ) => volumeFromOpenVDB( new Uint8Array( readFileSync( new URL( vdbs[ file ], VDB ) ) ), { up: 'y' } ).children[ 0 ];

describe( 'USD volumes (OpenVDBAsset fields)', () => {

	it( 'reads a volume as its file read alone, placed by the prim', async () => {

		const { volumes: [ v ], warnings } = await load( volume( 'smoke', [ field( 'density', MANTA ), field( 'temperature', MANTA ), field( 'velocity', MANTA ) ],
			'double3 xformOp:translate = (1, 2, 3)\n    float3 xformOp:scale = (2, 2, 4)\n    uniform token[] xformOpOrder = ["xformOp:translate", "xformOp:scale"]' ) );
		const alone = direct( MANTA );
		expect( warnings ).toEqual( [] );
		expect( v.name ).toBe( 'smoke' );
		expect( v.grid.data ).toEqual( alone.grid.data );
		expect( v.emissionGrid.data ).toEqual( alone.emissionGrid.data );
		expect( [ v.blackbody, v.temperature, v.emissionStrength ] ).toEqual( [ true, alone.temperature, 1 ] );
		expect( v.matrixWorld.elements ).toEqual( new Matrix4().makeTranslation( 1, 2, 3 ).scale( new Vector3( 2, 2, 4 ) ).elements );

	} );

	it( 'stands a Z-up stage\'s upright, whatever wrote the file', async () => {

		const { volumes: [ v ] } = await load( volume( 'smoke', [ field( 'density', MANTA ) ] ), 'upAxis = "Z"' );
		expect( new Vector3( 0, 0, 1 ).applyMatrix4( v.matrixWorld ).toArray().map( ( n ) => Math.round( n * 1e6 ) / 1e6 + 0 ) ).toEqual( [ 0, 1, 0 ] );

	} );

	it( 'takes only the fields named, each for what its relationship says', async () => {

		// Smoke with no fire asked for; then the flame grid as the smoke.
		const { volumes: [ smoke ] } = await load( volume( 'v', [ field( 'density', MANTA ) ] ) );
		expect( smoke.emissionGrid ).toBe( null );
		const { volumes: [ flame ] } = await load( volume( 'v', [ field( 'density', MANTA, 'flame' ) ] ) );
		expect( flame.grid.data.length ).toBeLessThan( smoke.grid.data.length );
		expect( flame.emissionGrid ).toBe( null );

	} );

	it( 'takes a grid by its relationship\'s name without a fieldName, and a file\'s only grid whatever its name', async () => {

		const { volumes: [ v ] } = await load( volume( 'v', [ field( 'density', MANTA, null ) ] ) );
		expect( v.grid.data ).toEqual( direct( MANTA ).grid.data );
		expect( ( await load( volume( 'v', [ field( 'density', 'vdb/fog.vdb', 'soot' ) ] ) ) ).volumes ).toHaveLength( 1 );

	} );

	it( 'plays files over time as a sequence at the stage\'s rate', async () => {

		const samples = ( step ) => `\n${[ 1, 2, 3 ].map( ( n ) => `${n * step}: @vdb/fire_000${n}.vdb@,` ).join( '\n' )}\n`;
		const { volumes: [ v ], warnings } = await load( volume( 'fire', [ field( 'density', samples( 1 ) ), field( 'temperature', samples( 1 ) ) ] ), 'timeCodesPerSecond = 30' );
		expect( warnings ).toEqual( [] );
		expect( [ v.sequence.frameCount, v.sequence.fps ] ).toEqual( [ 3, 30 ] );
		expect( ( await load( volume( 'fire', [ field( 'temperature', samples( 2 ) ) ] ) ) ).volumes[ 0 ].sequence.fps ).toBe( 12 );
		// One file held through every sample is a still.
		const held = '\n1: @vdb/fire_0002.vdb@,\n2: @vdb/fire_0002.vdb@\n';
		expect( ( await load( volume( 'fire', [ field( 'temperature', held ) ] ) ) ).volumes[ 0 ].sequence ).toBe( null );

	} );

	it( 'puts each volume where its field prims stand, under it or elsewhere', async () => {

		const at = ( v ) => new Vector3().setFromMatrixPosition( v.matrixWorld ).toArray();
		const moved = ( x, y, z ) => `double3 xformOp:translate = (${x}, ${y}, ${z})\n        uniform token[] xformOpOrder = ["xformOp:translate"]\n`;
		const inside = ( as, xyz ) => ( path ) => field( as, MANTA )( path ).replace( /asset filePath/, `${moved( ...xyz )}        asset filePath` );
		const own = await load( volume( 'v', [ inside( 'density', [ 0, 5, 0 ] ) ], moved( 1, 0, 0 ) ) );
		expect( at( own.volumes[ 0 ] ) ).toEqual( [ 1, 5, 0 ] );
		const apart = await load( volume( 'v', [ inside( 'density', [ 0, 5, 0 ] ), field( 'temperature', MANTA ) ] ) );
		expect( [ at( apart.volumes[ 0 ] ), ...apart.warnings ] ).toEqual( [[ 0, 5, 0 ], 'USD volume "/v": its fields stand apart — all take its density\'s place' ] );

		// One field two volumes draw: it stands where it is for both.
		const shared = await load( `def Xform "a"\n{\n${moved( 7, 0, 0 )}\ndef OpenVDBAsset "d"\n{\n${moved( 0, 2, 0 )} token fieldName = "density"\n asset filePath = @${MANTA}@\n}\n}\n`
			+ [ 1, 2 ].map( ( n ) => `def Volume "v${n}"\n{\n${moved( n, n, n )} rel field:density = </a/d>\n}\n` ).join( '' ), 'upAxis = "Z"' );
		for ( const v of shared.volumes ) at( v ).forEach( ( n, k ) => expect( n ).toBeCloseTo( [ 7, 0, - 2 ][ k ], 9 ) );
		expect( shared.volumes[ 0 ].grid ).toBe( shared.volumes[ 1 ].grid );

	} );

	it( 'never gives a file\'s one grid two jobs', async () => {

		// seq_0001.vdb holds a density alone.
		const { volumes: [ v ] } = await load( volume( 'v', [ field( 'density', 'vdb/seq_0001.vdb' ), field( 'temperature', 'vdb/seq_0001.vdb' ) ] ) );
		expect( [ v.grid.data.some( ( d ) => d > 0 ), v.emissionGrid ] ).toEqual( [ true, null ] );

	} );

	it( 'holds a sample until the next, from the stage\'s start to its end', async () => {

		const steps = ( { volumes: [ v ] } ) => [ Array.from( { length: Math.round( v.sequence.duration * v.sequence.fps ) }, ( _, k ) => v.sequence.frameAt( k / v.sequence.fps ) ), v.sequence.fps, v.sequence.frameCount ];
		const run = ( ...codes ) => volume( 'fire', [ field( 'temperature', `\n${codes.map( ( t, i ) => `${t}: @vdb/fire_000${i + 1}.vdb@,` ).join( '\n' )}\n` ) ] );
		expect( steps( await load( run( 1, 2, 6 ) ) ) ).toEqual( [[ 0, 1, 1, 1, 1, 2 ], 24, 3 ] );
		expect( steps( await load( run( 3, 4, 5 ), 'startTimeCode = 1\nendTimeCode = 5' ) ) ).toEqual( [[ 0, 0, 0, 1, 2 ], 24, 3 ] );
		expect( steps( await load( run( 1, 2, 3 ), 'startTimeCode = 2\nendTimeCode = 3' ) ) ).toEqual( [[ 0, 1 ], 24, 2 ] );
		expect( steps( await load( run( 1, 2, 3 ), 'endTimeCode = 2' ) ) ).toEqual( [[ 0, 1 ], 24, 2 ] );

	} );

	it( 'plays in the stage\'s time, whatever the offset and rate of the layer it stands in', async () => {

		const body = volume( 'fire', [ field( 'density', '\n0: @vdb/seq_0001.vdb@,\n1: @vdb/seq_0002.vdb@,\n2: @vdb/seq_0003.vdb@\n' ) ] );
		const at = async ( time, meta = 'startTimeCode = 10\nendTimeCode = 20', own = '' ) => {

			const { volumes: [ { sequence } ] } = await load( `def "f" ( prepend references = @fire.usda@${time} ) { }`, meta, { 'fire.usda': `#usda 1.0\n( defaultPrim = "fire"\n${own} )\n${body}` } );
			return sequence && [ sequence.fps, Array.from( { length: Math.round( sequence.duration * sequence.fps ) }, ( _, k ) => sequence.frameAt( k / sequence.fps ) ) ];

		};

		expect( await at( ' (offset = 10)' ) ).toEqual( [ 24, [ 0, 1, 2 ]] );
		expect( await at( ' (offset = 12; scale = 2)' ) ).toEqual( [ 12, [ 0, 0, 1, 2 ]] );
		expect( await at( '', 'timeCodesPerSecond = 24', 'timeCodesPerSecond = 12' ) ).toEqual( [ 12, [ 0, 1, 2 ]] );
		expect( await at( ' (offset = 12; scale = 0)' ) ).toBe( null );

	} );

	it( 'stands beside what moves: still when asked, and not drawn where hidden at the first frame', async () => {

		const fire = ( extra ) => `def Xform "g" { ${extra}\n${volume( 'fire', [ field( 'density', '\n1: @vdb/seq_0001.vdb@,\n2: @vdb/seq_0002.vdb@\n' ) ], '', '/g' )} }`;
		const slide = 'double3 xformOp:translate.timeSamples = { 1: (0, 0, 0), 2: (1, 0, 0) }\nuniform token[] xformOpOrder = ["xformOp:translate"]';
		const seen = ( first, then ) => `token visibility.timeSamples = { 1: "${first}", 2: "${then}" }`;
		const meta = 'startTimeCode = 1\nendTimeCode = 2';
		const moving = await load( fire( slide ), meta );
		expect( moving.volumes[ 0 ].sequence.frameCount ).toBe( 2 );
		expect( moving.warnings.join() ).toMatch( /volumes that move/ );
		for ( const m of [ meta, 'upAxis = "Y"' ] ) expect( ( await load( fire( slide ), m, {}, { animation: false } ) ).volumes[ 0 ].sequence ).toBe( null );
		expect( ( await load( fire( seen( 'inherited', 'invisible' ) ), meta ) ).volumes ).toHaveLength( 1 );
		const hidden = await load( fire( seen( 'invisible', 'inherited' ) ), meta );
		expect( [ hidden.volumes.length, hidden.warnings ] ).toEqual( [ 0, []] );

	} );

	it( 'plays on without files that are missing, saying how many', async () => {

		const samples = [ 'gone_1', 'fire_0001', 'gone_3', 'fire_0002' ].map( ( n, i ) => `${i + 1}: @vdb/${n}.vdb@,` ).join( '\n' );
		const { volumes: [ v ], warnings } = await load( volume( 'fire', [ field( 'temperature', `\n${samples}\n` ) ] ) );
		expect( Array.from( { length: 3 }, ( _, k ) => v.sequence.frameAt( k / 24 ) ) ).toEqual( [ 0, 0, 1 ] );
		expect( warnings ).toEqual( [ 'USD volume "/fire": 2 of its 4 files not found (the first is "vdb/gone_1.vdb") — the one before each is held' ] );

	} );

	it( 'keeps a field that starts later than the density, in the same files', async () => {

		const at = ( from ) => `\n${[ 1, 2, 3 ].filter( ( n ) => n >= from ).map( ( n ) => `${n}: @vdb/fire_000${n}.vdb@,` ).join( '\n' )}\n`;
		const { volumes: [ v ], warnings } = await load( volume( 'fire', [ field( 'density', at( 1 ) ), field( 'temperature', at( 2 ) ) ] ) );
		expect( warnings ).toEqual( [] );
		expect( [ v.sequence.frameCount, v.blackbody, !! v.emissionGrid ] ).toEqual( [ 3, true, true ] );

		// Its grid is not in the first file at all.
		const files = '\n1: @vdb/seq_0001.vdb@,\n2: @vdb/fire_0002.vdb@\n';
		const { volumes: [ late ] } = await load( volume( 'fire', [ field( 'density', files ), field( 'temperature', files ) ] ) );
		expect( [ late.blackbody, !! late.emissionGrid ] ).toEqual( [ true, true ] );

	} );

	it( 'reads samples over a default beside them, and an instanceable volume', async () => {

		const both = volume( 'v', [ ( path ) => `${field( 'density', '\n1: @vdb/seq_0002.vdb@\n' )( path ).replace( /asset filePath/, 'asset filePath = @gone.vdb@\n        asset filePath' )}` ] );
		expect( ( await load( both ) ).volumes ).toHaveLength( 1 );
		expect( ( await load( volume( 'v', [ field( 'density', MANTA ) ] ).replace( 'def Volume "v"', 'def Volume "v" ( instanceable = true )' ) ) ).volumes ).toHaveLength( 1 );

	} );

	it( 'reads no file past the sixteenth volume, and one shared by many once', async () => {

		const many = ( file ) => Array.from( { length: 18 }, ( _, i ) => volume( `v${i}`, [ field( 'density', MANTA, file( i ) ) ] ) ).join( '\n' );
		const same = await load( many( () => 'density' ) );
		expect( [ same.volumes.length, new Set( same.volumes.map( ( v ) => v.grid ) ).size, same.reads[ MANTA ] ] ).toEqual( [ 16, 1, 1 ] );
		// Different asks of the same file are volumes of their own (none of these grids is there).
		const apart = await load( many( ( i ) => `density${i}` ) );
		expect( apart.reads[ MANTA ] ).toBe( 16 );

	} );

	it( 'places instanced copies, nested and scattered, sharing their voxels', async () => {

		const asset = { 'cloud.usda': `#usda 1.0\n( defaultPrim = "cloud" )\ndef Xform "cloud"\n{\n${volume( 'v', [ field( 'density', MANTA ) ], 'double3 xformOp:translate = (0, 1, 0)\n    uniform token[] xformOpOrder = ["xformOp:translate"]', '/cloud' )}\n}\n` };
		const copy = ( name, x ) => `def Xform "${name}" ( instanceable = true prepend references = @cloud.usda@ )\n{\n    double3 xformOp:translate = (${x}, 0, 0)\n    uniform token[] xformOpOrder = ["xformOp:translate"]\n}\n`;
		const { volumes } = await load( copy( 'a', 5 ) + copy( 'b', 9 ), undefined, asset );
		expect( volumes.map( ( v ) => new Vector3().setFromMatrixPosition( v.matrixWorld ).toArray() ) ).toEqual( [[ 5, 1, 0 ], [ 9, 1, 0 ]] );
		expect( volumes[ 0 ].grid ).toBe( volumes[ 1 ].grid );

		const n = 20;
		const scattered = await load( `def PointInstancer "p"\n{\n    int[] protoIndices = [${Array( n ).fill( 0 )}]\n    point3f[] positions = [${Array.from( { length: n }, ( _, i ) => `(${i}, 0, 0)` )}]\n    rel prototypes = </p/protos/c>\n    def "protos"\n    {\n        def Xform "c" ( prepend references = @cloud.usda@ )\n        {\n        }\n    }\n}\n`, undefined, asset );
		expect( scattered.volumes ).toHaveLength( 16 );
		expect( scattered.volumes[ 3 ].matrixWorld.elements.slice( 12, 15 ) ).toEqual( [ 3, 1, 0 ] );
		expect( scattered.warnings.filter( ( w ) => /past the first 16/.test( w ) ) ).toHaveLength( 1 );

	} );

	it( 'skips hidden volumes and says what it cannot read', async () => {

		expect( ( await load( volume( 'v', [ field( 'density', MANTA ) ], 'token visibility = "invisible"\n' ) ) ).volumes ).toEqual( [] );
		const said = async ( ...fields ) => {

			const { volumes, warnings } = await load( volume( 'v', fields ) );
			return [ volumes.length, ...warnings ];

		};

		expect( await said( field( 'density', 'gone.vdb' ) ) ).toEqual( [ 0, 'USD volume file "gone.vdb" not found' ] );
		expect( await said( field( 'density', 'a.f3d', 'density', 'Field3DAsset' ) ) ).toEqual( [ 0, 'USD Field3DAsset volume fields are not read (OpenVDBAsset is)' ] );
		expect( await said( field( 'density', MANTA, 'nothing' ) ) ).toEqual( [ 0, expect.stringMatching( /USD volume "\/v": VDB: "v" has no density.*its grids: .*density/ ) ] );
		expect( await said( field( 'temperature', 'vdb/fire_0001.vdb' ), field( 'density', MANTA ) ) ).toEqual( [ 1, 'USD volume "/v": temperature in other files than its density — not read' ] );

	} );

} );
