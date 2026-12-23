import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { USDFiles, USDStage } from '@/core/addons/archives/usd/USDStage.js';
import { parseUSDA } from '@/core/addons/archives/usd/USDText.js';

/** A stage over in-memory text layers. */
async function stageOf( layers, root = 'scene/root.usda', { omitted = [] } = {} ) {

	const encoder = new TextEncoder();
	const files = new USDFiles( Object.keys( layers ), async path => encoder.encode( layers[ path ] ), { omitted } );
	const warnings = [];
	const stage = new USDStage( files, { warn: m => warnings.push( m ) } );
	await stage.open( root );
	return { stage, warnings };

}

const usda = body => `#usda 1.0\n${body}\n`;

// Moana's layout: an element places copies of an instance, which references its materials and geometry; the geometry
// pays a variant-holding model in; the element picks the variant for one copy with an `over`.
const ELEMENT = {
	'scene/root.usda': usda( `(
    defaultPrim = "island"
)
def Xform "island"
{
    def Xform "rocks" ( prepend references = @./elements/rocks/element.usda@</rocks> )
    {
    }
}` ),
	'scene/elements/rocks/element.usda': usda( `(
    defaultPrim = "rocks"
)
def Xform "rocks"
{
    def Xform "rocks1" ( payload = @./instance.usda@</rocks> )
    {
        over "geometry" ( variants = { string model = "big" } )
        {
        }
    }
    def Xform "rocks2" ( instanceable = true
        payload = @./instance.usda@</rocks> )
    {
    }
    def Xform "rocks3" ( instanceable = true
        payload = @./instance.usda@</rocks> )
    {
        matrix4d xformOp:transform = ( (1, 0, 0, 0), (0, 1, 0, 0), (0, 0, 1, 0), (5, 0, 0, 1) )
    }
}` ),
	'scene/elements/rocks/instance.usda': usda( `(
    defaultPrim = "rocks"
)
def Xform "rocks" ( prepend references = [ @./materials.usda@, @./geometry.usda@ ] )
{
}` ),
	'scene/elements/rocks/materials.usda': usda( `(
    defaultPrim = "rocks"
)
def Scope "rocks"
{
    def Scope "materials"
    {
        def Material "stone" ( prepend references = @../../materials/base.usda@</Base> )
        {
            color3f inputs:baseColor = (0.5, 0.4, 0.3)
        }
    }
    over "geometry"
    {
        over "rock"
        {
            rel material:binding = </rocks/materials/stone>
        }
    }
}` ),
	'scene/elements/rocks/geometry.usda': usda( `(
    defaultPrim = "rocks"
)
def Xform "rocks"
{
    def Xform "geometry" ( prepend payload = @./model.usda@</rocks/geometry> )
    {
    }
}` ),
	'scene/elements/rocks/model.usda': usda( `def Xform "rocks"
{
    def Xform "geometry" (
        variants = { string model = "small" }
        prepend variantSets = "model"
    )
    {
        variantSet "model" = {
            "small" {
                def Mesh "rock"
                {
                    point3f[] points = [(0, 0, 0), (1, 0, 0), (0, 1, 0)]
                }
            }
            "big" {
                def Mesh "rock"
                {
                    point3f[] points = [(0, 0, 0), (9, 0, 0), (0, 9, 0)]
                }
            }
        }
    }
}` ),
	'scene/materials/base.usda': usda( `class "_class_Base"
{
    float inputs:roughness = 0.75
}
def Material "Base" ( prepend inherits = </_class_Base> )
{
    color3f inputs:baseColor = (1, 0, 0)
    float inputs:metallic = 0
    token outputs:surface.connect = </Base/shader.outputs:surface>
    def Shader "shader"
    {
        uniform token info:id = "UsdPreviewSurface"
        color3f inputs:diffuseColor.connect = </Base.inputs:baseColor>
    }
}` ),
};

describe( 'USD composition', () => {

	it( 'follows references, a list of them, payloads and variants to the geometry', async () => {

		const { stage, warnings } = await stageOf( ELEMENT );
		const rock = await stage.primAt( '/island/rocks/rocks2/geometry/rock' );
		expect( rock.typeName ).toBe( 'Mesh' );
		expect( rock.isDefined ).toBe( true );
		expect( Array.from( rock.value( 'points' ) ) ).toEqual( [ 0, 0, 0, 1, 0, 0, 0, 1, 0 ] );
		expect( warnings ).toEqual( [] );

	} );

	it( 'lets a stronger site select a variant set a referenced layer defines', async () => {

		const { stage } = await stageOf( ELEMENT );
		const rock = await stage.primAt( '/island/rocks/rocks1/geometry/rock' );
		expect( rock.value( 'points' )[ 3 ] ).toBe( 9 );

	} );

	it( 'maps a relationship a referenced layer authors into the stage\'s namespace', async () => {

		const { stage } = await stageOf( ELEMENT );
		const rock = await stage.primAt( '/island/rocks/rocks1/geometry/rock' );
		expect( rock.targets( 'material:binding' ) ).toEqual( [ '/island/rocks/rocks1/materials/stone' ] );

	} );

	it( 'reads values through references, local opinions first, and through inherits', async () => {

		const { stage } = await stageOf( ELEMENT );
		const stone = await stage.primAt( '/island/rocks/rocks1/materials/stone' );
		expect( stone.value( 'inputs:baseColor' ) ).toEqual( [ 0.5, 0.4, 0.3 ] );
		expect( stone.value( 'inputs:metallic' ) ).toBe( 0 );
		expect( stone.value( 'inputs:roughness' ) ).toBe( 0.75 );
		const shader = await stage.primAt( '/island/rocks/rocks1/materials/stone/shader' );
		expect( shader.connections( 'inputs:diffuseColor' ) ).toEqual( [ '/island/rocks/rocks1/materials/stone.inputs:baseColor' ] );

	} );

	it( 'gives prims composed from the same arcs one prototype key, whatever each copy overrides', async () => {

		const { stage } = await stageOf( ELEMENT );
		const [ a, b, c ] = await Promise.all( [ 'rocks1', 'rocks2', 'rocks3' ].map( n => stage.primAt( `/island/rocks/${n}` ) ) );
		expect( b.instanceKey() ).toBe( c.instanceKey() );
		// An instance's opinions below itself are not composed into its prototype, as in OpenUSD.
		expect( a.instanceKey() ).toBe( b.instanceKey() );
		expect( ( await stage.primAt( '/island/rocks' ) ).instanceKey() ).not.toBe( b.instanceKey() );

	} );

	it( 'composes sublayers, the stronger first', async () => {

		const { stage } = await stageOf( {
			'root.usda': usda( `(
    subLayers = [ @./base.usda@ ]
)
over "thing"
{
    float size = 2
}` ),
			'base.usda': usda( `def Sphere "thing"
{
    float size = 1
    float other = 3
}` ),
		}, 'root.usda' );
		const thing = await stage.primAt( '/thing' );
		expect( thing.typeName ).toBe( 'Sphere' );
		expect( thing.value( 'size' ) ).toBe( 2 );
		expect( thing.value( 'other' ) ).toBe( 3 );

	} );

	it( 'skips an arc to a missing file with a warning, and one to a part left out quietly, counted', async () => {

		const { stage, warnings } = await stageOf( {
			'root.usda': usda( `def Xform "a" ( prepend references = @./gone.usda@ )
{
}
def Xform "b" ( prepend references = @./left/out.usda@ )
{
}` ),
		}, 'root.usda', { omitted: [ 'left/out.usda' ] } );
		expect( await stage.primAt( '/a' ) ).not.toBeNull();
		expect( await stage.primAt( '/b' ) ).not.toBeNull();
		expect( warnings ).toEqual( [ 'USD reference "./gone.usda" (from "root.usda") not found — skipped' ] );
		expect( stage.omittedArcs ).toBe( 1 );

	} );

	it( 'stops a composition cycle instead of recursing', async () => {

		const { stage, warnings } = await stageOf( {
			'root.usda': usda( `def Xform "a" ( prepend references = @./b.usda@</b> )
{
}` ),
			'b.usda': usda( `def Xform "b" ( prepend references = @./root.usda@</a> )
{
}` ),
		}, 'root.usda' );
		expect( ( await stage.primAt( '/a' ) ).isDefined ).toBe( true );
		expect( warnings.some( w => w.includes( 'cycle' ) ) ).toBe( true );

	} );

	it( 'leaves out an arc to a prim above or below itself, which would never end', async () => {

		const both = ( body ) => ( { 'root.usda': usda( body ) } );
		for ( const [ body, path ] of [
			[ 'def Xform "a" { def Xform "b" ( inherits = </a> ) { def Xform "c" { } } }', '/a/b' ],
			[ 'def Xform "a" { def Xform "b" ( references = </a> ) { def Xform "c" { } } }', '/a/b' ],
			[ 'def Xform "a" ( specializes = </a/b> ) { def Xform "b" { def Xform "c" { } } }', '/a' ],
			[ 'def Xform "a" { def Xform "b" ( variants = { string v = "on" }\nprepend variantSets = "v" ) { def Xform "c" { }\nvariantSet "v" = { "on" ( payload = </a> ) { } } } }', '/a/b' ],
		] ) {

			const { stage, warnings } = await stageOf( both( body ), 'root.usda' );
			const count = async ( prim ) => {

				let n = 1;
				for ( const name of prim.childNames() ) n += await count( await stage.child( prim, name ) );
				return n;

			};

			expect( await count( await stage.primAt( '/a' ) ) ).toBe( 3 );
			expect( ( await stage.primAt( path ) ).isDefined ).toBe( true );
			expect( warnings ).toHaveLength( 1 );
			expect( warnings[ 0 ] ).toMatch( /composition cycle/ );

		}

	} );

	it( 'sees a cycle that two prims make through their children', async () => {

		const { stage, warnings } = await stageOf( { 'root.usda': usda( `def Xform "a" { def Xform "x" ( inherits = </b> ) { } }
			def Xform "b" { def Xform "y" ( inherits = </a> ) { } }` ) }, 'root.usda' );
		expect( ( await stage.primAt( '/a/x/y' ) ).childNames() ).toEqual( [] );
		expect( warnings ).toHaveLength( 1 );

	} );

	describe( 'a class an asset follows', () => {

		const chair = ( how, own = '' ) => usda( `class "_chair" { custom int seat = 1\ncustom int legs = 1 }
			def Xform "Chair" ( ${how} ) { ${own} }` );
		const at = async ( layers, path, name ) => ( await ( await stageOf( layers, 'root.usda' ) ).stage.primAt( path ) ).value( name );

		it( 'is restyled by the scene that brings the asset in, over what the asset says', async () => {

			const layers = {
				'root.usda': usda( `class "_chair" { custom int legs = 3\ncustom int seat = 3 }
					def Xform "A" ( references = @chair.usda@</Chair> ) { }
					def Xform "B" ( payload = @chair.usda@</Chair> ) { custom int legs = 4 }` ),
				'chair.usda': chair( 'inherits = </_chair>', 'custom int legs = 2' ),
			};
			expect( await at( layers, '/A', 'legs' ) ).toBe( 3 );
			expect( await at( layers, '/A', 'seat' ) ).toBe( 3 );
			expect( await at( layers, '/B', 'legs' ) ).toBe( 4 );

		} );

		it( 'is weaker than the asset where it is specialized, the scene\'s word before the asset\'s', async () => {

			const layers = {
				'root.usda': usda( `class "_chair" { custom int legs = 3\ncustom int seat = 3 }
					def Xform "A" ( references = @chair.usda@</Chair> ) { }` ),
				'chair.usda': chair( 'specializes = </_chair>', 'custom int legs = 2' ),
			};
			expect( await at( layers, '/A', 'legs' ) ).toBe( 2 );
			expect( await at( layers, '/A', 'seat' ) ).toBe( 3 );

		} );

		it( 'goes up through a layer that does not write it', async () => {

			expect( await at( {
				'root.usda': usda( 'class "_chair" { custom int seat = 5 }\ndef Xform "A" ( references = @room.usda@</Room> ) { }' ),
				'room.usda': usda( 'def Xform "Room" { def Xform "Seat" ( references = @chair.usda@</Chair> ) { } }' ),
				'chair.usda': chair( 'inherits = </_chair>' ),
			}, '/A/Seat', 'seat' ) ).toBe( 5 );

		} );

		const TABLE = usda( `def Xform "Table" { class "_leg" { custom int long = 1 }
			def Xform "L" ( instanceable = true\ninherits = </Table/_leg> ) { custom int thick = 1 }
			def Xform "R" ( inherits = </Table/_leg> ) { custom int long = 2 } }` );

		it( 'inside the asset is the one in that copy of it', async () => {

			const layers = {
				'root.usda': usda( `def Xform "A" ( references = @table.usda@</Table> ) { over "_leg" { custom int long = 9 } }
					def Xform "B" ( references = @table.usda@</Table> ) { }` ),
				'table.usda': TABLE,
			};
			expect( await at( layers, '/A/L', 'long' ) ).toBe( 9 );
			expect( await at( layers, '/A/R', 'long' ) ).toBe( 9 );
			expect( await at( layers, '/B/L', 'long' ) ).toBe( 1 );
			// The asset's own class, reached through the scene, is no stronger than it was.
			expect( await at( layers, '/B/R', 'long' ) ).toBe( 2 );

		} );

		it( 'keeps copies alike, but for one whose class the scene writes', async () => {

			const { stage } = await stageOf( {
				'root.usda': usda( `${[ 'A', 'B' ].map( n => `def Xform "${n}" ( references = @table.usda@</Table> ) { }` ).join( '\n' )}
					def Xform "C" ( references = @table.usda@</Table> ) { over "_leg" { custom int long = 9 } }` ),
				'table.usda': TABLE,
			}, 'root.usda' );
			const [ a, b, c ] = await Promise.all( [ 'A', 'B', 'C' ].map( async n => ( await stage.primAt( `/${n}/L` ) ).instanceKey() ) );
			expect( a ).toBe( b );
			expect( c ).not.toBe( a );

		} );

		it( 'is followed from a variant and by a class of its own', async () => {

			const layers = {
				'root.usda': usda( `class "_wood" { custom int grain = 7 }\nclass "_old" { custom int age = 80 }
					def Xform "A" ( references = @chair.usda@</Chair> ) { }` ),
				'chair.usda': usda( `class "_old" { custom int age = 50 }\nclass "_wood" ( inherits = </_old> ) { custom int grain = 1 }
					def Xform "Chair" ( variants = { string look = "wood" }\nprepend variantSets = "look" ) {
						variantSet "look" = { "wood" ( inherits = </_wood> ) { } } }` ),
			};
			expect( await at( layers, '/A', 'grain' ) ).toBe( 7 );
			expect( await at( layers, '/A', 'age' ) ).toBe( 80 );

		} );

		it( 'is left out without a word where the scene\'s class is what brings the asset in', async () => {

			const { stage, warnings } = await stageOf( {
				'root.usda': usda( 'def Xform "_chair" ( references = @chair.usda@</Chair> ) { custom int seat = 3 }' ),
				'chair.usda': chair( 'inherits = </_chair>' ),
			}, 'root.usda' );
			expect( ( await stage.primAt( '/_chair' ) ).value( 'legs' ) ).toBe( 1 );
			expect( warnings ).toEqual( [] );

		} );

		it( 'reaches the parts of an asset, and one brought in by a part', async () => {

			const layers = {
				'root.usda': usda( `class "_chair" { def Xform "Leg" { custom int long = 6 } }
					def Xform "A" ( references = @chair.usda@</Chair> ) { }
					def Xform "B" ( references = @chair.usda@</Chair/Leg> ) { }` ),
				'chair.usda': usda( `class "_chair" { def Xform "Leg" { custom int long = 1 } }
					def Xform "Chair" ( inherits = </_chair> ) { def Xform "Leg" { custom int long = 2 } }` ),
			};
			expect( await at( layers, '/A/Leg', 'long' ) ).toBe( 6 );
			expect( await at( layers, '/B', 'long' ) ).toBe( 6 );

		} );

		it( 'is counted once in a layer that references itself', async () => {

			const { stage } = await stageOf( { 'root.usda': usda( `class "_chair" { custom int seat = 1 }
				def Xform "Chair" ( inherits = </_chair> ) { custom int seat = 2 }
				def Xform "A" ( references = </Chair> ) { }` ) }, 'root.usda' );
			const a = await stage.primAt( '/A' );
			expect( a.value( 'seat' ) ).toBe( 2 );
			expect( a.sites ).toHaveLength( 3 );

		} );

		it( 'does not hide an asset for being a class, but hides what is a class above it', async () => {

			const set = usda( 'def Xform "Set" { def Xform "One" ( references = @chair.usda@</Chair> ) { } }' );
			for ( const how of [ 'inherits', 'specializes' ] ) {

				const { stage } = await stageOf( {
					'root.usda': usda( `class "_chair" { custom int seat = 3 }\ndef Xform "Set" ( references = @set.usda@</Set> ) { }
						over "Two" ( references = @chair.usda@</Chair> ) { }` ),
					'set.usda': set, 'chair.usda': chair( `${how} = </_chair>` ),
				}, 'root.usda' );
				for ( const path of [ '/Set/One', '/Two' ] ) {

					const prim = await stage.primAt( path );
					expect( prim.value( 'seat' ) ).toBe( 3 );
					expect( prim.isDefined ).toBe( true );

				}

			}

			const { stage } = await stageOf( { 'root.usda': usda( `class "_a" { class "b" ( inherits = </_d> ) { } }\nclass "_c" { }\ndef Xform "_d" { }
				def Xform "A" ( inherits = </_a> ) { }
				over "C" ( inherits = </_c> ) { }` ) }, 'root.usda' );
			for ( const path of [ '/A/b', '/C', '/_c' ] ) expect( ( await stage.primAt( path ) ).isDefined, path ).toBe( false );

		} );

		it( 'is counted once however deep the assets are in one another', async () => {

			const deep = 8, layers = { 'root.usda': usda( `${Array.from( { length: deep }, ( _, i ) => `class "_c${i}" { }` ).join( '\n' )}\ndef Xform "A" ( references = @a0.usda@</X> ) { }` ) };
			for ( let i = 0; i < deep; i ++ ) layers[ `a${i}.usda` ] = usda( `class "_c${i}" { }\ndef Xform "X" ( inherits = </_c${i}> ) { ${i + 1 < deep ? `def Xform "n" ( references = @a${i + 1}.usda@</X> ) { }` : ''} }` );
			const { stage, warnings } = await stageOf( layers, 'root.usda' );
			const prim = await stage.primAt( `/A${'/n'.repeat( deep - 1 )}` );
			// Its own, the arc that brings it in, its class there and in the scene.
			expect( prim.sites ).toHaveLength( 4 );
			expect( warnings ).toEqual( [] );

		} );

		it( 'keeps a copy placed directly and one inside another asset alike', async () => {

			const table = usda( `def Xform "Table" { class "_leg" { }\ndef Xform "L" ( instanceable = true\ninherits = </Table/_leg> ) { def Xform "part" { } } }` );
			const { stage } = await stageOf( {
				'root.usda': usda( 'def Xform "A" ( references = @table.usda@</Table> ) { }\ndef Xform "R" ( references = @room.usda@</Room> ) { }' ),
				'room.usda': usda( 'def Xform "Room" { def Xform "T" ( references = @table.usda@</Table> ) { } }' ), 'table.usda': table,
			}, 'root.usda' );
			expect( ( await stage.primAt( '/R/T/L' ) ).instanceKey() ).toBe( ( await stage.primAt( '/A/L' ) ).instanceKey() );

		} );

		it( 'reads the same once what came before is released', async () => {

			const { stage } = await stageOf( {
				'root.usda': usda( 'def Xform "S" ( references = @set.usda@</Set> ) { }' ),
				'set.usda': usda( `def Xform "Protos" { class "_rock" { custom int x = 1 }\ndef Xform "Rock" ( inherits = </Protos/_rock> ) { custom int x = 2 } }
					def Xform "Set" { ${[ 'R1', 'R2' ].map( ( n ) => `def Xform "${n}" ( references = @./set.usda@</Protos/Rock> ) { }` ).join( '\n' )} }` ),
			}, 'root.usda' );
			const set = await stage.primAt( '/S' ), one = await stage.child( set, 'R1' );
			stage.release();
			const two = await stage.child( set, 'R2' );
			expect( [ one.value( 'x' ), two.value( 'x' ) ] ).toEqual( [ 2, 2 ] );
			expect( two.instanceKey() ).toBe( one.instanceKey() );

		} );

		it( 'stops with a warning where classes lead to one another without end, the asset kept', async () => {

			const deep = 10, layers = { 'root.usda': usda( 'def Xform "A" ( references = @a0.usda@</X> ) { }' ) };
			for ( let i = 0; i < deep; i ++ ) layers[ `a${i}.usda` ] = usda( `def Xform "X" { class "_c" { custom int seat = ${i} }
				def Xform "n" ( inherits = </X/_c>\n${i + 1 < deep ? `references = @a${i + 1}.usda@</X>` : ''} ) { } }` );
			const { stage, warnings } = await stageOf( layers, 'root.usda' );
			const prim = await stage.primAt( `/A${'/n'.repeat( deep )}` );
			expect( prim.isDefined ).toBe( true );
			expect( prim.value( 'seat' ) ).toBe( deep - 1 );
			expect( warnings ).toEqual( [ expect.stringMatching( /too many times/ ) ] );

		} );

		it( 'is weaker from the prim than from its variant where both specialize one', async () => {

			expect( await at( { 'root.usda': usda( `def Xform "Base" { custom int x = 1 }\ndef Xform "Red" { custom int x = 2 }
				def Xform "M" ( specializes = </Base>\nvariants = { string look = "red" }\nprepend variantSets = "look" ) { variantSet "look" = { "red" ( specializes = </Red> ) { } } }` ) }, '/M', 'x' ) ).toBe( 2 );

		} );

		it( 'may choose a variant of the asset', async () => {

			expect( await at( {
				'root.usda': usda( 'class "_chair" ( variants = { string size = "big" } ) { }\ndef Xform "A" ( references = @chair.usda@</Chair> ) { }' ),
				'chair.usda': chair( 'inherits = </_chair>\nvariants = { string size = "small" }\nprepend variantSets = "size"', `variantSet "size" = {
					"small" { custom int high = 1 }\n"big" { custom int high = 2 } }` ),
			}, '/A', 'high' ) ).toBe( 2 );

		} );

	} );

	it( 'keeps the scene\'s own time for a class it restyles, the asset\'s for the rest', async () => {

		const samples = ( name, [ a, b ], end = 10 ) => `double ${name}.timeSamples = { 0: ${a}, ${end}: ${b} }`;
		const { stage } = await stageOf( {
			'scene/root.usda': usda( `class "_C"\n{\n${samples( 'size', [ 7, 8 ], 20 )}\n}\ndef Xform "W" ( prepend references = @asset.usda@ ( offset = 10; scale = 2 ) )\n{\n}` ),
			'scene/asset.usda': usda( `( defaultPrim = "A" )\nclass "_C"\n{\n${samples( 'size', [ 1, 2 ] )}\n${samples( 'own', [ 5, 6 ] )}\n}
def Xform "A" ( prepend inherits = </_C>\nvariants = { string v = "x" }\nprepend variantSets = "v" )\n{\nvariantSet "v" = {\n"x" {\n${samples( 'pick', [ 3, 4 ] )}\n}\n}\n}` ),
		} );
		const prim = await stage.primAt( '/W' );
		const played = ( name ) => [ ...prim.timeline( name ).times ].map( ( t ) => [ t, prim.timeline( name ).held( t ) ] );
		expect( [ 'size', 'own', 'pick' ].map( played ) ).toEqual( [[[ 0, 7 ], [ 20, 8 ]], [[ 10, 5 ], [ 30, 6 ]], [[ 10, 3 ], [ 30, 4 ]]] );

	} );

	it( 'takes no sibling, namesake or other layer\'s prim for a cycle', async () => {

		const { stage, warnings } = await stageOf( {
			'root.usda': usda( `def Xform "a" { def Xform "b" ( inherits = </a/bb> ) { }
				def Xform "bb" { def Xform "c" ( references = @b.usda@</a> ) { } } }
				def Xform "d" ( references = @b.usda@</a> ) { }` ),
			'b.usda': usda( 'def Xform "a" { def Xform "leaf" { } }' ),
		}, 'root.usda' );
		expect( await stage.primAt( '/a/b/c/leaf' ) ).not.toBeNull();
		expect( await stage.primAt( '/d/leaf' ) ).not.toBeNull();
		expect( warnings ).toEqual( [] );

	} );

	// fixtures/compose: one attribute per arc and some each arc competes for; flat.usda is OpenUSD's composition of it
	// (`usdcat --flatten root.usda -o flat.usda`, its doc line naming the local path removed).
	it( 'composes every kind of arc in the strength order OpenUSD does', async () => {

		const dir = new URL( './fixtures/compose/', import.meta.url );
		const names = [ 'root.usda', 'strong.usda', 'weak.usda', ...[ 'asset', 'other', 'late', 'payload', 'group', 'variantref' ].map( n => `lib/${n}.usda` ) ];
		const warnings = [];
		const stage = new USDStage( new USDFiles( names, async p => readFileSync( new URL( p, dir ) ) ), { warn: m => warnings.push( m ) } );
		await stage.open( 'root.usda' );
		const flat = parseUSDA( readFileSync( new URL( 'flat.usda', dir ), 'utf8' ), 'flat.usda' );

		const composed = async ( path, spec, out = {} ) => {

			const prim = await stage.primAt( path );
			out[ path ] = {
				type: prim.typeName, children: prim.childNames().slice().sort(),
				values: Object.fromEntries( prim.propertyNames().slice().sort().map( n => [ n, prim.value( n ) ] ) ),
			};
			for ( const name of spec.children?.keys() ?? [] ) await composed( `${path}/${name}`, spec.children.get( name ), out );
			return out;

		};

		const expected = ( path, spec, out = {} ) => {

			out[ path ] = {
				type: spec.typeName, children: [ ...( spec.children?.keys() ?? [] ) ].sort(),
				values: Object.fromEntries( [ ...( spec.props ?? [] ) ].sort( ( a, b ) => ( a[ 0 ] < b[ 0 ] ? - 1 : 1 ) ).map( ( [ n, p ] ) => [ n, p.value ] ) ),
			};
			for ( const [ name, child ] of spec.children ?? [] ) expected( `${path}/${name}`, child, out );
			return out;

		};

		for ( const [ name, spec ] of flat.root.children ) expect( await composed( `/${name}`, spec ) ).toEqual( expected( `/${name}`, spec ) );
		expect( warnings ).toEqual( [] );

	} );

} );
