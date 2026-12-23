import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { Box3, Vector3, Matrix4, Texture, DataTexture, SRGBColorSpace, LinearSRGBColorSpace, MirroredRepeatWrapping, ClampToEdgeWrapping, RepeatWrapping, RGBFormat, FloatType } from 'three';
import { USDFiles, loadUSDScene } from '@/core/addons/archives/usd/index.js';
import { setImageReader } from '@/core/materials/TextureCreator.js';
import { blackbodyToLinearRGB } from '@/core/color/WhiteBalance.js';

const usda = body => `#usda 1.0\n${body}\n`;

async function load( layers, entryPath = 'root.usda', options = {} ) {

	const encoder = new TextEncoder();
	const files = new USDFiles( Object.keys( layers ), async path => ( layers[ path ] === undefined ? null : encoder.encode( layers[ path ] ) ) );
	return loadUSDScene( {
		files, entryPath,
		resolveImage: async () => null,
		resolveEnvironment: async path => Object.assign( new Texture(), { name: path } ),
		...options,
	} );

}

const meshes = group => {

	const out = [];
	group.traverse( o => o.isMesh && out.push( o ) );
	return out;

};

/** Every triangle corner in world space, for an instanced mesh once per instance. */
function worldCorners( mesh ) {

	mesh.updateMatrixWorld( true );
	const position = mesh.geometry.getAttribute( 'position' );
	const index = mesh.geometry.index;
	const placements = mesh.isInstancedMesh ? Array.from( { length: mesh.count }, ( _, i ) => {

		const m = new Matrix4();
		mesh.getMatrixAt( i, m );
		return m.premultiply( mesh.matrixWorld );

	} ) : [ mesh.matrixWorld ];
	return placements.map( m => Array.from( { length: index.count }, ( _, k ) => new Vector3().fromBufferAttribute( position, index.getX( k ) ).applyMatrix4( m ) ) );

}

describe( 'USD geometry', () => {

	it( 'triangulates polygons, reversing a left-handed winding, and places them by their xformOps', async () => {

		const { group } = await load( { 'root.usda': usda( `def Xform "a"
{
    double3 xformOp:translate = (10, 0, 0)
    float3 xformOp:rotateXYZ = (0, 90, 0)
    uniform token[] xformOpOrder = ["xformOp:translate", "xformOp:rotateXYZ"]
    def Mesh "quad"
    {
        int[] faceVertexCounts = [4]
        int[] faceVertexIndices = [0, 1, 2, 3]
        point3f[] points = [(0, 0, 0), (1, 0, 0), (1, 1, 0), (0, 1, 0)]
        uniform token orientation = "leftHanded"
    }
}` ) } );

		const [ mesh ] = meshes( group );
		expect( mesh.geometry.index.count ).toBe( 6 );
		const [ corners ] = worldCorners( mesh );
		// rotateY 90° then translate: (1, 0, 0) lands at (10, 0, -1).
		expect( corners.some( p => p.distanceTo( new Vector3( 10, 0, - 1 ) ) < 1e-5 ) ).toBe( true );
		const [ a, b, c ] = corners;
		const facing = new Vector3().subVectors( b, a ).cross( new Vector3().subVectors( c, a ) );
		// Left-handed: the winding is reversed, so the quad faces local -Z, which the turn sends to -X.
		expect( facing.x ).toBeLessThan( 0 );

	} );

	it( 'turns a Z-up stage Y-up', async () => {

		const { group } = await load( { 'root.usda': usda( `(
    upAxis = "Z"
)
def Mesh "tri"
{
    int[] faceVertexCounts = [3]
    int[] faceVertexIndices = [0, 1, 2]
    point3f[] points = [(0, 0, 5), (1, 0, 5), (0, 1, 5)]
}` ) } );

		const [ corners ] = worldCorners( meshes( group )[ 0 ] );
		expect( corners[ 0 ].y ).toBeCloseTo( 5, 5 );

	} );

	it( 'skips invisible, inactive and guide prims', async () => {

		const tri = name => `def Mesh "${name}"
{
    int[] faceVertexCounts = [3]
    int[] faceVertexIndices = [0, 1, 2]
    point3f[] points = [(0, 0, 0), (1, 0, 0), (0, 1, 0)]
}`;
		const { group } = await load( { 'root.usda': usda( `def Xform "hidden"
{
    token visibility = "invisible"
    ${tri( 'a' )}
}
def Xform "off" ( active = false )
{
    ${tri( 'b' )}
}
def Xform "guide"
{
    uniform token purpose = "guide"
    ${tri( 'c' )}
}
${tri( 'd' )}` ) } );

		expect( meshes( group ) ).toHaveLength( 1 );

	} );

	it( 'shares one template between instanceable prims of the same arcs', async () => {

		const { group } = await load( {
			'root.usda': usda( `def Xform "copies"
{
    def Xform "one" ( instanceable = true
        prepend references = @./thing.usda@ )
    {
        double3 xformOp:translate = (0, 0, 0)
        uniform token[] xformOpOrder = ["xformOp:translate"]
    }
    def Xform "two" ( instanceable = true
        prepend references = @./thing.usda@ )
    {
        double3 xformOp:translate = (5, 0, 0)
        uniform token[] xformOpOrder = ["xformOp:translate"]
    }
}` ),
			'thing.usda': usda( `(
    defaultPrim = "thing"
)
def Xform "thing"
{
    def Mesh "tri"
    {
        int[] faceVertexCounts = [3]
        int[] faceVertexIndices = [0, 1, 2]
        point3f[] points = [(0, 0, 0), (1, 0, 0), (0, 1, 0)]
    }
}` ),
		} );

		const [ mesh ] = meshes( group );
		expect( mesh.isInstancedMesh ).toBe( true );
		expect( mesh.count ).toBe( 2 );
		const xs = worldCorners( mesh ).map( corners => Math.round( corners[ 0 ].x ) ).sort( ( a, b ) => a - b );
		expect( xs ).toEqual( [ 0, 5 ] );

	} );

	it( 'places a point instancer\'s prototypes: translate, orient, scale, then the prototype\'s own transform', async () => {

		const { group } = await load( { 'root.usda': usda( `def PointInstancer "scatter"
{
    point3f[] positions = [(10, 0, 0), (0, 0, 10)]
    quath[] orientations = [(1, 0, 0, 0), (0.70710677, 0, 0.70710677, 0)]
    float3[] scales = [(1, 1, 1), (2, 2, 2)]
    int[] protoIndices = [0, 0]
    int64[] invisibleIds = []
    prepend rel prototypes = </scatter/proto>
    def Xform "proto"
    {
        double3 xformOp:translate = (1, 0, 0)
        uniform token[] xformOpOrder = ["xformOp:translate"]
        def Mesh "tri"
        {
            int[] faceVertexCounts = [3]
            int[] faceVertexIndices = [0, 1, 2]
            point3f[] points = [(0, 0, 0), (0, 1, 0), (0, 0, 1)]
        }
    }
}` ) } );

		const [ mesh ] = meshes( group );
		expect( mesh.count ).toBe( 2 );
		const sorted = worldCorners( mesh ).map( corners => corners[ 0 ].toArray().map( v => Math.round( v * 1000 ) / 1000 + 0 ) ).sort();
		// The second: scaled 2, turned 90° about Y (+X → -Z), then moved to (0, 0, 10): the prototype's (1, 0, 0) → (0, 0, 8).
		expect( sorted ).toContainEqual( [ 11, 0, 0 ] );
		expect( sorted ).toContainEqual( [ 0, 0, 8 ] );

	} );

	describe( 'point clouds', () => {

		const cloud = ( points, extra = '' ) => `def Points "cloud"\n{\npoint3f[] points = [${points.map( ( p ) => `(${p.join( ', ' )})` ).join( ', ' )}]\n${extra}\n}`;
		const own = ( name, type, values ) => `${type} ${name} = [${values.map( ( v ) => ( Array.isArray( v ) ? `(${v.join( ', ' )})` : v ) ).join( ', ' )}] (\ninterpolation = "vertex"\n)`;
		/** Every sphere drawn: its middle, its size across and its colour. */
		const spheres = ( group ) => meshes( group ).flatMap( ( mesh ) => worldCorners( mesh ).map( ( corners ) => {

			const box = new Box3().setFromPoints( corners ), round = ( v ) => Math.round( v * 1e4 ) / 1e4 + 0;
			return [ box.getCenter( new Vector3() ).toArray().map( round ), round( box.max.z - box.min.z ), mesh.material.color.toArray().map( ( v ) => Math.round( v * 100 ) / 100 ) ];

		} ) ).sort( ( a, b ) => a[ 0 ][ 0 ] - b[ 0 ][ 0 ] );
		const GREY = [ 0.18, 0.18, 0.18 ];

		it( 'are a sphere a point, as wide as the file says', async () => {

			const P = [[ 0, 0, 0 ], [ 1, 2, 3 ], [ 4, 0, - 1 ]];
			const of = async ( extra ) => spheres( ( await load( { 'root.usda': usda( cloud( P, extra ) ) } ) ).group );
			expect( await of( own( 'widths', 'float[]', [ 0.1, 0.4, 0.2 ] ) ) ).toEqual( P.map( ( p, i ) => [ p, [ 0.1, 0.4, 0.2 ][ i ], GREY ] ) );
			expect( await of( 'float[] widths = [0.5] (\ninterpolation = "constant"\n)' ) ).toEqual( P.map( ( p ) => [ p, 0.5, GREY ] ) );
			expect( await of( 'float[] widths = [0.5]\nfloat[] primvars:widths = [0.25]' ) ).toEqual( P.map( ( p ) => [ p, 0.25, GREY ] ) );
			expect( await of( '' ) ).toEqual( P.map( ( p ) => [ p, 1, GREY ] ) );

		} );

		it( 'read indexed widths, and say when there are too few', async () => {

			const P = [[ 0, 0, 0 ], [ 5, 0, 0 ], [ 10, 0, 0 ]];
			const { group } = await load( { 'root.usda': usda( cloud( P, `${own( 'primvars:widths', 'float[]', [ 1, 3 ] )}\nint[] primvars:widths:indices = [0, 1, 0]` ) ) } );
			expect( spheres( group ).map( ( s ) => s[ 1 ] ) ).toEqual( [ 1, 3, 1 ] );
			const warnings = [];
			const odd = await load( { 'root.usda': usda( cloud( P, own( 'widths', 'float[]', [ 2, 3 ] ) ) ) }, 'root.usda', { warn: ( m ) => warnings.push( m ) } );
			expect( spheres( odd.group ).map( ( s ) => s[ 1 ] ) ).toEqual( [ 2, 2, 2 ] );
			expect( warnings.concat( odd.warnings ?? [] ).join() ).toMatch( /3 points and 2 widths/ );

		} );

		it( 'are counted with a sphere a colour, which is what they store', async () => {

			const n = 300, P = Array.from( { length: n }, ( _, i ) => [ i * 3, 0, 0 ] ), rgb = P.map( ( _, i ) => [ i / n, 0, 0 ] );
			const { fitNote } = await load( { 'root.usda': usda( cloud( P, own( 'primvars:displayColor', 'color3f[]', rgb ) ) ) }, 'root.usda', { maxTriangles: 100000 } );
			expect( fitNote ).toMatch( /0.1M triangles/ );

		} );

		it( 'leave out points of no size and those that are nowhere', async () => {

			const { group } = await load( { 'root.usda': usda( cloud( [[ 0, 0, 0 ], [ 1, 0, 0 ], [ 2, 'nan', 0 ], [ 3, 0, 0 ], [ 4, 0, 0 ]], own( 'widths', 'float[]', [ 1, 0, 1, - 1, 2 ] ) ) ) } );
			expect( spheres( group ) ).toEqual( [[[ 0, 0, 0 ], 1, GREY ], [[ 4, 0, 0 ], 2, GREY ]] );

		} );

		it( 'have a colour each, indexed or not, over a material that asks for it', async () => {

			const P = [[ 0, 0, 0 ], [ 3, 0, 0 ], [ 6, 0, 0 ]], RED = [ 1, 0, 0 ], BLUE = [ 0, 0, 0.5 ];
			const colors = async ( extra ) => {

				const { group } = await load( { 'root.usda': usda( cloud( P, extra ) ) } );
				expect( meshes( group ) ).toHaveLength( 2 );
				return spheres( group ).map( ( [ , , color ] ) => color );

			};

			expect( await colors( own( 'primvars:displayColor', 'color3f[]', [ RED, BLUE, RED ] ) ) ).toEqual( [ RED, BLUE, RED ] );
			expect( await colors( `${own( 'primvars:displayColor', 'color3f[]', [ RED, BLUE ] )}\nint[] primvars:displayColor:indices = [1, 0, 1]` ) ).toEqual( [ BLUE, RED, BLUE ] );
			// Brighter than white, still each its own.
			const bright = await load( { 'root.usda': usda( cloud( P, own( 'primvars:displayColor', 'color3f[]', [[ 2, 0, 0 ], [ 8, 0, 0 ], [ 2, 0, 0 ]] ) ) ) } );
			expect( spheres( bright.group ).map( ( s ) => s[ 2 ][ 0 ] ) ).toEqual( [ 2, 8, 2 ] );
			// One for all, or a count that fits nothing: their mean.
			expect( spheres( ( await load( { 'root.usda': usda( cloud( P, 'color3f[] primvars:displayColor = [(1, 0, 0)]' ) ) } ) ).group ).map( ( s ) => s[ 2 ] ) ).toEqual( [ RED, RED, RED ] );
			expect( spheres( ( await load( { 'root.usda': usda( cloud( P, own( 'primvars:displayColor', 'color3f[]', [ RED, BLUE ] ) ) ) } ) ).group ).map( ( s ) => s[ 2 ] ) ).toEqual( Array( 3 ).fill( [ 0.5, 0, 0.25 ] ) );

		} );

		it( 'take the nearest of 256 colours where they have more', async () => {

			const count = 4096, P = Array.from( { length: count }, ( _, i ) => [ i * 3, 0, 0 ] ), rgb = P.map( ( _, i ) => [ i % 16, ( i >> 4 ) % 16, i >> 8 ].map( ( v ) => ( v / 15 ) ** 2 ) );
			const { group } = await load( { 'root.usda': usda( cloud( P, own( 'primvars:displayColor', 'color3f[]', rgb ) ) ) } );
			const drawn = meshes( group ).flatMap( ( mesh ) => worldCorners( mesh ).map( ( corners ) => [ Math.round( new Box3().setFromPoints( corners ).getCenter( new Vector3() ).x / 3 ), mesh.material.color.toArray() ] ) );
			expect( drawn ).toHaveLength( count );
			const kinds = meshes( group ).length;
			expect( kinds ).toBeLessThanOrEqual( 256 );
			expect( kinds ).toBeGreaterThan( 100 );
			// Never further than a step of the grid, as the eye sees it.
			expect( Math.max( ...drawn.flatMap( ( [ i, color ] ) => color.map( ( v, c ) => Math.abs( Math.sqrt( v ) - Math.sqrt( rgb[ i ][ c ] ) ) ) ) ) ).toBeLessThan( 1 / 6 );

		} );

		it( 'are thinned past the placement budget, and placed with the instances they are in', async () => {

			const P = Array.from( { length: 1000 }, ( _, i ) => [ i * 3, 0, 0 ] );
			const { group, fitNote } = await load( { 'root.usda': usda( cloud( P ) ) }, 'root.usda', { maxPlacements: 300 } );
			expect( fitNote ).toMatch( /scattered copies kept/ );
			expect( spheres( group ).length ).toBeGreaterThan( 250 );
			expect( spheres( group ).length ).toBeLessThanOrEqual( 300 );

			const copy = ( name, x ) => `def Xform "${name}" ( instanceable = true\nprepend inherits = </C> )\n{\ndouble3 xformOp:translate = (${x}, 0, 0)\nuniform token[] xformOpOrder = ["xformOp:translate"]\n}`;
			const two = await load( { 'root.usda': usda( `class Xform "C"\n{\n${cloud( [[ 0, 0, 0 ], [ 2, 0, 0 ]] )}\n}\n${copy( 'A', 0 )}\n${copy( 'B', 10 )}` ) } );
			expect( spheres( two.group ).map( ( [ p ] ) => p[ 0 ] ) ).toEqual( [ 0, 2, 10, 12 ] );

		} );

	} );

	it( 'tessellates basis curves into strips', async () => {

		const { group } = await load( { 'root.usda': usda( `def BasisCurves "leaves"
{
    uniform token type = "cubic"
    uniform token basis = "bspline"
    int[] curveVertexCounts = [6, 6]
    point3f[] points = [(0,0,0),(0,0,0),(0,1,0),(0,2,0),(0,3,0),(0,3,0), (1,0,0),(1,0,0),(1,1,0),(1,2,0),(1,3,0),(1,3,0)]
    float[] widths = [0.1, 0.1, 0.4, 0.4, 0.1, 0.1, 0.1, 0.1, 0.4, 0.4, 0.1, 0.1] ( interpolation = "vertex" )
    normal3f[] normals = [(0,0,1),(0,0,1),(0,0,1),(0,0,1),(0,0,1),(0,0,1),(0,0,1),(0,0,1),(0,0,1),(0,0,1),(0,0,1),(0,0,1)] ( interpolation = "vertex" )
}` ) } );

		const [ mesh ] = meshes( group );
		expect( mesh.geometry.index.count ).toBeGreaterThan( 0 );
		mesh.geometry.computeBoundingBox();
		const { min, max } = mesh.geometry.boundingBox;
		// Two strips side by side, a ribbon facing +Z: flat in Z, about as wide as the widest point.
		expect( max.z - min.z ).toBeLessThan( 1e-6 );
		expect( max.x - min.x ).toBeGreaterThan( 1 );
		expect( max.x - min.x ).toBeLessThan( 1.5 );

	} );

} );

describe( 'USD materials', () => {

	const scene = ( material, meshExtra = '' ) => ( { 'root.usda': usda( `def Mesh "tri"
{
    int[] faceVertexCounts = [3]
    int[] faceVertexIndices = [0, 1, 2]
    point3f[] points = [(0, 0, 0), (1, 0, 0), (0, 1, 0)]
    rel material:binding = </mat>
    ${meshExtra}
}
def Material "mat"
{
${material}
}` ) } );

	it( 'reads PxrDisneyBsdf through its colour correction, as Moana\'s BaseMaterial wires it', async () => {

		const { group } = await load( scene( `    color3f inputs:baseColor = (0.5, 0.25, 1)
    float inputs:metallic = 0.25
    float inputs:roughness = 0.6
    float inputs:clearcoat = 1
    float inputs:clearcoatGloss = 1
    token outputs:ri:surface.connect = </mat/bsdf.outputs:bxdf_out>
    def Shader "bsdf"
    {
        uniform token info:id = "PxrDisneyBsdf"
        color3f inputs:baseColor.connect = </mat/cc.outputs:resultRGB>
        float inputs:metallic.connect = </mat.inputs:metallic>
        float inputs:roughness.connect = </mat.inputs:roughness>
        float inputs:clearcoat.connect = </mat.inputs:clearcoat>
        float inputs:clearcoatGloss.connect = </mat.inputs:clearcoatGloss>
    }
    def Shader "cc"
    {
        uniform token info:id = "PxrColorCorrect"
        color3f inputs:gamma = (0.5, 0.5, 0.5)
        color3f inputs:inputRGB.connect = </mat.inputs:baseColor>
    }` ) );

		const { material } = meshes( group )[ 0 ];
		// gamma 0.5 raises to the power 2; then the colour sits on an 8-bit grid.
		expect( material.color.r ).toBeCloseTo( 0.25, 2 );
		expect( material.color.g ).toBeCloseTo( 0.0625, 2 );
		expect( material.color.b ).toBeCloseTo( 1, 2 );
		expect( material.metalness ).toBeCloseTo( 0.25 );
		expect( material.roughness ).toBeCloseTo( 0.6 );
		expect( material.clearcoat ).toBeCloseTo( 0.25 );
		expect( material.clearcoatRoughness ).toBeCloseTo( Math.sqrt( 0.001 ), 5 );

	} );

	// RenderMan's PxrSurface, its main lobes only (USDScene.pxrSurface): its fallbacks are RenderMan's (not checked here,
	// no PxrSurface.args at hand); these pin what each input is read as.
	it( 'reads PxrSurface\'s diffuse, glass, diffuse transmission and presence', async () => {

		const pxr = async ( inputs ) => meshes( ( await load( scene( `    token outputs:ri:surface.connect = </mat/s.outputs:bxdf_out>
    def Shader "s"
    {
        uniform token info:id = "PxrSurface"
        ${inputs}
    }` ) ) ).group )[ 0 ].material;

		const diffuse = await pxr( 'color3f inputs:diffuseColor = (0.5, 0.25, 0.125)\n        float inputs:diffuseGain = 0.5\n        float inputs:specularRoughness = 0.4' );
		expect( diffuse.color.toArray() ).toEqual( [ 0.25, 0.125, 0.0625 ] );
		expect( [ diffuse.roughness, diffuse.metalness, diffuse.transmission, diffuse.diffuseTransmission ?? 0 ] ).toEqual( [ 0.4, 0, 0, 0 ] );

		const glass = await pxr( 'color3f inputs:diffuseColor = (0.5, 0.25, 0.125)\n        float inputs:refractionGain = 2\n        float inputs:glassIor = 1.33\n        float inputs:glassRoughness = 0.05\n        float inputs:diffuseTransmitGain = 1' );
		// Clear glass at its own IOR and roughness, the gain capped at 1; diffuse transmission then left out.
		expect( [ glass.transmission, glass.ior, glass.roughness ] ).toEqual( [ 1, 1.33, 0.05 ] );
		expect( glass.color.toArray() ).toEqual( [ 1, 1, 1 ] );
		expect( glass.diffuseTransmission ?? 0 ).toBe( 0 );

		const leaf = await pxr( 'float inputs:diffuseTransmitGain = 0.6\n        color3f inputs:diffuseTransmitColor = (0.2, 0.8, 0.1)\n        float inputs:presence = 0.5' );
		expect( leaf.diffuseTransmission ).toBeCloseTo( 0.6, 6 );
		expect( leaf.diffuseTransmissionColor.toArray() ).toEqual( [ 0.2, 0.8, 0.1 ].map( ( v ) => expect.closeTo( v, 6 ) ) );
		expect( [ leaf.opacity, leaf.transparent ] ).toEqual( [ 0.5, true ] );

	} );

	it( 'takes a Ptex colour from the mesh\'s baked displayColor, corrected the same way', async () => {

		const { group } = await load( scene( `    token outputs:ri:surface.connect = </mat/bsdf.outputs:bxdf_out>
    def Shader "bsdf"
    {
        uniform token info:id = "PxrDisneyBsdf"
        color3f inputs:baseColor.connect = </mat/cc.outputs:resultRGB>
    }
    def Shader "cc"
    {
        uniform token info:id = "PxrColorCorrect"
        color3f inputs:gamma = (0.5, 0.5, 0.5)
        color3f inputs:inputRGB.connect = </mat/ptex.outputs:resultRGB>
    }
    def Shader "ptex"
    {
        uniform token info:id = "PxrPtexture"
        asset inputs:filename = @./tex/rock.ptx@
    }`, 'color3f[] primvars:displayColor = [(0.2, 0.4, 0.6), (0.4, 0.6, 0.8), (0.6, 0.8, 1)] ( interpolation = "vertex" )' ) );

		const [ { geometry, material } ] = meshes( group );
		expect( material.vertexColors ).toBe( true );
		expect( material.color.toArray() ).toEqual( [ 1, 1, 1 ] );
		[ 0.04, 0.16, 0.36, 0.16, 0.36, 0.64, 0.36, 0.64, 1 ].forEach( ( v, i ) => expect( geometry.attributes.color.array[ i ] ).toBeCloseTo( v, 5 ) );

	} );

	it( 'reads UsdPreviewSurface, and colours an unbound mesh by its displayColor', async () => {

		const preview = await load( scene( `    token outputs:surface.connect = </mat/s.outputs:surface>
    def Shader "s"
    {
        uniform token info:id = "UsdPreviewSurface"
        color3f inputs:diffuseColor = (0.1, 0.2, 0.3)
        float inputs:roughness = 0.3
        float inputs:metallic = 1
    }` ) );
		const { material } = meshes( preview.group )[ 0 ];
		expect( material.color.toArray().map( v => Math.round( v * 100 ) / 100 ) ).toEqual( [ 0.1, 0.2, 0.3 ] );
		expect( material.roughness ).toBeCloseTo( 0.3 );
		expect( material.metalness ).toBe( 1 );

		const plain = await load( { 'root.usda': usda( `def Mesh "tri"
{
    int[] faceVertexCounts = [3]
    int[] faceVertexIndices = [0, 1, 2]
    point3f[] points = [(0, 0, 0), (1, 0, 0), (0, 1, 0)]
    color3f[] primvars:displayColor = [(0.5, 0.5, 0.25)]
}` ) } );
		expect( meshes( plain.group )[ 0 ].material.color.b ).toBeCloseTo( 0.25, 2 );

	} );

	describe( 'colours a mesh gives its points', () => {

		// Two quads side by side, points 0–5: ( x, y ) = 0,0 1,0 2,0 0,1 1,1 2,1.
		const quads = ( colors, extra = '' ) => ( { 'root.usda': usda( `def Mesh "quads"
{
    int[] faceVertexCounts = [4, 4]
    int[] faceVertexIndices = [0, 1, 4, 3, 1, 2, 5, 4]
    point3f[] points = [(0, 0, 0), (1, 0, 0), (2, 0, 0), (0, 1, 0), (1, 1, 0), (2, 1, 0)]
    ${colors}
}${extra}` ) } );
		const color3 = ( values, interpolation, indices = '' ) => `color3f[] primvars:displayColor = [${values.map( ( v ) => `(${v}, 0, 0)` )}] ( interpolation = "${interpolation}" )\n${indices}`;
		/** "x,y" → the reds its triangles' corners there have, by face. */
		const redsAt = ( { geometry } ) => {

			const { position, color } = geometry.attributes, out = {};
			for ( let i = 0; i < geometry.index.count; i ++ ) {

				const v = geometry.index.getX( i );
				( out[ `${position.getX( v )},${position.getY( v )}` ] ??= [] )[ Math.floor( i / 6 ) ] = Math.round( color.getX( v ) * 100 ) / 100;

			}

			return out;

		};

		const perPoint = { '0,0': [ 0.1 ], '1,0': [ 0.2, 0.2 ], '2,0': [ undefined, 0.3 ], '0,1': [ 0.4 ], '1,1': [ 0.5, 0.5 ], '2,1': [ undefined, 0.6 ] };

		it.each( [
			[ 'point', color3( [ 0.1, 0.2, 0.3, 0.4, 0.5, 0.6 ], 'vertex' ), perPoint ],
			[ 'point, by index', color3( [ 0.6, 0.5, 0.4, 0.3, 0.2, 0.1 ], 'varying', 'int[] primvars:displayColor:indices = [5, 4, 3, 2, 1, 0]' ), perPoint ],
			[ 'face', color3( [ 0.1, 0.9 ], 'uniform' ), { '0,0': [ 0.1 ], '1,0': [ 0.1, 0.9 ], '2,0': [ undefined, 0.9 ], '0,1': [ 0.1 ], '1,1': [ 0.1, 0.9 ], '2,1': [ undefined, 0.9 ] } ],
			[ 'corner', color3( [ 0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8 ], 'faceVarying' ), { '0,0': [ 0.1 ], '1,0': [ 0.2, 0.5 ], '2,0': [ undefined, 0.6 ], '0,1': [ 0.4 ], '1,1': [ 0.3, 0.8 ], '2,1': [ undefined, 0.7 ] } ],
		] )( 'by %s', async ( _, colors, expected ) => {

			const [ mesh ] = meshes( ( await load( quads( colors ) ) ).group );
			expect( mesh.material.vertexColors ).toBe( true );
			expect( mesh.material.color.toArray() ).toEqual( [ 1, 1, 1 ] );
			expect( redsAt( mesh ) ).toEqual( expected );

		} );

		it.each( [
			[ 'one colour all over', color3( [ 0.4, 0.4, 0.4, 0.4, 0.4, 0.4 ], 'vertex' ), 0.4 ],
			[ 'fewer colours than points', color3( [ 0.2, 0.6 ], 'vertex' ), 0.4 ],
			[ 'an index past the colours', color3( [ 0.2, 0.6 ], 'uniform', 'int[] primvars:displayColor:indices = [0, 7]' ), 0.4 ],
		] )( 'as their mean for %s', async ( _, colors, mean ) => {

			const [ mesh ] = meshes( ( await load( quads( colors ) ) ).group );
			expect( mesh.material.vertexColors ).toBe( false );
			expect( mesh.geometry.attributes.color ).toBeUndefined();
			expect( mesh.material.color.r ).toBeCloseTo( mean, 2 );

		} );

		it( 'as their mean where the load keeps none (a build through disk)', async () => {

			const [ mesh ] = meshes( ( await load( quads( color3( [ 0.1, 0.9 ], 'uniform' ) ), 'root.usda', { vertexColors: false } ) ).group );
			expect( [ mesh.material.vertexColors, mesh.geometry.attributes.color ] ).toEqual( [ false, undefined ] );
			expect( mesh.material.color.r ).toBeCloseTo( 0.5, 2 );

		} );

		it( 'apart from a white mesh, whose material is alike but for them', async () => {

			const white = `
def Mesh "white"
{
    int[] faceVertexCounts = [3]
    int[] faceVertexIndices = [0, 1, 2]
    point3f[] points = [(5, 0, 0), (6, 0, 0), (5, 1, 0)]
    color3f[] primvars:displayColor = [(1, 1, 1)]
}`;
			const { group } = await load( quads( color3( [ 0.1, 0.9 ], 'uniform' ), white ) );
			for ( const mesh of meshes( group ) ) expect( mesh.material.vertexColors ).toBe( !! mesh.geometry.attributes.color );
			expect( meshes( group ).map( ( m ) => m.material.vertexColors ).sort() ).toEqual( [ false, true ] );

		} );

		it( 'merged with other meshes\', each keeping its own', async () => {

			const second = `
def Mesh "tri"
{
    int[] faceVertexCounts = [3]
    int[] faceVertexIndices = [0, 1, 2]
    point3f[] points = [(5, 0, 0), (6, 0, 0), (5, 1, 0)]
    color3f[] primvars:displayColor = [(0.7, 0, 0), (0.8, 0, 0), (0.9, 0, 0)] ( interpolation = "vertex" )
}
def Mesh "grey"
{
    int[] faceVertexCounts = [3]
    int[] faceVertexIndices = [0, 1, 2]
    point3f[] points = [(8, 0, 0), (9, 0, 0), (8, 1, 0)]
}`;
			const { group } = await load( quads( color3( [ 0.1, 0.2, 0.3, 0.4, 0.5, 0.6 ], 'vertex' ), second ), 'root.usda', { mergeShapesAbove: 1 } );
			const coloured = meshes( group ).filter( ( m ) => m.material.vertexColors );
			const reds = Object.assign( {}, ...coloured.map( redsAt ) );
			for ( const [ at, red ] of [[ '0,0', 0.1 ], [ '2,1', 0.6 ], [ '5,0', 0.7 ], [ '6,0', 0.8 ], [ '5,1', 0.9 ]] ) expect( reds[ at ].find( ( v ) => v !== undefined ) ).toBe( red );
			for ( const mesh of coloured ) expect( mesh.geometry.attributes.color.count ).toBe( mesh.geometry.attributes.position.count );
			expect( meshes( group ).some( ( m ) => ! m.material.vertexColors && ! m.geometry.attributes.color ) ).toBe( true );

		} );

	} );

	it( 'splits a mesh by its material subsets', async () => {

		const { group } = await load( { 'root.usda': usda( `def Mesh "two"
{
    int[] faceVertexCounts = [3, 3]
    int[] faceVertexIndices = [0, 1, 2, 0, 2, 3]
    point3f[] points = [(0, 0, 0), (1, 0, 0), (1, 1, 0), (0, 1, 0)]
    def GeomSubset "red"
    {
        uniform token elementType = "face"
        uniform token familyName = "materialBind"
        int[] indices = [1]
        rel material:binding = </red>
    }
}
def Material "red"
{
    token outputs:surface.connect = </red/s.outputs:surface>
    def Shader "s"
    {
        uniform token info:id = "UsdPreviewSurface"
        color3f inputs:diffuseColor = (1, 0, 0)
    }
}` ) } );

		const parts = meshes( group );
		expect( parts ).toHaveLength( 2 );
		expect( parts.map( m => m.geometry.index.count ).sort() ).toEqual( [ 3, 3 ] );
		expect( parts.some( m => m.material.color.r === 1 && m.material.color.g === 0 ) ).toBe( true );

	} );

} );

describe( 'USD MaterialX', () => {

	const scene = ( material, extra = '' ) => ( { 'root.usda': usda( `def Mesh "tri"
{
    int[] faceVertexCounts = [3]
    int[] faceVertexIndices = [0, 1, 2]
    point3f[] points = [(0, 0, 0), (1, 0, 0), (0, 1, 0)]
    texCoord2f[] primvars:st = [(0, 0), (1, 0), (0, 1)] (
        interpolation = "vertex"
    )
    rel material:binding = </mat>
}
def Material "mat"
{
${material}
}
${extra}` ), 'wood.png': '', 'rough.png': '', 'normal.png': '', 'leather.png': '' } );
	const images = { resolveImage: async path => Object.assign( new Texture(), { name: path } ) };
	const materialOf = async ( layers, options ) => {

		const result = await load( layers, 'root.usda', options );
		return { material: meshes( result.group )[ 0 ].material, result };

	};

	it( 'tints OpenPBR and Standard Surface glass at the surface by its transmission colour, clear by default', async () => {

		const glass = async ( id, inputs ) => ( await materialOf( scene( `    token outputs:mtlx:surface.connect = </mat/s.outputs:surface>
    def Shader "s"
    {
        uniform token info:id = "${id}"
        ${inputs}
    }` ) ) ).material.color.toArray();

		expect( await glass( 'ND_open_pbr_surface_surfaceshader', 'float inputs:transmission_weight = 0.5\n        color3f inputs:base_color = (1, 1, 1)\n        color3f inputs:transmission_color = (1, 0, 0)' ) ).toEqual( [ 1, 0.5, 0.5 ] );
		expect( await glass( 'ND_standard_surface_surfaceshader', 'float inputs:transmission = 1\n        color3f inputs:base_color = (0, 0, 1)\n        color3f inputs:transmission_color = (0, 1, 0)' ) ).toEqual( [ 0, 1, 0 ] );
		// No transmission colour: clear, whatever the base.
		expect( await glass( 'ND_open_pbr_surface_surfaceshader', 'float inputs:transmission_weight = 1\n        color3f inputs:base_color = (0, 0, 1)' ) ).toEqual( [ 1, 1, 1 ] );

	} );

	it( 'reads OpenPBR, which Blender writes for its Principled BSDF, ahead of the preview surface beside it', async () => {

		const { material } = await materialOf( scene( `    token outputs:mtlx:surface.connect = </mat/pbr.outputs:surface>
    token outputs:surface.connect = </mat/preview.outputs:surface>
    def Shader "preview"
    {
        uniform token info:id = "UsdPreviewSurface"
        color3f inputs:diffuseColor = (0, 1, 0)
    }
    def Shader "pbr"
    {
        uniform token info:id = "ND_open_pbr_surface_surfaceshader"
        color3f inputs:base_color = (0.8, 0.4, 0.2)
        float inputs:base_weight = 0.5
        float inputs:base_metalness = 0.25
        float inputs:specular_roughness = 0.35
        float inputs:specular_ior = 1.45
        float inputs:base_diffuse_roughness = 0.6
        float inputs:coat_weight = 0.5
        float inputs:coat_roughness = 0.1
        float inputs:fuzz_weight = 1
        color3f inputs:fuzz_color = (1, 0, 0)
        float inputs:thin_film_weight = 1
        float inputs:thin_film_thickness = 0.3
        float inputs:emission_luminance = 2
        color3f inputs:emission_color = (1, 0.5, 0.25)
        float inputs:transmission_weight = 1
        color3f inputs:transmission_color = (0.5, 1, 1)
        float inputs:transmission_depth = 2
        float inputs:subsurface_weight = 0.5
        color3f inputs:subsurface_color = (1, 0.5, 0.5)
        float inputs:subsurface_radius = 0.1
        color3f inputs:subsurface_radius_scale = (1, 0.2, 0.1)
    }` ) );

		// Fully transmissive with a depth: the depth's colour tints inside, and the base colour (the opaque substrate's) not at all.
		expect( material.color.toArray() ).toEqual( [ 1, 1, 1 ] );
		expect( [ material.metalness, material.roughness, material.ior, material.diffuseRoughness ] ).toEqual( [ 0.25, 0.35, 1.45, 0.6 ] );
		expect( [ material.clearcoat, material.clearcoatRoughness ] ).toEqual( [ 0.5, 0.1 ] );
		expect( [ material.sheen, ...material.sheenColor.toArray() ] ).toEqual( [ 1, 1, 0, 0 ] );
		expect( [ material.iridescence, material.iridescenceThicknessMinimum, material.iridescenceThicknessMaximum ] ).toEqual( [ 1, 300, 300 ] );
		expect( [ ...material.emissive.toArray(), material.emissiveIntensity ] ).toEqual( [ 1, 0.5, 0.25, 2 ] );
		expect( [ material.transmission, ...material.attenuationColor.toArray(), material.attenuationDistance ] ).toEqual( [ 1, 0.5, 1, 1, 2 ] );
		expect( [ material.subsurface, material.subsurfaceRadiusScale, ...material.subsurfaceRadius ] ).toEqual( [ 0.5, 0.1, 1, 0.2, 0.1 ] );

	} );

	it( 'places a texture by Blender\'s Mapping chain, with its gain, wrap, colour space, a grey roughness map and a normal map', async () => {

		const { material } = await materialOf( scene( `    token outputs:mtlx:surface.connect = </mat/pbr.outputs:surface>
    def Shader "pbr"
    {
        uniform token info:id = "ND_open_pbr_surface_surfaceshader"
        color3f inputs:base_color.connect = </mat/graph.outputs:color>
        float inputs:specular_roughness.connect = </mat/graph.outputs:rough>
        float3 inputs:geometry_normal.connect = </mat/graph.outputs:normal>
    }
    def NodeGraph "graph"
    {
        color3f outputs:color.connect = </mat/graph/tint.outputs:out>
        float outputs:rough.connect = </mat/graph/rough.outputs:out>
        float3 outputs:normal.connect = </mat/graph/nmap.outputs:out>
        def Shader "uv"
        {
            uniform token info:id = "ND_texcoord_vector2"
        }
        def Shader "to3"
        {
            uniform token info:id = "ND_convert_vector2_vector3"
            float2 inputs:in.connect = </mat/graph/uv.outputs:out>
        }
        def Shader "scale"
        {
            uniform token info:id = "ND_multiply_vector3"
            float3 inputs:in1.connect = </mat/graph/to3.outputs:out>
            float3 inputs:in2 = (2, 4, 1)
        }
        def Shader "turn"
        {
            uniform token info:id = "ND_rotate3d_vector3"
            float3 inputs:in.connect = </mat/graph/scale.outputs:out>
            float inputs:amount = 90
            float3 inputs:axis = (0, 0, 1)
        }
        def Shader "move"
        {
            uniform token info:id = "ND_add_vector3"
            float3 inputs:in1.connect = </mat/graph/turn.outputs:out>
            float3 inputs:in2 = (0.5, 0.25, 0)
        }
        def Shader "to2"
        {
            uniform token info:id = "ND_convert_vector3_vector2"
            float3 inputs:in.connect = </mat/graph/move.outputs:out>
        }
        def Shader "img"
        {
            uniform token info:id = "ND_image_color4"
            asset inputs:file = @./wood.png@ (
                colorSpace = "srgb_texture"
            )
            float2 inputs:texcoord.connect = </mat/graph/to2.outputs:out>
            string inputs:uaddressmode = "mirror"
            string inputs:vaddressmode = "clamp"
        }
        def Shader "rgb"
        {
            uniform token info:id = "ND_convert_color4_color3"
            color4f inputs:in.connect = </mat/graph/img.outputs:out>
        }
        def Shader "tint"
        {
            uniform token info:id = "ND_multiply_color3"
            color3f inputs:in1.connect = </mat/graph/rgb.outputs:out>
            color3f inputs:in2 = (0.5, 0.25, 1)
        }
        def Shader "rough"
        {
            uniform token info:id = "ND_image_float"
            asset inputs:file = @./rough.png@
        }
        def Shader "nimg"
        {
            uniform token info:id = "ND_image_vector3"
            asset inputs:file = @./normal.png@
        }
        def Shader "nmap"
        {
            uniform token info:id = "ND_normalmap_float"
            float3 inputs:in.connect = </mat/graph/nimg.outputs:out>
            float inputs:scale = 0.5
        }
    }` ), images );

		// Scaled (2, 4), turned 90° as MaterialX's rotate3d turns, moved (0.5, 0.25): u' = 4v + 0.5, v' = −2u + 0.25.
		expect( material.map.matrixAutoUpdate ).toBe( false );
		expect( Array.from( material.map.matrix.elements ).map( v => Math.round( v * 1e6 ) / 1e6 + 0 ) ).toEqual( [ 0, - 2, 0, 4, 0, 0, 0.5, 0.25, 1 ] );
		expect( [ material.map.colorSpace, material.map.wrapS, material.map.wrapT ] ).toEqual( [ SRGBColorSpace, MirroredRepeatWrapping, ClampToEdgeWrapping ] );
		expect( material.color.toArray() ).toEqual( [ 0.5, 0.25, 1 ] );
		expect( material.roughnessMap.userData.usdPath ).toMatch( /rough\.png$/ );
		expect( material.roughness ).toBe( 1 );
		expect( material.normalMap.userData.usdPath ).toMatch( /normal\.png$/ );
		expect( material.normalScale.toArray() ).toEqual( [ 0.5, 0.5 ] );

	} );

	it( 'keeps a texture blended with a colour where its pixels cannot be read, and says so; bakes noise over the surface', async () => {

		const { material, result } = await materialOf( scene( `    token outputs:mtlx:surface.connect = </mat/pbr.outputs:surface>
    def Shader "pbr"
    {
        uniform token info:id = "ND_open_pbr_surface_surfaceshader"
        color3f inputs:base_color.connect = </mat/blend.outputs:out>
        color3f inputs:specular_color.connect = </mat/noise.outputs:out>
    }
    def Shader "img"
    {
        uniform token info:id = "ND_image_color3"
        asset inputs:file = @./leather.png@
    }
    def Shader "blend"
    {
        uniform token info:id = "ND_mix_color3"
        color3f inputs:fg.connect = </mat/img.outputs:out>
        color3f inputs:bg = (0.5, 0.5, 0.5)
        float inputs:mix = 0.7
    }
    def Shader "noise"
    {
        uniform token info:id = "ND_noise3d_color3"
    }` ), images );

		expect( material.map.userData.usdPath ).toMatch( /leather\.png$/ );
		expect( result.warnings.some( w => /mixes of a texture/.test( w ) ) ).toBe( true );
		// Noise over the surface's position: baked into this mesh's uvs, the colour 1 under it.
		expect( material.specularColorMap.name ).toMatch( /baked on a mesh/ );
		expect( material.specularColor.toArray() ).toEqual( [ 1, 1, 1 ] );

	} );

	const surfaces = ( mix ) => `    token outputs:mtlx:surface.connect = </mat/m.outputs:out>
    def Shader "red"
    {
        uniform token info:id = "ND_open_pbr_surface_surfaceshader"
        color3f inputs:base_color = (1, 0, 0)
        float inputs:specular_roughness = 0.2
    }
    def Shader "blue"
    {
        uniform token info:id = "ND_open_pbr_surface_surfaceshader"
        color3f inputs:base_color = (0, 0, 1)
        float inputs:base_metalness = 1
        float inputs:specular_roughness = 0.6
        float inputs:fuzz_weight = 1
    }
    def Shader "m"
    {
        uniform token info:id = "ND_mix_surfaceshader"
        token inputs:fg.connect = </mat/red.outputs:out>
        token inputs:bg.connect = </mat/blue.outputs:out>
        ${mix}
    }
    def Shader "mask"
    {
        uniform token info:id = "ND_image_float"
        asset inputs:file = @./mask.png@
    }`;
	// 2 × 2 RGBA8 images: red, blue, and a mask black on the left and white on the right.
	const pixels = ( rgba ) => {

		const texture = new DataTexture( new Uint8Array( [ ...rgba( 0 ), ...rgba( 1 ), ...rgba( 0 ), ...rgba( 1 ) ] ), 2, 2 );
		texture.needsUpdate = true;
		return texture;

	};

	const painted = { resolveImage: async path => pixels( /mask/.test( path ) ? ( x ) => [ 255 * x, 255 * x, 255 * x, 255 ] : /red/.test( path ) ? () => [ 255, 0, 0, 255 ] : () => [ 0, 0, 255, 255 ] ) };
	const columns = ( texture ) => [ 0, 1 ].map( ( x ) => Array.from( texture.image.data.slice( x * 4, x * 4 + 3 ) ) );
	const withImages = ( layers ) => ( { ...layers, 'red.png': '', 'blue.png': '', 'mask.png': '' } );

	it( 'reads a mix of two surfaces as pbrt\'s mix material, the fuzz of the one that has it kept', async () => {

		const { material, result } = await materialOf( scene( surfaces( 'float inputs:mix = 0.25' ) ) );
		expect( material.color.toArray().map( ( v ) => + v.toFixed( 6 ) ) ).toEqual( [ 0.25, 0, 0.75 ] );
		expect( material.metalness ).toBeCloseTo( 0.75, 9 );
		expect( material.roughness ).toBeCloseTo( 0.5, 9 );
		expect( material.sheen ).toBeCloseTo( 0.75, 9 );
		expect( result.warnings.some( w => /no surface shader/.test( w ) ) ).toBe( false );

	} );

	it( 'bakes a mix a texture drives: a colour mix into one map, a mix of surfaces into its colours and finish', async () => {

		const colour = await materialOf( withImages( scene( `    token outputs:mtlx:surface.connect = </mat/pbr.outputs:surface>
    def Shader "pbr"
    {
        uniform token info:id = "ND_open_pbr_surface_surfaceshader"
        color3f inputs:base_color.connect = </mat/blend.outputs:out>
    }
    def Shader "red"
    {
        uniform token info:id = "ND_image_color3"
        asset inputs:file = @./red.png@
    }
    def Shader "blue"
    {
        uniform token info:id = "ND_image_color3"
        asset inputs:file = @./blue.png@
    }
    def Shader "mask"
    {
        uniform token info:id = "ND_image_float"
        asset inputs:file = @./mask.png@
    }
    def Shader "blend"
    {
        uniform token info:id = "ND_mix_color3"
        color3f inputs:fg.connect = </mat/red.outputs:out>
        color3f inputs:bg.connect = </mat/blue.outputs:out>
        float inputs:mix.connect = </mat/mask.outputs:out>
    }` ) ), painted );
		expect( columns( colour.material.map ) ).toEqual( [[ 0, 0, 255 ], [ 255, 0, 0 ]] );
		expect( colour.result.warnings.some( w => /mixes of a texture/.test( w ) ) ).toBe( false );

		const { material } = await materialOf( withImages( scene( surfaces( 'float inputs:mix.connect = </mat/mask.outputs:out>' ) ) ), painted );
		expect( columns( material.map ) ).toEqual( [[ 0, 0, 255 ], [ 255, 0, 0 ]] );
		// Roughness and metalness through the surface map (G, B), the mask's mean weighing the rest.
		expect( [ material.roughness, material.metalness, material.roughnessMap === material.metalnessMap ] ).toEqual( [ 1, 1, true ] );
		expect( material.sheen ).toBeCloseTo( 0.5, 9 );

	} );

	it( 'reads Standard Surface and glTF PBR', async () => {

		const standard = await materialOf( scene( `    token outputs:mtlx:surface.connect = </mat/ss.outputs:out>
    def Shader "ss"
    {
        uniform token info:id = "ND_standard_surface_surfaceshader"
        float inputs:base = 0.5
        color3f inputs:base_color = (1, 0.5, 0)
        float inputs:metalness = 1
        float inputs:specular_roughness = 0.4
        float inputs:diffuse_roughness = 0.3
        float inputs:coat = 1
        float inputs:emission = 3
        color3f inputs:emission_color = (0, 1, 0)
    }` ) );
		expect( standard.material.color.toArray() ).toEqual( [ 0.5, 0.25, 0 ] );
		expect( [ standard.material.metalness, standard.material.roughness, standard.material.clearcoat, standard.material.diffuseRoughness ] ).toEqual( [ 1, 0.4, 1, 0.3 ] );
		expect( [ ...standard.material.emissive.toArray(), standard.material.emissiveIntensity ] ).toEqual( [ 0, 1, 0, 3 ] );

		const gltf = await materialOf( scene( `    token outputs:mtlx:surface.connect = </mat/g.outputs:out>
    def Shader "g"
    {
        uniform token info:id = "ND_gltf_pbr_surfaceshader"
        color3f inputs:base_color = (0.2, 0.4, 0.6)
        float inputs:metallic = 0
        float inputs:roughness = 0.7
        float inputs:transmission = 1
        float inputs:ior = 1.33
    }` ) );
		expect( gltf.material.color.toArray() ).toEqual( [ 0.2, 0.4, 0.6 ] );
		expect( [ gltf.material.metalness, gltf.material.roughness, gltf.material.transmission, gltf.material.ior ] ).toEqual( [ 0, 0.7, 1, 1.33 ] );

	} );

	it( 'reads a MaterialX height map at its own slope: per UV unit over 16, times the normal map after it', async () => {

		const sized = { resolveImage: async path => Object.assign( new Texture( { width: 512, height: 512 } ), { name: path } ) };
		const bumped = ( nodes ) => scene( `    token outputs:mtlx:surface.connect = </mat/s.outputs:out>
    def Shader "s"
    {
        uniform token info:id = "ND_open_pbr_surface_surfaceshader"
        float3 inputs:geometry_normal.connect = </mat/n.outputs:out>
    }
    def Shader "h"
    {
        uniform token info:id = "ND_image_float"
        asset inputs:file = @./rough.png@
    }
${nodes}` );

		// Blender's Bump node: heighttonormal at Strength, a normal map at Distance (negative when inverted).
		const blender = ( distance ) => bumped( `    def Shader "hn"
    {
        uniform token info:id = "ND_heighttonormal_vector3"
        float inputs:in.connect = </mat/h.outputs:out>
        float inputs:scale = 2
    }
    def Shader "n"
    {
        uniform token info:id = "ND_normalmap_float"
        float3 inputs:in.connect = </mat/hn.outputs:out>
        float inputs:scale = ${distance}
    }` );
		const { material } = await materialOf( blender( 0.5 ), sized );
		expect( material.bumpMap.userData.usdPath ).toMatch( /rough\.png$/ );
		expect( material.bumpScale ).toBe( 2 * 0.5 * 512 / 16 );
		expect( material.normalMap ).toBeNull();
		expect( ( await materialOf( blender( - 0.5 ), sized ) ).material.bumpScale ).toBe( - 2 * 0.5 * 512 / 16 );

		const node = await materialOf( bumped( `    def Shader "n"
    {
        uniform token info:id = "ND_bump_vector3"
        float inputs:height.connect = </mat/h.outputs:out>
        float inputs:scale = 0.25
    }` ), sized );
		expect( node.material.bumpScale ).toBe( 0.25 * 512 / 16 );

	} );

	it( 'gives a clear coat its own normal map, only under a coat, and drops a coat height map', async () => {

		const coated = ( id, coat, input, node = 'normalmap_float' ) => scene( `    token outputs:mtlx:surface.connect = </mat/s.outputs:out>
    def Shader "s"
    {
        uniform token info:id = "${id}"
        float inputs:${coat} = 1
        float3 inputs:${input}.connect = </mat/nmap.outputs:out>
    }
    def Shader "nimg"
    {
        uniform token info:id = "ND_image_vector3"
        asset inputs:file = @./normal.png@
    }
    def Shader "nmap"
    {
        uniform token info:id = "ND_${node}"
        float3 inputs:in.connect = </mat/nimg.outputs:out>
        float inputs:scale = 0.5
    }` );

		for ( const [ id, coat, input ] of [
			[ 'ND_open_pbr_surface_surfaceshader', 'coat_weight', 'geometry_coat_normal' ],
			[ 'ND_standard_surface_surfaceshader', 'coat', 'coat_normal' ],
			[ 'ND_gltf_pbr_surfaceshader', 'clearcoat', 'clearcoat_normal' ],
		] ) {

			const { material } = await materialOf( coated( id, coat, input ), images );
			expect( material.clearcoatNormalMap.userData.usdPath ).toMatch( /normal\.png$/ );
			expect( material.clearcoatNormalScale.toArray() ).toEqual( [ 0.5, 0.5 ] );
			expect( material.normalMap ).toBeNull();

		}

		const bare = await materialOf( coated( 'ND_standard_surface_surfaceshader', 'specular', 'coat_normal' ), images );
		expect( bare.material.clearcoatNormalMap ).toBeNull();

		const height = await materialOf( coated( 'ND_standard_surface_surfaceshader', 'coat', 'coat_normal', 'heighttonormal_vector3' ), images );
		expect( [ height.material.clearcoatNormalMap, height.material.bumpMap ] ).toEqual( [ null, null ] );
		expect( height.result.warnings.some( w => /coat normals from a height map/.test( w ) ) ).toBe( true );

	} );

	// OpenPBR's base colour (or roughness) from one node over constants.
	const fed = ( input, type, id, node ) => scene( `    token outputs:mtlx:surface.connect = </mat/pbr.outputs:surface>
    def Shader "pbr"
    {
        uniform token info:id = "ND_open_pbr_surface_surfaceshader"
        ${type} inputs:${input}.connect = </mat/n.outputs:out>
    }
    def Shader "n"
    {
        uniform token info:id = "${id}"
        ${node}
    }` );
	const rounded = ( values ) => values.map( v => Math.round( v * 1e4 ) / 1e4 );

	it( 'adjusts hue, saturation and value as MaterialX\'s hsvadjust does, in HSV', async () => {

		const hsv = async ( colour, amount ) => rounded( ( await materialOf( fed( 'base_color', 'color3f', 'ND_hsvadjust_color3', `color3f inputs:in = (${colour})
        vector3f inputs:amount = (${amount})` ) ) ).material.color.toArray() );
		// Saturation halved in HSV: (1, 0.5, 0.5) has s 0.5, v 1 → s 0.25. (HSL read it as s 1, l 0.75: 0.875, 0.625, 0.625.)
		expect( await hsv( '1, 0.5, 0.5', '0, 0.5, 1' ) ).toEqual( [ 1, 0.75, 0.75 ] );
		// A third of a turn, red to green; past a whole turn it wraps.
		expect( await hsv( '1, 0, 0', '0.3333333, 1, 1' ) ).toEqual( [ 0, 1, 0 ] );
		expect( await hsv( '0, 0, 1', '1.5, 1, 1' ) ).toEqual( [ 1, 1, 0 ] );
		// Value scales every channel; grey has no hue to turn.
		expect( await hsv( '1, 0.5, 0.25', '0, 1, 0.5' ) ).toEqual( [ 0.5, 0.25, 0.125 ] );
		expect( await hsv( '0.4, 0.4, 0.4', '0.25, 2, 1' ) ).toEqual( [ 0.4, 0.4, 0.4 ] );
		// A negative turn wraps the other way; saturation stops at 1 (MaterialX's would go negative); nothing to do, unchanged.
		expect( await hsv( '1, 0, 0', '-0.6666667, 1, 1' ) ).toEqual( [ 0, 1, 0 ] );
		expect( await hsv( '1, 0.5, 0.5', '0, 4, 1' ) ).toEqual( [ 1, 0, 0 ] );
		expect( await hsv( '1, -0.5, 0', '0, 1, 1' ) ).toEqual( [ 1, - 0.5, 0 ] );

	} );

	// Roughness and metalness from channels of one image (MaterialX extract nodes), and the image's own texels.
	const packed = ( roughIndex, metalIndex, uv = '', node = 'image' ) => scene( `    token outputs:mtlx:surface.connect = </mat/pbr.outputs:surface>
    def Shader "pbr"
    {
        uniform token info:id = "ND_open_pbr_surface_surfaceshader"
        float inputs:specular_roughness.connect = </mat/rough.outputs:out>
        float inputs:base_metalness.connect = </mat/metal.outputs:out>
    }
    def Shader "rough"
    {
        uniform token info:id = "ND_extract_color4"
        color4f inputs:in.connect = </mat/img.outputs:out>
        int inputs:index = ${roughIndex}
    }
    def Shader "metal"
    {
        uniform token info:id = "ND_extract_color4"
        color4f inputs:in.connect = </mat/img.outputs:out>
        int inputs:index = ${metalIndex}
    }
    def Shader "img"
    {
        uniform token info:id = "ND_${node}_color4"
        asset inputs:file = @rough.png@
        string inputs:uaddressmode = "mirror"
        ${uv}
    }` );
	// 2 × 2 texels, each channel its own values: R 10 20 30 40, G 50…, B 90…, A 130…
	const texels = () => Uint8Array.from( { length: 16 }, ( _, i ) => 10 + 10 * ( i >> 2 ) + 40 * ( i & 3 ) );
	const packedImage = { resolveImage: async ( path ) => {

		const texture = new DataTexture( texels(), 2, 2 );
		texture.name = path;
		texture.flipY = true;
		texture.needsUpdate = true;
		return texture;

	} };
	const channelOf = ( texture, c ) => Array.from( { length: 4 }, ( _, i ) => texture.image.data[ i * 4 + c ] );

	it( 'copies a roughness or metalness packed in another channel into the one the engine reads', async () => {

		// Roughness from red (the engine reads green), metalness from alpha (it reads blue).
		const { material, result } = await materialOf( packed( 0, 3 ), packedImage );
		expect( channelOf( material.roughnessMap, 1 ) ).toEqual( [ 10, 20, 30, 40 ] );
		expect( channelOf( material.metalnessMap, 2 ) ).toEqual( [ 130, 140, 150, 160 ] );
		// A data map, rows, wrap and flip as the image's; the factor 1 so the map is the value.
		expect( [ material.roughnessMap.colorSpace, material.roughnessMap.flipY, material.roughnessMap.wrapS, material.roughnessMap.wrapT ] )
			.toEqual( [ LinearSRGBColorSpace, true, MirroredRepeatWrapping, RepeatWrapping ] );
		expect( [ material.roughness, material.metalness ] ).toEqual( [ 1, 1 ] );
		expect( result.warnings.some( ( w ) => /channel/.test( w ) ) ).toBe( false );

		// Green and blue are read where they are: the image itself, no copy.
		const direct = await materialOf( packed( 1, 2 ), packedImage );
		expect( direct.material.roughnessMap ).toBe( direct.material.metalnessMap );
		expect( direct.material.roughnessMap.image.data ).toEqual( texels() );

	} );

	it( 'copies one channel once however many slots read it, and keeps the uv placement', async () => {

		const { material } = await materialOf( packed( 0, 0, 'float2 inputs:uvtiling = (2, 3)', 'tiledimage' ), packedImage );
		expect( material.roughnessMap.image ).toBe( material.metalnessMap.image );
		expect( channelOf( material.metalnessMap, 2 ) ).toEqual( [ 10, 20, 30, 40 ] );
		expect( material.roughnessMap.matrixAutoUpdate ).toBe( false );
		expect( [ material.roughnessMap.matrix.elements[ 0 ], material.roughnessMap.matrix.elements[ 4 ] ] ).toEqual( [ 2, 3 ] );

	} );

	it( 'copies a preview surface\'s roughness read from a UsdUVTexture\'s red output, as exporters connect a grey map', async () => {

		const { material } = await materialOf( scene( `    token outputs:surface.connect = </mat/preview.outputs:surface>
    def Shader "preview"
    {
        uniform token info:id = "UsdPreviewSurface"
        float inputs:roughness.connect = </mat/tex.outputs:r>
        float inputs:metallic.connect = </mat/tex.outputs:b>
    }
    def Shader "tex"
    {
        uniform token info:id = "UsdUVTexture"
        asset inputs:file = @rough.png@
    }` ), packedImage );
		expect( channelOf( material.roughnessMap, 1 ) ).toEqual( [ 10, 20, 30, 40 ] );
		expect( channelOf( material.metalnessMap, 2 ) ).toEqual( [ 90, 100, 110, 120 ] );

	} );

	it( 'copies a float image\'s channel as 8-bit data, clamped to 0–1, and reads no alpha from an RGB one', async () => {

		// RGB floats: red 0.5, 2, −1, 0.25 over the four texels.
		const floats = { resolveImage: async () => {

			const texture = new DataTexture( Float32Array.from( [ 0.5, 0, 0, 2, 0, 0, - 1, 0, 0, 0.25, 0, 0 ] ), 2, 2, RGBFormat, FloatType );
			texture.needsUpdate = true;
			return texture;

		} };
		const { material, result } = await materialOf( packed( 0, 3 ), floats );
		expect( channelOf( material.roughnessMap, 1 ) ).toEqual( [ 128, 255, 0, 64 ] );
		expect( material.metalnessMap ).toBeNull();
		expect( result.warnings.some( ( w ) => /metalness from a texture's "a" channel could not be read here/.test( w ) ) ).toBe( true );

	} );

	it( 'keeps a packed channel as a constant only where the image\'s pixels cannot be read', async () => {

		const { material, result } = await materialOf( packed( 0, 1 ), images );
		expect( material.roughnessMap ).toBeNull();
		expect( result.warnings.some( ( w ) => /roughness from a texture's "r" channel could not be read here/.test( w ) ) ).toBe( true );

	} );

	// OpenPBR roughness from node "out" of a float graph over the packed image's channels, nodes r, g, b and a.
	const roughGraph = ( nodes ) => scene( `    token outputs:mtlx:surface.connect = </mat/pbr.outputs:surface>
    def Shader "pbr"
    {
        uniform token info:id = "ND_open_pbr_surface_surfaceshader"
        float inputs:specular_roughness.connect = </mat/out.outputs:out>
    }
    def Shader "img"
    {
        uniform token info:id = "ND_image_color4"
        asset inputs:file = @rough.png@
    }
${[ 'r', 'g', 'b', 'a' ].map( ( c, i ) => `    def Shader "${c}"
    {
        uniform token info:id = "ND_extract_color4"
        color4f inputs:in.connect = </mat/img.outputs:out>
        int inputs:index = ${i}
    }` ).join( '\n' )}
${nodes}` );
	const node = ( name, id, inputs ) => `    def Shader "${name}"
    {
        uniform token info:id = "${id}"
${inputs.map( ( line ) => `        ${line}` ).join( '\n' )}
    }`;
	const link = ( input, to ) => `float inputs:${input}.connect = </mat/${to}.outputs:out>`;
	const roughnessBytes = async ( nodes, options = packedImage ) => {

		const { material, result } = await materialOf( roughGraph( nodes ), options );
		return { bytes: material.roughnessMap && channelOf( material.roughnessMap, 1 ), factor: material.roughness, result };

	};

	it( 'folds a float graph of one texture and constants into the copy, texel for texel', async () => {

		// R is 10 20 30 40 (of 255). A mix with a constant: 0.5 · R + 0.5 · 0.4.
		const mixed = await roughnessBytes( node( 'out', 'ND_mix_float', [ link( 'fg', 'r' ), 'float inputs:bg = 0.4', 'float inputs:mix = 0.5' ] ) );
		expect( [ mixed.bytes, mixed.factor ] ).toEqual( [[ 56, 61, 66, 71 ], 1 ] );
		// A mask between two constants: 0.2 + 0.6 · R.
		const masked = await roughnessBytes( node( 'out', 'ND_mix_float', [ 'float inputs:fg = 0.8', 'float inputs:bg = 0.2', link( 'mix', 'r' ) ] ) );
		expect( masked.bytes ).toEqual( [ 57, 63, 69, 75 ] );
		// A floor, an inversion, an offset and a clamp.
		expect( ( await roughnessBytes( node( 'out', 'ND_max_float', [ link( 'in1', 'r' ), 'float inputs:in2 = 0.098' ] ) ) ).bytes ).toEqual( [ 25, 25, 30, 40 ] );
		expect( ( await roughnessBytes( node( 'out', 'ND_invert_float', [ link( 'in', 'r' ) ] ) ) ).bytes ).toEqual( [ 245, 235, 225, 215 ] );
		expect( ( await roughnessBytes( node( 'out', 'ND_add_float', [ 'float inputs:in1 = 0.2', link( 'in2', 'r' ) ] ) ) ).bytes ).toEqual( [ 61, 71, 81, 91 ] );
		expect( ( await roughnessBytes( `${node( 'x4', 'ND_multiply_float', [ link( 'in1', 'r' ), 'float inputs:in2 = 4' ] )}
${node( 'out', 'ND_clamp_float', [ link( 'in', 'x4' ), 'float inputs:high = 0.5' ] )}` ) ).bytes ).toEqual( [ 40, 80, 120, 128 ] );

	} );

	it( 'composes float nodes in order: each step on the values the one before it gave', async () => {

		// ( R + 0.1 ) · 2: the offset doubles too.
		expect( ( await roughnessBytes( `${node( 'plus', 'ND_add_float', [ link( 'in1', 'r' ), 'float inputs:in2 = 0.1' ] )}
${node( 'out', 'ND_multiply_float', [ link( 'in1', 'plus' ), 'float inputs:in2 = 2' ] )}` ) ).bytes ).toEqual( [ 71, 91, 111, 131 ] );
		// A clamp after a floor keeps the floor.
		expect( ( await roughnessBytes( `${node( 'floor', 'ND_max_float', [ link( 'in1', 'r' ), 'float inputs:in2 = 0.098' ] )}
${node( 'out', 'ND_clamp_float', [ link( 'in', 'floor' ) ] )}` ) ).bytes ).toEqual( [ 25, 25, 30, 40 ] );
		// A clamp above every value the texture can give is its low end, a constant.
		const above = await roughnessBytes( `${node( 'cap', 'ND_min_float', [ link( 'in1', 'r' ), 'float inputs:in2 = 0.1' ] )}
${node( 'out', 'ND_clamp_float', [ link( 'in', 'cap' ), 'float inputs:low = 0.5' ] )}` );
		expect( [ above.bytes, above.factor ] ).toEqual( [ null, 0.5 ] );
		// A constant less a texture turns it over.
		expect( ( await roughnessBytes( node( 'out', 'ND_subtract_float', [ 'float inputs:in1 = 0.6', link( 'in2', 'r' ) ] ) ) ).bytes ).toEqual( [ 143, 133, 123, 113 ] );

	} );

	it( 'leaves a float graph that changes nothing to the image itself, and reads a clamp whose ends cross as its high end', async () => {

		const plain = await materialOf( roughGraph( node( 'out', 'ND_clamp_float', [ link( 'in', 'g' ) ] ) ), packedImage );
		expect( plain.material.roughnessMap.image.data ).toEqual( texels() );
		const crossed = await roughnessBytes( node( 'out', 'ND_clamp_float', [ link( 'in', 'g' ), 'float inputs:low = 0.8', 'float inputs:high = 0.2' ] ) );
		expect( [ crossed.bytes, crossed.factor ] ).toEqual( [ null, 0.2 ] );

	} );

	it( 'bakes a float graph of two textures texel by texel, each shaped first', async () => {

		// max( max( B, 0.42 ), 4.386 R ): B 90…120, R 10…40.
		const bytes = ( await roughnessBytes( `${node( 'floored', 'ND_max_float', [ link( 'in1', 'b' ), 'float inputs:in2 = 0.42' ] )}
${node( 'scaled', 'ND_multiply_float', [ link( 'in1', 'r' ), 'float inputs:in2 = 4.386' ] )}
${node( 'out', 'ND_max_float', [ link( 'in1', 'floored' ), link( 'in2', 'scaled' ) ] )}` ) ).bytes;
		expect( bytes ).toEqual( [ 107, 107, 132, 175 ] );

	} );

	it( 'keeps a float graph\'s effect where a colour reads it: a gain as the colour, a mix baked', async () => {

		const colour = ( nodes ) => scene( `    token outputs:mtlx:surface.connect = </mat/pbr.outputs:surface>
    def Shader "pbr"
    {
        uniform token info:id = "ND_open_pbr_surface_surfaceshader"
        color3f inputs:base_color.connect = </mat/grey.outputs:out>
    }
    def Shader "img"
    {
        uniform token info:id = "ND_image_float"
        asset inputs:file = @rough.png@
    }
${nodes}
    def Shader "grey"
    {
        uniform token info:id = "ND_convert_float_color3"
        float inputs:in.connect = </mat/out.outputs:out>
    }` );
		const gained = await materialOf( colour( node( 'out', 'ND_multiply_float', [ 'float inputs:in1.connect = </mat/img.outputs:out>', 'float inputs:in2 = 0.5' ] ) ), packedImage );
		expect( gained.material.color.toArray() ).toEqual( [ 0.5, 0.5, 0.5 ] );
		expect( gained.material.map.image.data ).toEqual( texels() );
		// The mix baked as a colour mix is (sRGB, 8 bits a level of colour), not the float copy.
		const mixed = await materialOf( colour( node( 'out', 'ND_mix_float', [ 'float inputs:fg = 0.9', 'float inputs:bg = 0.1', 'float inputs:mix.connect = </mat/img.outputs:out>' ] ) ), packedImage );
		expect( mixed.material.map.colorSpace ).toBe( SRGBColorSpace );
		expect( mixed.result.warnings.some( ( w ) => /mixes of a texture are read/.test( w ) ) ).toBe( false );
		// Any other shape is the float's copy, linear, holding the gain: no tint on top.
		const shaped = await materialOf( colour( `${node( 'half', 'ND_multiply_float', [ 'float inputs:in1.connect = </mat/img.outputs:out>', 'float inputs:in2 = 0.5' ] )}
${node( 'out', 'ND_add_float', [ 'float inputs:in1.connect = </mat/half.outputs:out>', 'float inputs:in2 = 0.2' ] )}` ), packedImage );
		expect( shaped.material.color.toArray() ).toEqual( [ 1, 1, 1 ] );
		expect( [ shaped.material.map.colorSpace, channelOf( shaped.material.map, 0 ) ] ).toEqual( [ LinearSRGBColorSpace, [ 56, 61, 66, 71 ]] );

	} );

	it( 'copies one channel once a shape: two slots reading it shaped differently get their own', async () => {

		const { material } = await materialOf( scene( `    token outputs:mtlx:surface.connect = </mat/pbr.outputs:surface>
    def Shader "pbr"
    {
        uniform token info:id = "ND_open_pbr_surface_surfaceshader"
        float inputs:specular_roughness.connect = </mat/plus.outputs:out>
        float inputs:base_metalness.connect = </mat/r.outputs:out>
    }
    def Shader "img"
    {
        uniform token info:id = "ND_image_color4"
        asset inputs:file = @rough.png@
    }
    def Shader "r"
    {
        uniform token info:id = "ND_extract_color4"
        color4f inputs:in.connect = </mat/img.outputs:out>
        int inputs:index = 0
    }
    def Shader "plus"
    {
        uniform token info:id = "ND_add_float"
        float inputs:in1.connect = </mat/r.outputs:out>
        float inputs:in2 = 0.2
    }` ), packedImage );
		expect( channelOf( material.roughnessMap, 1 ) ).toEqual( [ 61, 71, 81, 91 ] );
		expect( channelOf( material.metalnessMap, 2 ) ).toEqual( [ 10, 20, 30, 40 ] );

	} );

	it( 'bakes a float node of two textures as MaterialX computes it, texel by texel', async () => {

		// R 10 20 30 40, G 50…, B 90… (of 255).
		expect( ( await roughnessBytes( node( 'out', 'ND_max_float', [ link( 'in1', 'r' ), link( 'in2', 'b' ) ] ) ) ).bytes ).toEqual( [ 90, 100, 110, 120 ] );
		expect( ( await roughnessBytes( `${node( 'x10', 'ND_multiply_float', [ link( 'in1', 'r' ), 'float inputs:in2 = 10' ] )}
${node( 'out', 'ND_max_float', [ link( 'in1', 'x10' ), link( 'in2', 'b' ) ] )}` ) ).bytes ).toEqual( [ 100, 200, 255, 255 ] );
		expect( ( await roughnessBytes( node( 'out', 'ND_min_float', [ link( 'in1', 'b' ), link( 'in2', 'r' ) ] ) ) ).bytes ).toEqual( [ 10, 20, 30, 40 ] );
		// 0.75 R + 0.25 G.
		const mixed = await roughnessBytes( node( 'out', 'ND_mix_float', [ link( 'fg', 'r' ), link( 'bg', 'g' ), 'float inputs:mix = 0.75' ] ) );
		expect( mixed.bytes ).toEqual( [ 20, 30, 40, 50 ] );
		expect( mixed.result.warnings.some( ( w ) => /MaterialX/.test( w ) ) ).toBe( false );
		// B + ( 1 − B ) R.
		const masked = await roughnessBytes( node( 'out', 'ND_mix_float', [ 'float inputs:fg = 1', link( 'bg', 'b' ), link( 'mix', 'r' ) ] ) );
		expect( masked.bytes ).toEqual( [ 96, 112, 127, 141 ] );

	} );

	it( 'leaves a float graph of textures to the first texture where their pixels cannot be read', async () => {

		const { material, result } = await materialOf( roughGraph( node( 'out', 'ND_max_float', [ link( 'in1', 'g' ), link( 'in2', 'b' ) ] ) ), images );
		expect( material.roughnessMap.name ).toBe( 'rough.png' );
		expect( result.warnings.some( ( w ) => /max of a texture is read as the texture alone/.test( w ) ) ).toBe( true );

	} );

	it( 'keeps the constant where the image cannot be decoded, not the stand-in a failed decode leaves', async () => {

		const failing = { resolveImage: async ( path ) => {

			const texture = new Texture( { width: 2, height: 2, data: null } );
			texture.name = path;
			setImageReader( texture, async () => {

				throw new Error( 'corrupt' );

			}, { resident: false } );
			return texture;

		} };
		// Green is where the engine reads roughness: no copy needed, but the shape is; the decode fails.
		const shaped = await roughnessBytes( node( 'out', 'ND_mix_float', [ link( 'fg', 'g' ), 'float inputs:bg = 0.4', 'float inputs:mix = 0.5' ] ), failing );
		expect( shaped.bytes ).toBeNull();
		expect( shaped.result.warnings.some( ( w ) => /could not be decoded/.test( w ) ) ).toBe( true );
		const copied = await roughnessBytes( node( 'out', 'ND_dot_float', [ link( 'in', 'r' ) ] ), failing );
		expect( copied.bytes ).toBeNull();

	} );

	it( 'does not read a colour output as one channel', async () => {

		const { material, result } = await materialOf( scene( `    token outputs:surface.connect = </mat/preview.outputs:surface>
    def Shader "preview"
    {
        uniform token info:id = "UsdPreviewSurface"
        float inputs:roughness.connect = </mat/tex.outputs:rgb>
    }
    def Shader "tex"
    {
        uniform token info:id = "UsdUVTexture"
        asset inputs:file = @rough.png@
    }` ), packedImage );
		expect( material.roughnessMap ).toBeNull();
		expect( result.warnings.some( ( w ) => /"rgb" channel could not be read here/.test( w ) ) ).toBe( true );

	} );

	it( 'keeps two materials apart that differ only in their metalness map', async () => {

		const material = ( name, index ) => `def Material "${name}"
{
    token outputs:mtlx:surface.connect = </${name}/pbr.outputs:surface>
    def Shader "pbr"
    {
        uniform token info:id = "ND_open_pbr_surface_surfaceshader"
        float inputs:base_metalness.connect = </${name}/m.outputs:out>
    }
    def Shader "m"
    {
        uniform token info:id = "ND_extract_color4"
        color4f inputs:in.connect = </${name}/img.outputs:out>
        int inputs:index = ${index}
    }
    def Shader "img"
    {
        uniform token info:id = "ND_image_color4"
        asset inputs:file = @rough.png@
    }
}`;
		const mesh = ( name, bound, x ) => `def Mesh "${name}" (
    prepend apiSchemas = ["MaterialBindingAPI"]
)
{
    int[] faceVertexCounts = [3]
    int[] faceVertexIndices = [0, 1, 2]
    point3f[] points = [(${x}, 0, 0), (${x + 1}, 0, 0), (${x}, 1, 0)]
    rel material:binding = </${bound}>
}`;
		const result = await load( { 'root.usda': usda( [ material( 'red', 0 ), material( 'alpha', 3 ), mesh( 'a', 'red', 0 ), mesh( 'b', 'alpha', 2 ) ].join( '\n' ) ), 'rough.png': '' }, 'root.usda', packedImage );
		const [ a, b ] = meshes( result.group ).map( ( m ) => m.material );
		expect( a ).not.toBe( b );
		expect( [ channelOf( a.metalnessMap, 2 ), channelOf( b.metalnessMap, 2 ) ] ).toEqual( [[ 10, 20, 30, 40 ], [ 130, 140, 150, 160 ]] );

	} );

	it( 'refuses a half-float image\'s raw bits rather than read them as values', async () => {

		const half = { resolveImage: async () => {

			const texture = new DataTexture( new Uint16Array( 16 ).fill( 0x3800 ), 2, 2 );
			texture.needsUpdate = true;
			return texture;

		} };
		const { material, result } = await materialOf( packed( 0, 1 ), half );
		expect( material.roughnessMap ).toBeNull();
		expect( result.warnings.some( ( w ) => /"r" channel could not be read here/.test( w ) ) ).toBe( true );

	} );

	it( 'places a preview surface\'s textures by UsdTransform2d, each its own: scaled, then turned, then moved', async () => {

		const { group } = await load( { 'root.usda': usda( `def Mesh "a"
{
    int[] faceVertexCounts = [3]
    int[] faceVertexIndices = [0, 1, 2]
    point3f[] points = [(0, 0, 0), (1, 0, 0), (0, 1, 0)]
    texCoord2f[] primvars:st = [(0, 0), (1, 0), (0, 1)] ( interpolation = "vertex" )
    rel material:binding = </M>
}
def Material "M"
{
    token outputs:surface.connect = </M/S.outputs:surface>
    def Shader "S"
    {
        uniform token info:id = "UsdPreviewSurface"
        color3f inputs:diffuseColor.connect = </M/C.outputs:rgb>
        float inputs:roughness.connect = </M/R.outputs:g>
        normal3f inputs:normal.connect = </M/N.outputs:rgb>
        token outputs:surface
    }
    def Shader "C"
    {
        uniform token info:id = "UsdUVTexture"
        asset inputs:file = @c.png@
        float2 inputs:st.connect = </M/T1.outputs:result>
        float3 outputs:rgb
    }
    def Shader "R"
    {
        uniform token info:id = "UsdUVTexture"
        asset inputs:file = @r.png@
        float2 inputs:st.connect = </M/T2.outputs:result>
        float outputs:g
    }
    def Shader "N"
    {
        uniform token info:id = "UsdUVTexture"
        asset inputs:file = @n.png@
        float2 inputs:st.connect = </M/T1.outputs:result>
        float3 outputs:rgb
    }
    def Shader "T1"
    {
        uniform token info:id = "UsdTransform2d"
        float2 inputs:in.connect = </M/P.outputs:result>
        float2 inputs:scale = (4, 2)
        float2 inputs:translation = (0.25, 0.5)
        float inputs:rotation = 90
        float2 outputs:result
    }
    def Shader "T2"
    {
        uniform token info:id = "UsdTransform2d"
        float2 inputs:in.connect = </M/T1.outputs:result>
        float2 inputs:scale = (2, 2)
        float2 outputs:result
    }
    def Shader "P"
    {
        uniform token info:id = "UsdPrimvarReader_float2"
        string inputs:varname = "st"
        float2 outputs:result
    }
}` ), 'c.png': '', 'r.png': '', 'n.png': '' }, 'root.usda', { resolveImage: async () => new Texture() } );
		const [ { material } ] = meshes( group );
		const at = ( map, u, v ) => new Vector3( u, v, 1 ).applyMatrix3( map.matrix );
		// (1, 0) scaled to (4, 0), turned a quarter to (0, 4), moved.
		expect( at( material.map, 1, 0 ).distanceTo( new Vector3( 0.25, 4.5, 1 ) ) ).toBeLessThan( 1e-9 );
		expect( at( material.map, 0, 1 ).distanceTo( new Vector3( - 1.75, 0.5, 1 ) ) ).toBeLessThan( 1e-9 );
		expect( at( material.roughnessMap, 1, 0 ).distanceTo( new Vector3( 0.5, 9, 1 ) ) ).toBeLessThan( 1e-9 );
		expect( at( material.normalMap, 1, 0 ).distanceTo( new Vector3( 0.25, 4.5, 1 ) ) ).toBeLessThan( 1e-9 );
		expect( material.map.matrixAutoUpdate ).toBe( false );

	} );

	it( 'takes the scale of the channel it reads (UsdUVTexture\'s scale is per channel)', async () => {

		const { material } = await materialOf( scene( `    token outputs:surface.connect = </mat/preview.outputs:surface>
    def Shader "preview"
    {
        uniform token info:id = "UsdPreviewSurface"
        float inputs:roughness.connect = </mat/tex.outputs:g>
        float inputs:metallic.connect = </mat/tex.outputs:a>
    }
    def Shader "tex"
    {
        uniform token info:id = "UsdUVTexture"
        asset inputs:file = @rough.png@
        float4 inputs:scale = (0.1, 0.5, 0.2, 0.25)
    }` ), packedImage );
		expect( [ material.roughness, material.metalness ] ).toEqual( [ 0.5, 0.25 ] );
		expect( channelOf( material.metalnessMap, 2 ) ).toEqual( [ 130, 140, 150, 160 ] );

	} );

	it( 'takes one channel of a colour as MaterialX\'s extract and separate nodes do', async () => {

		const roughness = async ( id, node, output = 'out' ) => ( await materialOf( scene( `    token outputs:mtlx:surface.connect = </mat/pbr.outputs:surface>
    def Shader "pbr"
    {
        uniform token info:id = "ND_open_pbr_surface_surfaceshader"
        float inputs:specular_roughness.connect = </mat/n.outputs:${output}>
    }
    def Shader "n"
    {
        uniform token info:id = "${id}"
        ${node}
    }` ) ) ).material.roughness;
		expect( await roughness( 'ND_extract_color3', 'color3f inputs:in = (0.2, 0.4, 0.6)\n        int inputs:index = 1' ) ).toBeCloseTo( 0.4, 6 );
		expect( await roughness( 'ND_extract_color3', 'color3f inputs:in = (0.2, 0.4, 0.6)\n        int inputs:index = 2' ) ).toBeCloseTo( 0.6, 6 );
		expect( await roughness( 'ND_separate3_color3', 'color3f inputs:in = (0.2, 0.4, 0.6)', 'outg' ) ).toBeCloseTo( 0.4, 6 );
		expect( await roughness( 'ND_separate3_color3', 'color3f inputs:in = (0.2, 0.4, 0.6)', 'outb' ) ).toBeCloseTo( 0.6, 6 );

	} );

	const graph = body => scene( `    token outputs:mtlx:surface.connect = </mat/surface.outputs:out>
    def Shader "surface"
    {
        uniform token info:id = "ND_surface"
        token inputs:bsdf.connect = </mat/bsdf.outputs:out>
        token inputs:edf.connect = </mat/edf.outputs:out>
    }
${body}` );

	it( 'reads a BSDF graph as its lobes say: a plain diffuse reflects nothing specular', async () => {

		const { material } = await materialOf( graph( `    def Shader "bsdf"
    {
        uniform token info:id = "ND_oren_nayar_diffuse_bsdf"
        color3f inputs:color = (0.2, 0.4, 0.6)
        float inputs:roughness = 0.8
    }` ) );
		expect( material.color.toArray() ).toEqual( [ 0.2, 0.4, 0.6 ] );
		expect( [ material.metalness, material.specularIntensity, material.transmission ] ).toEqual( [ 0, 0, 0 ] );
		expect( material.diffuseRoughness ).toBe( 0.8 );

	} );

	it( 'mixes a diffuse and a conductor by the mix\'s weights, its colour from the artistic IOR\'s reflectivity', async () => {

		const { material } = await materialOf( graph( `    def Shader "diffuse"
    {
        uniform token info:id = "ND_oren_nayar_diffuse_bsdf"
        color3f inputs:color = (0.4, 0.4, 0.4)
    }
    def Shader "artistic"
    {
        uniform token info:id = "ND_artistic_ior"
        color3f inputs:reflectivity = (1, 0.8, 0.4)
        color3f inputs:edge_color = (1, 1, 1)
    }
    def Shader "metal"
    {
        uniform token info:id = "ND_conductor_bsdf"
        color3f inputs:ior.connect = </mat/artistic.outputs:ior>
        color3f inputs:extinction.connect = </mat/artistic.outputs:extinction>
        float2 inputs:roughness = (0.3, 0.3)
    }
    def Shader "bsdf"
    {
        uniform token info:id = "ND_mix_bsdf"
        token inputs:fg.connect = </mat/metal.outputs:out>
        token inputs:bg.connect = </mat/diffuse.outputs:out>
        float inputs:mix = 0.25
    }` ) );
		expect( material.metalness ).toBeCloseTo( 0.25 );
		expect( material.color.toArray().map( v => Math.round( v * 1000 ) / 1000 ) ).toEqual( [ 0.55, 0.5, 0.4 ] );
		// A lobe's roughness is GGX α: the engine's is its square root.
		expect( material.roughness ).toBeCloseTo( Math.sqrt( 0.3 ) );

	} );

	it( 'reads a transmitting dielectric as glass, and a uniform EDF as emission', async () => {

		const { material } = await materialOf( graph( `    def Shader "bsdf"
    {
        uniform token info:id = "ND_dielectric_bsdf"
        color3f inputs:tint = (0.9, 1, 0.7)
        float inputs:ior = 1.33
        float2 inputs:roughness = (0.1, 0.1)
        string inputs:scatter_mode = "RT"
    }
    def Shader "edf"
    {
        uniform token info:id = "ND_uniform_edf"
        color3f inputs:color = (8, 4, 1)
    }` ) );
		expect( [ material.transmission, material.ior, material.roughness ] ).toEqual( [ 1, 1.33, Math.sqrt( 0.1 ) ] );
		expect( material.color.toArray() ).toEqual( [ 0.9, 1, 0.7 ] );
		expect( [ ...material.emissive.toArray(), material.emissiveIntensity ] ).toEqual( [ 1, 0.5, 0.125, 8 ] );

	} );

	it( 'reads a roughness_anisotropy as MaterialX\'s α, as Blender writes one under each lobe', async () => {

		const { material, result } = await materialOf( graph( `    def Shader "alpha"
    {
        uniform token info:id = "ND_roughness_anisotropy"
        float inputs:roughness = 0.4
    }
    def Shader "bsdf"
    {
        uniform token info:id = "ND_dielectric_bsdf"
        float2 inputs:roughness.connect = </mat/alpha.outputs:out>
    }` ) );
		expect( material.roughness ).toBeCloseTo( 0.4, 9 );
		expect( result.warnings.some( w => /roughness_anisotropy/.test( w ) ) ).toBe( false );

	} );

	it( 'splits a BSDF mix a texture drives evenly, and says so', async () => {

		const { material, result } = await materialOf( graph( `    def Shader "diffuse"
    {
        uniform token info:id = "ND_oren_nayar_diffuse_bsdf"
        color3f inputs:color = (1, 1, 1)
    }
    def Shader "glass"
    {
        uniform token info:id = "ND_dielectric_bsdf"
        string inputs:scatter_mode = "RT"
    }
    def Shader "mask"
    {
        uniform token info:id = "ND_image_float"
        asset inputs:file = @./rough.png@
    }
    def Shader "bsdf"
    {
        uniform token info:id = "ND_mix_bsdf"
        token inputs:fg.connect = </mat/glass.outputs:out>
        token inputs:bg.connect = </mat/diffuse.outputs:out>
        float inputs:mix.connect = </mat/mask.outputs:out>
    }` ), images );
		expect( material.transmission ).toBeCloseTo( 0.5 );
		expect( result.warnings.some( w => /driven by a texture/.test( w ) ) ).toBe( true );

	} );

	it( 'bakes a BSDF mix a texture drives at the top, as Blender writes its Mix Shader: each side a material', async () => {

		const { material, result } = await materialOf( withImages( graph( `    def Shader "diffuse"
    {
        uniform token info:id = "ND_oren_nayar_diffuse_bsdf"
        color3f inputs:color = (1, 0, 0)
    }
    def Shader "metal"
    {
        uniform token info:id = "ND_conductor_bsdf"
        color3f inputs:ior = (0.18, 0.42, 1.37)
        float2 inputs:roughness = (0.36, 0.36)
    }
    def Shader "mask"
    {
        uniform token info:id = "ND_image_float"
        asset inputs:file = @./mask.png@
    }
    def Shader "bsdf"
    {
        uniform token info:id = "ND_mix_bsdf"
        token inputs:fg.connect = </mat/diffuse.outputs:out>
        token inputs:bg.connect = </mat/metal.outputs:out>
        float inputs:mix.connect = </mat/mask.outputs:out>
    }` ) ), painted );
		// Black on the left, the gold of that metal's index; white on the right, the red diffuse.
		const [ left, right ] = columns( material.map );
		expect( left[ 0 ] > left[ 1 ] && left[ 1 ] > left[ 2 ] && left[ 2 ] > 0 ).toBe( true );
		expect( right ).toEqual( [ 255, 0, 0 ] );
		const finish = [ 0, 1 ].map( ( x ) => Array.from( material.metalnessMap.image.data.slice( x * 4 + 1, x * 4 + 3 ) ) );
		expect( finish ).toEqual( [[ 153, 255 ], [ 255, 0 ]] );
		expect( result.warnings.some( w => /driven by a texture/.test( w ) ) ).toBe( false );

	} );

	it( 'places a copy of a texture, leaving the image other materials share as it was', async () => {

		const shared = `def Material "other"
{
    token outputs:surface.connect = </other/s.outputs:surface>
    def Shader "s"
    {
        uniform token info:id = "UsdPreviewSurface"
        color3f inputs:diffuseColor.connect = </other/t.outputs:rgb>
    }
    def Shader "t"
    {
        uniform token info:id = "UsdUVTexture"
        asset inputs:file = @./wood.png@
    }
}
def Mesh "plain"
{
    int[] faceVertexCounts = [3]
    int[] faceVertexIndices = [0, 1, 2]
    point3f[] points = [(0, 0, 0), (1, 0, 0), (0, 1, 0)]
    texCoord2f[] primvars:st = [(0, 0), (1, 0), (0, 1)] (
        interpolation = "vertex"
    )
    rel material:binding = </other>
}`;
		const { result } = await materialOf( scene( `    token outputs:surface.connect = </mat/s.outputs:surface>
    def Shader "s"
    {
        uniform token info:id = "UsdPreviewSurface"
        color3f inputs:diffuseColor.connect = </mat/t.outputs:rgb>
    }
    def Shader "t"
    {
        uniform token info:id = "UsdUVTexture"
        asset inputs:file = @./wood.png@
        float2 inputs:st.connect = </mat/place.outputs:result>
    }
    def Shader "place"
    {
        uniform token info:id = "UsdTransform2d"
        float2 inputs:in.connect = </mat/st.outputs:result>
        float2 inputs:scale = (4, 4)
    }
    def Shader "st"
    {
        uniform token info:id = "UsdPrimvarReader_float2"
        string inputs:varname = "st"
    }`, shared ), images );

		const [ placed, plain ] = meshes( result.group ).map( m => m.material.map );
		plain.updateMatrix();
		expect( [ placed, plain ].map( ( map ) => [ map.matrix.elements[ 0 ], map.matrix.elements[ 4 ] ] ) ).toEqual( [[ 4, 4 ], [ 1, 1 ]] );

	} );

} );

describe( 'USD cameras, lights and dome', () => {

	const SCENE = { 'root.usda': usda( `def Camera "shot"
{
    float focalLength = 35
    float horizontalAperture = 36
    float verticalAperture = 20
    float2 clippingRange = (1, 1000)
    double3 xformOp:translate = (0, 1, 5)
    uniform token[] xformOpOrder = ["xformOp:translate"]
}
def RectLight "key"
{
    color3f inputs:color = (1, 0.5, 0.25)
    float inputs:exposure = 3
    float inputs:intensity = 2
    float inputs:width = 4
    float inputs:height = 2
    double3 xformOp:translate = (0, 10, 0)
    uniform token[] xformOpOrder = ["xformOp:translate"]
}
def DomeLight "sky"
{
    float inputs:exposure = 1
    asset inputs:texture:file = @./sky.exr@
    float3 xformOp:rotateXYZ = (0, 25, 0)
    uniform token[] xformOpOrder = ["xformOp:rotateXYZ"]
}` ), 'sky.exr': '' };

	it( 'gives a camera an authored near clip as its clip start, and none from UsdGeom\'s fallback', async () => {

		const camera = clipping => usda( `def Camera "shot"
{
${clipping}    float focalLength = 35
}` );
		expect( ( await load( { 'root.usda': camera( '    float2 clippingRange = (1.1, 100)\n' ) } ) ).cameras[ 0 ].userData.clipStart ).toBeCloseTo( 1.1 );
		expect( ( await load( { 'root.usda': camera( '' ) } ) ).cameras[ 0 ].userData.clipStart ).toBeUndefined();

	} );

	it( 'gives a camera its lens: an f-stop and focus distance as its depth of field, none without them', async () => {

		const camera = ( lens ) => usda( `def Camera "shot"
{
${lens}    float focalLength = 50
    float verticalAperture = 24
}` );
		const [ shot ] = ( await load( { 'root.usda': camera( '    float fStop = 2\n    float focusDistance = 3\n' ) } ) ).cameras;
		const effects = shot.userData.__rayzeeEffects;
		// Radius 50 mm / 2 / 2 in tenths of a unit: 1.25 units.
		const tanHalf = Math.tan( shot.fov * Math.PI / 360 );
		expect( effects ).toMatchObject( { enableDOF: true, focusDistance: 3, autoFocusMode: 'manual' } );
		expect( effects.dofBlur ).toBeCloseTo( 1.25 / ( 3 * tanHalf ), 9 );
		expect( effects.focalLength * 0.001 / ( 2 * effects.aperture ) ).toBeCloseTo( 1.25, 9 );
		for ( const lens of [ '', '    float fStop = 2\n', '    float focusDistance = 3\n' ] ) {

			expect( ( await load( { 'root.usda': camera( lens ) } ) ).cameras[ 0 ].userData.__rayzeeEffects ).toBeUndefined();

		}

	} );

	it( 'makes a camera with the apertures\' field of view', async () => {

		const { cameras } = await load( SCENE );
		expect( cameras ).toHaveLength( 1 );
		expect( cameras[ 0 ].name ).toBe( 'shot' );
		expect( cameras[ 0 ].fov ).toBeCloseTo( 2 * Math.atan( 20 / 70 ) * 180 / Math.PI, 5 );
		expect( cameras[ 0 ].position.toArray() ).toEqual( [ 0, 1, 5 ] );

	} );

	it( 'gives a camera its apertures\' shape where the file sets them, and none from UsdGeom\'s fallback', async () => {

		const { cameras, render } = await load( SCENE );
		expect( cameras[ 0 ].userData.aspect ).toBeCloseTo( 36 / 20, 9 );
		expect( render ).toBeNull();
		expect( ( await load( { 'root.usda': usda( 'def Camera "shot"\n{\n    float focalLength = 35\n}' ) } ) ).cameras[ 0 ].userData.aspect ).toBeUndefined();

	} );

	it( 'takes the RenderSettings the stage names: its size, its camera first, the view fitted as its policy says', async () => {

		// The aperture is 36 × 20 (1.8); 500 × 400 pixels twice as wide as tall make a 2.5 picture, 400 × 400 a square.
		const scene = ( policy, [ w, h ], pixelAspect = 1, named = '/Render/final' ) => ( { 'root.usda': usda( `(
    renderSettingsPrimPath = "${named}"
)
def Camera "wide"
{
    float focalLength = 20
}
def Camera "shot"
{
    float focalLength = 35
    float horizontalAperture = 36
    float verticalAperture = 20
}
def Scope "Render"
{
    def RenderSettings "draft"
    {
        uniform int2 resolution = (64, 64)
        rel camera = </wide>
    }
    def RenderSettings "final"
    {
        uniform int2 resolution = (${w}, ${h})
        uniform float pixelAspectRatio = ${pixelAspect}
        uniform token aspectRatioConformPolicy = "${policy}"
        rel camera = </shot>
    }
}` ) } );
		// [ policy, resolution, pixel aspect, picture's aspect, vertical aperture after ]
		const cases = [
			[ 'expandAperture', [ 500, 400 ], 2, 2.5, 20 ],
			[ 'expandAperture', [ 400, 400 ], 1, 1, 36 ],
			[ 'cropAperture', [ 500, 400 ], 2, 2.5, 14.4 ],
			[ 'cropAperture', [ 400, 400 ], 1, 1, 20 ],
			[ 'adjustApertureWidth', [ 400, 400 ], 1, 1, 20 ],
			[ 'adjustApertureHeight', [ 500, 400 ], 2, 2.5, 14.4 ],
			[ 'adjustPixelAspectRatio', [ 500, 400 ], 2, 1.8, 20 ],
			[ 'unknown', [ 400, 400 ], 1, 1, 36 ],
		];
		for ( const [ policy, size, pixelAspect, aspect, vertical ] of cases ) {

			const { cameras, render } = await load( scene( policy, size, pixelAspect ) );
			expect( cameras.map( ( c ) => c.name ) ).toEqual( [ 'shot', 'wide' ] );
			expect( render ).toEqual( { width: size[ 0 ], height: size[ 1 ], aspect: expect.closeTo( aspect, 9 ) } );
			expect( cameras[ 0 ].userData.aspect ).toBeCloseTo( aspect, 9 );
			expect( cameras[ 0 ].fov ).toBeCloseTo( 2 * Math.atan( vertical / 70 ) * 180 / Math.PI, 6 );

		}

		// Two and none named: neither. The only one: that one.
		expect( ( await load( scene( 'expandAperture', [ 500, 400 ], 2, '' ) ) ).render ).toBeNull();
		const only = scene( 'expandAperture', [ 400, 400 ], 1, '' );
		only[ 'root.usda' ] = only[ 'root.usda' ].replace( /def RenderSettings "draft"[^}]*}/, '' );
		expect( ( await load( only ) ).render ).toEqual( { width: 400, height: 400, aspect: 1 } );

	} );

	it( 'reads RenderSettings alike from text and from OpenUSD\'s crate of it', async () => {

		for ( const name of [ 'render.usda', 'render.usdc' ] ) {

			const bytes = readFileSync( new URL( `./fixtures/${name}`, import.meta.url ) );
			const files = new USDFiles( [ name ], async () => new Uint8Array( bytes ) );
			const { cameras, render } = await loadUSDScene( { files, entryPath: name, resolveImage: async () => null, resolveEnvironment: async () => null } );
			expect( render ).toEqual( { width: 500, height: 400, aspect: 2.5 } );
			expect( cameras[ 0 ].name ).toBe( 'shot' );
			expect( cameras[ 0 ].fov ).toBeCloseTo( 2 * Math.atan( 14.4 / 70 ) * 180 / Math.PI, 6 );

		}

	} );

	it( 'makes a rect light of the radiance intensity × 2^exposure, its colour normalised', async () => {

		const { lights } = await load( SCENE );
		expect( lights ).toHaveLength( 1 );
		expect( lights[ 0 ].intensity ).toBeCloseTo( 16 );
		expect( lights[ 0 ].color.toArray() ).toEqual( [ 1, 0.5, 0.25 ] );
		expect( [ lights[ 0 ].width, lights[ 0 ].height ] ).toEqual( [ 4, 2 ] );
		expect( lights[ 0 ].userData.normalize ).toBe( false );

	} );

	const light = ( type, body, name = 'light' ) => usda( `def ${type} "${name}"
{
${body}
}` );

	it( 'reads a normalized rect or disk light as π × intensity of power, whatever its size', async () => {

		const { lights: [ rect ] } = await load( { 'root.usda': light( 'RectLight', `    float inputs:intensity = 10
    float inputs:width = 2
    float inputs:height = 1
    bool inputs:normalize = 1` ) } );
		expect( rect.intensity ).toBeCloseTo( 10 * Math.PI );
		expect( rect.userData.normalize ).toBe( true );
		expect( rect.userData.__radianceConverted ).toBe( true );

		const { lights: [ disk ] } = await load( { 'root.usda': light( 'DiskLight', `    float inputs:intensity = 10
    float inputs:radius = 0.5
    bool inputs:normalize = 1` ) } );
		expect( disk.intensity ).toBeCloseTo( 10 * Math.PI );
		expect( disk.userData.shape ).toBe( 'disk' );

	} );

	// OpenUSD 25.08's UsdLux.BlackbodyTemperatureAsRgb (Blender 5.1's pxr).
	const OPENUSD_BLACKBODY = { 2300: [ 2.2283, 0.727, 0.0876 ], 4000: [ 1.414, 0.924, 0.5333 ], 6500: [ 1.0433, 0.9836, 1.0346 ], 10000: [ 0.8718, 0.9947, 1.43 ] };

	it( 'colours a light by its colour temperature, UsdLux\'s blackbody times its colour', async () => {

		const lamp = ( type, body ) => load( { 'root.usda': light( type, `    color3f inputs:color = (1, 0.5, 0.25)\n${body}` ) } );
		for ( const [ kelvin, rgb ] of Object.entries( OPENUSD_BLACKBODY ) ) {

			const { lights: [ sphere ] } = await lamp( 'SphereLight', `    bool inputs:enableColorTemperature = 1\n    float inputs:colorTemperature = ${kelvin}` );
			expect( sphere.userData ).toMatchObject( { useTemperature: true, temperature: + kelvin } );
			blackbodyToLinearRGB( sphere.userData.temperature ).forEach( ( v, i ) => expect( Math.abs( v - rgb[ i ] ) ).toBeLessThan( 0.005 ) );
			expect( sphere.color.toArray() ).toEqual( [ 1, 0.5, 0.25 ] );

		}

		// UsdLux's range is 1000–10000 K; off by default, whatever the temperature.
		expect( ( await lamp( 'RectLight', '    bool inputs:enableColorTemperature = 1\n    float inputs:colorTemperature = 20000' ) ).lights[ 0 ].userData.temperature ).toBe( 10000 );
		expect( ( await lamp( 'DistantLight', '    bool inputs:enableColorTemperature = 1' ) ).lights[ 0 ].userData.temperature ).toBe( 6500 );
		expect( ( await lamp( 'SphereLight', '    float inputs:colorTemperature = 3000' ) ).lights[ 0 ].userData.useTemperature ).toBeUndefined();
		const dome = await lamp( 'DomeLight', '    bool inputs:enableColorTemperature = 1' );
		expect( dome.warnings.some( w => /dome light colour temperature/.test( w ) ) ).toBe( true );

	} );

	it( 'gives a sphere light π × radiance × its area of power, the area left out when normalized', async () => {

		const sphere = normalize => load( { 'root.usda': light( 'SphereLight', `    float inputs:intensity = 10
    float inputs:radius = 0.25
    bool inputs:normalize = ${normalize}` ) } );
		expect( ( await sphere( 0 ) ).lights[ 0 ].intensity ).toBeCloseTo( Math.PI * 10 * 4 * Math.PI * 0.25 ** 2 );
		expect( ( await sphere( 1 ) ).lights[ 0 ].intensity ).toBeCloseTo( Math.PI * 10 );

	} );

	it( 'reads a distant light as the irradiance it gives a surface facing it', async () => {

		const sun = body => load( { 'root.usda': light( 'DistantLight', body ) } ).then( r => r.lights[ 0 ] );
		const normalized = await sun( `    float inputs:intensity = 3
    float inputs:angle = 10
    bool inputs:normalize = 1` );
		expect( normalized.intensity ).toBeCloseTo( 3 );
		expect( normalized.userData.__luxConverted ).toBe( true );
		// USD's own fallbacks, intensity 50000 over a disc 0.53° wide.
		const fallback = await sun( '    float inputs:exposure = 0' );
		expect( fallback.intensity ).toBeCloseTo( 50000 * Math.PI * Math.sin( 0.265 * Math.PI / 180 ) ** 2 );

	} );

	it( 'aims spot and distant lights down their prim\'s −Z', async () => {

		const aim = async ( type, extra = '' ) => {

			const { lights: [ l ] } = await load( { 'root.usda': light( type, `${extra}    float3 xformOp:rotateXYZ = (-90, 0, 0)
    double3 xformOp:translate = (1, 2, 3)
    uniform token[] xformOpOrder = ["xformOp:translate", "xformOp:rotateXYZ"]` ) } );
			l.updateMatrixWorld( true );
			return l.target.getWorldPosition( new Vector3() ).sub( l.getWorldPosition( new Vector3() ) ).normalize().toArray();

		};

		for ( const direction of [ await aim( 'DistantLight' ), await aim( 'SphereLight', '    float inputs:shaping:cone:angle = 30\n' ) ] ) {

			[ 0, - 1, 0 ].forEach( ( expected, i ) => expect( direction[ i ] ).toBeCloseTo( expected ) );

		}

	} );

	it( 'makes the dome light the environment, turned from USD\'s lat-long convention to the engine\'s', async () => {

		const { environment } = await load( SCENE );
		expect( environment.texture.name ).toBe( 'sky.exr' );
		expect( environment.intensity ).toBeCloseTo( 2 );
		expect( environment.rotation ).toBeCloseTo( 65 );

	} );

	it( 'builds a _1 shape whole from odd sizes: no spine, a pointed end, a radius only the old schemas have', async () => {

		// [ prim, expected box ( min, max ) about its origin ]
		const box = async ( prim ) => {

			const [ mesh ] = meshes( ( await load( { 'root.usda': usda( prim ) } ) ).group );
			const position = mesh.geometry.getAttribute( 'position' );
			expect( Array.from( position.array ).every( Number.isFinite ), prim ).toBe( true );
			mesh.geometry.computeBoundingBox();
			const b = mesh.geometry.boundingBox.clone().applyMatrix4( mesh.matrixWorld );
			return [ ...b.min.toArray(), ...b.max.toArray() ].map( v => Math.round( v * 1e4 ) / 1e4 + 0 );

		};

		// No spine: the larger sphere.
		expect( await box( 'def Capsule_1 "C" { double radiusBottom = 1\n double radiusTop = 0.5\n double height = 0 }' ) ).toEqual( [ - 1, - 1, - 1, 1, 1, 1 ] );
		// A pointed top: its sphere is a point at the spine's end, z = 1; the bottom one R = 1 / cos( atan( 1 / 2 ) ) at −1 − 0.5.
		const pointed = await box( 'def Capsule_1 "C" { double radiusBottom = 1\n double radiusTop = 0\n double height = 2 }' );
		expect( pointed[ 5 ] ).toBeCloseTo( 1, 3 );
		expect( pointed[ 2 ] ).toBeCloseTo( - 1.5 - Math.hypot( 1, 0.5 ), 3 );
		// `radius` is Cylinder's and Capsule's; the _1 schemas fall back to their own radii.
		expect( await box( 'def Cylinder_1 "C" { double radius = 3 }' ) ).toEqual( [ - 1, - 1, - 1, 1, 1, 1 ] );
		expect( await box( 'def Capsule_1 "C" { double radius = 3 }' ) ).toEqual( [ - 0.5, - 0.5, - 1, 0.5, 0.5, 1 ] );

	} );

	it( 'stands a DomeLight_1 on its pole axis: the stage\'s up axis by default, else the one it names', async () => {

		// [ stage up axis, poleAxis, rotation ]: the dome turned 25° about the up axis, or tilted.
		const dome = async ( up, pole, rotate ) => {

			const result = await load( { 'root.usda': usda( `(
    upAxis = "${up}"
)
def DomeLight_1 "sky"
{
    asset inputs:texture:file = @./sky.exr@
${pole ? `    uniform token poleAxis = "${pole}"\n` : ''}    float3 xformOp:rotateXYZ = ${rotate}
    uniform token[] xformOpOrder = ["xformOp:rotateXYZ"]
}` ), 'sky.exr': '' } );
			return { rotation: result.environment.rotation, tilted: result.warnings.some( w => /dome light is tilted/.test( w ) ) };

		};

		// As the DomeLight above (Y up, 25° about Y): 65.
		for ( const [ up, pole, rotate ] of [[ 'Z', null, '(0, 0, 25)' ], [ 'Y', null, '(0, 25, 0)' ], [ 'Z', 'scene', '(0, 0, 25)' ], [ 'Y', 'Y', '(0, 25, 0)' ], [ 'Z', 'Z', '(0, 0, 25)' ]] ) {

			const { rotation, tilted } = await dome( up, pole, rotate );
			expect( [ rotation, tilted ], `${up} up, poleAxis ${pole}` ).toEqual( [ expect.closeTo( 65, 6 ), false ] );

		}

		// Z: +Y goes onto +Z and +Z onto −Y, so a quarter turn back about X stands it up on a Y-up stage.
		expect( await dome( 'Y', 'Z', '(-90, 0, 0)' ) ).toEqual( { rotation: expect.closeTo( 90, 6 ), tilted: false } );
		expect( ( await dome( 'Y', 'Z', '(0, 0, 0)' ) ).tilted ).toBe( true );
		// DomeLight is always +Y: on a Z-up stage, unturned, it lies on its side, as does a Y pole there.
		expect( ( await dome( 'Z', 'Y', '(0, 0, 0)' ) ).tilted ).toBe( true );

	} );

} );

describe( 'USD scenes past the budgets', () => {

	const tri = `int[] faceVertexCounts = [3]
        int[] faceVertexIndices = [0, 1, 2]
        point3f[] points = [(0, 0, 0), (1, 0, 0), (0, 1, 0)]`;

	const scatter = ( name, count ) => `def PointInstancer "${name}"
{
    point3f[] positions = [${Array.from( { length: count }, ( _, i ) => `(${i}, 0, 0)` ).join( ', ' )}]
    int[] protoIndices = [${Array( count ).fill( 0 ).join( ', ' )}]
    prepend rel prototypes = </${name}/proto>
    def Mesh "proto"
    {
        ${tri}
    }
}`;

	const grass = ( name, count ) => `def BasisCurves "${name}"
{
    uniform token type = "linear"
    int[] curveVertexCounts = [${Array( count ).fill( 2 ).join( ', ' )}]
    point3f[] points = [${Array.from( { length: count }, ( _, i ) => `(${i}, 0, 0), (${i}, 1, 0)` ).join( ', ' )}]
    float[] widths = [0.1]
}`;

	it( 'stores a mesh read under several prims of one part once', async () => {

		const { group, triangleCount } = await load( {
			'root.usda': usda( `def Xform "island"
{
    def Xform "rocks"
    {
        def "a" ( prepend references = @./rock.usda@ )
        {
        }
        def "b" ( prepend references = @./rock.usda@ )
        {
            double3 xformOp:translate = (5, 0, 0)
            uniform token[] xformOpOrder = ["xformOp:translate"]
        }
    }
}` ),
			'rock.usda': usda( `(
    defaultPrim = "rock"
)
def Mesh "rock"
{
    ${tri}
}` ),
		} );

		const parts = meshes( group );
		expect( parts ).toHaveLength( 2 );
		expect( parts[ 0 ].geometry ).toBe( parts[ 1 ].geometry );
		expect( triangleCount ).toBe( 1 );

	} );

	it( 'thins copies to the placement budget, keeping a small instancer whole and thinning the large one', async () => {

		const scene = { 'root.usda': usda( `${scatter( 'flowers', 20 )}\n${scatter( 'groundcover', 2000 )}` ) };
		const once = await load( scene, 'root.usda', { maxPlacements: 220 } );
		expect( once.placementCount ).toBeLessThanOrEqual( 220 );
		expect( once.placementCount ).toBeGreaterThan( 150 );
		expect( once.skippedForBudget ).toBe( 0 );
		expect( once.fitNote ).toMatch( /scattered copies kept/ );
		const counts = meshes( once.group ).map( m => m.count ).sort( ( a, b ) => a - b );
		expect( counts[ 0 ] ).toBe( 20 );

		const again = await load( scene, 'root.usda', { maxPlacements: 220 } );
		expect( meshes( again.group ).map( m => m.count ).sort( ( a, b ) => a - b ) ).toEqual( counts );

	} );

	it( 'thins curves to the triangle budget instead of leaving out what is read last', async () => {

		const { triangleCount, fitNote, skippedForBudget, group } = await load(
			{ 'root.usda': usda( `${grass( 'grass', 2000 )}\n${grass( 'fronds', 20 )}` ) },
			'root.usda', { maxTriangles: 1000, curveSteps: 1 }
		);
		expect( fitNote ).toMatch( /of the curves/ );
		expect( skippedForBudget ).toBe( 0 );
		expect( triangleCount ).toBeLessThanOrEqual( 1000 );
		expect( meshes( group ) ).toHaveLength( 2 );

	} );

	it( 'counts a copy of a two-part prototype as one placement', async () => {

		const copies = 300;
		const { group, placementCount, fitNote } = await load( { 'root.usda': usda( `def PointInstancer "trees"
{
    point3f[] positions = [${Array.from( { length: copies }, ( _, i ) => `(${i}, 0, 0)` ).join( ', ' )}]
    int[] protoIndices = [${Array( copies ).fill( 0 ).join( ', ' )}]
    prepend rel prototypes = </trees/tree>
    def Xform "tree"
    {
        def Mesh "trunk"
        {
            ${tri}
        }
        def Mesh "crown"
        {
            int[] faceVertexCounts = [3]
            int[] faceVertexIndices = [0, 1, 2]
            point3f[] points = [(0, 2, 0), (1, 2, 0), (0, 3, 0)]
        }
    }
}` ) }, 'root.usda', { maxPlacements: 400 } );

		expect( fitNote ).toBeNull();
		expect( placementCount ).toBe( copies );
		// Small parts merge into one batch; whatever stays apart is placed by the same matrix list.
		const parts = meshes( group );
		expect( parts.every( m => m.isInstancedMesh && m.count === copies && m.instanceMatrix === parts[ 0 ].instanceMatrix ) ).toBe( true );

	} );

	it( 'leaves a scene within its budgets as it is', async () => {

		const { fitNote, placementCount } = await load( { 'root.usda': usda( scatter( 'few', 10 ) ) }, 'root.usda', { maxPlacements: 100 } );
		expect( fitNote ).toBeNull();
		expect( placementCount ).toBe( 10 );

	} );

} );
