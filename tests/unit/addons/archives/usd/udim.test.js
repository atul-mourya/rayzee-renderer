import { describe, it, expect, vi } from 'vitest';
import { DataTexture, ClampToEdgeWrapping, RepeatWrapping, MirroredRepeatWrapping, Vector2 } from 'three';

vi.hoisted( () => {

	globalThis.ProgressEvent ??= class extends Event {};

} );
import { USDFiles, loadUSDScene, materialXSettings, setMaterialXSetting } from '@/core/addons/archives/usd/index.js';

// Each tile's red, so a picture says which file it came from.
const RED = { 1001: 40, 1002: 80, 1011: 120, 1013: 160 };
const tileIn = ( path ) => Number( path.match( /(1\d{3})/ )?.[ 1 ] ?? 1001 + ( path.match( /u(\d+)_v(\d+)/ ) ?? [ 0, 1, 1 ] ).slice( 1 ).reduce( ( s, v, i ) => s + ( v - 1 ) * ( i ? 10 : 1 ), 0 ) );

async function load( usda, images, options = {} ) {

	const read = [];
	const layers = { 'root.usda': `#usda 1.0\n${usda}\n` };
	const files = new USDFiles( [ ...Object.keys( layers ), ...images ], async ( path ) => ( layers[ path ] ? new TextEncoder().encode( layers[ path ] ) : null ) );
	const { group, warnings } = await loadUSDScene( {
		files, entryPath: 'root.usda',
		resolveImage: async ( path ) => {

			read.push( path );
			// Black in its last column, so a tile read past its edge shows.
			const texture = new DataTexture( new Uint8Array( 16 * 16 * 4 ).map( ( _, i ) => ( ( i >> 2 ) % 16 === 15 ? 0 : RED[ tileIn( path ) ] ?? 200 ) ), 16, 16 );
			texture.name = path;
			return texture;

		},
		resolveEnvironment: async () => null,
		...options,
	} );
	const meshes = [];
	group.traverse( ( o ) => o.isMesh && meshes.push( o ) );
	return { meshes, warnings, read };

}

/** Quads of one unit on x, each a unit of uv from `corners` (its lower left), sharing no vertex. */
function quads( corners, material = 'M', extra = '' ) {

	const st = corners.flatMap( ( [ u, v ] ) => [[ u, v ], [ u + 1, v ], [ u + 1, v + 1 ], [ u, v + 1 ]] );
	const points = corners.flatMap( ( _, i ) => [[ i, 0, 0 ], [ i + 1, 0, 0 ], [ i + 1, 1, 0 ], [ i, 1, 0 ]] );
	const list = ( a ) => a.map( ( p ) => `(${p.join( ', ' )})` ).join( ', ' );
	return `
    int[] faceVertexCounts = [${corners.map( () => 4 ).join( ', ' )}]
    int[] faceVertexIndices = [${points.map( ( _, i ) => i ).join( ', ' )}]
    point3f[] points = [${list( points )}]
    texCoord2f[] primvars:st = [${list( st )}] (
        interpolation = "faceVarying"
    )
    rel material:binding = </${material}>${extra}`;

}

const preview = ( file, extra = '', transform = '' ) => `def Material "M"
{
    token outputs:surface.connect = </M/S.outputs:surface>
    def Shader "S"
    {
        uniform token info:id = "UsdPreviewSurface"
        color3f inputs:diffuseColor.connect = </M/T.outputs:rgb>${extra}
        token outputs:surface
    }
    def Shader "T"
    {
        uniform token info:id = "UsdUVTexture"
        asset inputs:file = @${file}@
        float4 inputs:fallback = (0.5, 0.25, 0.125, 1)
        token inputs:wrapS = "repeat"
        token inputs:wrapT = "repeat"${transform ? '\n        float2 inputs:st.connect = </M/X.outputs:result>' : ''}
        float3 outputs:rgb
    }${transform}
}
`;

const range = ( mesh, axis ) => {

	const a = mesh.geometry.attributes.uv, all = Array.from( { length: a.count }, ( _, i ) => a.getComponent( i, axis ) );
	return [ Math.min( ...all ), Math.max( ...all ) ];

};

const byX = ( meshes ) => meshes.map( ( mesh ) => {

	mesh.geometry.computeBoundingBox();
	return { mesh, x: mesh.geometry.boundingBox.min.x + mesh.matrixWorld.elements[ 12 ] };

} ).sort( ( a, b ) => a.x - b.x ).map( ( m ) => m.mesh );

describe( 'USD textures in UDIM tiles', () => {

	it( 'gives each tile of a mesh its own image, in that image\'s unit square', async () => {

		const { meshes, warnings, read } = await load( `${preview( './tex/a.<UDIM>.png' )}def Mesh "strip"\n{${quads( [[ 0, 0 ], [ 1, 0 ], [ 0, 1 ], [ 2, 1 ]] )}\n}`,
			[ 'tex/a.1001.png', 'tex/a.1002.png', 'tex/a.1011.png', 'tex/a.1013.png', 'tex/a.1005.png' ] );
		const strip = byX( meshes );
		expect( strip.map( ( m ) => m.material.map.userData.usdPath ) ).toEqual( [ 'tex/a.1001.png', 'tex/a.1002.png', 'tex/a.1011.png', 'tex/a.1013.png' ] );
		for ( const mesh of strip ) {

			expect( mesh.geometry.index.count ).toBe( 6 );
			expect( mesh.geometry.attributes.position.count ).toBe( 4 );
			expect( [ ...range( mesh, 0 ), ...range( mesh, 1 ) ] ).toEqual( [ 0, 1, 0, 1 ] );
			// Not the far edge of the image where the tile ends.
			expect( [ mesh.material.map.wrapS, mesh.material.map.wrapT ] ).toEqual( [ ClampToEdgeWrapping, ClampToEdgeWrapping ] );

		}

		expect( warnings ).toEqual( [] );
		// A tile no face lies on is not read.
		expect( read ).not.toContain( 'tex/a.1005.png' );

	} );

	it( 'keeps only a tile\'s own vertices of a mesh whose uvs are one a point', async () => {

		// Two quads sharing an edge, uvs a point: the shared points are on both tiles.
		const { meshes } = await load( `${preview( 'a.<UDIM>.png' )}def Mesh "m"
{
    int[] faceVertexCounts = [4, 4]
    int[] faceVertexIndices = [0, 1, 4, 3, 1, 2, 5, 4]
    point3f[] points = [(0, 0, 0), (1, 0, 0), (2, 0, 0), (0, 1, 0), (1, 1, 0), (2, 1, 0)]
    normal3f[] normals = [(0, 0, 1), (0, 0, 1), (0, 0, 1), (0, 0, 1), (0, 0, 1), (0, 0, 1)] (
        interpolation = "vertex"
    )
    texCoord2f[] primvars:st = [(0, 0), (1, 0), (2, 0), (0, 1), (1, 1), (2, 1)] (
        interpolation = "vertex"
    )
    rel material:binding = </M>
}`, [ 'a.1001.png', 'a.1002.png' ] );
		const [ left, right ] = byX( meshes );
		expect( [ left, right ].map( ( m ) => m.geometry.attributes.position.count ) ).toEqual( [ 4, 4 ] );
		expect( range( right, 0 ) ).toEqual( [ 0, 1 ] );
		const uv = right.geometry.attributes.uv, p = right.geometry.attributes.position;
		for ( let i = 0; i < 4; i ++ ) expect( uv.getX( i ) ).toBeCloseTo( p.getX( i ) + right.matrixWorld.elements[ 12 ] - 1, 6 );

	} );

	it( 'shows the fallback colour on a tile with no file, and says so once a file', async () => {

		const { meshes, warnings } = await load( `${preview( 'a.<UDIM>.png' )}def Mesh "m"\n{${quads( [[ 0, 0 ], [ 4, 0 ], [ 4, 0 ]] )}\n}`, [ 'a.1001.png' ] );
		const missing = byX( meshes ).at( - 1 );
		expect( missing.material.map ).toBe( null );
		expect( missing.material.color.toArray() ).toEqual( [ 0.5, 0.25, 0.125 ] );
		expect( warnings ).toEqual( [ 'USD texture "a.1005.png" not found' ] );
		// No tile at all: the name as written.
		const none = await load( `${preview( 'b.<UDIM>.png' )}def Mesh "m"\n{${quads( [[ 0, 0 ], [ 1, 0 ]] )}\n}`, [ 'a.1001.png' ] );
		expect( none.meshes.length ).toBe( 1 );
		expect( none.warnings ).toEqual( [ 'USD texture "b.<UDIM>.png" not found' ] );

	} );

	it( 'reads a mesh on one later tile alone, and two meshes of one geometry on it as one', async () => {

		const mesh = quads( [[ 2, 1 ], [ 2, 1 ]] );
		const { meshes, warnings, read } = await load( `${preview( 'a.<udim>.png' )}def Scope "lib"
{
    def Mesh "a"
    {${mesh}
    }
}
def Mesh "b" (
    references = </lib/a>
)
{
    double3 xformOp:translate = (0, 5, 0)
    uniform token[] xformOpOrder = ["xformOp:translate"]
}`, [ 'a.1013.png' ] );
		expect( read ).toEqual( [ 'a.1013.png' ] );
		expect( warnings ).toEqual( [] );
		expect( new Set( meshes.map( ( m ) => m.geometry ) ).size ).toBe( 1 );
		expect( [ ...range( meshes[ 0 ], 0 ), ...range( meshes[ 0 ], 1 ) ] ).toEqual( [ 0, 1, 0, 1 ] );

	} );

	it( 'leaves the material\'s other textures where they were', async () => {

		const uvs = ( wrap, transform ) => load( `${preview( 'a.<UDIM>.png', '\n        float inputs:roughness.connect = </M/R.outputs:g>' ).replace( /\n}\n$/, `
    def Shader "R"
    {
        uniform token info:id = "UsdUVTexture"
        asset inputs:file = @rough.png@
        token inputs:wrapS = "${wrap}"
        token inputs:wrapT = "${wrap}"
        token inputs:sourceColorSpace = "raw"${transform ? '\n        float2 inputs:st.connect = </M/X.outputs:result>' : ''}
        float outputs:g
    }
    def Shader "X"
    {
        uniform token info:id = "UsdTransform2d"
        float2 inputs:in.connect = </M/P.outputs:result>
        float2 inputs:scale = (2.5, 0.75)
        float2 inputs:translation = (0.1, 0.2)
        float inputs:rotation = 30
        float2 outputs:result
    }
    def Shader "P"
    {
        uniform token info:id = "UsdPrimvarReader_float2"
        string inputs:varname = "st"
        float2 outputs:result
    }
}
` )}def Mesh "m"\n{${quads( [[ 0, 0 ], [ 3, 1 ]] )}\n}`, [ 'a.1001.png', 'a.1014.png', 'rough.png' ] );
		const at = ( map, u, v ) => {

			if ( map.matrixAutoUpdate ) map.updateMatrix();
			return new Vector2( u, v ).applyMatrix3( map.matrix );

		};

		for ( const [ wrap, transform ] of [[ 'repeat', true ], [ 'mirror', false ], [ 'repeat', false ]] ) {

			const [ first, later ] = byX( ( await uvs( wrap, transform ) ).meshes ).map( ( m ) => m.material );
			expect( [ first.map, later.map ].map( ( m ) => tileIn( m.userData.usdPath ) ) ).toEqual( [ 1001, 1014 ] );
			expect( later.roughnessMap.wrapS ).toBe( wrap === 'mirror' ? MirroredRepeatWrapping : RepeatWrapping );
			const want = at( first.roughnessMap, 3.25, 1.5 ), got = at( later.roughnessMap, 0.25, 0.5 );
			// A plain repeating texture is as well a whole number of turns away.
			const off = wrap === 'repeat' && ! transform ? new Vector2( 3, 1 ) : new Vector2();
			expect( got.add( off ).distanceTo( want ) ).toBeLessThan( 1e-6 );
			// The tile's own image is its unit square.
			expect( at( later.map, 0.25, 0.5 ).toArray() ).toEqual( [ 0.25, 0.5 ] );

		}

	} );

	it( 'keeps a mesh without normals smooth across its tiles', async () => {

		// A ridge along the tiles' border, uvs one a point.
		const { meshes } = await load( `${preview( 'a.<UDIM>.png' )}def Mesh "m"
{
    int[] faceVertexCounts = [4, 4]
    int[] faceVertexIndices = [0, 1, 4, 3, 1, 2, 5, 4]
    point3f[] points = [(0, 0, 0), (1, 0, 1), (2, 0, 0), (0, 1, 0), (1, 1, 1), (2, 1, 0)]
    texCoord2f[] primvars:st = [(0, 0), (1, 0), (2, 0), (0, 1), (1, 1), (2, 1)] (
        interpolation = "vertex"
    )
    rel material:binding = </M>
}`, [ 'a.1001.png', 'a.1002.png' ] );
		expect( meshes.length ).toBe( 2 );
		const ridge = byX( meshes ).map( ( { geometry: { attributes: { position, normal } } } ) => Array.from( { length: position.count }, ( _, i ) => i )
			.filter( ( i ) => position.getZ( i ) > 0.5 ).map( ( i ) => [ normal.getX( i ), normal.getY( i ), normal.getZ( i ) ] ) );
		expect( ridge[ 0 ] ).toEqual( ridge[ 1 ] );
		// Neither side's own slope, 0.71.
		for ( const n of ridge[ 0 ] ) expect( n[ 2 ] ).toBeGreaterThan( 0.94 );

	} );

	it( 'says where a face lies over several tiles', async () => {

		const wide = quads( [[ 0, 0 ], [ 1, 0 ]] ).replace( /\(1, 0\), \(1, 1\), \(0, 1\)/, '(1.6, 0), (1.6, 1), (0, 1)' );
		const { warnings } = await load( `${preview( 'a.<UDIM>.png' )}def Mesh "m"\n{${wide}\n}`, [ 'a.1001.png', 'a.1002.png' ] );
		expect( warnings ).toEqual( [ 'USD mesh "/m" has faces over several UDIM tiles — each is drawn from the tile its middle lies on' ] );

	} );

	it( 'reads a surface once a tile', async () => {

		// The first file is not the first tile.
		const { read } = await load( `${preview( 'a.<UDIM>.png' )}def Mesh "m"\n{${quads( [[ 1, 0 ], [ 2, 0 ]] )}\n}`, [ 'a.1002.png', 'a.1003.png' ] );
		expect( read ).toEqual( [ 'a.1002.png', 'a.1003.png' ] );

	} );

	it( 'takes a transform that moves nothing as none', async () => {

		const { meshes, warnings } = await load( `${preview( 'a.<UDIM>.png', '', `
    def Shader "X"
    {
        uniform token info:id = "UsdTransform2d"
        float2 inputs:scale = (1, 1)
        float2 outputs:result
    }` )}def Mesh "m"\n{${quads( [[ 0, 0 ]] )}\n}`, [ 'a.1001.png' ] );
		expect( warnings ).toEqual( [] );
		expect( meshes[ 0 ].material.map.wrapS ).toBe( ClampToEdgeWrapping );

	} );

	it( 'says that a transform of the image leaves its tile to the mesh\'s uvs', async () => {

		const { warnings } = await load( `${preview( 'a.<UDIM>.png', '', `
    def Shader "X"
    {
        uniform token info:id = "UsdTransform2d"
        float2 inputs:scale = (0.5, 0.5)
        float2 outputs:result
    }` )}def Mesh "m"\n{${quads( [[ 0, 0 ], [ 1, 0 ]] )}\n}`, [ 'a.1001.png', 'a.1002.png' ] );
		expect( warnings ).toEqual( [ expect.stringMatching( /"a\.1001\.png" is placed by a UsdTransform2d/ ) ] );

	} );

	it( 'splits a material\'s part of a mesh, the other parts whole', async () => {

		const { meshes } = await load( `${preview( 'a.<UDIM>.png' )}def Material "plain"
{
    token outputs:surface.connect = </plain/S.outputs:surface>
    def Shader "S"
    {
        uniform token info:id = "UsdPreviewSurface"
        color3f inputs:diffuseColor = (0, 1, 0)
        token outputs:surface
    }
}
def Mesh "m"
{${quads( [[ 0, 0 ], [ 1, 0 ], [ 2, 0 ], [ 1, 0 ]], 'plain', `
    def GeomSubset "part"
    {
        uniform token elementType = "face"
        uniform token familyName = "materialBind"
        int[] indices = [1, 2]
        rel material:binding = </M>
    }` )}
}`, [ 'a.1002.png', 'a.1003.png' ] );
		const shown = meshes.map( ( m ) => [ m.material.map?.userData.usdPath ?? 'plain', m.geometry.index.count / 3 ] ).sort();
		expect( shown ).toEqual( [[ 'a.1002.png', 2 ], [ 'a.1003.png', 2 ], [ 'plain', 4 ]] );

	} );

} );

describe( 'MaterialX images in tiles', () => {

	const material = ( nodes, colour ) => `def Material "M"
{
    token outputs:mtlx:surface.connect = </M/S.outputs:out>
    def Shader "S"
    {
        uniform token info:id = "ND_open_pbr_surface_surfaceshader"
        color3f inputs:base_color.connect = </M/${colour}.outputs:out>
        token outputs:out
    }
    def Shader "I"
    {
        uniform token info:id = "ND_image_color3"
        asset inputs:file = @a.<UVTILE>.png@
        color3f outputs:out
    }${nodes}
}
`;
	const strip = `def Mesh "m"\n{${quads( [[ 0, 0 ], [ 1, 0 ], [ 0, 1 ]] )}\n}`;
	const images = [ 'a.u1_v1.png', 'a.u2_v1.png', 'a.u1_v2.png' ];

	it( 'finds MaterialX\'s own tile names', async () => {

		const { meshes, warnings } = await load( material( '', 'I' ) + strip, images );
		expect( byX( meshes ).map( ( m ) => m.material.map.userData.usdPath ) ).toEqual( images );
		expect( warnings ).toEqual( [] );

	} );

	it( 'repeats a tile\'s image where the material tiles it further', async () => {

		const { meshes } = await load( ( material( '', 'I' ) + strip ).replace( 'ND_image_color3', 'ND_tiledimage_color3' )
			.replace( 'color3f outputs:out\n    }', 'float2 inputs:uvtiling = (2.5, 1)\n        color3f outputs:out\n    }' ), images );
		const [ first, second ] = byX( meshes ).map( ( m ) => m.material.map );
		expect( [ first, second ].map( ( m ) => [ m.userData.usdPath, m.wrapS ] ) ).toEqual( [[ images[ 0 ], RepeatWrapping ], [ images[ 1 ], RepeatWrapping ]] );
		// (1.2, 0.5) of the mesh, tiled 2.5 times: 3 across.
		expect( new Vector2( 0.2, 0.5 ).applyMatrix3( second.matrix ).distanceTo( new Vector2( 3, 0.5 ) ) ).toBeLessThan( 1e-9 );

	} );

	// The image × the coordinate u × a named constant, a setting.
	const graph = `
    def Shader "UV"
    {
        uniform token info:id = "ND_texcoord_vector2"
        float2 outputs:out
    }
    def Shader "U"
    {
        uniform token info:id = "ND_extract_vector2"
        float2 inputs:in.connect = </M/UV.outputs:out>
        int inputs:index = 0
        float outputs:out
    }
    def Shader "Gain"
    {
        uniform token info:id = "ND_constant_float"
        float inputs:value = 0.5
        float outputs:out
    }
    def Shader "H"
    {
        uniform token info:id = "ND_multiply_float"
        float inputs:in1.connect = </M/U.outputs:out>
        float inputs:in2.connect = </M/Gain.outputs:out>
        float outputs:out
    }
    def Shader "X"
    {
        uniform token info:id = "ND_multiply_color3FA"
        color3f inputs:in1.connect = </M/I.outputs:out>
        float inputs:in2.connect = </M/H.outputs:out>
        color3f outputs:out
    }`;

	const linear = ( b ) => ( b <= 0.04045 ? b / 12.92 : ( ( b + 0.055 ) / 1.055 ) ** 2.4 );

	/** That each quad of the strip shows its own tile's image, times its own u, times `gain`. */
	function showsTiles( meshes, gain ) {

		for ( const [ i, mesh ] of byX( meshes ).entries() ) {

			const { map } = mesh.material, { data, width } = map.image;
			expect( [ map.wrapS, map.wrapT ] ).toEqual( [ ClampToEdgeWrapping, ClampToEdgeWrapping ] );
			const own = linear( RED[ [ 1001, 1002, 1011 ][ i ] ] / 255 );
			for ( const at of [ 0.6, 0.9 ] ) {

				const x = Math.floor( at * width ), u = ( i === 1 ? 1 : 0 ) + ( x + 0.5 ) / width;
				expect( linear( data[ 4 * ( 5 * width + x ) ] / 255 ) * mesh.material.color.r / ( own * u * gain ) ).toBeCloseTo( 1, 1 );

			}

		}

	}

	it( 'bakes a graph over them once a tile, at the tile\'s own coordinates', async () => {

		// The second tile's u goes on from 1.
		const { meshes, warnings } = await load( material( graph, 'X' ) + strip, images );
		showsTiles( meshes, 0.5 );
		expect( warnings ).toEqual( [] );

	} );

	it( 'keeps every tile\'s own images when a setting is edited', async () => {

		const { meshes } = await load( material( graph, 'X' ) + strip, images, { keepMaterialX: true } );
		const [ setting ] = materialXSettings( meshes[ 0 ].material );
		expect( setting.value ).toBe( 0.5 );
		expect( new Set( await setMaterialXSetting( meshes[ 0 ].material, setting.key, 0.8 ) ) ).toEqual( new Set( meshes.map( ( m ) => m.material ) ) );
		showsTiles( meshes, 0.8 );

	} );

	it( 'ends a baked tile at its edges when its graph only recolours the image', async () => {

		const recolour = `
    def Shader "X"
    {
        uniform token info:id = "ND_power_color3FA"
        color3f inputs:in1.connect = </M/I.outputs:out>
        float inputs:in2 = 2
        color3f outputs:out
    }`;
		const { meshes } = await load( material( recolour, 'X' ) + strip, images );
		expect( meshes.length ).toBe( 3 );
		for ( const { material: { map } } of meshes ) expect( [ map.name, map.wrapS, map.wrapT ] ).toEqual( [ 'X (baked)', ClampToEdgeWrapping, ClampToEdgeWrapping ] );

	} );

	it( 'bakes a graph that reads the surface\'s position once a tile, at the tile\'s own coordinates', async () => {

		// The image × the mesh's own u × 0.5, plus nothing of its height: only the position makes it a bake per mesh.
		const overPosition = `${graph.replace( 'color3f inputs:in1.connect = </M/I.outputs:out>', 'color3f inputs:in1.connect = </M/Y.outputs:out>' )}
    def Shader "P"
    {
        uniform token info:id = "ND_position_vector3"
        float3 outputs:out
    }
    def Shader "Z"
    {
        uniform token info:id = "ND_extract_vector3"
        float3 inputs:in.connect = </M/P.outputs:out>
        int inputs:index = 2
        float outputs:out
    }
    def Shader "Y"
    {
        uniform token info:id = "ND_add_color3FA"
        color3f inputs:in1.connect = </M/I.outputs:out>
        float inputs:in2.connect = </M/Z.outputs:out>
        color3f outputs:out
    }`;
		const { meshes, warnings } = await load( material( overPosition, 'X' ) + strip, images );
		expect( meshes.length ).toBe( 3 );
		expect( meshes[ 0 ].material.map.name ).toBe( 'X (baked on a mesh)' );
		showsTiles( meshes, 0.5 );
		expect( warnings ).toEqual( [] );

	} );

} );
