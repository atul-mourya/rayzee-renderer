/**
 * A composed USD stage read into the scene description the pbrt importer's builder takes (PBRTSceneBuilder's IR), so
 * USD scenes get the same instancing, budgets, merging and curve tessellation: meshes and curves become shapes,
 * instanceable prims and point instancers become templates placed once per instance, materials MeshPhysicalMaterials.
 * Cameras, lights and the dome light are built here, as three.js objects.
 */

import {
	Matrix4, Quaternion, Vector3, Euler, Color, MeshPhysicalMaterial, DoubleSide, PerspectiveCamera, OrthographicCamera,
	RectAreaLight, DirectionalLight, PointLight, SpotLight, NumberKeyframeTrack, ColorKeyframeTrack, SRGBColorSpace, NoColorSpace, RepeatWrapping,
	ClampToEdgeWrapping, MirroredRepeatWrapping, BoxGeometry, SphereGeometry, CylinderGeometry, ConeGeometry,
	CapsuleGeometry, PlaneGeometry, LatheGeometry, Vector2, DataTexture, RGBAFormat, Matrix3, BufferGeometry,
	BufferAttribute,
} from 'three';
import { cloneMaterial, lensEffects } from '../pbrt/PBRTSceneBuilder.js';
import { mixMaterials } from '../pbrt/PBRTMaterials.js';
import { artisticEdgeTint, conductorReflectance, edgeTintOf, setMetalEdgeTint, EDGE_COSINE } from '../pbrt/MetalFresnel.js';
import { dilate, srgbByte } from '../pbrt/PBRTTextureBake.js';
import { compileGraph, nodeInputs, imageSampler, bakeGraphRows, bakeMeshRows, packGraph, simplifyGraph } from './MaterialXGraph.js';
import { timeSlicer } from '../../../Platform.js';
import { VOLUME_LAYOUT } from '../../../scene/BufferLayout.js';
import { MAX_VOLUME_VOXELS } from '../../../scene/Volumes.js';
import { Motions, Pose, opBlend, refineValues, timesOf } from './USDMotion.js';
import { Skeletons, isBound, over, skelBindings } from './USDSkel.js';

const DEG = Math.PI / 180;
const GRID = 1 / 255;
// Past this many triangles a mesh takes its points' mean colour: a scene that spills to disk has no room for vertex colours
// (PathTracerStage), and would show them white.
const VERTEX_COLOR_TRIANGLES = 20e6;
const POINT_COLORS = 256; // the colours the points of one prim have at most, each a material
const LIGHT_TYPES = new Set( [ 'RectLight', 'DiskLight', 'SphereLight', 'DistantLight', 'DomeLight', 'DomeLight_1', 'CylinderLight' ] );
// The _1 versions (OpenUSD 24.05) give a cylinder or capsule a radius at each end.
const GPRIMS = new Set( [ 'Sphere', 'Cube', 'Cylinder', 'Cone', 'Capsule', 'Plane', 'Cylinder_1', 'Capsule_1' ] );
// What gives a prim its shape, animated in a simulation or by a modifier.
const SHAPE_VALUES = [ 'points', 'widths', 'radius', 'height', 'size' ];
const MAX_POINT_FLOATS = 2 ** 27; // half a gigabyte of shapes meshes take over time

const SKIPPED = new Set( [ 'Material', 'Shader', 'NodeGraph', 'GeomSubset', 'OpenVDBAsset', 'Field3DAsset', 'SkelAnimation', 'BlendShape' ] );
const PTEX = /\.(ptx|ptex)$/i;
// A file name with a tile in it: UDIM's number (1001 + u + 10 v) or MaterialX's u and v counted from 1.
const UDIM = /<(udim|uvtile)>/i, UDIM_FIRST = 1001, UDIM_LAST = 1100;
const tileOf = ( number ) => ( number ? [ ( number - UDIM_FIRST ) % 10, Math.floor( ( number - UDIM_FIRST ) / 10 ) ] : [ 0, 0 ] );
const tileName = ( asset, number ) => asset.replace( UDIM, ( _, kind ) => ( kind.toLowerCase() === 'udim' ? number : `u${tileOf( number )[ 0 ] + 1}_v${tileOf( number )[ 1 ] + 1}` ) );
const WRAP = { repeat: RepeatWrapping, mirror: MirroredRepeatWrapping, clamp: ClampToEdgeWrapping, black: ClampToEdgeWrapping };

/**
 * UsdGeomCapsule_1 with different end radii, as OpenUSD's GeomUtil builds it: end spheres tangent to the side, round the
 * y axis as three's capsule.
 */
function capsuleHull( bottom, top, height ) {

	// No spine: the side has no slope to be tangent to, and the larger sphere holds the smaller.
	if ( ! ( height > 0 ) ) return new SphereGeometry( Math.max( bottom, top ), 48, 24 );
	const slope = ( bottom - top ) / height, cos = 1 / Math.hypot( 1, slope ), tangent = Math.atan( slope );
	const points = [];
	const arc = ( r, centre, from, to ) => {

		const steps = r > 0 ? Math.max( 2, Math.round( ( to - from ) / Math.PI * 32 ) ) : 0;
		for ( let i = 0; i <= steps; i ++ ) {

			const a = steps ? from + ( to - from ) * i / steps : from;
			points.push( new Vector2( Math.max( r * Math.cos( a ), 0 ), centre + r * Math.sin( a ) ) );

		}

	};

	arc( bottom / cos, - height / 2 - bottom * slope, - Math.PI / 2, tangent );
	arc( top / cos, height / 2 - top * slope, tangent, Math.PI / 2 );
	return new LatheGeometry( points, 32 );

}

// MaterialX nodes are `ND_<node>_<types>`; the node is what a reader dispatches on.
const MTLX_TYPES = /_(?:float|integer|boolean|string|filename|color3|color4|vector2|vector3|vector4|matrix33|matrix44|surfaceshader|BSDF|EDF)(?:FA|I|B)?(?=_|$)/;
const mtlxNode = id => {

	const name = id.slice( 3 );
	const at = name.search( MTLX_TYPES );
	return at > 0 ? name.slice( 0, at ) : name;

};

// The MaterialX surfaces read here, and the method each goes to.
const MTLX_SURFACES = { open_pbr_surface: 'openPbrSurface', standard_surface: 'standardSurface', gltf_pbr: 'gltfPbrSurface', UsdPreviewSurface: 'previewSurface', surface: 'bsdfSurface', mix: 'mixSurface' };
// The surfaces whose inputs a graph the readers cannot fold exactly is baked for (mtlxRead).
const MTLX_BAKED = new Set( [ 'open_pbr_surface', 'standard_surface', 'gltf_pbr', 'UsdPreviewSurface' ] );
const MTLX_ADDRESS = { periodic: 'repeat', mirror: 'mirror', clamp: 'clamp', constant: 'black' };
// A UV set's placement as an affine map, u' = a·u + b·v + c and v' = d·u + e·v + f.
const UV_IDENTITY = [ 1, 0, 0, 0, 1, 0 ];
const isIdentity = ( m ) => m.every( ( v, i ) => Math.abs( v - UV_IDENTITY[ i ] ) < 1e-9 );
const MTLX_IMAGE = new Set( [ 'image', 'tiledimage' ] );
const isNum = v => typeof v === 'number';
const isValue = v => isNum( v ) || Array.isArray( v );
const each = ( v, f ) => ( isNum( v ) ? f( v ) : v.map( f ) );
function zip( a, b, f ) {

	if ( isNum( a ) && isNum( b ) ) return f( a, b );
	const n = Math.max( isNum( a ) ? 1 : a.length, isNum( b ) ? 1 : b.length );
	return Array.from( { length: n }, ( _, i ) => f( isNum( a ) ? a : a[ i ] ?? a[ 0 ], isNum( b ) ? b : b[ i ] ?? b[ 0 ] ) );

}

const mean = v => ( isNum( v ) ? v : v.slice( 0, 3 ).reduce( ( s, x ) => s + x, 0 ) / Math.min( v.length, 3 ) );

// A one-channel texture term (a MaterialX float) and its `shape`: each value v becomes clamp( gain · v + offset, low, high ).
const isScalarTexture = t => !! t?.texture && ( t.mono || /^[rgba]$/.test( t.channel ) );
// The component of a texture's per-channel scale (UsdUVTexture's float4) that its channel takes.
const scaleOf = t => t.texture.scale?.[ t.mono ? 0 : Math.max( 0, 'rgba'.indexOf( t.channel ) ) ] ?? t.texture.scale?.[ 0 ] ?? 1;
const SHAPE_IDENTITY = { gain: 1, offset: 0, low: - Infinity, high: Infinity };
const SCALAR_NODE = /_float$/;

// Placements composed after `m`: scale the result, move it, or turn it as MaterialX's rotate2d does (clockwise).
const uvScale = ( m, [ sx, sy ] ) => [ m[ 0 ] * sx, m[ 1 ] * sx, m[ 2 ] * sx, m[ 3 ] * sy, m[ 4 ] * sy, m[ 5 ] * sy ];
const uvTranslate = ( m, [ tx, ty ] ) => [ m[ 0 ], m[ 1 ], m[ 2 ] + tx, m[ 3 ], m[ 4 ], m[ 5 ] + ty ];
function uvRotate( m, degrees ) {

	const c = Math.cos( degrees * DEG ), s = Math.sin( degrees * DEG );
	return [
		c * m[ 0 ] + s * m[ 3 ], c * m[ 1 ] + s * m[ 4 ], c * m[ 2 ] + s * m[ 5 ],
		c * m[ 3 ] - s * m[ 0 ], c * m[ 4 ] - s * m[ 1 ], c * m[ 5 ] - s * m[ 2 ],
	];

}

// ── MaterialX graphs baked (MaterialXGraph) ──────────────────

// A node's output type from its nodedef id: its first type, the last for a convert, float for a reduction.
// Nodes whose id names an input's type, not their output's (ND_normalmap_float: the scale's).
const MTLX_VECTOR3 = new Set( [ 'normalmap', 'heighttonormal', 'bump' ] );
// MaterialX's nodedef names for its logic nodes.
const MTLX_ALIAS = { logical_and: 'and', logical_or: 'or', logical_not: 'not', logical_xor: 'xor' };
const MTLX_REDUCTIONS = new Set( [ 'extract', 'dotproduct', 'magnitude', 'distance', 'separate2', 'separate3', 'separate4' ] );
function mtlxOutputType( id ) {

	const node = mtlxNode( id );
	const types = id.slice( 3 + node.length ).match( /(?:float|integer|boolean|string|filename|color3|color4|vector2|vector3|vector4|matrix33|matrix44)(?:FA|I|B)?/g ) ?? [];
	if ( MTLX_VECTOR3.has( node ) ) return 'vector3';
	if ( MTLX_REDUCTIONS.has( node ) || ! types.length ) return 'float';
	if ( node === 'convert' ) return types[ types.length - 1 ].replace( /(FA|I|B)$/, '' );
	return types[ 0 ].replace( /(FA|I|B)$/, '' );

}

// A baked map's side at most (texels): a 4096² one is 64 MB a map on the GPU.
const MTLX_BAKE_MAX = 2048;
// Graphs over a surface's position: a map's side for one mesh, texels filled past a chart's edge, meshes a material.
const MTLX_MESH_SIZE = 1024;
const MTLX_MESH_PAD = 4;
const MTLX_MESH_BAKES = 64;
const MTLX_GEOMETRIC = new Set( [ 'texcoord', 'position', 'normal', 'tangent', 'bitangent', 'geomcolor', 'geompropvalue' ] );
// rotate3d's axis is z (its default is y): a turn of the uv plane, which the readers fold.
const aboutZ = ( axis = [ 0, 1, 0 ] ) => Math.abs( axis[ 0 ] ) < 1e-6 && Math.abs( axis[ 1 ] ) < 1e-6;
const MTLX_PASS = new Set( [ 'convert', 'extract', 'separate2', 'separate3', 'separate4', 'dot' ] );

/**
 * What a graph's output is to the readers, which fold it exactly only as: 'constant'; 'uv', a texture coordinate
 * placed by constants; 'texture', one image at such a coordinate, scaled by constants (a float one also moved and
 * clamped by them). Anything else is 'graph'.
 */
function mtlxKind( ref, memo = new Map() ) {

	const { node } = ref;
	if ( memo.has( node ) ) return memo.get( node );
	memo.set( node, 'graph' );
	const kinds = new Map( Object.entries( node.inputs ).map( ( [ n, i ] ) => [ n, i.node ? mtlxKind( i, memo ) : 'constant' ] ) );
	const of = ( n ) => kinds.get( n ) ?? 'constant';
	const rest = ( ...names ) => [ ...kinds ].every( ( [ n, k ] ) => names.includes( n ) || k === 'constant' );
	const pair = ( k ) => ( of( 'in1' ) === k && of( 'in2' ) === 'constant' ) || ( of( 'in2' ) === k && of( 'in1' ) === 'constant' );
	const float = node.type === 'float';
	const c = node.category;
	let kind = 'graph';
	if ( c === 'texcoord' ) kind = ( node.inputs.index?.value ?? 0 ) === 0 ? 'uv' : 'graph';
	else if ( c === 'image' || c === 'tiledimage' ) kind = ( ! node.inputs.texcoord || of( 'texcoord' ) === 'uv' ) && rest( 'texcoord' ) ? 'texture' : 'graph';
	else if ( c === 'place2d' && of( 'texcoord' ) === 'uv' && rest( 'texcoord' ) ) kind = 'uv';
	else if ( c === 'rotate2d' && of( 'in' ) === 'uv' && rest( 'in' ) ) kind = 'uv';
	else if ( c === 'convert' && of( 'in' ) === 'uv' ) kind = 'uv';
	else if ( c === 'rotate3d' && of( 'in' ) === 'uv' && rest( 'in' ) && aboutZ( node.inputs.axis?.value ) ) kind = 'uv';
	else if ( ( c === 'multiply' || c === 'add' ) && pair( 'uv' ) ) kind = 'uv';
	else if ( ( c === 'divide' || c === 'subtract' ) && of( 'in1' ) === 'uv' && of( 'in2' ) === 'constant' ) kind = 'uv';
	else if ( c === 'multiply' && pair( 'texture' ) ) kind = 'texture';
	else if ( c === 'divide' && of( 'in1' ) === 'texture' && of( 'in2' ) === 'constant' ) kind = 'texture';
	else if ( float && ( c === 'add' || c === 'subtract' || c === 'min' || c === 'max' ) && pair( 'texture' ) ) kind = 'texture';
	else if ( float && ( c === 'clamp' || c === 'invert' ) && of( 'in' ) === 'texture' && rest( 'in' ) ) kind = 'texture';
	else if ( MTLX_PASS.has( c ) && of( 'in' ) === 'texture' && rest( 'in' ) ) kind = 'texture';
	else if ( ( c === 'normalmap' || c === 'heighttonormal' ) && of( 'in' ) === 'texture' && of( 'scale' ) === 'constant' ) kind = 'texture';
	else if ( c === 'bump' && of( 'height' ) === 'texture' && of( 'scale' ) === 'constant' ) kind = 'texture';
	else if ( ! MTLX_GEOMETRIC.has( c ) && c !== 'image' && c !== 'tiledimage' && [ ...kinds.values() ].every( ( k ) => k === 'constant' )
		&& ! Object.entries( nodeInputs( c, node.type ) ?? {} ).some( ( [ n, d ] ) => typeof d === 'string' && d.startsWith( '@' ) && ! node.inputs[ n ] ) ) kind = 'constant';
	memo.set( node, kind );
	return kind;

}

// The nodes the readers fold over constants themselves (mtlxOutput).
const MTLX_FOLDED = new Set( [
	'constant', 'dot', 'convert', 'extract', 'separate2', 'separate3', 'separate4', 'combine2', 'combine3', 'combine4', 'mix', 'multiply',
	'divide', 'add', 'subtract', 'min', 'max', 'power', 'modulo', 'invert', 'clamp', 'hsvadjust',
] );

/** Every node behind `root`. */
function mtlxNodes( root ) {

	const seen = new Set();
	const walk = ( { node } ) => {

		if ( seen.has( node ) ) return;
		seen.add( node );
		for ( const input of Object.values( node.inputs ) ) if ( input.node ) walk( input );

	};

	walk( root );
	return [ ...seen ];

}

/**
 * What a normal input's graph bakes: what its normal map or height reads, the map's scale the material's (`normal`:
 * `{ kind: 'normal' | 'height', scale }`), or a normal the graph computes in the surface's space (`kind: 'world'`,
 * baked per mesh into its tangent frame). Any other input is its graph. Null for a normal map whose scale a graph drives.
 */
function mtlxNormalOf( root, name, preview = false ) {

	const constant = ( node, input ) => {

		const v = node.inputs[ input ];
		if ( v?.node ) return NaN;
		return v === undefined ? 1 : isNum( v.value ) ? v.value : Array.isArray( v.value ) ? v.value[ 0 ] : NaN;

	};

	const c = root.node.category;
	if ( c === 'normalmap' || c === 'heighttonormal' || c === 'bump' ) {

		const from = root.node.inputs[ c === 'bump' ? 'height' : 'in' ];
		let inner = from, normal = { kind: c === 'normalmap' ? 'normal' : 'height', scale: constant( root.node, 'scale' ) };
		if ( c === 'normalmap' && from?.node?.category === 'heighttonormal' ) {

			inner = from.node.inputs.in;
			normal = { kind: 'height', scale: constant( from.node, 'scale' ) * constant( root.node, 'scale' ) };

		}

		return inner?.node && Number.isFinite( normal.scale ) ? { inner, normal } : null;

	}

	// UsdPreviewSurface's normal is a tangent-space one; the others' a normal in the surface's space.
	if ( /normal$/.test( name ) && root.node.type === 'vector3' && ! preview ) return { inner: root, normal: { kind: 'world', scale: 1 } };
	return { inner: root, normal: null };

}

/**
 * The texture coordinates a graph reads, as the refs where a placed coordinate ('uv') meets the rest of the graph;
 * `null` stands for the coordinate itself (an input left at its default).
 */
function mtlxUVFrontier( root ) {

	const memo = new Map(), seen = new Set(), out = [];
	const walk = ( { node } ) => {

		if ( seen.has( node ) ) return;
		seen.add( node );
		for ( const [ name, dflt ] of Object.entries( nodeInputs( node.category, node.type ) ?? {} ) ) if ( dflt === '@uv' && ! node.inputs[ name ] ) out.push( null );
		for ( const input of Object.values( node.inputs ) ) {

			if ( ! input.node ) continue;
			if ( mtlxKind( input, memo ) === 'uv' ) out.push( input );
			else walk( input );

		}

	};

	if ( mtlxKind( root, memo ) === 'uv' ) out.push( root );
	else walk( root );
	return out;

}

/** A placed texture coordinate's affine map (UV_IDENTITY's layout), read off three points. */
function mtlxAffine( ref ) {

	if ( ! ref ) return UV_IDENTITY;
	const program = compileGraph( ref );
	const at = ( u, v ) => {

		program.point.uv[ 0 ] = u; program.point.uv[ 1 ] = v;
		return Array.from( program.run() );

	};

	const o = at( 0, 0 ), x = at( 1, 0 ), y = at( 0, 1 );
	return [ x[ 0 ] - o[ 0 ], y[ 0 ] - o[ 0 ], o[ 0 ], x[ 1 ] - o[ 1 ], y[ 1 ] - o[ 1 ], o[ 1 ] ];

}

function invertAffine( m ) {

	const det = m[ 0 ] * m[ 4 ] - m[ 1 ] * m[ 3 ];
	if ( ! ( Math.abs( det ) > 1e-12 ) ) return null;
	const a = m[ 4 ] / det, b = - m[ 1 ] / det, d = - m[ 3 ] / det, e = m[ 0 ] / det;
	return [ a, b, - ( a * m[ 2 ] + b * m[ 5 ] ), d, e, - ( d * m[ 2 ] + e * m[ 5 ] ) ];

}

// A setting's type from its USD attribute's (MaterialX's type names), and the types a setting can be.
const MTLX_USD_TYPES = {
	float: 'float', double: 'float', half: 'float', int: 'integer', bool: 'boolean', float2: 'vector2', double2: 'vector2',
	float3: 'vector3', double3: 'vector3', vector3f: 'vector3', normal3f: 'vector3', point3f: 'vector3', color3f: 'color3',
	float4: 'vector4', color4f: 'color4',
};
const SETTING_TYPES = new Set( [ 'float', 'integer', 'boolean', 'vector2', 'vector3', 'vector4', 'color3', 'color4' ] );

// A mesh's arrays, which the build frees once merged: copies, for bakes a MaterialX setting makes again.
function meshParamsCopy( params ) {

	const copy = ( p ) => p && { ...p, value: p.value.slice() };
	return { P: copy( params.P ), indices: copy( params.indices ), uv: copy( params.uv ), N: copy( params.N ) };

}

// A setting's name as a label: words split at underscores and lower-to-upper steps, the first capitalised.
function settingLabel( name ) {

	const words = name.replace( /_/g, ' ' ).replace( /([a-z0-9])([A-Z])/g, '$1 $2' ).replace( /([A-Z])([A-Z][a-z])/g, '$1 $2' ).trim().split( /\s+/ ).filter( Boolean );
	if ( ! words.length ) return name;
	return words.map( ( w, i ) => ( i === 0 ? w[ 0 ].toUpperCase() + w.slice( 1 ) : /^[A-Z]{2,}$/.test( w ) ? w : w.toLowerCase() ) ).join( ' ' );

}

function emptyIR() {

	return {
		film: null, camera: null, namedMaterials: new Map(), namedTextures: new Map(), shapes: [], lights: [],
		instances: new Map(), movingInstances: [], movingNodes: [], animatedObjects: [], instanceCount: 0, skippedInstances: 0, objects: new Map(), media: new Map(),
		transformTimes: { start: 0, end: 1 }, hasMotion: false, warnings: [],
	};

}

const param = ( value, type = 'float' ) => ( { type, value } );
const word = value => ( { type: 'string', value: [ value ] } );

function opMatrix( name, value ) {

	const kind = name.split( ':' )[ 1 ];
	if ( value === undefined || value === null ) return null;
	const m = new Matrix4();
	switch ( kind ) {

		case 'translate': return m.makeTranslation( value[ 0 ], value[ 1 ], value[ 2 ] );
		case 'scale': return typeof value === 'number' ? m.makeScale( value, value, value ) : m.makeScale( value[ 0 ], value[ 1 ], value[ 2 ] );
		case 'rotateX': return m.makeRotationX( value * DEG );
		case 'rotateY': return m.makeRotationY( value * DEG );
		case 'rotateZ': return m.makeRotationZ( value * DEG );
		case 'orient': return m.makeRotationFromQuaternion( new Quaternion( value[ 0 ], value[ 1 ], value[ 2 ], value[ 3 ] ).normalize() );
		case 'transform': return m.fromArray( value );
		default: {

			// rotateXYZ turns about X first; three's Euler names its matrix product, so the order reverses.
			const axes = /^rotate([XYZ]{3})$/.exec( kind );
			if ( ! axes ) return null;
			return m.makeRotationFromEuler( new Euler( value[ 0 ] * DEG, value[ 1 ] * DEG, value[ 2 ] * DEG, [ ...axes[ 1 ] ].reverse().join( '' ) ) );

		}

	}

}

/** A prim's own transform at the stage's start and, where samples change it before the end, `at( time )`. */
function localTransform( prim, { start, end } ) {

	let ops = [], reset = false;
	for ( const raw of prim.value( 'xformOpOrder' ) ?? [] ) {

		if ( raw === '!resetXformStack!' ) {

			reset = true;
			ops = [];
			continue;

		}

		const invert = raw.startsWith( '!invert!' );
		const name = invert ? raw.slice( 8 ) : raw;
		const blend = opBlend( name.split( ':' )[ 1 ] );
		const timeline = prim.timeline( name );
		const moving = timeline?.varies( start, end ) ? timeline : null;
		const at = ( time ) => {

			const op = opMatrix( name, moving ? moving.at( time, blend ) : timeline ? timeline.at( start, blend ) : prim.value( name ) );
			return op && invert ? op.invert() : op;

		};

		ops.push( { moving, at, still: moving ? null : at( start ) } );

	}

	const at = ( time ) => ops.reduce( ( m, op ) => {

		const own = op.moving ? op.at( time ) : op.still;
		return own ? m.multiply( own ) : m;

	}, new Matrix4() );
	const timelines = ops.map( ( op ) => op.moving ).filter( Boolean );
	return { matrix: at( start ), reset, at, timelines };

}

// A camera's view through an aperture of h × v at `focal`. Apertures are in tenths of a scene unit.
function frameAperture( camera, h, v, focal ) {

	if ( camera.isOrthographicCamera ) Object.assign( camera, { left: - h / 20, right: h / 20, top: v / 20, bottom: - v / 20 } );
	else Object.assign( camera, { fov: 2 * Math.atan( v / ( 2 * focal ) ) / DEG, aspect: h / v } );
	camera.updateProjectionMatrix();

}

function primvar( prim, name ) {

	const attr = `primvars:${name}`;
	const values = prim.value( attr );
	if ( values === undefined || values === null || values.length === 0 ) return null;
	const indices = prim.value( `${attr}:indices` );
	return { values, interpolation: prim.propertyMeta( attr, 'interpolation' ) ?? 'constant', indices: indices?.length ? indices : null };

}

/** An array attribute at a time, blended between its samples. */
const valuesOver = ( prim, name ) => over( prim, name, null ).at;

/** Normals at a time, one for each of their indices where they have any. */
function expanded( prim, name, time ) {

	const values = valuesOver( prim, name )( time ), timeline = prim.timeline( `${name}:indices` );
	const indices = timeline ? timeline.held( time ) : prim.value( `${name}:indices` );
	if ( ! indices?.length || ! values ) return values;
	const out = new Float32Array( indices.length * 3 );
	for ( let i = 0; i < indices.length; i ++ ) for ( let c = 0; c < 3; c ++ ) out[ i * 3 + c ] = values[ indices[ i ] * 3 + c ];
	return out;

}

function meanColor( pv ) {

	if ( ! pv ) return null;
	const { values } = pv;
	const sum = [ 0, 0, 0 ];
	const n = Math.floor( values.length / 3 );
	if ( n === 0 ) return null;
	for ( let i = 0; i < n; i ++ ) for ( let c = 0; c < 3; c ++ ) sum[ c ] += values[ i * 3 + c ];
	return sum.map( v => v / n );

}

/** Whether a colour primvar gives a mesh more than one colour, with a value for every point, face or corner it names. */
function varies( pv, mesh ) {

	if ( ! pv || pv.interpolation === 'constant' ) return false;
	const { values, indices, interpolation } = pv;
	const elements = interpolation === 'faceVarying' ? mesh.corners : interpolation === 'uniform' ? mesh.faces : mesh.points;
	const count = Math.floor( values.length / 3 );
	if ( ( indices ?? { length: count } ).length < elements || indices?.some( ( i ) => i < 0 || i >= count ) ) return false;
	for ( let i = 3; i < count * 3; i ++ ) if ( Math.abs( values[ i ] - values[ i % 3 ] ) > GRID ) return true;
	return false;

}

function elementAt( pv, face, corner, point ) {

	const i = pv.interpolation === 'faceVarying' ? corner : pv.interpolation === 'uniform' ? face : pv.interpolation === 'constant' ? 0 : point;
	return pv.indices ? pv.indices[ i ] : i;

}

const boundMaterial = bindings => bindings.full?.target ?? bindings.all?.target ?? null;
// One key a resolving state: below a full binding the all-purpose one can no longer matter.
const bindingKey = b => b?.full ? `F|${b.full.target}|${b.full.strong}` : b?.all ? `A|${b.all.target}|${b.all.strong}` : '';

const perCorner = pv => pv && ( pv.indices || pv.interpolation === 'faceVarying' || pv.interpolation === 'uniform' || pv.interpolation === 'constant' );

/** Fan triangles; a primvar that varies per face corner makes each corner a vertex of its own. */
/** `from`, where given, is filled with each vertex's point; it stays empty where vertices are points. */
function triangulate( mesh, faces, from = null ) {

	const { points, counts, offsets, fvi, leftHanded, normals, uv, colors } = mesh;
	const corners = perCorner( normals ) || perCorner( uv ) || perCorner( colors?.pv );
	const colorAt = ( out, v, e ) => {

		for ( let c = 0; c < 3; c ++ ) out[ v * 3 + c ] = Math.max( colors.pv.values[ e * 3 + c ], 0 ) ** ( colors.exponent?.[ c ] ?? 1 );

	};

	let triangles = 0, cornerCount = 0;
	for ( const f of faces ) {

		if ( counts[ f ] >= 3 ) {

			triangles += counts[ f ] - 2;
			cornerCount += counts[ f ];

		}

	}

	const index = new Uint32Array( triangles * 3 );
	let t = 0;
	const fan = ( base, n, at ) => {

		for ( let k = 1; k + 1 < n; k ++ ) {

			index[ t ++ ] = at( base, 0 );
			index[ t ++ ] = at( base, leftHanded ? k + 1 : k );
			index[ t ++ ] = at( base, leftHanded ? k : k + 1 );

		}

	};

	if ( ! corners ) {

		for ( const f of faces ) if ( counts[ f ] >= 3 ) fan( offsets[ f ], counts[ f ], ( o, k ) => fvi[ o + k ] );
		const pointCount = points.length / 3;
		const C = colors ? new Float32Array( pointCount * 3 ) : null;
		if ( C ) for ( let p = 0; p < pointCount; p ++ ) colorAt( C, p, p );
		return {
			P: points,
			C,
			N: normals && normals.values.length === pointCount * 3 ? normals.values : null,
			uv: uv && uv.values.length === pointCount * 2 ? uv.values : null,
			index,
		};

	}

	const P = new Float32Array( cornerCount * 3 );
	const N = normals ? new Float32Array( cornerCount * 3 ) : null;
	const UV = uv ? new Float32Array( cornerCount * 2 ) : null;
	const C = colors ? new Float32Array( cornerCount * 3 ) : null;
	let v = 0;
	for ( const f of faces ) {

		const n = counts[ f ];
		if ( n < 3 ) continue;
		const base = v;
		for ( let k = 0; k < n; k ++ ) {

			const c = offsets[ f ] + k;
			const p = fvi[ c ];
			P[ v * 3 ] = points[ p * 3 ];
			P[ v * 3 + 1 ] = points[ p * 3 + 1 ];
			P[ v * 3 + 2 ] = points[ p * 3 + 2 ];
			if ( from ) from.push( p );
			if ( N ) {

				const e = elementAt( normals, f, c, p ) * 3;
				N[ v * 3 ] = normals.values[ e ];
				N[ v * 3 + 1 ] = normals.values[ e + 1 ];
				N[ v * 3 + 2 ] = normals.values[ e + 2 ];

			}

			if ( UV ) {

				const e = elementAt( uv, f, c, p ) * 2;
				UV[ v * 2 ] = uv.values[ e ];
				UV[ v * 2 + 1 ] = uv.values[ e + 1 ];

			}

			if ( C ) colorAt( C, v, elementAt( colors.pv, f, c, p ) );
			v ++;

		}

		fan( base, n, ( o, k ) => o + k );

	}

	return { P, N, C, uv: UV, index };

}

/** The smooth normals of triangles sharing their points, as three.js's computeVertexNormals has them. */
function pointNormals( { P, index } ) {

	const g = new BufferGeometry();
	g.setAttribute( 'position', new BufferAttribute( P, 3 ) );
	g.setIndex( new BufferAttribute( index, 1 ) );
	g.computeVertexNormals();
	return g.attributes.normal.array;

}

/**
 * `built` (triangulate) with a UDIM tile's corner as its uvs' origin; `some` of a mesh's faces keep only their vertices,
 * and `from` (triangulate) follows.
 */
function atTile( built, [ u, v ], some, from = null ) {

	const { P, N, C, index } = built;
	let count = P.length / 3, old = null;
	if ( some ) {

		const at = new Int32Array( count ).fill( - 1 );
		old = [];
		for ( const i of index ) if ( at[ i ] < 0 ) at[ i ] = old.push( i ) - 1;
		count = old.length;
		for ( let t = 0; t < index.length; t ++ ) index[ t ] = at[ index[ t ] ];
		if ( from ) {

			const was = from.splice( 0 );
			for ( const i of old ) from.push( was.length ? was[ i ] : i );

		}

	}

	const pick = ( from, n ) => {

		if ( ! from || ! old ) return from;
		const out = new Float32Array( count * n );
		for ( let i = 0; i < count; i ++ ) for ( let c = 0; c < n; c ++ ) out[ i * n + c ] = from[ old[ i ] * n + c ];
		return out;

	};

	const uv = old ? pick( built.uv, 2 ) : Float32Array.from( built.uv );
	for ( let i = 0; i < count; i ++ ) {

		uv[ 2 * i ] -= u;
		uv[ 2 * i + 1 ] -= v;

	}

	return { P: pick( P, 3 ), N: pick( N, 3 ), C: pick( C, 3 ), uv, index };

}

/**
 * A mesh's triangles where its points move. Corners alike all along are one vertex where the file gives normals; without,
 * they stay apart, which is what makes such a surface flat. Past `most` vertices they are left as they are, `size`
 * Infinity.
 *
 * @param {Object} mesh
 * @param {ArrayLike<number>} faces
 * @param {{ at: function(number): Float32Array, times: number[], normalsAt: ?function(number): Float32Array }} moving
 * @param {number} most
 * @returns {Promise<Object>} as `triangulate`'s, and `size`, its vertices, and `knots()`, how far each is from there at
 *   every one of `times`
 */
async function movingTriangles( mesh, faces, { at, times, normalsAt }, most ) {

	const slice = timeSlicer();
	const built = async ( t ) => {

		const wait = slice();
		if ( wait ) await wait;
		return triangulate( { ...mesh, points: at( t ), normals: normalsAt ? { ...mesh.normals, values: normalsAt( t ), indices: null } : mesh.normals }, faces );

	};

	const first = await built( times[ 0 ] ), count = first.P.length / 3, index = first.index.slice();
	const alike = first.N && count !== mesh.points.length / 3 ? new Hashes( count ) : null;
	if ( alike ) {

		if ( first.uv ) alike.add( first.uv, 2 );
		if ( first.C ) alike.add( first.C, 3 );
		for ( const t of times ) {

			const { P, N } = await built( t );
			alike.add( P, 3 );
			alike.add( N, 3 );

		}

	}

	const slot = new Int32Array( count ).fill( - 1 ), keep = [], known = new Map();
	for ( let i = 0; i < index.length; i ++ ) {

		const v = index[ i ];
		if ( slot[ v ] < 0 ) {

			const key = alike?.key( v );
			const twin = alike ? known.get( key ) : undefined;
			if ( twin === undefined && keep.length >= most ) return { ...first, size: Infinity };
			slot[ v ] = twin ?? keep.push( v ) - 1;
			if ( alike && twin === undefined ) known.set( key, slot[ v ] );

		}

		index[ i ] = slot[ v ];

	}

	const pick = ( values, size, base ) => {

		if ( ! values ) return null;
		const out = new Float32Array( keep.length * size );
		for ( let i = 0; i < keep.length; i ++ ) for ( let c = 0; c < size; c ++ ) out[ i * size + c ] = values[ keep[ i ] * size + c ] - ( base?.[ i * size + c ] ?? 0 );
		return out;

	};

	const P = pick( first.P, 3 ), N = pick( first.N, 3 );
	const knots = async () => {

		const out = [ { weight: 0 } ];
		for ( let weight = 1; weight < times.length; weight ++ ) {

			const then = await built( times[ weight ] );
			out.push( { weight, offsets: pick( then.P, 3, P ), normals: normalsAt ? pick( then.N, 3, N ) : null } );

		}

		return out;

	};

	return { P, N, C: pick( first.C, 3 ), uv: pick( first.uv, 2 ), index, size: keep.length, knots };

}

/** Which of `times` it is at `time`, and how far to the next. */
function frameAt( times, time ) {

	const next = times.findIndex( ( t ) => t > time );
	return next < 0 ? times.length - 1 : next === 0 ? 0 : next - 1 + ( time - times[ next - 1 ] ) / ( times[ next ] - times[ next - 1 ] );

}

/** A hash of what each of `count` things has been given. */
class Hashes {

	constructor( count ) {

		this.a = new Uint32Array( count );
		this.b = new Uint32Array( count ).fill( 0x9747b28c );

	}

	/** `size` floats each. */
	add( values, size ) {

		const { a, b } = this, bits = new Uint32Array( values.buffer, values.byteOffset, values.length );
		for ( let i = 0; i < bits.length; i ++ ) {

			const v = ( i / size ) | 0;
			let k = Math.imul( bits[ i ], 0xcc9e2d51 );
			k = Math.imul( k << 15 | k >>> 17, 0x1b873593 );
			const x = a[ v ] ^ k, y = b[ v ] ^ k;
			a[ v ] = Math.imul( x << 13 | x >>> 19, 5 ) + 0xe6546b64;
			b[ v ] = Math.imul( y << 11 | y >>> 21, 0x38b34ae5 ) + 0xa1e38b93;

		}

	}

	key( i ) {

		return this.a[ i ] * 2 ** 21 + ( this.b[ i ] >>> 11 );

	}

}

/**
 * A mesh as Ptex numbers its faces: a quad is one face, any other polygon one a corner (its corner, the midpoints
 * beside it and its centre, in that order: OpenSubdiv's sub-faces, whose points are added). `faceIndices` holds each
 * triangle's face id and `corners` which corner of its face's quad each triangle corner is; the builder gives each face
 * vertices of its own as it builds the mesh, so points stay shared until then. Normals that vary by corner take each
 * face's corners as vertices of their own here.
 */
function ptexTriangulate( mesh, faces ) {

	const { points, counts, offsets, fvi, leftHanded, normals } = mesh;
	const first = new Int32Array( counts.length );
	for ( let f = 0, id = 0; f < counts.length; f ++ ) {

		first[ f ] = id;
		id += counts[ f ] === 4 ? 1 : counts[ f ] >= 3 ? counts[ f ] : 0;

	}

	const byCorner = perCorner( normals );
	let triangles = 0, added = 0;
	for ( const f of faces ) {

		const n = counts[ f ];
		if ( n === 4 ) {

			triangles += 2;
			added += byCorner ? 4 : 0;

		} else if ( n >= 3 ) {

			triangles += 2 * n;
			added += byCorner ? 2 * n + 1 : n + 1;

		}

	}

	const pointCount = byCorner ? 0 : points.length / 3;
	const vertexNormals = normals && ! byCorner && normals.values.length === points.length;
	const P = added ? new Float32Array( ( pointCount + added ) * 3 ) : points;
	const N = byCorner ? new Float32Array( added * 3 ) : vertexNormals ? ( added ? new Float32Array( P.length ) : normals.values ) : null;
	if ( added && ! byCorner ) {

		P.set( points );
		if ( N ) N.set( normals.values );

	}

	const index = new Uint32Array( triangles * 3 ), faceIndices = new Int32Array( triangles ), corners = new Uint8Array( triangles * 3 );
	let next = pointCount, t = 0;
	// A new point: the mean of `from` (face corners), with their normals' mean.
	const point = ( f, from ) => {

		const v = next ++;
		for ( const k of from ) {

			const c = offsets[ f ] + k, p = fvi[ c ];
			for ( let i = 0; i < 3; i ++ ) P[ v * 3 + i ] += points[ p * 3 + i ] / from.length;
			if ( N ) {

				const e = byCorner ? elementAt( normals, f, c, p ) * 3 : p * 3;
				for ( let i = 0; i < 3; i ++ ) N[ v * 3 + i ] += normals.values[ e + i ];

			}

		}

		if ( N ) {

			const len = Math.hypot( N[ v * 3 ], N[ v * 3 + 1 ], N[ v * 3 + 2 ] );
			if ( len > 0 ) for ( let i = 0; i < 3; i ++ ) N[ v * 3 + i ] /= len;

		}

		return v;

	};

	// A Ptex face as two triangles over its four vertices.
	const quad = ( id, v ) => {

		const order = leftHanded ? [ 0, 2, 1, 0, 3, 2 ] : [ 0, 1, 2, 0, 2, 3 ];
		for ( let k = 0; k < 6; k ++ ) {

			index[ t * 3 + k ] = v[ order[ k ] ];
			corners[ t * 3 + k ] = order[ k ];

		}

		faceIndices[ t ] = faceIndices[ t + 1 ] = id;
		t += 2;

	};

	for ( const f of faces ) {

		const n = counts[ f ];
		if ( n < 3 ) continue;
		const at = ( k ) => ( byCorner ? point( f, [ k ] ) : fvi[ offsets[ f ] + k ] );
		if ( n === 4 ) {

			quad( first[ f ], [ at( 0 ), at( 1 ), at( 2 ), at( 3 ) ] );
			continue;

		}

		const all = Array.from( { length: n }, ( _, k ) => k );
		const centre = point( f, all );
		const mid = all.map( ( k ) => point( f, [ k, ( k + 1 ) % n ] ) );
		for ( let k = 0; k < n; k ++ ) quad( first[ f ] + k, [ at( k ), mid[ k ], centre, mid[ ( k + n - 1 ) % n ] ] );

	}

	return { P, N, index, faceIndices, corners };

}

function geometryArrays( geometry, axis ) {

	if ( axis === 'Z' ) geometry.rotateX( Math.PI / 2 );
	else if ( axis === 'X' ) geometry.rotateZ( - Math.PI / 2 );
	const P = geometry.getAttribute( 'position' ).array;
	const N = geometry.getAttribute( 'normal' )?.array ?? null;
	const uv = geometry.getAttribute( 'uv' )?.array ?? null;
	const index = geometry.index ? Uint32Array.from( geometry.index.array ) : Uint32Array.from( { length: P.length / 3 }, ( _, i ) => i );
	return { P, N, uv, index };

}

function quantize( rgb ) {

	return rgb.map( v => Math.round( Math.min( Math.max( v, 0 ), 64 ) / GRID ) * GRID );

}

/**
 * The colour of each of `count` points as one of at most `most`: its own where they have so few, else the mean of those
 * in its cell of the finest grid with no more.
 *
 * @returns {{ colors: number[][], of: Uint16Array }} `of`: each point's index in `colors`
 */
function pointPalette( { values, indices }, count, most ) {

	const tried = ( levels, step ) => {

		const cells = new Map(), sums = [], of = new Uint16Array( count ), rgb = [ 0, 0, 0 ];
		for ( let i = 0; i < count; i += step ) {

			const e = ( indices ? indices[ i ] : i ) * 3;
			let key = 0;
			for ( let c = 0; c < 3; c ++ ) {

				rgb[ c ] = values[ e + c ] > 0 ? values[ e + c ] : 0;
				// Steps as the eye sees them: finer in the dark.
				key = key * 4096 + Math.min( 4095, Math.floor( Math.sqrt( rgb[ c ] ) * levels ) );

			}

			let cell = cells.get( key );
			if ( cell === undefined ) {

				if ( cells.size === most ) return null;
				cells.set( key, cell = cells.size );
				sums.push( [ 0, 0, 0, 0 ] );

			}

			of[ i ] = cell;
			const sum = sums[ cell ];
			for ( let c = 0; c < 3; c ++ ) sum[ c ] += rgb[ c ];
			sum[ 3 ] ++;

		}

		return { colors: sums.map( ( [ r, g, b, n ] ) => [ r / n, g / n, b / n ] ), of };

	};

	// A large cloud's grid is sought on some of its points first: each try over them all is a pass.
	let levels = 256, out = null;
	const step = Math.ceil( count / 65536 );
	while ( step > 1 && ! tried( levels, step ) ) levels = Math.floor( levels * 0.8 );
	while ( ! ( out = tried( levels, 1 ) ) ) levels = Math.floor( levels * 0.8 );
	return out;

}

/** A fixed pseudo-random number in [0, 1) for item `i` of the set `salt`: what thinning keeps is the same every load. */
function hash01( i, salt ) {

	let h = Math.imul( i ^ salt, 0x9E3779B1 );
	h = Math.imul( h ^ ( h >>> 15 ), 0x85EBCA6B );
	h = Math.imul( h ^ ( h >>> 13 ), 0xC2B2AE35 );
	return ( ( h ^ ( h >>> 16 ) ) >>> 0 ) / 4294967296;

}

function saltOf( text ) {

	let h = 0x811C9DC5;
	for ( let i = 0; i < text.length; i ++ ) h = Math.imul( h ^ text.charCodeAt( i ), 0x01000193 );
	return h;

}

/** Spans of one curve as tessellateCurves draws it. */
function curveSpans( n, type, basis, wrap ) {

	if ( type === 'linear' ) return wrap === 'periodic' ? n : n - 1;
	if ( basis === 'bezier' ) return wrap === 'periodic' ? n / 3 : ( n - 1 ) / 3;
	if ( wrap === 'periodic' ) return n;
	if ( wrap === 'pinned' ) return n + 1;
	return n - 3;

}

// Adaptive tessellation keeps about this share of the uniform strip's triangles on Moana's curves.
const ADAPTIVE_SHARE = 0.65;

/**
 * Rates that fit `demands` (key → cost) into `room`, smallest first: what fits under an even share is kept whole, and
 * what is left is shared evenly among the rest — fronds and flowers stay, grass and ground cover thin.
 */
function fill( demands, room ) {

	const rates = new Map();
	const sorted = [ ...demands ].sort( ( a, b ) => a[ 1 ] - b[ 1 ] );
	let left = Math.max( 0, room );
	for ( let i = 0; i < sorted.length; i ++ ) {

		const demand = sorted[ i ][ 1 ];
		const share = left / ( sorted.length - i );
		if ( demand <= share ) {

			left -= demand;
			continue;

		}

		for ( let k = i; k < sorted.length; k ++ ) rates.set( sorted[ k ][ 0 ], share / sorted[ k ][ 1 ] );
		break;

	}

	return rates;

}

/** Primvar elements per curve under each interpolation, as tessellateCurves reads them. */
function curveElements( n, mode, type, basis ) {

	if ( mode === 'vertex' ) return n;
	if ( mode === 'varying' ) return Math.max( 1, Math.round( type === 'linear' ? n - 1 : basis === 'bezier' ? ( n - 1 ) / 3 : n - 3 ) + 1 );
	return 1;

}

/** Keeps each curve with chance `rate`, with its points and primvars; null when none is kept. */
function thinCurves( curve, rate, salt ) {

	const { counts, type, basis } = curve;
	const kept = [];
	const quota = Math.floor( counts.length * rate );
	for ( let c = 0; c < counts.length && kept.length < quota; c ++ ) if ( hash01( c, salt ) < rate ) kept.push( c );
	if ( kept.length === 0 ) return null;
	if ( kept.length === counts.length ) return curve;

	const pick = ( values, size, mode ) => {

		if ( ! values?.length || ! mode || mode === 'constant' ) return values;
		const starts = new Int32Array( counts.length + 1 );
		for ( let c = 0; c < counts.length; c ++ ) starts[ c + 1 ] = starts[ c ] + curveElements( counts[ c ], mode, type, basis );
		let total = 0;
		for ( const c of kept ) total += starts[ c + 1 ] - starts[ c ];
		const out = new values.constructor( total * size );
		let o = 0;
		for ( const c of kept ) {

			const chunk = values.subarray( starts[ c ] * size, starts[ c + 1 ] * size );
			out.set( chunk, o );
			o += chunk.length;

		}

		return out;

	};

	return {
		...curve,
		points: pick( curve.points, 3, 'vertex' ),
		counts: Int32Array.from( kept, c => counts[ c ] ),
		widths: pick( curve.widths, 1, curve.widthMode ),
		normals: pick( curve.normals, 3, curve.normalMode ),
	};

}

export class USDSceneReader {

	/** `pause( prims, counting )` is awaited every 256 prims, `counting` during the counting pass. */
	constructor( stage, { maxTriangles = Infinity, maxPlacements = Infinity, curveSteps = 2, resolveImage = async () => null, warn = () => {}, pause = null, bakes = null, keepMaterialX = false, vertexColors = true, animation = true } = {} ) {

		this.stage = stage;
		this.vertexColors = vertexColors;
		this.pause = pause;
		this._visited = 0;
		this.maxTriangles = maxTriangles;
		this.maxPlacements = maxPlacements;
		this.curveSteps = curveSteps;
		this.resolveImage = resolveImage;
		// The scene builder's bakes (bakeTextureMix, bakeMaterialMix) for mixes a texture drives.
		this.bakes = bakes;
		// Graphs over a surface's position by its material, and that material per geometry once baked (mtlxMeshMaterial).
		this._mtlxMeshJobs = new WeakMap();
		// Graph terms handed to a surface's readers that none has taken yet (said once the surface is read).
		this._mtlxUnread = new Set();
		// Each graph's bake once a use (mtlxBake).
		this._mtlxBakes = new Map();
		// Each image's pixels, read once for every bake.
		this._mtlxPixels = new WeakMap();
		// Bakes at half a side, a quarter of the texels (a settings drag's steps: MaterialXEditor).
		this.mtlxDraft = false;
		// With `keepMaterialX`, the Material prim each material was read from, and the geometry a per-mesh copy was
		// baked for: what MaterialX settings edits read again (MaterialXEditor).
		this.keepMaterialX = keepMaterialX;
		this.materialPaths = new WeakMap();
		this.materialUdims = new WeakMap(); // and the UDIM tile it was read for
		this.meshCopies = new WeakMap();
		this._mtlxMeshBaked = new WeakMap();
		this.warn = warn;
		this.ir = emptyIR();
		this.cameras = [];
		this._cameraPrims = new Map();
		this.renderSettings = [];
		this.lights = [];
		this.volumes = [];
		this._volumes = new Map(); // by their files and fields: null where one could not be read
		this.domes = [];
		this.prototypes = new Map();
		this._firstCopies = new Map(); // of instances read prim by prim: the first of each kind
		this.copies = null; // those the prim being read lies in, innermost first
		this._surfaces = new Map();
		this._colored = new Map();
		this._wrappers = new WeakMap();
		this._ptexMaterials = new Map();
		this._images = new Map();
		// The UDIM tile a surface is read for, `{ number }`, on that read's own view of the reader (forTile).
		this._tile = null;
		this._handed = new WeakSet();
		this._warned = new Set();
		this._protoCount = 0;
		this._geometries = new Map();
		this._specIds = new WeakMap();
		this._nextSpecId = 0;
		this.dry = false;
		this.cost = null;
		this.volumeCount = 1;
		this.clock = { start: stage.startTime ?? - Infinity, end: Math.max( stage.endTime ?? Infinity, stage.startTime ?? - Infinity ), rate: stage.timeCodesPerSecond };
		// One time, wherever the samples are, plays nothing.
		if ( ! animation ) this.clock.end = this.clock.start;
		this.motions = new Motions( this.clock );
		this._movers = []; // cameras, lights and what is bent: { object, motion, tracks }
		this.skeletons = new Skeletons( this );
		this._points = new WeakMap(); // the point each vertex of a bent mesh is, by its params
		this._bends = new WeakMap(); // what a mesh whose points move is at each sample, by its params
		this._tables = new Set(); // the sample times whose weights are counted already
		this._moves = new Map(); // movingPoints' findings, by path
		this._bent = new Set(); // the meshes given their shapes: another copy takes no room
		this._pointFloats = 0;
		this.placementRates = new Map();
		this.curveRates = new Map();
		this.fitNote = null;

	}

	warnOnce( key, message ) {

		if ( this._warned.has( key ) ) return;
		this._warned.add( key );
		this.warn( message );

	}

	async read() {

		const start = performance.now();
		if ( Number.isFinite( this.maxTriangles ) || Number.isFinite( this.maxPlacements ) ) await this.fit();
		const counted = performance.now();
		await this.walk();
		const walked = performance.now();
		this.shareGeometry();
		const render = this.renderRequest();
		this.finishMotion();
		// A lens as pbrt's: radius focal / 2N (focal in tenths of a unit), once the render's framing is set.
		for ( const { camera, focal, fStop, focusDistance } of this._cameraPrims.values() ) {

			if ( camera.isPerspectiveCamera && fStop > 0 && focusDistance > 0 ) camera.userData.__rayzeeEffects = lensEffects( camera, focal / ( 20 * fStop ), focusDistance );

		}

		this.timings = { countMs: counted - start, walkMs: walked - counted, shareMs: performance.now() - walked };
		return { ir: this.ir, cameras: this.cameras, lights: this.lights, volumes: this.volumes, dome: this.pickDome(), render, cost: this.cost };

	}

	async walk() {

		this._visited = 0;
		const root = this.stage.pseudoRoot;
		const top = this.top = this.stage.upAxis === 'Z' ? new Matrix4().makeRotationX( - Math.PI / 2 ) : new Matrix4();
		for ( const name of root.childNames() ) {

			const prim = await this.stage.child( root, name );
			if ( prim ) await this.visit( prim, top, this.world(), { bindings: null, depth: 0 } );
			this.stage.release();

		}

	}

	/**
	 * Counts what the whole scene costs first, so that one too large for the budgets is thinned evenly — curves, then
	 * point instancers' copies — rather than losing whatever is read last. Meshes are never thinned.
	 */
	async fit() {

		this.dry = true;
		this.cost = { mesh: 0, curves: 0, placements: 0, scatter: 0, counted: new Set(), volumes: new Set(), curveSets: new Map(), instancers: new Map() };
		await this.walk();
		this.dry = false;
		this.prototypes.clear();

		const { mesh, curves, placements, scatter, curveSets, instancers } = this.cost;
		this.volumeCount = Math.max( 1, this.cost.volumes.size );
		delete this.cost.counted;
		delete this.cost.volumes;
		delete this.cost.curveSets;
		delete this.cost.instancers;
		if ( placements > this.maxPlacements ) this.placementRates = fill( instancers, ( this.maxPlacements - ( placements - scatter ) ) * 0.98 );
		if ( mesh + curves > this.maxTriangles ) this.curveRates = fill( curveSets, ( this.maxTriangles - mesh ) * 0.95 );

		const m = v => `${( v / 1e6 ).toFixed( 1 )}M`;
		const kept = ( rates, demands ) => {

			let all = 0, left = 0;
			for ( const [ key, demand ] of demands ) {

				all += demand;
				left += demand * ( rates.get( key ) ?? 1 );

			}

			return `${all ? Math.round( left / all * 100 ) : 100} %`;

		};

		const notes = [];
		if ( this.placementRates.size || this.curveRates.size ) notes.push(
			`USD scene is ${m( mesh + curves )} triangles (${m( curves )} of curves) and ${m( placements )} placed copies, past the budgets ` +
			`(${m( this.maxTriangles )}, ${m( this.maxPlacements )}): ${kept( this.curveRates, curveSets )} of the curves and ` +
			`${kept( this.placementRates, instancers )} of the scattered copies kept, the largest sets thinned most`
		);
		if ( mesh > this.maxTriangles ) notes.push(
			`its meshes alone are ${m( mesh )} triangles, past the ${m( this.maxTriangles )} budget: what is read last is cut. ` +
			'Load fewer parts, or raise maxTriangles (memory spill raises it)'
		);
		this.fitNote = notes.join( '; ' ) || null;
		if ( this.fitNote ) this.warn( this.fitNote );

	}

	/** What is placed in the scene itself; `motion` (`{ pose, rel }`) moves it, or is null. */
	world( motion = null ) {

		if ( this.dry ) return { isWorld: true, shape: () => this.cost.placements ++, place: proto => this.countPrototype( proto, 1, false ), instancer: spec => this.countInstancer( spec, 1 ) };
		return {
			isWorld: true,
			shape: ( shape, matrix ) => {

				shape.ctm = Array.from( matrix.elements );
				if ( motion ) Object.assign( shape, { node: this.motions.node( motion.pose ), relativeCTM: Array.from( motion.rel.elements ) } );
				this.ir.shapes.push( shape );

			},
			place: ( proto, matrix ) => this.placePrototype( proto, matrix, motion ),
			volume: ( volume, matrix ) => this.placeVolume( volume, matrix, motion ),
			instancer: ( spec, matrix ) => this.placeInstancer( spec, matrix, motion ),
		};

	}

	collector( proto ) {

		const moves = () => proto.moves = true;
		if ( this.dry ) return { isWorld: false, moves, shape: ( _, matrix ) => proto.shapes.push( matrix ? matrix.elements.join( ',' ) : '' ), place: inner => proto.nested.push( { proto: inner } ), instancer: spec => proto.nested.push( { instancer: spec } ) };
		return {
			isWorld: false,
			moves,
			shape: ( shape, matrix ) => {

				shape.ctm = Array.from( matrix.elements );
				proto.shapes.push( shape );

			},
			place: ( inner, matrix ) => proto.nested.push( { proto: inner, matrix: matrix.clone() } ),
			volume: ( volume, matrix ) => proto.nested.push( { volume, matrix: matrix.clone() } ),
			instancer: ( spec, matrix ) => proto.nested.push( { instancer: spec, matrix: matrix.clone() } ),
		};

	}

	/** Where `prim` is, `{ matrix, motion }`, from where its parent is; `moves`, whether it does on its own. `top` stands above a reset. */
	below( { matrix: parent, motion }, prim, top, blinks = null ) {

		const { matrix: local, reset, at, timelines } = localTransform( prim, this.clock );
		// A reset leaves every parent's transform, not the stage's turn upright.
		const above = reset ? top : parent;
		const matrix = new Matrix4().multiplyMatrices( above, local );
		const moves = !! blinks || timelines.length > 0;
		if ( moves || ( motion && reset ) ) return { matrix, moves, motion: { pose: new Pose( this.clock, { name: prim.name, above: motion, base: ! motion || reset ? above.clone() : null, local: at, timelines, visibility: blinks } ), rel: new Matrix4() } };
		return { matrix, moves, motion: motion && { pose: motion.pose, rel: new Matrix4().multiplyMatrices( motion.rel, local ) } };

	}

	async visit( prim, parent, out, ctx ) {

		if ( this.pause && ( ++ this._visited & 255 ) === 0 ) await this.pause( this._visited, this.dry );
		if ( ! prim.isDefined || prim.meta( 'active' ) === false ) return;
		const { start, end } = this.clock;
		const shown = prim.timeline( 'visibility' );
		const blinks = shown?.varies( start, end ) && ! ctx.still ? shown : null;
		if ( ! blinks && prim.value( 'visibility' ) === 'invisible' ) return;
		const purpose = prim.value( 'purpose' );
		if ( purpose === 'guide' || purpose === 'proxy' ) return;

		const type = prim.typeName;
		if ( SKIPPED.has( type ) ) return;

		const skel = ctx.skel || type === 'SkelRoot' ? skelBindings( prim, ctx.skel ) : null;
		const moving = type === 'Mesh' && ! ctx.still && ! isBound( skel ) ? this.movingPoints( prim ) : null;
		if ( ! this.dry && moving === null && SHAPE_VALUES.some( ( name ) => this.changes( prim, name ) ) ) this.warnOnce( 'motion:shape', 'USD objects that change shape over time are held at the first frame, unless they are meshes that keep their faces, outside a skeleton and a point instancer\'s prototypes' );
		const bent = isBound( skel ) || moving;
		const { matrix, motion: moved, moves } = this.below( { matrix: parent, motion: ctx.motion ?? null }, prim, out.isWorld ? this.top : new Matrix4(), blinks );
		if ( ctx.still ) {

			if ( bent && type === 'Mesh' ) this.warnOnce( 'skel:proto', 'USD characters inside a point instancer\'s prototypes stand as modelled' );
			if ( moves || shown?.varies( start, end ) ) this.warnOnce( 'motion:proto', 'USD animation inside a point instancer\'s prototypes is held at the first frame' );

		} else if ( ( moves || bent ) && ! out.isWorld ) {

			// Copies that move inside are placed one by one instead (see below).
			out.moves();
			return;

		}

		if ( bent && ( GPRIMS.has( type ) || type === 'BasisCurves' || type === 'Points' ) ) this.warnOnce( 'skel:other', 'USD curves, points and simple shapes that follow a skeleton stand as modelled — only meshes bend' );
		const motion = ctx.still ? null : moved;
		if ( motion ) out = this.world( motion );
		let copies = this.copies = ctx.copies ?? null;
		const bindings = this.bindingsOf( prim, ctx.bindings );
		const binding = boundMaterial( bindings );

		// A Volume's children are its fields: nothing to share a prototype of (`volume` shares the voxels).
		if ( prim.meta( 'instanceable' ) === true && type !== 'Volume' && prim.childNames().length ) {

			const proto = await this.instancePrototype( prim, bindings, { still: ctx.still, skel } );
			if ( proto && ! proto.moves ) out.place( proto, matrix );
			if ( ! proto?.moves ) return;
			// Something in it moves: read as if it were no instance, each copy's parts moving on their own.
			if ( ! out.isWorld ) {

				out.moves();
				return;

			}

			copies = this.copyOf( prim, bindings, copies );

		} else if ( type === 'Mesh' ) await this.mesh( prim, matrix, out, binding, bindings, { moving, skel: ctx.still || ! isBound( skel ) ? null : skel } );
		else if ( type === 'BasisCurves' ) await this.curves( prim, matrix, out, binding );
		else if ( GPRIMS.has( type ) ) await this.gprim( prim, matrix, out, binding );
		else if ( type === 'Points' ) await this.points( prim, matrix, out, binding );
		else if ( type === 'PointInstancer' ) {

			await this.pointInstancer( prim, matrix, out );
			return;

		} else if ( type === 'Camera' ) {

			if ( out.isWorld && ! this.dry ) this.camera( prim, matrix, motion );

		} else if ( type === 'RenderSettings' ) {

			// UsdRender's fallbacks.
			if ( ! this.dry ) this.renderSettings.push( {
				path: prim.path, resolution: prim.value( 'resolution' ) ?? [ 2048, 1080 ], pixelAspectRatio: prim.value( 'pixelAspectRatio' ) ?? 1,
				policy: prim.value( 'aspectRatioConformPolicy' ) ?? 'expandAperture', camera: prim.targets( 'camera' )[ 0 ],
			} );

		} else if ( LIGHT_TYPES.has( type ) ) {

			if ( this.dry ) return;
			if ( out.isWorld ) this.light( prim, type, matrix, motion );
			else this.warnOnce( 'protoLight', 'USD lights inside instanced prims are not placed — skipped' );

		} else if ( type === 'Volume' ) {

			await this.volume( prim, matrix, out, binding );

		} else if ( type === 'NurbsPatch' || type === 'NurbsCurves' || type === 'HermiteCurves' ) {

			this.warnOnce( `type:${type}`, `USD ${type} prims are not supported — skipped` );

		}

		for ( const name of prim.childNames() ) {

			const child = await this.stage.child( prim, name );
			if ( child ) await this.visit( child, matrix, out, { bindings, depth: ctx.depth + 1, motion, still: ctx.still, copies, skel } );
			// A top prim's children are usually whole assets (Moana's elements): what one read is let go before the next.
			if ( ctx.depth === 0 && out.isWorld ) this.stage.release();

		}

	}

	// UsdShade's resolution for the full purpose, top down: a full binding anywhere above beats an all-purpose one, and
	// one marked strongerThanDescendants is kept below it.
	bindingsOf( prim, inherited ) {

		const out = { ...inherited };
		for ( const [ purpose, name ] of [[ 'full', 'material:binding:full' ], [ 'all', 'material:binding' ]] ) {

			const [ target ] = prim.targets( name );
			if ( target && ! inherited?.[ purpose ]?.strong ) out[ purpose ] = { target, strong: prim.propertyMeta( name, 'bindMaterialAs' ) === 'strongerThanDescendants' };

		}

		return out;

	}

	// ── instancing ───────────────────────────────────────────────

	/** `above` with an instance read prim by prim: what lies in it is the first such copy's, by path. */
	copyOf( prim, bindings, above ) {

		const key = `${prim.instanceKey()}|${bindingKey( bindings )}`;
		if ( ! this._firstCopies.has( key ) ) this._firstCopies.set( key, prim.path );
		return { from: prim.path, to: this._firstCopies.get( key ), above };

	}

	/** A path in a copy as the first copy has it: what they share is read, built and stored once. */
	original( path ) {

		for ( let copy = this.copies; copy; copy = copy.above ) if ( path.startsWith( `${copy.from}/` ) ) path = copy.to + path.slice( copy.from.length );
		return path;

	}

	/** A shape of `prim` from `make`'s params, its geometry shared with the same one of the other copies. */
	async sharedShape( prim, type, key, make, material, share = this.copies ) {

		const known = share ? this._geometries.get( key ) : null;
		const params = known?.params ?? await make();
		if ( ! params ) return null;
		const shape = this.shape( prim, type, params, type === 'trianglemesh' ? await this.mtlxMeshMaterial( material, params, key ) : material );
		if ( known ) known.shapes.push( shape );
		else if ( share ) this._geometries.set( key, { params, shapes: [ shape ] } );
		return shape;

	}

	newPrototype() {

		return { name: `usd_proto_${this._protoCount ++}`, shapes: [], nested: [], registered: false };

	}

	register( proto ) {

		if ( proto.moves ) return proto;
		if ( proto.shapes.length && ! proto.registered && ! this.dry ) {

			this.ir.objects.set( proto.name, proto.shapes );
			proto.registered = true;

		}

		return proto.shapes.length || proto.nested.length ? proto : null;

	}

	async instancePrototype( prim, bindings, { still = false, skel = null } = {} ) {

		const bent = skel ? `skel|${Object.entries( skel ).map( ( [ name, { path } ] ) => name + this.original( path ) )}|` : '';
		const key = `instance|${still ? 'still|' : ''}${bent}${prim.instanceKey()}|${bindingKey( bindings )}`;
		if ( this.prototypes.has( key ) ) return this.prototypes.get( key );
		const { copies } = this;
		const proto = this.newPrototype();
		this.prototypes.set( key, proto );
		const out = this.collector( proto );
		for ( const name of prim.childNames() ) {

			const child = await this.stage.child( prim, name );
			if ( child ) await this.visit( child, new Matrix4(), out, { bindings, depth: Infinity, still, skel } );
			if ( proto.moves ) break;

		}

		this.copies = copies;

		const result = this.register( proto );
		this.prototypes.set( key, result );
		return result;

	}

	/**
	 * A point instancer prototype: its root prim and everything under it, the root's own transform included. Its
	 * bindings come from its own place in the namespace, as UsdShade's do, not from the instancer using it.
	 */
	async instancerPrototype( prim ) {

		const key = `proto|${this.original( prim.path )}`;
		if ( this.prototypes.has( key ) ) return this.prototypes.get( key );
		const { copies } = this;
		const proto = this.newPrototype();
		this.prototypes.set( key, proto );
		let bindings = null;
		const names = prim.path.split( '/' ).filter( Boolean );
		for ( let i = 1; i < names.length; i ++ ) {

			const ancestor = await this.stage.primAt( `/${names.slice( 0, i ).join( '/' )}` );
			if ( ancestor ) bindings = this.bindingsOf( ancestor, bindings );

		}

		await this.visit( prim, new Matrix4(), this.collector( proto ), { bindings, depth: Infinity, still: true } );
		this.copies = copies;
		const result = this.register( proto );
		this.prototypes.set( key, result );
		return result;

	}

	addInstance( name, matrix, motion = null ) {

		const ir = this.ir;
		if ( ir.instanceCount >= this.maxPlacements ) {

			ir.skippedInstances ++;
			return;

		}

		// Below a moving object they are placed in its space, and move as one with it.
		let lists = ir.instances;
		if ( motion ) {

			const { pose } = motion;
			if ( ! pose.instances ) ir.movingInstances.push( { node: this.motions.node( pose ), instances: pose.instances = new Map() } );
			lists = pose.instances;
			matrix = motion.rel;

		}

		let list = lists.get( name );
		if ( ! list ) lists.set( name, list = { name, count: 0, matrices: new Float32Array( 16 * 32 ), matricesEnd: null } );
		const need = ( list.count + 1 ) * 16;
		if ( need > list.matrices.length ) {

			const grown = new Float32Array( Math.max( need, list.matrices.length * 2 ) );
			grown.set( list.matrices );
			list.matrices = grown;

		}

		list.matrices.set( matrix.elements, list.count * 16 );
		list.count ++;
		ir.instanceCount ++;

	}

	// The builder places a template's shapes at one relative transform as one object, so a copy costs one placement
	// per distinct transform among its shapes.
	countPrototype( proto, n, scatter ) {

		if ( proto.shapes.length ) {

			proto.placeKeys ??= new Set( proto.shapes ).size;
			this.cost.placements += n * proto.placeKeys;
			if ( scatter ) this.cost.scatter += n * proto.placeKeys;

		}

		for ( const nested of proto.nested ) {

			if ( nested.proto ) this.countPrototype( nested.proto, n, scatter );
			else this.countInstancer( nested.instancer, n );

		}

	}

	countInstancer( spec, n ) {

		const before = this.cost.scatter;
		spec.histogram.forEach( ( count, p ) => {

			if ( spec.protos[ p ] && count ) this.countPrototype( spec.protos[ p ], n * count, true );

		} );
		this.cost.instancers.set( spec.path, ( this.cost.instancers.get( spec.path ) ?? 0 ) + this.cost.scatter - before );

	}

	placePrototype( proto, matrix, motion = null ) {

		if ( proto.shapes.length ) this.addInstance( proto.name, matrix, motion );
		for ( const nested of proto.nested ) {

			const m = new Matrix4().multiplyMatrices( matrix, nested.matrix );
			const inner = motion && { pose: motion.pose, rel: new Matrix4().multiplyMatrices( motion.rel, nested.matrix ) };
			if ( nested.proto ) this.placePrototype( nested.proto, m, inner );
			else if ( nested.volume ) this.placeVolume( nested.volume, m, inner );
			else this.placeInstancer( nested.instancer, m, inner );

		}

	}

	placeVolume( volume, matrix, motion ) {

		// Held at the first frame, so not there if hidden in it.
		if ( motion && ! motion.pose.visible( this.clock.start ) ) return;
		if ( motion ) this.warnOnce( 'motion:volume', 'USD volumes that move, or stand in something that does, are held at the first frame' );

		if ( this.volumes.length >= VOLUME_LAYOUT.MAX ) {

			this.volumesPast();
			return;

		}

		const placed = volume.clone();
		placed.applyMatrix4( matrix );
		this.volumes.push( placed );

	}

	placeInstancer( spec, world, motion = null ) {

		const { protos, protoIndices, positions, orientations, scales, hidden, salt } = spec;
		const rate = spec.rate;
		let quota = rate < 1 ? Math.floor( protoIndices.length * rate ) : Infinity;
		const instance = new Matrix4(), m = new Matrix4();
		const q = new Quaternion(), p = new Vector3(), s = new Vector3();
		for ( let i = 0; i < protoIndices.length; i ++ ) {

			if ( this.ir.instanceCount >= this.maxPlacements ) {

				this.ir.skippedInstances += protoIndices.length - i;
				return;

			}

			const proto = protos[ protoIndices[ i ] ];
			if ( ! proto || hidden?.has( i ) || ( rate < 1 && ( quota <= 0 || hash01( i, salt ) >= rate ) ) ) continue;
			quota --;
			p.set( positions[ i * 3 ], positions[ i * 3 + 1 ], positions[ i * 3 + 2 ] );
			if ( orientations ) q.set( orientations[ i * 4 ], orientations[ i * 4 + 1 ], orientations[ i * 4 + 2 ], orientations[ i * 4 + 3 ] ).normalize();
			else q.identity();
			if ( scales ) s.set( scales[ i * 3 ], scales[ i * 3 + 1 ], scales[ i * 3 + 2 ] );
			else s.set( 1, 1, 1 );
			instance.compose( p, q, s );
			this.placePrototype( proto, m.multiplyMatrices( world, instance ), motion && { pose: motion.pose, rel: new Matrix4().multiplyMatrices( motion.rel, instance ) } );

		}

	}

	async pointInstancer( prim, matrix, out ) {

		const protoIndices = prim.value( 'protoIndices' );
		if ( ! protoIndices?.length ) return;
		const positions = this.dry ? null : prim.value( 'positions' );
		if ( ! this.dry && ! positions?.length ) return;
		const protos = [];
		for ( const path of prim.targets( 'prototypes' ) ) {

			const target = await this.stage.primAt( path );
			protos.push( target ? await this.instancerPrototype( target ) : null );

		}

		const invisible = prim.value( 'invisibleIds' );
		let hidden = null;
		if ( invisible?.length ) {

			const ids = prim.value( 'ids' );
			const byId = new Map();
			if ( ids?.length ) for ( let i = 0; i < ids.length; i ++ ) byId.set( Number( ids[ i ] ), i );
			hidden = new Set( Array.from( invisible, id => ( ids?.length ? byId.get( Number( id ) ) : Number( id ) ) ) );

		}

		if ( this.dry ) {

			const histogram = new Float64Array( protos.length );
			for ( let i = 0; i < protoIndices.length; i ++ ) if ( ! hidden?.has( i ) ) histogram[ protoIndices[ i ] ] ++;
			out.instancer( { protos, histogram, path: prim.path } );
			return;

		}

		if ( [ 'positions', 'orientations', 'scales' ].some( ( name ) => this.changes( prim, name ) ) ) this.warnOnce( 'motion:copies', 'USD point instancers whose copies move on their own are held at the first frame' );
		const orientations = prim.value( 'orientations' );
		const scales = prim.value( 'scales' );
		out.instancer( {
			protos, protoIndices, positions, salt: saltOf( prim.path ), rate: this.placementRates.get( prim.path ) ?? 1,
			orientations: orientations?.length === protoIndices.length * 4 ? orientations : null,
			scales: scales?.length === protoIndices.length * 3 ? scales : null,
			hidden,
		}, matrix );

	}

	// ── geometry ─────────────────────────────────────────────────

	/** An array handed to the builder is its alone: it frees each one once the shape is merged. */
	own( array ) {

		if ( ! array ) return array;
		if ( this._handed.has( array ) ) return array.slice();
		this._handed.add( array );
		return array;

	}

	shape( prim, type, params, material ) {

		return { type, params, ctm: null, material, areaLight: null, reverseOrientation: false, interior: null, name: prim.path };

	}

	specId( prop ) {

		if ( ! prop ) return 0;
		let id = this._specIds.get( prop );
		if ( ! id ) this._specIds.set( prop, id = ++ this._nextSpecId );
		return id;

	}

	/** The same specs give the same triangles: a mesh read again under another prim shares its geometry. */
	geometryKey( prim, { uvSet = null, ptex = false, colors = null } = {} ) {

		const uv = ptex ? 'ptex' : uvSet ?? 'st';
		// Specs are read anew once the stage lets a layer go, so copies go by path.
		if ( this.copies ) return `copy|${this.original( prim.path )}|${uv}${colors ? `|${colors.primvar}|${colors.exponent ?? ''}` : ''}`;
		// Copies whose layers are offset in time stand at other samples of the same specs.
		const id = name => this.specId( prim.property( name ) ) + ( prim.property( name )?.timeSamples?.size ? `@${prim.timeline( name ).times.slice( 0, 2 )}` : '' );
		return [ id( 'points' ), id( 'faceVertexIndices' ), id( 'faceVertexCounts' ), id( 'holeIndices' ), id( 'primvars:normals' ),
			id( 'primvars:normals:indices' ), id( 'normals' ), uv, id( `primvars:${uv}` ), id( `primvars:${uv}:indices` ), prim.value( 'orientation' ) ?? '',
			...( colors ? [ id( `primvars:${colors.primvar}` ), id( `primvars:${colors.primvar}:indices` ), colors.exponent ] : [] ) ].join( '|' );

	}

	countGeometry( key, kind, triangles ) {

		if ( this.cost.counted.has( key ) ) return;
		this.cost.counted.add( key );
		this.cost[ kind ] += triangles;

	}

	/** A mesh's arrays as triangulate reads them; null without any. */
	meshData( prim, { uvSet, ptex = false, colors = null } ) {

		const points = prim.value( 'points' );
		const counts = prim.value( 'faceVertexCounts' );
		const fvi = prim.value( 'faceVertexIndices' );
		if ( ! points?.length || ! counts?.length || ! fvi?.length ) return null;

		const offsets = new Int32Array( counts.length );
		for ( let f = 1; f < counts.length; f ++ ) offsets[ f ] = offsets[ f - 1 ] + counts[ f - 1 ];
		const normals = primvar( prim, 'normals' ) ?? ( prim.value( 'normals' )?.length ? { values: prim.value( 'normals' ), interpolation: prim.propertyMeta( 'normals', 'interpolation' ) ?? 'vertex', indices: null } : null );
		const uv = ptex ? null : primvar( prim, uvSet ) ?? ( uvSet === 'st' ? primvar( prim, 'uv' ) ?? primvar( prim, 'st0' ) ?? primvar( prim, 'UVMap' ) : null );
		return { points, counts, offsets, fvi, leftHanded: prim.value( 'orientation' ) === 'leftHanded', normals, uv, colors };

	}

	/** The faces of a mesh that are not holes. */
	meshFaces( prim, count ) {

		const holes = new Set( prim.value( 'holeIndices' ) ?? [] );
		const faces = [];
		for ( let f = 0; f < count; f ++ ) if ( ! holes.has( f ) ) faces.push( f );
		return faces;

	}

	/**
	 * A mesh (its `faces`, or every one) by the UDIM tile each face's uvs lie on, as `{ tile, faces }`; `faces` stays
	 * null where one tile has the whole mesh.
	 */
	meshTiles( prim, faces, look ) {

		const mesh = this.meshData( prim, look );
		if ( ! mesh?.uv ) return [ { tile: UDIM_FIRST, faces } ];
		const { counts, offsets, fvi, uv } = mesh;
		const tiles = new Map(), every = faces ?? this.meshFaces( prim, counts.length );
		let across = false;
		for ( const f of every ) {

			let u = 0, v = 0, u0 = Infinity, u1 = - Infinity, v0 = Infinity, v1 = - Infinity;
			for ( let k = 0; k < counts[ f ]; k ++ ) {

				const e = elementAt( uv, f, offsets[ f ] + k, fvi[ offsets[ f ] + k ] ) * 2;
				const x = uv.values[ e ], y = uv.values[ e + 1 ];
				u += x; u0 = Math.min( u0, x ); u1 = Math.max( u1, x );
				v += y; v0 = Math.min( v0, y ); v1 = Math.max( v1, y );

			}

			// The middle of the face: its corners may lie on the tile's edge.
			const at = ( sum ) => Math.min( 9, Math.max( 0, Math.floor( sum / counts[ f ] ) || 0 ) );
			const i = at( u ), j = at( v ), tile = UDIM_FIRST + i + 10 * j;
			across ||= u0 < i - 0.01 || u1 > i + 1.01 || v0 < j - 0.01 || v1 > j + 1.01;
			if ( ! tiles.has( tile ) ) tiles.set( tile, [] );
			tiles.get( tile ).push( f );

		}

		if ( across ) this.warnOnce( `udim:across:${prim.path}`, `USD mesh "${prim.path}" has faces over several UDIM tiles — each is drawn from the tile its middle lies on` );
		if ( tiles.size === 1 ) return [ { tile: tiles.keys().next().value, faces } ];
		// Smooth across the tiles' borders where the builder would smooth each part alone.
		const N = mesh.normals || perCorner( uv ) || perCorner( mesh.colors?.pv ) ? null : pointNormals( triangulate( mesh, every ) );
		return [ ...tiles ].sort( ( a, b ) => a[ 0 ] - b[ 0 ] ).map( ( [ tile, own ] ) => ( { tile, faces: own, N, whole: every } ) );

	}

	/**
	 * The triangles of a mesh (its `faces`, or every one) as its `look` reads them (materialFor); at a UDIM `tile`, with
	 * that tile as their unit uv square and, where the mesh has none, the normals `N` its points have among the `whole` of
	 * its faces. `from` is filled as triangulate has it; `moving` (movingPoints) makes it a promise.
	 */
	meshParams( prim, { faces = null, tile = null, N = null, whole = null, ...look }, { from = null, moving = null } = {} ) {

		const mesh = this.meshData( prim, look );
		if ( ! mesh ) return null;
		const every = faces ?? this.meshFaces( prim, mesh.counts.length );
		const at = ( built, some ) => ( tile && built.uv && built.index.length ? { ...built, ...atTile( built, tileOf( tile ), some, from ) } : built );
		if ( ! moving ) {

			const built = look.ptex ? ptexTriangulate( mesh, every ) : triangulate( mesh, every, from );
			return this.triangleParams( at( { ...built, N: built.N ?? N }, faces !== null ) );

		}

		const normals = N ? { values: N, interpolation: 'vertex', indices: null } : moving.bare ? null : mesh.normals;
		const normalsAt = N ? ( t ) => pointNormals( triangulate( { ...mesh, points: moving.at( t ) }, whole ) ) : moving.normalsAt;
		return movingTriangles( { ...mesh, normals }, every, { ...moving, normalsAt }, moving.most ).then( ( built ) => {

			const params = this.triangleParams( at( built, false ) );
			if ( params ) this._bends.set( params, built );
			return params;

		} );

	}

	/** How the points' normals `N` turn where offsets move the points, by point; each asked for once a UDIM tile. */
	turnsOf( prim, { N, whole, ...look } ) {

		const mesh = this.meshData( prim, look ), known = new Map();
		return ( offsets ) => {

			if ( ! known.has( offsets ) ) {

				const points = Float32Array.from( mesh.points, ( v, i ) => v + offsets[ i ] );
				known.set( offsets, pointNormals( triangulate( { ...mesh, points }, whole ) ).map( ( v, i ) => v - N[ i ] ) );

			}

			return known.get( offsets );

		};

	}

	triangleParams( built ) {

		if ( built.index.length === 0 ) return null;
		const params = { P: param( this.own( built.P ), 'point3' ), indices: param( built.index, 'integer' ) };
		if ( built.N ) params.N = param( this.own( built.N ), 'normal' );
		if ( built.uv ) params.uv = param( this.own( built.uv ), 'point2' );
		if ( built.C ) params.vertexColor = param( built.C, 'rgb' );
		if ( built.faceIndices ) {

			params.faceIndices = param( built.faceIndices, 'integer' );
			params.ptexCorners = param( built.corners, 'integer' );

		}

		return params;

	}

	/** Whether that much more still fits of the shapes meshes take over time, and takes it. */
	pointRoom( floats ) {

		const fits = this._pointFloats + floats <= MAX_POINT_FLOATS;
		if ( fits ) this._pointFloats += floats;
		return fits;

	}

	/**
	 * A mesh's points over the clip, and its normals, where it keeps its faces: see movingTriangles. Null where it cannot
	 * be played, false where nothing moves. `bare`: its normals do not match from one time to the next, so it goes without.
	 */
	movingPoints( prim ) {

		const path = this.original( prim.path );
		if ( ! this._moves.has( path ) ) this._moves.set( path, this.findMoving( prim ) );
		const found = this._moves.get( path );
		if ( ! found ) return found;
		const { name, turning } = found;
		return { ...found, at: valuesOver( prim, 'points' ), normalsAt: turning ? ( t ) => expanded( prim, name, t ) : null };

	}

	findMoving( prim ) {

		const { clock } = this, times = ( name ) => over( prim, name, clock ).times;
		const own = times( 'points' );
		if ( own.length < 2 ) return false;
		if ( [ 'faceVertexCounts', 'faceVertexIndices' ].some( ( name ) => times( name ).length ) ) return null;
		const name = prim.value( 'primvars:normals' )?.length ? 'primvars:normals' : 'normals';
		const turns = [ ...times( name ), ...times( `${name}:indices` ) ];
		const all = [ ...new Set( [ ...own, ...turns ] ) ].sort( ( a, b ) => a - b );
		const at = valuesOver( prim, 'points' ), size = at( all[ 0 ] )?.length;
		if ( ! size || all.some( ( t ) => at( t )?.length !== size ) ) return null;
		const normals = turns.length ? expanded( prim, name, all[ 0 ] )?.length : 0;
		const bare = turns.length > 0 && ( ! normals || all.some( ( t ) => expanded( prim, name, t )?.length !== normals ) );
		return { times: all, points: size / 3, name, turning: turns.length > 0 && ! bare, bare };

	}

	/** Gives the parts of a mesh whose points move their shapes: all of them, or none (false) where they do not fit. */
	async bend( shapes, { times } ) {

		const bends = shapes.map( ( { params } ) => this._bends.get( params ) );
		const fresh = [ ...new Set( bends ) ].filter( ( bend ) => bend && bend.shapes === undefined );
		if ( fresh.length ) {

			const floats = fresh.reduce( ( sum, { size } ) => sum + size, 0 ) * times.length * 6 + ( this._tables.has( String( times ) ) ? 0 : times.length ** 2 );
			const fits = this.pointRoom( floats );
			if ( fits ) this._tables.add( String( times ) );
			else this.motions.left ++;
			for ( const bend of fresh ) bend.shapes = fits ? [ { knots: await bend.knots(), times, at: ( t ) => frameAt( times, t ) } ] : null;

		}

		bends.forEach( ( bend, i ) => {

			if ( bend?.shapes ) Object.assign( shapes[ i ], this.skeletons.mesh( bend, { smooth: ! shapes[ i ].params.N, keys: String( times ) } ) );

		} );
		return bends.every( ( bend ) => bend?.shapes );

	}

	async mesh( prim, matrix, out, binding, bindings, { skel = null, moving = null } = {} ) {

		const subsets = [];
		for ( const name of prim.childNames() ) {

			const subset = await this.stage.child( prim, name );
			if ( subset?.typeName !== 'GeomSubset' || ( subset.value( 'elementType' ) ?? 'face' ) !== 'face' ) continue;
			const family = subset.value( 'familyName' );
			const target = boundMaterial( this.bindingsOf( subset, bindings ) );
			if ( target && target !== binding && ( ! family || family === 'materialBind' ) ) subsets.push( { subset, target } );

		}

		if ( this.dry ) {

			const counts = prim.value( 'faceVertexCounts' );
			if ( ! prim.property( 'points' ) || ! counts?.length ) return;
			const holes = new Set( prim.value( 'holeIndices' ) ?? [] );
			let triangles = 0;
			for ( let f = 0; f < counts.length; f ++ ) if ( counts[ f ] > 2 && ! holes.has( f ) ) triangles += counts[ f ] - 2;
			// Every copy of a mesh that bends has triangles of its own.
			this.countGeometry( skel || moving ? prim.path : this.geometryKey( prim ), 'mesh', triangles );
			out.shape( null, matrix );
			return;

		}

		if ( moving ) {

			moving.most = Math.floor( ( MAX_POINT_FLOATS - this._pointFloats ) / ( moving.times.length * 6 ) );
			if ( moving.points > moving.most && ! this._bent.has( this.geometryKey( prim ) ) ) {

				this.motions.left ++;
				moving = null;

			}

		}

		const skin = skel && await this.skeletons.of( prim, skel, ( prim.value( 'points' )?.length ?? 0 ) / 3 );
		if ( subsets.length === 0 && ! skin && ! moving ) {

			for ( const look of await this.materialTiles( binding, prim, null ) ) {

				const { material, tile } = look;
				const key = `${this.geometryKey( prim, look )}${tile ? `|${tile}` : ''}`;
				const known = this._geometries.get( key );
				const params = known?.params ?? this.meshParams( prim, look );
				if ( ! params ) continue;
				const shape = this.shape( prim, 'trianglemesh', params, await this.mtlxMeshMaterial( material, params, key ) );
				if ( known ) known.shapes.push( shape );
				else this._geometries.set( key, { params, shapes: [ shape ] } );
				out.shape( shape, matrix );

			}

			return;

		}

		const counts = prim.value( 'faceVertexCounts' );
		if ( ! counts?.length ) return;
		const holes = new Set( prim.value( 'holeIndices' ) ?? [] );
		const groups = [];
		const claimed = new Set();
		for ( const { subset, target } of subsets ) {

			const faces = Array.from( subset.value( 'indices' ) ?? [] ).filter( f => f < counts.length && ! holes.has( f ) && ! claimed.has( f ) );
			for ( const f of faces ) claimed.add( f );
			if ( faces.length ) groups.push( { faces, binding: target } );

		}

		const rest = [];
		for ( let f = 0; f < counts.length; f ++ ) if ( ! holes.has( f ) && ! claimed.has( f ) ) rest.push( f );
		if ( rest.length ) groups.unshift( { faces: rest, binding } );

		const parts = [];
		for ( const group of groups ) {

			let turns = null;
			for ( const look of await this.materialTiles( group.binding, prim, group.faces, skin || moving ? 'bent' : true ) ) {

				const { material, tile, faces } = look, from = skin ? [] : null;
				const key = `${this.geometryKey( prim, look )}|${faces[ 0 ]}|${faces.length}${tile ? `|${tile}` : ''}${skin ? `|${skin.key}` : ''}`;
				const shape = await this.sharedShape( prim, 'trianglemesh', key, () => this.meshParams( prim, look, { from, moving } ), material, this.copies || moving );
				if ( ! shape ) continue;
				if ( skin ) {

					if ( from.length ) this._points.set( shape.params, from );
					Object.assign( shape, this.skeletons.mesh( skin, { from: this._points.get( shape.params ), smooth: look.N ? turns ??= this.turnsOf( prim, look ) : ! shape.params.N } ) );

				}

				parts.push( shape );

			}

		}

		if ( moving && await this.bend( parts, moving ) ) this._bent.add( this.geometryKey( prim ) );
		for ( const shape of parts ) out.shape( shape, matrix );

	}

	/** What a mesh's `faces` (null: every one) are drawn with: one material, or one a UDIM tile they lie on. */
	async materialTiles( path, prim, faces, kind = true ) {

		const one = await this.materialFor( path, prim, kind );
		if ( ! one.udim ) return [ { ...one, tile: null, faces } ];
		const parts = [];
		for ( const part of this.meshTiles( prim, faces, one ) ) parts.push( { ...await this.materialFor( path, prim, kind, part.tile ), ...part } );
		return parts;

	}

	async curves( prim, matrix, out, binding ) {

		const counts = prim.value( 'curveVertexCounts' );
		if ( ! counts?.length || ! prim.property( 'points' ) ) return;
		const type = prim.value( 'type' ) ?? 'cubic';
		const basis = prim.value( 'basis' ) ?? 'bezier';
		const wrap = prim.value( 'wrap' ) ?? 'nonperiodic';

		if ( this.dry ) {

			let segments = 0;
			for ( let c = 0; c < counts.length; c ++ ) segments += Math.max( 1, Math.round( curveSpans( counts[ c ], type, basis, wrap ) * this.curveSteps ) * ADAPTIVE_SHARE );
			const key = `curves|${this.specId( prim.property( 'points' ) )}|${this.specId( prim.property( 'curveVertexCounts' ) )}`;
			if ( ! this.cost.counted.has( key ) ) this.cost.curveSets.set( prim.path, segments * 2 );
			this.countGeometry( key, 'curves', segments * 2 );
			out.shape( null, matrix );
			return;

		}

		const { material } = await this.materialFor( binding, prim );
		const shape = await this.sharedShape( prim, 'curves', `curves|${this.original( prim.path )}`, () => this.curveParams( prim, { counts, type, basis, wrap } ), material );
		if ( shape ) out.shape( shape, matrix );

	}

	curveParams( prim, { counts, type, basis, wrap } ) {

		const widthName = prim.property( 'widths' ) ? 'widths' : 'primvars:widths';
		const normalName = prim.property( 'normals' ) ? 'normals' : 'primvars:normals';
		let curve = {
			points: prim.value( 'points' ), counts, type, basis, wrap,
			widths: prim.value( widthName ) ?? null,
			widthMode: prim.propertyMeta( widthName, 'interpolation' ) ?? null,
			normals: prim.value( normalName ) ?? null,
			normalMode: prim.propertyMeta( normalName, 'interpolation' ) ?? 'vertex',
		};
		if ( curve.widths?.length ) curve.widthMode ??= curve.widths.length === 1 ? 'constant' : 'vertex';
		const rate = this.curveRates.get( prim.path ) ?? 1;
		if ( rate < 1 ) curve = thinCurves( curve, rate, saltOf( prim.path ) );
		if ( ! curve ) return null;

		const params = {
			P: param( this.own( curve.points ), 'point3' ),
			counts: param( this.own( curve.counts ), 'integer' ),
			type: word( type ), basis: word( basis ), wrap: word( wrap ),
		};

		if ( curve.widths?.length ) {

			params.widths = param( this.own( curve.widths ) );
			params.widthMode = word( curve.widthMode );

		}

		if ( curve.normals?.length ) {

			params.N = param( this.own( curve.normals ), 'normal' );
			params.normalMode = word( curve.normalMode );

		}

		return params;

	}

	/** Shapes that read one mesh share its geometry; the builder keeps such a shape whole rather than merging it. */
	shareGeometry() {

		for ( const [ key, { shapes } ] of this._geometries ) {

			if ( shapes.length < 2 ) continue;
			for ( const shape of shapes ) {

				shape.shared = true;
				shape.geometryKey = key;

			}

		}

		this._geometries.clear();

	}

	async gprim( prim, matrix, out, binding ) {

		// UsdGeom's fallbacks: a Capsule is half a Cylinder's or Cone's size.
		const capsule = prim.typeName.startsWith( 'Capsule' );
		const axis = prim.value( 'axis' ) ?? 'Z';
		const radius = prim.value( 'radius' ) ?? ( capsule ? 0.5 : 1 );
		const height = prim.value( 'height' ) ?? ( capsule ? 1 : 2 );
		const top = prim.value( 'radiusTop' ) ?? ( capsule ? 0.5 : 1 ), bottom = prim.value( 'radiusBottom' ) ?? ( capsule ? 0.5 : 1 );
		let geometry;
		switch ( prim.typeName ) {

			case 'Sphere': geometry = new SphereGeometry( radius, 48, 24 ); break;
			case 'Cube': {

				const size = prim.value( 'size' ) ?? 2;
				geometry = new BoxGeometry( size, size, size );
				break;

			}

			case 'Cylinder': geometry = new CylinderGeometry( radius, radius, height, 48 ); break;
			case 'Cone': geometry = new ConeGeometry( radius, height, 48 ); break;
			case 'Capsule': geometry = new CapsuleGeometry( radius, height, 8, 32 ); break;
			case 'Cylinder_1': geometry = new CylinderGeometry( top, bottom, height, 48 ); break;
			case 'Capsule_1': geometry = top === bottom ? new CapsuleGeometry( top, height, 8, 32 ) : capsuleHull( bottom, top, height ); break;
			default: {

				// A plane's axis is its normal: width along x (z on an x axis), length along y (z on a y axis).
				geometry = new PlaneGeometry( prim.value( 'width' ) ?? 2, prim.value( 'length' ) ?? 2 );
				if ( axis === 'X' ) geometry.rotateY( Math.PI / 2 );
				else if ( axis === 'Y' ) geometry.rotateX( - Math.PI / 2 );

			}

		}

		const arrays = geometryArrays( geometry, prim.typeName === 'Plane' ? 'none' : axis );
		geometry.dispose();
		if ( this.dry ) {

			this.countGeometry( `gprim|${this.original( prim.path )}`, 'mesh', arrays.index.length / 3 );
			out.shape( null, matrix );
			return;

		}

		const params = { P: param( arrays.P, 'point3' ), indices: param( arrays.index, 'integer' ) };
		if ( arrays.N ) params.N = param( arrays.N, 'normal' );
		if ( arrays.uv ) params.uv = param( arrays.uv, 'point2' );
		const { material } = await this.materialFor( binding, prim );
		out.shape( await this.sharedShape( prim, 'trianglemesh', `gprim|${this.original( prim.path )}`, () => params, material ), matrix );

	}

	/** A Points prim: a small sphere a point, `widths` across, placed and thinned as a point instancer's copies are. */
	async points( prim, matrix, out, binding ) {

		const positions = prim.value( 'points' ), count = Math.floor( ( positions?.length ?? 0 ) / 3 );
		if ( ! count ) return;
		if ( this.dry ) {

			// A sphere a colour: each is a material, and stored on its own.
			const pv = primvar( prim, 'displayColor' );
			this.countGeometry( `points|${prim.path}`, 'mesh', 528 * ( pv && pv.interpolation !== 'constant' ? Math.min( count, POINT_COLORS ) : 1 ) );
			out.instancer( { protos: [ { shapes: [ '' ], nested: [] } ], histogram: [ count ], path: prim.path } );
			return;

		}

		const { values: widths, indices } = primvar( prim, 'widths' ) ?? { values: prim.value( 'widths' ), indices: null };
		const given = ( indices ?? widths )?.length ?? 0, own = count > 1 && given === count;
		// Without any, one across, as OpenUSD draws them.
		const width = own ? 1 : widths?.[ 0 ] ?? 1;
		if ( given > 1 && ! own ) this.warnOnce( 'points:widths', `USD points "${prim.path}" have ${count} points and ${given} widths — all take the first` );
		const { materials, of } = await this.pointMaterials( binding, prim, count );
		const protoIndices = of ?? new Uint16Array( count );
		const scales = own ? new Float32Array( count * 3 ) : null;
		for ( let i = 0; i < count; i ++ ) {

			const w = own ? widths[ indices ? indices[ i ] : i ] : width;
			// One of no size, or nowhere, is of no prototype: not drawn.
			if ( ! ( w > 0 ) || ! Number.isFinite( w + positions[ i * 3 ] + positions[ i * 3 + 1 ] + positions[ i * 3 + 2 ] ) ) protoIndices[ i ] = materials.length;
			else if ( own ) scales.fill( w, i * 3, i * 3 + 3 );

		}

		const key = `points|${this.original( prim.path )}|${binding && this.original( binding )}`, protos = [];
		let params = this._geometries.get( key )?.params;
		if ( ! params ) {

			const { P, N, uv, index } = geometryArrays( new SphereGeometry( width / 2, 24, 12 ), 'Z' );
			params = { P: param( P, 'point3' ), indices: param( index, 'integer' ), N: param( N, 'normal' ), uv: param( uv, 'point2' ) };
			this._geometries.set( key, { params, shapes: [] } );

		}

		for ( const material of materials ) {

			const proto = this.newPrototype(), shape = this.shape( prim, 'trianglemesh', params, await this.mtlxMeshMaterial( material, params, key ) );
			this.collector( proto ).shape( shape, new Matrix4() );
			this._geometries.get( key ).shapes.push( shape );
			protos.push( this.register( proto ) );

		}

		out.instancer( { protos, protoIndices, positions, scales, salt: saltOf( prim.path ), rate: this.placementRates.get( prim.path ) ?? 1 }, matrix );

	}

	/** What a Points prim's points are drawn with: a material a colour where each has its own, `of` naming each one's. */
	async pointMaterials( path, prim, count ) {

		if ( path ) path = this.original( path );
		const surface = path ? await this.surface( path ) : null;
		const { primvar: name, exponent } = surface?.material ? surface.perMesh ?? {} : { primvar: 'displayColor' };
		const pv = name ? primvar( prim, name ) : null;
		if ( count < 2 || ! pv || pv.interpolation === 'constant' || ( pv.indices?.length ?? pv.values.length / 3 ) !== count ) return { materials: [ ( await this.materialFor( path, prim ) ).material ], of: null };
		const { colors, of } = pointPalette( pv, count, POINT_COLORS );
		return { materials: colors.map( ( rgb ) => this.wrapped( this.colored( surface?.material ?? null, rgb.map( ( v, c ) => v ** ( exponent?.[ c ] ?? 1 ) ) ) ) ), of };

	}

	// ── materials ────────────────────────────────────────────────

	/** A material as a shape carries it. */
	wrapped( material ) {

		let wrapper = this._wrappers.get( material );
		if ( ! wrapper ) this._wrappers.set( material, wrapper = { type: 'usd', material } );
		return wrapper;

	}

	/**
	 * A prim's material, and what its geometry is read with: the uv set, whether Ptex numbers its faces, the primvar its
	 * points take their colours from and the UDIM tiles its textures have. `faces` when the prim is a polygon mesh, which
	 * can have all of these; 'bent' for one that bends, which cannot have Ptex.
	 */
	async materialFor( path, prim, faces = false, tile = null ) {

		if ( path ) path = this.original( path );
		const surface = path ? await this.surface( path, tile ) : null;
		let material = surface?.material ?? null;
		let ptex = false, colors = null;
		const own = ( name, exponent ) => {

			const pv = primvar( prim, name ), mean = meanColor( pv );
			if ( ! mean ) return false;
			if ( faces && this.keepsVertexColors( prim, pv ) ) colors = { pv, primvar: name, exponent };
			material = this.colored( material, mean.map( ( v, c ) => Math.max( v, 0 ) ** ( exponent?.[ c ] ?? 1 ) ), !! colors );
			return true;

		};

		if ( ! material ) {

			if ( ! own( 'displayColor', null ) ) material = this.colored( null, [ 0.18, 0.18, 0.18 ] );

		} else if ( surface.ptex && faces === true ) {

			material = this.ptexMaterial( material, surface.ptex );
			ptex = true;

		} else if ( surface.perMesh ) {

			if ( surface.ptex && faces === 'bent' ) this.warnOnce( 'ptex:bent', 'USD meshes that bend are not textured with Ptex — they take the colour the file gives them' );
			if ( ! own( surface.perMesh.primvar, surface.perMesh.exponent ) ) this.warnOnce( 'nodisplay', `USD material "${path}" takes its colour from "${surface.perMesh.primvar}", which a mesh lacks — its fallback used` );

		}

		return { material: this.wrapped( material ), uvSet: surface?.uvSet ?? 'st', ptex, colors, udim: surface?.udim ?? null };

	}

	/**
	 * Whether a mesh keeps the colours of its points: past VERTEX_COLOR_TRIANGLES, or with `vertexColors` false (a build
	 * through disk), a scene's meshes take their mean.
	 */
	keepsVertexColors( prim, pv ) {

		if ( ! this.vertexColors ) return false;

		if ( ( this.cost?.mesh ?? 0 ) + ( this.cost?.curves ?? 0 ) > VERTEX_COLOR_TRIANGLES ) return false;
		const size = ( name ) => prim.value( name )?.length ?? 0;
		return varies( pv, { points: size( 'points' ) / 3, faces: size( 'faceVertexCounts' ), corners: size( 'faceVertexIndices' ) } );

	}

	/**
	 * The surface's material reading a Ptex file through a named `ptex` texture, which the builder lays onto its pages
	 * (pbrt's semantics, its encoding the exponent here). One a surface: Moana names one file a material.
	 */
	ptexMaterial( material, { path, power } ) {

		let out = this._ptexMaterials.get( material );
		if ( out ) return out;
		const name = `usd-ptex:${path}|${JSON.stringify( power )}`;
		if ( ! this.ir.namedTextures.has( name ) ) this.ir.namedTextures.set( name, { dataType: 'spectrum', class: 'ptex', params: { filename: word( path ) }, power } );
		out = cloneMaterial( material );
		out.color.setRGB( 1, 1, 1 );
		out.userData.ptexTexture = name;
		this._ptexMaterials.set( material, out );
		return out;

	}

	/** One material per colour, on an 8-bit grid so near-identical meshes share it; `perVertex`, white under its points' own. */
	colored( base, rgb, perVertex = false ) {

		const color = quantize( rgb );
		const transmits = base?.userData.diffuseTransmissionFromBase;
		const key = `${base?.uuid ?? 'plain'}|${perVertex ? 'vertex' : ''}|${perVertex && ! transmits ? '' : color.join( ',' )}`;
		let material = this._colored.get( key );
		if ( ! material ) {

			material = base ? cloneMaterial( base ) : new MeshPhysicalMaterial( { side: DoubleSide, roughness: 0.5, metalness: 0 } );
			material.color.setRGB( color[ 0 ], color[ 1 ], color[ 2 ] );
			if ( transmits ) material.diffuseTransmissionColor = material.color.clone();
			if ( perVertex ) {

				material.color.setRGB( 1, 1, 1 );
				material.vertexColors = true;

			}

			this._colored.set( key, material );

		}

		return material;

	}

	/**
	 * A Material prim's surface; one with UDIM images is read for one `tile` at a time (none said: the first with
	 * files), its number in `udim`.
	 */
	async surface( path, tile = null ) {

		const key = tile ? `${path}|${tile}` : path;
		if ( this._surfaces.has( key ) ) return this._surfaces.get( key );
		if ( tile && ( await this.surface( path ) )?.udim === tile ) return this.surface( path );
		const reader = this.forTile( tile );
		const pending = reader.buildSurface( path ).then( surface => {

			if ( surface && reader._tile.named ) surface.udim = reader._tile.number;
			// Named for its Material prim, as other importers name theirs.
			if ( surface?.material && ! surface.material.name ) surface.material.name = path.slice( path.lastIndexOf( '/' ) + 1 );
			if ( surface?.material && this.keepMaterialX ) {

				this.materialPaths.set( surface.material, path );
				if ( surface.udim ) this.materialUdims.set( surface.material, surface.udim );

			}

			return surface;

		} );
		this._surfaces.set( key, pending );
		return pending;

	}

	/** This reader, taking UDIM images from `tile`, or from the first one it finds. */
	forTile( tile = null ) {

		return Object.create( this, { _tile: { value: { number: tile, named: false } } } );

	}

	async buildSurface( path ) {

		const prim = await this.stage.primAt( path );
		if ( ! prim ) {

			this.warnOnce( `nomat:${path}`, `USD material "${path}" not found` );
			return null;

		}

		// MaterialX first: where a material carries both, its preview surface is the simpler stand-in for viewers.
		const mtlx = await this.stage.connectionSource( prim, 'outputs:mtlx:surface' );
		const read = MTLX_SURFACES[ mtlxNode( mtlx?.prim.value( 'info:id' ) ?? 'ND_' ) ];
		if ( read ) {

			const surface = this.mtlxMeshSettle( await this[ read ]( mtlx.prim ) );
			this.mtlxSayUnread( mtlx.prim );
			return surface;

		}

		for ( const output of [ 'outputs:ri:surface', 'outputs:surface', 'outputs:glslfx:surface' ] ) {

			const source = await this.stage.connectionSource( prim, output );
			const id = source?.prim.value( 'info:id' );
			if ( id === 'PxrDisneyBsdf' ) return this.mtlxMeshSettle( await this.disney( source.prim ) );
			if ( id === 'PxrSurface' ) return this.mtlxMeshSettle( await this.pxrSurface( source.prim ) );
			if ( id === 'UsdPreviewSurface' ) return this.mtlxMeshSettle( await this.previewSurface( source.prim ) );

		}

		this.warnOnce( `nosurface:${path}`, `USD material "${path}" has no surface shader read here — shaded grey` );
		return null;

	}

	/** An input as a term; `fold` keeps a MaterialX surface's input to the readers' folding, never a graph to bake. */
	async term( prim, name, hops = 0, fold = false ) {

		const attr = `inputs:${name}`;
		const [ source ] = prim.connections( attr );
		if ( source && hops === 0 && ! fold && this.bakes && MTLX_BAKED.has( mtlxNode( prim.value( 'info:id' ) ?? 'ND_' ) ) ) {

			const read = await this.mtlxRead( prim, name );
			if ( read ) return read;

		}

		if ( source && hops < 32 ) {

			const dot = source.lastIndexOf( '.' );
			const from = await this.stage.primAt( source.slice( 0, dot ) );
			const prop = source.slice( dot + 1 );
			if ( from ) {

				const found = prop.startsWith( 'inputs:' ) ? await this.term( from, prop.slice( 7 ), hops + 1 )
					: prop.startsWith( 'outputs:' ) ? await this.output( from, prop.slice( 8 ), hops + 1 ) : null;
				if ( found ) return found;

			}

		}

		if ( this.changes( prim, attr ) ) this.warnOnce( 'motion:material', 'USD materials that change over time are held at the first frame' );
		const value = prim.value( attr );
		return value === undefined ? null : { value };

	}

	async output( prim, name, hops ) {

		const id = prim.value( 'info:id' );
		switch ( id ) {

			case 'PxrColorCorrect': {

				const input = await this.term( prim, 'inputRGB', hops + 1 );
				const gamma = ( await this.term( prim, 'gamma', hops + 1 ) )?.value;
				if ( ! input || ! Array.isArray( gamma ) ) return input;
				const exponent = gamma.map( g => ( g > 0 ? 1 / g : 1 ) );
				if ( Array.isArray( input.value ) ) return { value: input.value.map( ( v, c ) => Math.max( v, 0 ) ** exponent[ c ] ) };
				if ( input.ptex ) return { ...input, ptex: { ...input.ptex, power: Array.isArray( input.ptex.power ) ? input.ptex.power.map( ( p, c ) => p * exponent[ c ] ) : input.ptex.power }, exponent };
				return { ...input, exponent };

			}

			case 'PxrBlend':
				return await this.term( prim, 'bottomRGB', hops + 1 ) ?? this.term( prim, 'topRGB', hops + 1 );
			case 'PxrPtexture':
			case 'HwPtexTexture_1': {

				// RenderMan's reads the file as stored unless told to linearize; Hydra's names its colour space. Without
				// the file, Moana's baked colours (displayColor).
				const file = await this.assetInput( prim, id === 'PxrPtexture' ? 'filename' : 'file', hops + 1 );
				const srgb = id === 'PxrPtexture' ? ( await this.term( prim, 'linearize', hops + 1 ) )?.value === 1 : prim.value( 'inputs:sourceColorSpace' ) !== 'raw';
				if ( file?.path ) return { ptex: { path: file.path, power: srgb ? 'srgb' : [ 1, 1, 1 ] }, primvar: 'displayColor' };
				if ( file?.asset ) this.warnOnce( `ptex:${file.asset}`, `USD Ptex file "${file.asset}" not found — the mesh's displayColor used` );
				return { primvar: 'displayColor' };

			}

			case 'UsdUVTexture': return this.texture( prim, name, hops );
			case 'UsdPrimvarReader_float':
			case 'UsdPrimvarReader_float2':
			case 'UsdPrimvarReader_float3':
			case 'UsdPrimvarReader_float4':
			case 'UsdPrimvarReader_normal':
			case 'UsdPrimvarReader_point':
			case 'UsdPrimvarReader_vector': {

				const varname = ( await this.term( prim, 'varname', hops + 1 ) )?.value;
				return varname ? { primvar: varname } : await this.term( prim, 'fallback', hops + 1 );

			}

			case 'UsdTransform2d': {

				// Texture coordinates scaled, then turned counter-clockwise, then moved; texture() places its image by them.
				const input = await this.term( prim, 'in', hops + 1 );
				const [ scale, translation, rotation ] = await Promise.all( [ 'scale', 'translation', 'rotation' ].map( async ( n ) => ( await this.term( prim, n, hops + 1 ) )?.value ) );
				const [ sx, sy ] = scale ?? [ 1, 1 ], [ tx, ty ] = translation ?? [ 0, 0 ];
				const c = Math.cos( ( rotation ?? 0 ) * DEG ), k = Math.sin( ( rotation ?? 0 ) * DEG );
				const own = new Matrix3().set( c * sx, - k * sy, tx, k * sx, c * sy, ty, 0, 0, 1 );
				if ( input?.transform ) own.multiply( new Matrix3().set( ...input.transform.matrix, 0, 0, 1 ) );
				const e = own.elements, matrix = [ e[ 0 ], e[ 3 ], e[ 6 ], e[ 1 ], e[ 4 ], e[ 7 ] ];
				return { ...input, transform: isIdentity( matrix ) ? undefined : { matrix } };

			}

			case undefined: {

				// A node graph's output, wired to whatever inside produces it.
				const [ next ] = prim.connections( `outputs:${name}` );
				if ( ! next ) return null;
				const dot = next.lastIndexOf( '.' );
				const from = await this.stage.primAt( next.slice( 0, dot ) );
				const prop = next.slice( dot + 1 );
				if ( ! from ) return null;
				return prop.startsWith( 'outputs:' ) ? this.output( from, prop.slice( 8 ), hops + 1 ) : this.term( from, prop.slice( 7 ), hops + 1 );

			}

			default:
				if ( id?.startsWith( 'ND_' ) ) return this.mtlxOutput( prim, id, name, hops );
				this.warnOnce( `shader:${id}`, `USD shader "${id}" is not read — its input left at its default` );
				return null;

		}

	}

	/**
	 * An image prim's file. One naming a tile (`<UDIM>`, `<UVTILE>`) is that of the tile the surface is read for, and
	 * before a mesh has said which, of the first there is.
	 */
	imageFile( prim ) {

		const file = prim.assetPath( 'inputs:file' );
		if ( ! file || ! UDIM.test( file.asset ) ) return file;
		const tile = this._tile;
		const at = ( number ) => ( { ...prim.assetPath( 'inputs:file', ( asset ) => tileName( asset, number ) ), udim: true } );
		if ( tile ) tile.named = true;
		if ( tile?.number ) return at( tile.number );
		for ( let n = UDIM_FIRST; n <= UDIM_LAST; n ++ ) {

			const found = at( n );
			if ( ! found.path ) continue;
			if ( tile ) tile.number = n;
			return found;

		}

		return file;

	}

	/** An asset input as the file it names, followed through connections to the prim that authored it. */
	async assetInput( prim, name, hops ) {

		const [ source ] = prim.connections( `inputs:${name}` );
		if ( source && hops < 32 ) {

			const dot = source.lastIndexOf( '.' );
			const from = await this.stage.primAt( source.slice( 0, dot ) );
			const prop = source.slice( dot + 1 );
			if ( from && prop.startsWith( 'inputs:' ) ) return this.assetInput( from, prop.slice( 7 ), hops + 1 );

		}

		return prim.assetPath( `inputs:${name}` );

	}

	async texture( prim, channel, hops ) {

		const file = this.imageFile( prim );
		const fallback = prim.value( 'inputs:fallback' );
		if ( ! file?.path ) {

			if ( file?.asset ) this.warnOnce( `tex:${file.asset}`, `USD texture "${file.asset}" not found` );
			return fallback ? { value: fallback } : null;

		}

		if ( PTEX.test( file.path ) ) return { ptex: { path: file.path, power: prim.value( 'inputs:sourceColorSpace' ) === 'raw' ? [ 1, 1, 1 ] : 'srgb' }, primvar: 'displayColor' };
		const st = await this.term( prim, 'st', hops + 1 );
		// A tile ends at its image's edges.
		const wrap = file.udim && ( st?.transform ? 'repeat' : 'clamp' );
		if ( file.udim && st?.transform ) this.warnOnce( `udim:${prim.path}`, `USD texture "${file.asset}" is placed by a UsdTransform2d — its tile is chosen by the mesh's own uvs` );
		return {
			texture: {
				path: file.path,
				uvSet: st?.primvar ?? 'st',
				wrapS: wrap || ( prim.value( 'inputs:wrapS' ) ?? 'repeat' ),
				wrapT: wrap || ( prim.value( 'inputs:wrapT' ) ?? 'repeat' ),
				udim: file.udim,
				colorSpace: prim.value( 'inputs:sourceColorSpace' ) ?? 'auto',
				scale: prim.value( 'inputs:scale' ) ?? null,
			},
			channel,
			transform: st?.transform,
		};

	}

	async image( spec, srgb ) {

		const key = `${spec.path}|${srgb}|${spec.wrapS}|${spec.wrapT}`;
		if ( ! this._images.has( key ) ) this._images.set( key, ( async () => {

			const texture = await this.resolveImage( spec.path );
			if ( ! texture ) {

				this.warnOnce( `img:${spec.path}`, `USD texture "${spec.path}" could not be read` );
				return null;

			}

			const out = texture.clone();
			out.userData.usdPath = spec.path;
			out.colorSpace = srgb ? SRGBColorSpace : NoColorSpace;
			out.wrapS = WRAP[ spec.wrapS ] ?? RepeatWrapping;
			out.wrapT = WRAP[ spec.wrapT ] ?? RepeatWrapping;
			out.needsUpdate = true;
			return out;

		} )() );
		return this._images.get( key );

	}

	async applyColor( mat, slot, term, surface, mapSlot ) {

		if ( term?.graph ) {

			this._mtlxUnread.delete( term );
			if ( term.mesh && mapSlot ) {

				// White, so the weight the reader puts on the colour after this can be told (mtlxMeshSettle).
				const fallback = mat[ slot ].clone();
				mat[ slot ].setRGB( 1, 1, 1 );
				return this.mtlxMeshLater( surface, { term, slot, mapSlot, use: 'color', fallback } );

			}

			const baked = mapSlot && ! term.mesh && await this.mtlxBake( term, 'color' );
			if ( baked ) {

				mat[ mapSlot ] = baked.map;
				mat[ slot ].setRGB( baked.gain, baked.gain, baked.gain );
				surface.uvSet = baked.uvSet;
				return;

			}

			term = await this.term( term.prim, term.name, 0, true );

		}

		if ( ! term ) return;
		if ( term.mixOf && mapSlot && await this.applyMix( mat, slot, term.mixOf, surface, mapSlot ) ) return;
		if ( Array.isArray( term.value ) ) mat[ slot ].setRGB( term.value[ 0 ], term.value[ 1 ], term.value[ 2 ] );
		else if ( typeof term.value === 'number' ) mat[ slot ].setRGB( term.value, term.value, term.value );
		else if ( term.ptex && slot === 'color' ) {

			// The baked colours stay as what a prim without faces (curves, points) takes.
			surface.ptex = term.ptex;
			surface.perMesh = { primvar: term.primvar, exponent: term.exponent ?? null };

		} else if ( term.primvar && slot === 'color' ) surface.perMesh = { primvar: term.primvar, exponent: term.exponent ?? null };
		else if ( term.texture && mapSlot ) {

			const map = await this.termMap( term, term.texture.colorSpace !== 'raw' );
			if ( map ) {

				mat[ mapSlot ] = this.transformTexture( map, term.transform, term.texture.udim );
				const scale = this.termTint( term );
				mat[ slot ].setRGB( scale?.[ 0 ] ?? 1, scale?.[ 1 ] ?? 1, scale?.[ 2 ] ?? 1 );
				surface.uvSet = term.texture.uvSet;

			}

		}

	}

	/** A MaterialX mix of a texture baked into one colour map (the scene builder's bakeTextureMix); false where it cannot be. */
	async applyMix( mat, slot, { fg, bg, mix }, surface, mapSlot ) {

		const part = async ( term, srgb ) => {

			if ( isValue( term?.value ) ) return { rgb: isNum( term.value ) ? [ term.value, term.value, term.value ] : term.value.slice( 0, 3 ) };
			if ( ! term?.texture ) return null;
			const map = await this.termMap( term, srgb && term.texture.colorSpace !== 'raw' );
			return map && { texture: this.transformTexture( map, term.transform, term.texture.udim ), tint: this.termTint( term ) };

		};

		const parts = this.bakes && await Promise.all( [ part( bg, true ), part( fg, true ), part( mix, false ) ] );
		const baked = parts && ! parts.includes( null ) && await this.bakes.bakeTextureMix( ...parts, `MaterialX mix (${slot})` );
		if ( ! baked ) {

			this.warnOnce( 'mtlx:mix', 'MaterialX mixes of a texture are read as their larger part' );
			return false;

		}

		if ( [ fg, bg, mix ].some( ( t ) => t?.texture?.udim && ! t.transform ) ) baked.wrapS = baked.wrapT = ClampToEdgeWrapping;
		mat[ mapSlot ] = baked;
		mat[ slot ].setRGB( 1, 1, 1 );
		surface.uvSet = [ fg, bg, mix ].find( ( t ) => t?.texture )?.texture.uvSet ?? surface.uvSet;
		return true;

	}

	/**
	 * A scalar slot from a term; a texture lands in `mapSlot`, another channel than the engine reads there (`channel`)
	 * copied into it.
	 */
	async applyScalar( mat, slot, term, surface, mapSlot = null, channel = null ) {

		if ( term?.graph ) {

			this._mtlxUnread.delete( term );
			if ( term.mesh && mapSlot ) return this.mtlxMeshLater( surface, { term, slot, mapSlot, use: 'scalar' } );
			const baked = mapSlot && ! term.mesh && await this.mtlxBake( term, 'scalar' );
			if ( baked ) {

				mat[ mapSlot ] = baked.map;
				mat[ slot ] = 1;
				surface.uvSet = baked.uvSet;
				return;

			}

			if ( ! mapSlot && ! term.mesh ) {

				const value = await this.mtlxGraphMean( term );
				if ( value !== null ) mat[ slot ] = value;
				return;

			}

			term = await this.term( term.prim, term.name, 0, true );

		}

		if ( ! term ) return;
		if ( typeof term.value === 'number' ) mat[ slot ] = term.value;
		else if ( term.texture && mapSlot ) {

			let map = await this.image( term.texture, false );
			let factor = scaleOf( term );
			// A MaterialX float image of a grey map reads the same from any channel; a colour (rgb) is not read as one.
			const elsewhere = term.channel !== channel && ! term.mono;
			if ( map && ( elsewhere || term.shape ) ) {

				const shape = term.shape && { ...term.shape, gain: term.shape.gain * factor };
				const copy = isScalarTexture( term ) ? await this.bakes?.bakeChannel( map, term.mono ? 'r' : term.channel, shape ) : null;
				if ( copy ) {

					map = copy;
					if ( shape ) factor = 1;

				} else if ( elsewhere ) {

					this.warnOnce( `chan:${mapSlot}:${term.channel}`, `USD ${slot} from a texture's "${term.channel}" channel could not be read here (the engine reads "${channel}") — constant used` );
					return;

				} else this.warnOnce( 'mtlx:shape', 'MaterialX float graphs over a texture whose pixels cannot be read here are read as the texture alone' );

			}

			// An image a bake could not decode stands in as 1 × 1 white: the constant, not that.
			if ( map && this.bakes?.imageFailed( map ) ) {

				this.warnOnce( `img:${term.texture.path}`, `USD texture "${term.texture.path}" could not be decoded — constant used` );
				return;

			}

			if ( map ) {

				mat[ mapSlot ] = this.transformTexture( map, term.transform, term.texture.udim );
				mat[ slot ] = factor;
				surface.uvSet = term.texture.uvSet;

			}

		}

	}

	/** The map placed by `transform`: a copy, since the image cache shares one texture between every material using it. */
	transformTexture( map, transform, udim = false ) {

		const [ u, v ] = tileOf( this._tile?.number );
		// A mesh's uvs at a tile start from its corner: a UDIM image is that square, and what else is placed stays put.
		const moves = ( u > 0 || v > 0 ) && ( transform || ! ( udim || ( map.wrapS === RepeatWrapping && map.wrapT === RepeatWrapping ) ) );
		if ( ! transform && ! moves ) return map;
		const placed = map.clone();
		placed.matrixAutoUpdate = false;
		if ( transform ) placed.matrix.set( ...transform.matrix, 0, 0, 1 );
		if ( moves ) placed.matrix.multiply( new Matrix3().makeTranslation( u, v ) );
		return placed;

	}

	/** RenderMan's PxrDisneyBsdf (Burley 2015), as pbrt-v3's Disney material reads the same parameters. */
	async disney( shader ) {

		const t = name => this.term( shader, name );
		const num = async ( name, fallback ) => {

			const term = await t( name );
			return typeof term?.value === 'number' ? term.value : fallback;

		};

		const mat = new MeshPhysicalMaterial( { side: DoubleSide } );
		const surface = { material: mat, perMesh: null, uvSet: 'st' };
		mat.color.setRGB( 0.2, 0.5, 0.8 );
		await this.applyColor( mat, 'color', await t( 'baseColor' ), surface, 'map' );
		mat.metalness = await num( 'metallic', 0 );
		mat.roughness = await num( 'roughness', 0.5 );
		mat.ior = await num( 'ior', 1.5 );

		const tint = surface.perMesh ? null : mat.color.clone();
		const hue = c => {

			const l = 0.3 * c.r + 0.6 * c.g + 0.1 * c.b;
			return l > 0 ? c.clone().multiplyScalar( 1 / l ) : new Color( 1, 1, 1 );

		};

		const specularTint = await num( 'specularTint', 0 );
		if ( specularTint > 0 && tint ) mat.specularColor.lerp( hue( tint ), specularTint );

		const sheen = await num( 'sheen', 0 );
		if ( sheen > 0 ) {

			const sheenTint = await num( 'sheenTint', 0.5 );
			mat.sheen = Math.min( 1, sheen );
			mat.sheenColor.set( 1, 1, 1 );
			if ( tint ) mat.sheenColor.lerp( hue( tint ), sheenTint );
			mat.sheenRoughness = 0.5;

		}

		// Burley's clear coat is a fixed-IOR GTR1 lobe at a quarter weight, its gloss blending α from 0.1 to 0.001.
		const clearcoat = await num( 'clearcoat', 0 );
		if ( clearcoat > 0 ) {

			mat.clearcoat = 0.25 * clearcoat;
			mat.clearcoatRoughness = Math.sqrt( 0.1 + ( 0.001 - 0.1 ) * await num( 'clearcoatGloss', 1 ) );

		}

		const specTrans = await num( 'specTrans', 0 );
		if ( specTrans > 0 ) {

			mat.transmission = specTrans;
			const transColor = ( await t( 'transColor' ) )?.value;
			const distance = await num( 'transDistance', 0 );
			if ( Array.isArray( transColor ) && distance > 0 ) {

				mat.attenuationColor.setRGB( transColor[ 0 ], transColor[ 1 ], transColor[ 2 ] );
				mat.attenuationDistance = distance;

			}

		}

		// A thin surface passes half its diffuse at diffTrans 1 (pbrt-v3 divides it by two).
		const thin = await num( 'isThin', 0 );
		const diffTrans = await num( 'diffTrans', 0 );
		if ( thin && diffTrans > 0 ) {

			mat.diffuseTransmission = Math.min( 1, diffTrans / 2 );
			mat.diffuseTransmissionColor = mat.color.clone();
			mat.userData.diffuseTransmissionFromBase = true;

		}

		const opacity = await num( 'opacity', 1 );
		if ( opacity < 1 ) {

			mat.opacity = opacity;
			mat.transparent = true;

		}

		await this.applyColor( mat, 'emissive', await t( 'emitColor' ), surface, 'emissiveMap' );
		return surface;

	}

	/** RenderMan's PxrSurface, its main lobes only: diffuse, primary specular, glass and diffuse transmission. */
	async pxrSurface( shader ) {

		const t = name => this.term( shader, name );
		const num = async ( name, fallback ) => {

			const term = await t( name );
			return typeof term?.value === 'number' ? term.value : fallback;

		};

		const mat = new MeshPhysicalMaterial( { side: DoubleSide } );
		const surface = { material: mat, perMesh: null, uvSet: 'st' };
		await this.applyColor( mat, 'color', await t( 'diffuseColor' ), surface, 'map' );
		mat.color.multiplyScalar( await num( 'diffuseGain', 1 ) );
		mat.roughness = await num( 'specularRoughness', 0.2 );
		mat.metalness = 0;

		const refraction = await num( 'refractionGain', 0 );
		if ( refraction > 0 ) {

			mat.transmission = Math.min( 1, refraction );
			mat.ior = await num( 'glassIor', 1.5 );
			mat.roughness = await num( 'glassRoughness', 0.1 );
			mat.color.setRGB( 1, 1, 1 );

		} else {

			const transmit = await num( 'diffuseTransmitGain', 0 );
			if ( transmit > 0 ) {

				const color = ( await t( 'diffuseTransmitColor' ) )?.value;
				mat.diffuseTransmission = Math.min( 1, transmit );
				mat.diffuseTransmissionColor = Array.isArray( color ) ? new Color().setRGB( color[ 0 ], color[ 1 ], color[ 2 ] ) : new Color( 1, 1, 1 );

			}

		}

		const presence = await num( 'presence', 1 );
		if ( presence < 1 ) {

			mat.opacity = presence;
			mat.transparent = true;

		}

		return surface;

	}

	/** A term's value, or `dflt` when the input is not authored; a texture or primvar term stays as it is. */
	mtlxFallback( term, dflt ) {

		return term ? term.value : dflt;

	}

	/**
	 * Glass's colour from OpenPBR's / Standard Surface's transmission_color and depth: at depth 0 a surface tint, deeper
	 * the colour reached inside. The base colour belongs to the opaque substrate.
	 */
	mtlxTransmissionColor( mat, transmission, term, depth ) {

		const color = this.mtlxFallback( term, [ 1, 1, 1 ] );
		if ( ! Array.isArray( color ) ) return;
		if ( depth > 0 ) {

			mat.attenuationColor.setRGB( color[ 0 ], color[ 1 ], color[ 2 ] );
			mat.attenuationDistance = depth;
			mat.color.lerp( new Color( 1, 1, 1 ), transmission );

		} else {

			mat.color.lerp( new Color().setRGB( color[ 0 ], color[ 1 ], color[ 2 ] ), transmission );

		}

	}

	async previewSurface( shader ) {

		const t = name => this.term( shader, name );
		// UsdPreviewSurface's fallbacks where three's differ.
		const mat = new MeshPhysicalMaterial( { side: DoubleSide, roughness: 0.5, metalness: 0, clearcoatRoughness: 0.01 } );
		const surface = { material: mat, perMesh: null, uvSet: 'st' };
		mat.color.setRGB( 0.18, 0.18, 0.18 );
		await this.applyColor( mat, 'color', await t( 'diffuseColor' ), surface, 'map' );
		await this.applyColor( mat, 'emissive', await t( 'emissiveColor' ), surface, 'emissiveMap' );
		if ( mat.emissiveMap || mat.emissive.r + mat.emissive.g + mat.emissive.b > 0 ) mat.emissiveIntensity = 1;
		await this.applyScalar( mat, 'roughness', await t( 'roughness' ), surface, 'roughnessMap', 'g' );
		await this.applyScalar( mat, 'clearcoat', await t( 'clearcoat' ), surface );
		await this.applyScalar( mat, 'clearcoatRoughness', await t( 'clearcoatRoughness' ), surface );
		await this.applyScalar( mat, 'ior', await t( 'ior' ), surface );

		if ( ( await t( 'useSpecularWorkflow' ) )?.value === 1 ) {

			mat.metalness = 0;
			// Unauthored, specularColor is UsdPreviewSurface's (0, 0, 0), as Blender reads it too.
			const term = await t( 'specularColor' );
			const specular = term ? term.value : [ 0, 0, 0 ];
			if ( Array.isArray( specular ) ) mat.specularColor.setRGB( specular[ 0 ], specular[ 1 ], specular[ 2 ] );

		} else {

			await this.applyScalar( mat, 'metalness', await t( 'metallic' ), surface, 'metalnessMap', 'b' );

		}

		const opacity = await t( 'opacity' );
		const threshold = ( await t( 'opacityThreshold' ) )?.value ?? 0;
		if ( typeof opacity?.value === 'number' && opacity.value < 1 ) {

			if ( threshold > 0 ) mat.alphaTest = threshold;
			else mat.transmission = 1 - opacity.value;

		} else if ( opacity?.texture ) {

			if ( opacity.texture.path === mat.map?.userData.usdPath && opacity.channel === 'a' ) {

				mat.transparent = true;
				if ( threshold > 0 ) mat.alphaTest = threshold;

			} else {

				this.warnOnce( 'opacitymap', 'USD opacity from a texture other than the colour map\'s alpha is not supported' );

			}

		}

		const normal = await t( 'normal' );
		if ( normal?.texture ) {

			const map = await this.image( normal.texture, false );
			if ( map ) {

				mat.normalMap = this.transformTexture( map, normal.transform, normal.texture.udim );
				surface.uvSet = normal.texture.uvSet;

			}

		}

		return surface;

	}

	// ── MaterialX ────────────────────────────────────────────────
	// UsdShade networks of ND_* nodes (MaterialX 1.38/1.39 in USD). A node becomes what an input can hold: a constant,
	// a texture with the placement and gain the engine carries, or a UV set and its placement. What the engine cannot
	// carry (a blend of a texture with a colour, a hue shift of one, procedural patterns) keeps its main texture or
	// falls back to the default, and says so once.

	async mtlxOutput( prim, id, name, hops ) {

		const node = mtlxNode( id );
		const input = n => this.term( prim, n, hops + 1 );
		const value = async ( n, fallback ) => {

			const v = ( await input( n ) )?.value;
			return v === undefined ? fallback : v;

		};

		switch ( node ) {

			case 'image':
			case 'tiledimage':
				return this.mtlxImage( prim, id, node, hops );
			case 'texcoord':
				if ( ( await value( 'index', 0 ) ) > 0 ) this.warnOnce( 'mtlx:texcoord', 'MaterialX texture coordinates past the first set are read as the first' );
				return { uv: { set: 'st', m: UV_IDENTITY } };
			case 'geompropvalue': {

				const prop = await value( 'geomprop', null );
				return prop ? ( /vector2/.test( id ) ? { uv: { set: prop, m: UV_IDENTITY } } : { primvar: prop } ) : input( 'default' );

			}

			case 'constant':
				return input( 'value' );
			case 'dot':
				return input( 'in' );
			case 'convert':
				return this.mtlxConvert( await input( 'in' ), id );
			case 'extract':
				return this.mtlxChannel( await input( 'in' ), await value( 'index', 0 ) );
			case 'separate2':
			case 'separate3':
			case 'separate4':
				return this.mtlxChannel( await input( 'in' ), { outx: 0, outy: 1, outz: 2, outw: 3, outr: 0, outg: 1, outb: 2, outa: 3 }[ name ] ?? 0 );
			case 'combine2':
			case 'combine3':
			case 'combine4': {

				const parts = await Promise.all( [ 'in1', 'in2', 'in3', 'in4' ].slice( 0, Number( node.slice( - 1 ) ) ).map( input ) );
				return parts.every( p => isNum( p?.value ) ) ? { value: parts.map( p => p.value ) } : parts.find( p => p?.texture ) ?? null;

			}

			case 'mix': {

				const [ fg, bg, mix ] = await Promise.all( [ input( 'fg' ), input( 'bg' ), input( 'mix' ) ] );
				if ( isValue( fg?.value ) && isValue( bg?.value ) && isNum( mix?.value ) ) return { value: zip( bg.value, fg.value, ( b, f ) => b + ( f - b ) * mix.value ) };
				const folded = SCALAR_NODE.test( id ) && await this.mtlxScalarMix( fg ?? { value: 0 }, bg ?? { value: 0 }, mix ?? { value: 0 } );
				if ( folded ) return folded;
				// A colour slot bakes the mix (applyColor); anything else reads its larger part.
				const front = ! isNum( mix?.value ) || mix.value >= 0.5;
				const larger = ( front ? fg : bg ) ?? ( front ? bg : fg );
				return larger && { ...larger, mixOf: { fg, bg, mix } };

			}

			case 'multiply':
			case 'divide':
			case 'add':
			case 'subtract':
			case 'min':
			case 'max':
			case 'power':
			case 'modulo': {

				const [ a, b ] = await Promise.all( [ input( 'in1' ), input( 'in2' ) ] );
				return ( SCALAR_NODE.test( id ) && await this.mtlxScalarArithmetic( node, a, b ) ) || this.mtlxArithmetic( node, a, b );

			}

			case 'invert': {

				const t = await input( 'in' );
				const amount = await value( 'amount', 1 );
				if ( SCALAR_NODE.test( id ) && isScalarTexture( t ) && isNum( amount ) ) return this.shaped( t, - 1, amount );
				return isValue( t?.value ) ? { value: zip( amount, t.value, ( a, v ) => a - v ) } : t;

			}

			case 'clamp': {

				const t = await input( 'in' );
				const [ low, high ] = [ await value( 'low', 0 ), await value( 'high', 1 ) ];
				if ( SCALAR_NODE.test( id ) && isScalarTexture( t ) && isNum( low ) && isNum( high ) ) return this.clamped( t, low, high );
				if ( ! isValue( t?.value ) ) return t;
				return { value: zip( zip( t.value, low, Math.max ), high, Math.min ) };

			}

			case 'hsvadjust':
				return this.mtlxHsv( await input( 'in' ), await value( 'amount', [ 0, 1, 1 ] ) );
			case 'rotate2d':
			case 'rotate3d': {

				const t = await input( 'in' );
				const amount = await value( 'amount', 0 );
				const axis = node === 'rotate3d' ? await value( 'axis', [ 0, 1, 0 ] ) : [ 0, 0, 1 ];
				if ( ! t?.uv || ! amount ) return t;
				if ( Math.abs( axis[ 0 ] ) > 1e-6 || Math.abs( axis[ 1 ] ) > 1e-6 ) {

					this.warnOnce( 'mtlx:rotate', 'MaterialX texture coordinates turned about an axis other than z are left unturned' );
					return t;

				}

				return { uv: { ...t.uv, m: uvRotate( t.uv.m, Math.sign( axis[ 2 ] ) * amount ) } };

			}

			case 'place2d': {

				const t = await input( 'texcoord' );
				if ( ! t?.uv ) return t;
				const [ pivot, scale, rotate, offset ] = [ await value( 'pivot', [ 0, 0 ] ), await value( 'scale', [ 1, 1 ] ), await value( 'rotate', 0 ), await value( 'offset', [ 0, 0 ] ) ];
				const trs = ( await value( 'operationorder', 0 ) ) !== 0;
				let m = uvTranslate( t.uv.m, [ - pivot[ 0 ], - pivot[ 1 ] ] );
				const inverse = scale.map( s => ( s ? 1 / s : 1 ) );
				if ( trs ) m = uvScale( uvRotate( uvTranslate( m, [ - offset[ 0 ], - offset[ 1 ] ] ), rotate ), inverse );
				else m = uvTranslate( uvRotate( uvScale( m, inverse ), rotate ), [ - offset[ 0 ], - offset[ 1 ] ] );
				return { uv: { ...t.uv, m: uvTranslate( m, pivot ) } };

			}

			case 'normalmap': {

				const t = await input( 'in' );
				return t?.texture ? { ...t, normalScale: await value( 'scale', 1 ) } : null;

			}

			case 'heighttonormal': {

				const t = await input( 'in' );
				return t?.texture ? { ...t, bump: await value( 'scale', 1 ) } : null;

			}

			case 'bump': {

				// MaterialX's own graph for it: heighttonormal at scale 1, then a normal map at this one.
				const t = await input( 'height' );
				return t?.texture ? { ...t, bump: 1, normalScale: await value( 'scale', 1 ) } : null;

			}

			case 'roughness_anisotropy': {

				// MaterialX's α from a roughness: r², stretched along u by the anisotropy (Blender writes one per lobe).
				const r = await value( 'roughness', 0 ), anisotropy = await value( 'anisotropy', 0 );
				if ( ! isNum( r ) || ! isNum( anisotropy ) ) return null;
				const alpha = Math.min( 1, Math.max( 1e-6, r * r ) ), aspect = Math.sqrt( 1 - Math.min( 0.98, Math.max( 0, anisotropy ) ) );
				return { value: [ Math.min( 1, alpha / aspect ), alpha * aspect ] };

			}

			case 'artistic_ior':
				// Gulbrandsen's reflectivity is the conductor's colour at normal incidence.
				return { artistic: { reflectivity: await input( 'reflectivity' ), edge: await input( 'edge_color' ) } };
			case 'normal':
			case 'tangent':
			case 'bitangent':
			case 'position':
			case 'viewdirection':
				return null;

		}

		this.warnOnce( `mtlx:${node}`, `MaterialX node "${node}" is not read — its input left at its default` );
		return null;

	}

	async mtlxImage( prim, id, node, hops ) {

		const file = this.imageFile( prim );
		if ( ! file?.path ) {

			if ( file?.asset ) this.warnOnce( `tex:${file.asset}`, `USD texture "${file.asset}" not found` );
			return this.term( prim, 'default', hops + 1 );

		}

		const st = await this.term( prim, 'texcoord', hops + 1 );
		let m = st?.uv?.m ?? UV_IDENTITY;
		if ( node === 'tiledimage' ) {

			const tiling = prim.value( 'inputs:uvtiling' ) ?? [ 1, 1 ];
			const offset = prim.value( 'inputs:uvoffset' ) ?? [ 0, 0 ];
			m = uvTranslate( uvScale( m, tiling ), [ - offset[ 0 ], - offset[ 1 ] ] );

		}

		const mono = /_float$/.test( id );
		const transform = isIdentity( m ) ? null : { matrix: m };
		const texture = { ...this.mtlxImageFile( prim ), uvSet: st?.uv?.set ?? st?.primvar ?? 'st' };
		// A tile ends at its image's edges, unless its image is placed on it.
		if ( texture.udim && ! transform ) texture.wrapS = texture.wrapT = 'clamp';
		return { texture, channel: mono ? 'r' : 'rgb', mono, transform };

	}

	/** An image node's file and how it is read, its coordinates aside; null where it names none this reads. */
	mtlxImageFile( prim ) {

		const file = this.imageFile( prim );
		if ( ! file?.path ) return null;
		const space = prim.propertyMeta( 'inputs:file', 'colorSpace' ) ?? prim.value( 'inputs:file:colorSpace' );
		return {
			path: file.path,
			uvSet: 'st',
			wrapS: file.udim ? 'repeat' : MTLX_ADDRESS[ prim.value( 'inputs:uaddressmode' ) ] ?? 'repeat',
			wrapT: file.udim ? 'repeat' : MTLX_ADDRESS[ prim.value( 'inputs:vaddressmode' ) ] ?? 'repeat',
			udim: file.udim,
			colorSpace: ! space ? 'auto' : /srgb/i.test( space ) ? 'sRGB' : 'raw',
			scale: null,
		};

	}

	/** Lets go of what the read made that an edit does not read again (MaterialXEditor): the scene and every material. */
	forgetRead() {

		this.ir = emptyIR();
		this.cameras = [];
		this._cameraPrims = new Map();
		this.renderSettings = [];
		this.lights = [];
		this.volumes = [];
		this._volumes = new Map();
		this.domes = [];
		this.prototypes = new Map();
		this._surfaces = new Map();
		this._colored = new Map();
		this._ptexMaterials = new Map();
		this._images = new Map();
		this._geometries = new Map();

	}

	/** Lets go of the bakes made (a value set since may change them) and, unless `images` is false, the image pixels read for them. */
	mtlxForget( { images = true } = {} ) {

		this._mtlxBakes.clear();
		if ( images ) this._mtlxPixels = new WeakMap();

	}

	/**
	 * A material's MaterialX settings: the inputs of its node graphs that its surface reaches (MaterialX's interface;
	 * label, folder and range as the document gives them); where there are none, its named constants (AMD's library:
	 * tiling, roughness range, dust…). Each `{ key, path, name, label, group, type, value, min, max, softMin, softMax }`
	 * — `key` the prim and property it sets — numbers, vectors and colours only.
	 */
	async mtlxSettings( path ) {

		const material = await this.stage.primAt( path );
		const mtlx = material && await this.stage.connectionSource( material, 'outputs:mtlx:surface' );
		if ( ! mtlx ) return [];
		const interfaces = new Map(), constants = new Map(), mirrors = new Map(), seen = new Set();
		const follow = async ( prim, attr, depth ) => {

			const key = `${prim.path}.${attr}`;
			if ( depth > 64 || seen.has( key ) ) return;
			seen.add( key );
			const id = prim.value( 'info:id' );
			if ( id && attr.startsWith( 'outputs:' ) ) {

				if ( mtlxNode( id ) === 'constant' && ! prim.connections( 'inputs:value' ).length ) constants.set( prim.path, { prim, name: 'inputs:value', type: mtlxOutputType( id ) } );
				for ( const name of prim.propertyNames() ) {

					if ( ! name.startsWith( 'inputs:' ) || name.indexOf( ':', 7 ) >= 0 ) continue;
					// An image's input bound to a graph's own input holds its value in place (MaterialX.js): a copy of it.
					const input = prim.propertyMeta( name, 'customData' )?.interface;
					const of = input && `${prim.path.slice( 0, prim.path.lastIndexOf( '/' ) )}.${input}`;
					if ( of ) ( mirrors.get( of ) ?? mirrors.set( of, [] ).get( of ) ).push( { path: prim.path, name } );
					await follow( prim, name, depth + 1 );

				}

				return;

			}

			const [ source ] = prim.connections( attr );
			if ( source ) {

				const dot = source.lastIndexOf( '.' );
				const from = await this.stage.primAt( source.slice( 0, dot ) );
				if ( from ) await follow( from, source.slice( dot + 1 ), depth + 1 );

			} else if ( ! id && prim.typeName === 'NodeGraph' && attr.startsWith( 'inputs:' ) && prim.value( attr ) !== undefined ) {

				interfaces.set( key, { prim, name: attr, type: MTLX_USD_TYPES[ prim.property( attr )?.type ] } );

			}

		};

		await follow( mtlx.prim, 'outputs:surface', 0 );
		for ( const key of mirrors.keys() ) {

			const dot = key.lastIndexOf( '.' );
			const prim = interfaces.has( key ) ? null : await this.stage.primAt( key.slice( 0, dot ) );
			const name = key.slice( dot + 1 );
			if ( prim?.value( name ) !== undefined ) interfaces.set( key, { prim, name, type: MTLX_USD_TYPES[ prim.property( name )?.type ] } );

		}

		// In the document's order: a graph's inputs as it declares them, constants as their graph holds them.
		const order = new Map();
		const place = async ( prim ) => {

			const parent = await this.stage.primAt( prim.path.slice( 0, prim.path.lastIndexOf( '/' ) ) || '/' );
			return [ parent?.path ?? '', parent?.childNames().indexOf( prim.name ) ?? 0 ];

		};

		for ( const s of [ ...interfaces.values(), ...constants.values() ] ) order.set( s, [ ...await place( s.prim ), s.prim.propertyNames().indexOf( s.name ) ] );
		const before = ( a, b ) => {

			const [ pa, ia, ja ] = order.get( a ), [ pb, ib, jb ] = order.get( b );
			return pa < pb ? - 1 : pa > pb ? 1 : ia - ib || ja - jb;

		};

		const chosen = ( interfaces.size ? [ ...interfaces.values() ] : [ ...constants.values() ] ).sort( before );
		const number = ( v ) => {

			const n = Number( String( v ?? '' ).split( ',' )[ 0 ] );
			return v === undefined || v === null || ! Number.isFinite( n ) ? null : n;

		};

		return chosen.filter( ( s ) => s.type && SETTING_TYPES.has( s.type ) ).map( ( { prim, name, type } ) => {

			const ui = prim.propertyMeta( name, 'customData' ) ?? {};
			const label = prim.propertyMeta( name, 'displayName' ) ?? settingLabel( name === 'inputs:value' ? prim.name : name.slice( 7 ) );
			return {
				key: `${prim.path}.${name}`, path: prim.path, name, label, group: prim.propertyMeta( name, 'displayGroup' ) ?? null, type,
				value: prim.value( name ), min: number( ui.uimin ), max: number( ui.uimax ), softMin: number( ui.uisoftmin ), softMax: number( ui.uisoftmax ),
				mirrors: mirrors.get( `${prim.path}.${name}` ) ?? [],
			};

		} );

	}

	/**
	 * A MaterialX surface input through its graph (MaterialXGraph). One the readers fold exactly — a constant, or an
	 * image placed and scaled by constants — is left to them (null); a graph of constants comes back as its value;
	 * any other graph as `{ graph }`, which the readers bake (mtlxBake; per mesh, `mesh`, one that reads the surface's
	 * position or frame). Null as well where a node is not one the evaluator runs.
	 */
	async mtlxRead( prim, name ) {

		try {

			return await this.mtlxReadGraph( prim, name );

		} catch ( error ) {

			// A graph that loops, or that nothing here can run: the readers' folding, which stops after 32 hops.
			this.warnOnce( `mtlx:graph:${name}`, `MaterialX input "${name}": its graph could not be run (${error?.message ?? error}) — read as before` );
			return null;

		}

	}

	async mtlxReadGraph( prim, name ) {

		const raw = await this.mtlxGraph( prim, `inputs:${name}` );
		if ( ! raw?.node ) return null;
		// As written, one the readers fold exactly stays theirs.
		const preview = mtlxNode( prim.value( 'info:id' ) ?? 'ND_' ) === 'UsdPreviewSurface';
		const written = mtlxNormalOf( raw, name, preview );
		if ( ! written ) return null;
		const rawKind = mtlxKind( written.inner );
		const folded = mtlxNodes( raw ).every( ( n ) => MTLX_FOLDED.has( n.category ) );
		if ( rawKind === 'uv' || rawKind === 'texture' || ( rawKind === 'constant' && ( written.normal || folded ) ) ) return null;
		// What the graph's constants switch off goes next (AMD's materials carry scratch and dust layers at 0).
		const root = simplifyGraph( raw );
		if ( ! root.node ) return written.normal ? null : { value: root.value.length === 1 ? root.value[ 0 ] : root.value };
		const unwrapped = mtlxNormalOf( root, name, preview );
		if ( ! unwrapped ) return null;
		const { inner, normal } = unwrapped;
		const kind = mtlxKind( inner );
		// The branch the constants leave, untouched (the same objects), as the readers fold it: a normal map with its node.
		const branch = normal && normal.kind !== 'world' ? root : inner;
		if ( ( kind === 'uv' || kind === 'texture' ) && normal?.kind !== 'world' && mtlxNodes( raw ).includes( branch.node ) ) return this.output( branch.node.prim, branch.output, 1 );
		const program = compileGraph( inner );
		if ( program.unsupported.size ) return null;
		// Images in tiles split the mesh, though a graph baked per mesh reads them only then.
		for ( const node of mtlxNodes( root ) ) if ( MTLX_IMAGE.has( node.category ) ) this.imageFile( node.prim );
		if ( kind === 'constant' ) {

			if ( normal ) return null;
			const v = Array.from( program.run() );
			return { value: v.length === 1 ? v[ 0 ] : v };

		}

		// One over the surface's position or frame waits for each mesh (mtlxMeshMaterial).
		const term = { graph: inner, normal, prim, name, mesh: normal?.kind === 'world' || [ ...program.uses ].some( ( u ) => u !== 'uv' ) };
		this._mtlxUnread.add( term );
		return term;

	}

	/** The graph behind a prim's property as MaterialXGraph's nodes: `{ node, output }` or `{ value }`; null if none. */
	async mtlxGraph( prim, prop, nodes = new Map(), hops = 0 ) {

		if ( hops > 64 ) return null;
		const [ source ] = prim.connections( prop );
		if ( ! source ) {

			const value = prop.startsWith( 'inputs:' ) ? prim.value( prop ) : undefined;
			return value === undefined ? null : { value };

		}

		const dot = source.lastIndexOf( '.' );
		const from = await this.stage.primAt( source.slice( 0, dot ) );
		const next = source.slice( dot + 1 );
		if ( ! from ) return null;
		const id = from.value( 'info:id' );
		// An interface input, or a node graph's output wired inside it.
		if ( next.startsWith( 'inputs:' ) || ! id ) return this.mtlxGraph( from, next, nodes, hops + 1 );
		return { node: await this.mtlxGraphNode( from, id, nodes, hops ), output: next.slice( 8 ) };

	}

	async mtlxGraphNode( prim, id, nodes, hops ) {

		let node = nodes.get( prim.path );
		if ( node ) return node;
		const mx = id.startsWith( 'ND_' );
		const category = mx ? mtlxNode( id ) : id;
		node = { category: MTLX_ALIAS[ category ] ?? category, type: mx ? mtlxOutputType( id ) : 'float', name: prim.path, id, prim, inputs: {} };
		nodes.set( prim.path, node );
		for ( const prop of prim.propertyNames() ) {

			if ( ! prop.startsWith( 'inputs:' ) || prop.indexOf( ':', 7 ) >= 0 ) continue;
			const input = await this.mtlxGraph( prim, prop, nodes, hops + 1 );
			if ( input ) node.inputs[ prop.slice( 7 ) ] = input;

		}

		return node;

	}

	/**
	 * Each image node's pixels and how they are read (MaterialXGraph's imageSampler), or null where they cannot be
	 * read here. An image of unsaid colour space is sRGB in a colour (`srgb`: true, or the nodes that are), data
	 * elsewhere, as the readers take a texture straight.
	 */
	async mtlxImages( root, srgb ) {

		const images = new Map();
		await Promise.all( mtlxNodes( root ).filter( ( n ) => MTLX_IMAGE.has( n.category ) ).map( async ( node ) => {

			const spec = this.mtlxImageFile( node.prim );
			const texture = spec && await this.image( spec, false );
			if ( texture && ! this._mtlxPixels.has( texture ) ) this._mtlxPixels.set( texture, this.bakes.imageFailed( texture ) ? null : this.bakes.pixels( texture ) );
			const pixels = texture ? await this._mtlxPixels.get( texture ) : null;
			const dflt = node.inputs.default?.value;
			images.set( node, pixels?.width ? {
				pixels: { data: pixels.data, width: pixels.width, height: pixels.height, float: pixels.float, topDown: pixels.topDown },
				wrapS: spec.wrapS, wrapT: spec.wrapT, fallback: Array.isArray( dflt ) ? dflt : [ isNum( dflt ) ? dflt : 0 ],
				srgb: spec.colorSpace === 'sRGB' || ( spec.colorSpace === 'auto' && ( srgb === true || !! srgb?.has?.( node ) ) && /^color/.test( node.type ) ),
			} : null );

		} ) );
		return images;

	}

	/** `images`' readers for compileGraph. */
	mtlxSamplers( images ) {

		const samplers = new Map( [ ...images ].map( ( [ node, image ] ) => [ node, image && imageSampler( image.pixels, image ) ] ) );
		return ( node ) => samplers.get( node ) ?? null;

	}

	/**
	 * A graph term baked into a map `{ map, uvSet, range }`, once per graph and use: over one period of the placement
	 * its texture coordinates share when the graph repeats with it (the map placed as they were, at its images' size),
	 * else over the unit uv square. `use` is how values are stored: 'color' (sRGB), 'scalar' (grey), 'normal' (a normal
	 * map's texels as the graph gives them) or 'height' (spread over the bytes, the spread returned as `range`). Null
	 * where it cannot be baked here.
	 */
	mtlxBake( term, use ) {

		const key = `${term.graph.node.name}|${term.graph.output}|${use}|${this._tile?.number ?? ''}`;
		if ( ! this._mtlxBakes.has( key ) ) this._mtlxBakes.set( key, this.mtlxBakeGraph( term.graph, use ) );
		return this._mtlxBakes.get( key );

	}

	/** @private */
	async mtlxBakeGraph( root, use ) {

		// A cut-out's coverage reads its images as data: only the colour's are sRGB.
		const images = await this.mtlxImages( root, use === 'coloralpha' ? new Set( mtlxNodes( root.node.inputs.in1 ) ) : use === 'color' );
		if ( [ ...images.values() ].includes( null ) ) return null;
		const program = compileGraph( root, { image: this.mtlxSamplers( images ) } );
		const uv = program.point.uv;
		const at = ( m, x, y ) => {

			uv[ 0 ] = m[ 0 ] * x + m[ 1 ] * y + m[ 2 ];
			uv[ 1 ] = m[ 3 ] * x + m[ 4 ] * y + m[ 5 ];
			return program.run();

		};

		// The placement every coordinate shares, kept where the graph repeats over one period of it.
		const maps = mtlxUVFrontier( root ).map( mtlxAffine );
		let place = maps.length && maps.every( ( m ) => m.every( ( v, i ) => Math.abs( v - maps[ 0 ][ i ] ) < 1e-9 ) ) ? maps[ 0 ] : null;
		let from = place && invertAffine( place );
		for ( let i = 1; i <= 64 && from; i ++ ) {

			const x = ( i * 0.7548776662 ) % 1, y = ( i * 0.5698402910 ) % 1;
			const a = Array.from( at( from, x, y ) ), b = Array.from( at( from, x + 1, y ) ), c = at( from, x, y + 1 );
			if ( a.some( ( v, k ) => Math.abs( v - b[ k ] ) > 1e-5 || Math.abs( v - c[ k ] ) > 1e-5 ) ) from = null;

		}

		if ( ! from ) place = null;
		// The square baked is the tile's.
		const [ u, v ] = tileOf( this._tile?.number ), square = [ ...from ?? UV_IDENTITY ];
		square[ 2 ] += u;
		square[ 5 ] += v;
		// A colour past 1 (an emission) is kept as a map up to 1 times a factor, its peak over a 64² grid.
		let gain = 1;
		if ( use === 'color' || use === 'coloralpha' ) for ( let j = 0; j < 64; j ++ ) for ( let i = 0; i < 64; i ++ ) {

			const c = at( square, ( i + 0.5 ) / 64, ( j + 0.5 ) / 64 );
			for ( let k = 0; k < Math.min( 3, c.length ); k ++ ) if ( c[ k ] > gain && Number.isFinite( c[ k ] ) ) gain = c[ k ];

		}

		const sizes = [ ...images.values() ].map( ( image ) => image.pixels );
		// A tiledimage repeats its image inside the coordinate it is given: as many texels again.
		const inner = Math.max( 1, ...mtlxNodes( root ).filter( ( n ) => n.category === 'tiledimage' ).map( ( n ) => {

			const v = ( name, d ) => [ n.inputs[ name ]?.value ?? d ].flat();
			const [ t, w, r ] = [ v( 'uvtiling', 1 ), v( 'realworldimagesize', 1 ), v( 'realworldtilesize', 1 ) ];
			return Math.max( ...[ 0, 1 ].map( ( k ) => Math.abs( ( t[ k ] ?? t[ 0 ] ) * ( r[ k ] ?? r[ 0 ] ) / ( w[ k ] ?? w[ 0 ] ) ) || 1 ) );

		} ) );
		const widest = Math.max( 0, ...sizes.map( ( p ) => p.width ) ), tallest = Math.max( 0, ...sizes.map( ( p ) => p.height ) );
		const stretch = ! place && maps.length ? Math.max( ...maps.map( ( m ) => Math.max( Math.hypot( m[ 0 ], m[ 3 ] ), Math.hypot( m[ 1 ], m[ 4 ] ) ) ) ) : 1;
		// Images at several tilings over the unit square: past half their texels a side the bake blurs the finest more
		// than the readers' folding loses (it keeps the one deciding most, at its size); theirs, then.
		if ( ! place && sizes.length && Math.max( widest, tallest ) * stretch * inner > 2 * MTLX_BAKE_MAX ) return null;
		const side = ( n ) => Math.max( 1, Math.ceil( Math.min( MTLX_BAKE_MAX, Math.ceil( n ) ) / ( this.mtlxDraft ? 2 : 1 ) ) );
		const width = side( sizes.length ? widest * ( place ? 1 : stretch ) * inner : place ? 512 : 1024 );
		const height = side( sizes.length ? tallest * ( place ? 1 : stretch ) * inner : place ? 512 : 1024 );
		const bake = { width, height, from: square, use, gain };
		const perRow = use === 'height' ? width : width * 4;
		let data = use === 'height' ? new Float32Array( perRow * height ) : new Uint8Array( perRow * height );
		const bands = await this.bakes.bakeGraphInWorkers( this.mtlxMessage( root, images, bake ), height, width * height );
		if ( bands ) for ( const { band, j0 } of bands ) data.set( band, j0 * perRow );
		else {

			// On the page, eight rows at a time between turns of the event loop.
			const slice = timeSlicer();
			for ( let j = 0; j < height; j += 8 ) {

				const wait = slice();
				if ( wait ) await wait;
				bakeGraphRows( program, bake, j, Math.min( height, j + 8 ), data.subarray( j * perRow ), srgbByte );

			}

		}

		let heights = null;
		if ( use === 'height' ) {

			heights = data;
			data = new Uint8Array( width * height * 4 );

		}

		let range = 1;
		if ( heights ) {

			let lo = Infinity, hi = - Infinity;
			for ( const h of heights ) {

				if ( h < lo && Number.isFinite( h ) ) lo = h;
				if ( h > hi && Number.isFinite( h ) ) hi = h;

			}

			range = hi - lo;
			if ( ! ( range > 1e-9 ) || ! Number.isFinite( range ) ) return null;
			for ( let t = 0; t < heights.length; t ++ ) {

				const h = Number.isFinite( heights[ t ] ) ? heights[ t ] : lo;
				data[ 4 * t ] = data[ 4 * t + 1 ] = data[ 4 * t + 2 ] = Math.round( 255 * Math.min( 1, Math.max( 0, ( h - lo ) / range ) ) );
				data[ 4 * t + 3 ] = 255;

			}

		}

		// Rows top first, as a decoded image's: an image graph's bake, at its images' size, is their copy byte for byte.
		const map = new DataTexture( data, width, height, RGBAFormat );
		map.flipY = true;
		map.name = `${root.node.name.slice( root.node.name.lastIndexOf( '/' ) + 1 )} (baked)`;
		map.colorSpace = use === 'color' || use === 'coloralpha' ? SRGBColorSpace : NoColorSpace;
		// A tile's square ends at its edges.
		map.wrapS = map.wrapT = this._tile?.number && ( ! place || isIdentity( place ) ) ? ClampToEdgeWrapping : RepeatWrapping;
		if ( place ) {

			map.matrixAutoUpdate = false;
			map.matrix.set( place[ 0 ], place[ 1 ], place[ 2 ], place[ 3 ], place[ 4 ], place[ 5 ], 0, 0, 1 );

		}

		map.needsUpdate = true;
		return { map, uvSet: 'st', range, gain };

	}

	/** A graph term's mean over the unit uv square, its first channel: a scalar input the engine holds as one number. */
	async mtlxGraphMean( term ) {

		const images = await this.mtlxImages( term.graph, false );
		if ( [ ...images.values() ].includes( null ) ) return null;
		const program = compileGraph( term.graph, { image: this.mtlxSamplers( images ) } );
		const [ u, v ] = tileOf( this._tile?.number );
		let sum = 0;
		for ( let j = 0; j < 32; j ++ ) for ( let i = 0; i < 32; i ++ ) {

			program.point.uv[ 0 ] = u + ( i + 0.5 ) / 32; program.point.uv[ 1 ] = v + ( j + 0.5 ) / 32;
			sum += program.run()[ 0 ];

		}

		return sum / 1024;

	}

	/** Says which of a shader's graph inputs nothing took. */
	mtlxSayUnread( prim ) {

		for ( const term of this._mtlxUnread ) {

			if ( term.prim !== prim ) continue;
			this._mtlxUnread.delete( term );
			const nodes = [ ...new Set( mtlxNodes( term.graph ).map( ( n ) => n.category ) ) ].join( ', ' );
			this.warnOnce( `mtlx:unread:${term.name}`, `MaterialX input "${term.name}" is a graph (${nodes}) the engine holds no map for — left at its default` );

		}

	}

	/** A graph over the surface's position, baked once each mesh is known (mtlxMeshMaterial). */
	mtlxMeshLater( surface, job ) {

		let jobs = this._mtlxMeshJobs.get( surface.material );
		if ( ! jobs ) this._mtlxMeshJobs.set( surface.material, jobs = [] );
		// Baked later by this view of the reader, whose tile the graph's images are.
		jobs.push( { ...job, reader: this } );

	}

	/**
	 * Once a surface is read: each colour baked per mesh keeps the weight put on it for the copies (`scale`), and the
	 * surface's own material takes the colour's default under that weight — what a mesh gets that no copy is baked for.
	 */
	mtlxMeshSettle( surface ) {

		const mat = surface?.material;
		for ( const job of ( mat && this._mtlxMeshJobs.get( mat ) ) ?? [] ) {

			if ( ! job.fallback || job.scale ) continue;
			job.scale = mat[ job.slot ].clone();
			mat[ job.slot ].copy( job.fallback ).multiply( job.scale );

		}

		return surface;

	}

	/**
	 * The material a mesh takes whose surface has graphs over its position or frame (`mtlxMeshJobs`): a copy with each
	 * baked into this mesh's uvs, once per geometry; the surface's own material past MTLX_MESH_BAKES geometries.
	 */
	async mtlxMeshMaterial( wrapper, params, key ) {

		// A kept material's geometry, for the bakes over its surface a later setting may switch on (MaterialXEditor).
		if ( this.keepMaterialX && this.materialPaths.has( wrapper.material ) && ! this.meshCopies.has( wrapper.material ) ) this.meshCopies.set( wrapper.material, { key, params: meshParamsCopy( params ) } );
		const jobs = this._mtlxMeshJobs.get( wrapper.material );
		if ( ! jobs ) return wrapper;
		let baked = this._mtlxMeshBaked.get( wrapper.material );
		if ( ! baked ) this._mtlxMeshBaked.set( wrapper.material, baked = new Map() );
		if ( ! baked.has( key ) ) {

			if ( baked.size >= MTLX_MESH_BAKES ) {

				this.warnOnce( 'mtlx:meshbakes', `MaterialX graphs over a surface's position are baked for ${MTLX_MESH_BAKES} meshes a material at most — later ones keep its defaults` );
				return wrapper;

			}

			baked.set( key, ( async () => {

				const mat = cloneMaterial( wrapper.material );
				const surface = this.mtlxSurfaceOf( mat );
				for ( const job of jobs ) {

					const map = await job.reader.mtlxBakeMesh( job.term, job.use, params );
					if ( map ) this.mtlxPlace( mat, job, map, surface );

				}

				if ( this.keepMaterialX && this.materialPaths.has( wrapper.material ) ) {

					this.materialPaths.set( mat, this.materialPaths.get( wrapper.material ) );
					if ( this.materialUdims.has( wrapper.material ) ) this.materialUdims.set( mat, this.materialUdims.get( wrapper.material ) );
					this.meshCopies.set( mat, { key, params: meshParamsCopy( params ) } );

				}

				return { type: 'usd', material: mat };

			} )() );

		}

		return baked.get( key );

	}

	/** A baked map onto its slot, as each reader places a texture it bakes. */
	mtlxPlace( mat, { slot, mapSlot, use, term, scale }, baked, surface ) {

		mat[ mapSlot ] = baked.map;
		if ( use === 'color' ) ( scale ? mat[ slot ].copy( scale ) : mat[ slot ] ).multiplyScalar( baked.gain );
		else if ( use === 'scalar' ) mat[ slot ] = 1;
		else if ( use === 'normal' || use === 'world' ) mat.normalScale.set( term.normal.scale, term.normal.scale );
		else mat.bumpScale = term.normal.scale * baked.range * Math.sqrt( baked.map.image.width * baked.map.image.height ) / 16;
		surface.uvSet = baked.uvSet;

	}

	/** A bake as MaterialXBakeWorker takes it: the graph packed, each image by its node's place in it. */
	mtlxMessage( root, images, bake ) {

		const packed = packGraph( root );
		return { graph: { nodes: packed.nodes, root: packed.root }, images: [ ...images ].map( ( [ node, image ] ) => ( { node: packed.index.get( node ), ...image } ) ), bake };

	}

	/**
	 * A graph over the surface's position and frame baked into one mesh's uvs (its first set): each triangle drawn in
	 * uv, each texel it covers the graph at the surface point there — position and normal in the mesh's own space,
	 * tangent and bitangent along its u and v — and the texels past a chart's edge filled from inside it. Null for a
	 * mesh without uvs, or an image that cannot be read here.
	 */
	async mtlxBakeMesh( term, use, params ) {

		const P = params.P?.value, I = params.indices?.value, N = params.N?.value;
		// The graph reads the mesh's own uvs, not its tile's unit square.
		const corner = tileOf( this._tile?.number ), own = params.uv?.value;
		const UV = own && ( corner[ 0 ] || corner[ 1 ] ) ? own.map( ( x, i ) => x + corner[ i % 2 ] ) : own;
		if ( ! P || ! I || ! UV ) {

			this.warnOnce( 'mtlx:meshuv', 'MaterialX graphs over a surface\'s position bake into its uvs: a mesh without uvs keeps the defaults' );
			return null;

		}

		const root = term.graph;
		const images = await this.mtlxImages( root, use === 'color' );
		if ( [ ...images.values() ].includes( null ) ) return null;
		const program = compileGraph( root, { image: this.mtlxSamplers( images ) } );
		if ( program.uses.has( 'space' ) ) this.warnOnce( 'mtlx:space', 'MaterialX transforms between spaces are read as the mesh\'s own space' );
		const size = ( use === 'height' ? MTLX_MESH_SIZE / 2 : MTLX_MESH_SIZE ) / ( this.mtlxDraft ? 2 : 1 );
		// uvs past the unit square or laid over each other leave texels a surface point each cannot hold, and cost a run
		// of the graph per texel per layer: past four layers, none.
		let layers = 0;
		for ( let t = 0; t < I.length; t += 3 ) {

			const a = 2 * I[ t ], b = 2 * I[ t + 1 ], c = 2 * I[ t + 2 ];
			layers += Math.abs( ( UV[ b ] - UV[ a ] ) * ( UV[ c + 1 ] - UV[ a + 1 ] ) - ( UV[ c ] - UV[ a ] ) * ( UV[ b + 1 ] - UV[ a + 1 ] ) ) / 2;

		}

		if ( ! ( layers <= 4 ) ) {

			this.warnOnce( 'mtlx:meshlayers', 'MaterialX graphs over a surface\'s position bake into its uvs: a mesh whose uvs run past the unit square or lie over each other keeps the defaults' );
			return null;

		}

		const per = use === 'height' ? 1 : 3;
		const values = new Float32Array( size * size * per );
		const covered = new Uint8Array( size * size );
		const bake = { size, use };
		const mesh = { P, I, UV, N: N ?? null };
		const bands = await this.bakes.bakeGraphInWorkers( { ...this.mtlxMessage( root, images, bake ), mesh }, size, size * size );
		if ( bands ) {

			for ( const band of bands ) {

				values.set( band.values, band.j0 * size * per );
				covered.set( band.covered, band.j0 * size );

			}

		} else {

			const slice = timeSlicer();
			for ( let j = 0; j < size; j += 16 ) {

				const wait = slice();
				if ( wait ) await wait;
				const j1 = Math.min( size, j + 16 );
				bakeMeshRows( program, mesh, bake, j, j1, values.subarray( j * size * per, j1 * size * per ), covered.subarray( j * size, j1 * size ) );

			}

		}

		if ( ! covered.includes( 1 ) ) return null;
		dilate( values, covered, size, use === 'height' ? 1 : 3, MTLX_MESH_PAD );
		let range = 1, lo = 0, gain = 1;
		if ( use === 'height' ) {

			let hi = - Infinity;
			lo = Infinity;
			for ( let t = 0; t < values.length; t ++ ) if ( covered[ t ] && Number.isFinite( values[ t ] ) ) {

				lo = Math.min( lo, values[ t ] );
				hi = Math.max( hi, values[ t ] );

			}

			range = hi - lo;
			if ( ! ( range > 1e-9 ) || ! Number.isFinite( range ) ) return null;

		} else if ( use === 'color' ) {

			// A colour past 1 (an emission): the map up to 1 times a factor.
			for ( let t = 0; t < values.length; t ++ ) if ( values[ t ] > gain && Number.isFinite( values[ t ] ) ) gain = values[ t ];

		}

		const data = new Uint8Array( size * size * 4 );
		const byte = ( v ) => Math.round( 255 * Math.min( 1, Math.max( 0, v ) ) );
		for ( let t = 0; t < size * size; t ++ ) {

			if ( use === 'height' ) data[ 4 * t ] = data[ 4 * t + 1 ] = data[ 4 * t + 2 ] = byte( Number.isFinite( values[ t ] ) ? ( values[ t ] - lo ) / range : 0 );
			else for ( let k = 0; k < 3; k ++ ) data[ 4 * t + k ] = use === 'color' ? srgbByte( values[ 3 * t + k ] / gain ) : byte( values[ 3 * t + k ] );
			// A scalar in alpha too: sheen roughness and specular intensity are read from there.
			data[ 4 * t + 3 ] = use === 'scalar' ? data[ 4 * t ] : 255;

		}

		const map = new DataTexture( data, size, size, RGBAFormat );
		map.name = `${root.node.name.slice( root.node.name.lastIndexOf( '/' ) + 1 )} (baked on a mesh)`;
		map.flipY = true;
		map.colorSpace = use === 'color' ? SRGBColorSpace : NoColorSpace;
		map.wrapS = map.wrapT = this._tile?.number ? ClampToEdgeWrapping : RepeatWrapping;
		map.needsUpdate = true;
		return { map, uvSet: 'st', range, gain };

	}

	mtlxConvert( term, id ) {

		if ( ! isValue( term?.value ) ) return term;
		const to = id.slice( id.lastIndexOf( '_' ) + 1 );
		const size = { float: 1, color3: 3, vector3: 3, color4: 4, vector4: 4, vector2: 2 }[ to ] ?? 3;
		const v = term.value;
		if ( size === 1 ) return { value: isNum( v ) ? v : v[ 0 ] };
		if ( isNum( v ) ) return { value: Array( size ).fill( v ) };
		return { value: Array.from( { length: size }, ( _, i ) => v[ i ] ?? ( i === 3 ? 1 : 0 ) ) };

	}

	mtlxChannel( term, index ) {

		if ( isValue( term?.value ) ) return { value: isNum( term.value ) ? term.value : term.value[ index ] ?? 0 };
		if ( term?.texture ) return { ...term, channel: 'rgba'[ index ] ?? 'r', mono: false };
		return term;

	}

	/** A one-channel texture term after `k · x + c`; a constant where k is 0. */
	shaped( t, k, c ) {

		if ( k === 0 ) return { value: c };
		// A gain alone stays the texture's scale, which every reader of a texture term honours.
		if ( c === 0 && ! t.shape && k > 0 ) return { ...t, mixOf: undefined, texture: { ...t.texture, scale: each( t.texture.scale ?? [ 1, 1, 1, 1 ], ( x ) => x * k ) } };
		const s = t.shape ?? SHAPE_IDENTITY;
		const a = k * s.low + c, b = k * s.high + c;
		return this.withShape( t, { gain: k * s.gain, offset: k * s.offset + c, low: Math.min( a, b ), high: Math.max( a, b ) } );

	}

	/** A one-channel texture term clamped as MaterialX's clamp does, min( max( x, low ), high ): a constant where it can only be one. */
	clamped( t, low, high ) {

		const s = t.shape ?? SHAPE_IDENTITY;
		const lo = Math.max( s.low, low ), hi = Math.min( s.high, high );
		if ( lo > hi ) return { value: low > s.high ? Math.min( low, high ) : high };
		return this.withShape( t, { ...s, low: lo, high: hi } );

	}

	/** `t` with `shape`, none where it changes no value the texture can give (0 to its scale). */
	withShape( t, shape ) {

		const noop = shape.gain === 1 && shape.offset === 0 && shape.low <= 0 && shape.high >= scaleOf( t );
		return { ...t, mixOf: undefined, shape: noop ? undefined : shape };

	}

	/** A term's texture as a map: a shaped one-channel term's shaped copy (grey, as MaterialX converts a float). */
	async termMap( term, srgb ) {

		const map = await this.image( term.texture, srgb && ! term.shape && term.texture.colorSpace !== 'raw' );
		if ( ! map || ! term.shape ) return map;
		const copy = await this.bakes?.bakeChannel( map, term.mono ? 'r' : term.channel, { ...term.shape, gain: term.shape.gain * scaleOf( term ) } );
		if ( ! copy ) this.warnOnce( 'mtlx:shape', 'MaterialX float graphs over a texture whose pixels cannot be read here are read as the texture alone' );
		return copy ?? map;

	}

	/** The tint a texture term's map takes: its scale, or none for a shaped one (its copy holds it). */
	termTint( term ) {

		return term.shape ? null : term.texture.scale ?? null;

	}

	/** A term's mean value: a constant's, or a one-channel texture's over its texels; null where it cannot be read. */
	async termMean( t ) {

		if ( isNum( t?.value ) ) return t.value;
		if ( ! isScalarTexture( t ) || ! this.bakes ) return null;
		const map = await this.image( t.texture, false );
		const s = t.shape ?? SHAPE_IDENTITY;
		const mean = map && await this.bakes.channelMean( map, t.mono ? 'r' : t.channel, { ...s, gain: s.gain * scaleOf( t ) } );
		return isNum( mean ) ? mean : null;

	}

	/**
	 * A MaterialX float node of a texture and a constant as the texture's shape, exactly; of two textures, the one that
	 * decides more (the brighter for max, the darker for min, else the larger mean) with the other as its mean. Null
	 * where it is neither.
	 */
	async mtlxScalarArithmetic( node, a, b ) {

		const ta = isScalarTexture( a ), tb = isScalarTexture( b );
		if ( ta && tb ) {

			if ( ! [ 'add', 'subtract', 'multiply', 'divide', 'max', 'min' ].includes( node ) ) return null;
			const [ ma, mb ] = await Promise.all( [ this.termMean( a ), this.termMean( b ) ] );
			if ( ma === null || mb === null ) return null;
			const keepA = node === 'min' ? ma <= mb : ma >= mb;
			// A constant over a texture is no texture's shape.
			if ( node === 'divide' && ! keepA ) return null;
			const [ x, y ] = keepA ? [ a, { value: mb } ] : [ { value: ma }, b ];
			this.warnOnce( `mtlx:${node}:2`, `MaterialX ${node} of two textures is read as one of them and the other's mean` );
			return await this.mtlxScalarArithmetic( node, x, y ) ?? this.mtlxArithmetic( node, x, y );

		}

		if ( ! ( ta && isNum( b?.value ) ) && ! ( tb && isNum( a?.value ) ) ) return null;
		const t = ta ? a : b, c = ta ? b.value : a.value;
		switch ( node ) {

			case 'add': return this.shaped( t, 1, c );
			case 'subtract': return ta ? this.shaped( t, 1, - c ) : this.shaped( t, - 1, c );
			case 'multiply': return this.shaped( t, c, 0 );
			case 'divide': return ta && c ? this.shaped( t, 1 / c, 0 ) : null;
			case 'max': return this.clamped( t, c, Infinity );
			case 'min': return this.clamped( t, - Infinity, c );
			default: return null;

		}

	}

	/**
	 * A MaterialX float mix: by a constant, the texture weighed more as its shape with the other side as its mean (exact
	 * where that side is a constant); by a texture, that texture's shape between the two sides' means (exact where they
	 * are constants). Null where it is neither.
	 */
	async mtlxScalarMix( fg, bg, mix ) {

		// A colour slot (through a convert) still bakes the mix itself, exactly (applyColor).
		const mixOf = ( term ) => ( term.texture ? { ...term, mixOf: { fg, bg, mix } } : term );
		if ( isScalarTexture( mix ) ) {

			const [ mf, mb ] = await Promise.all( [ this.termMean( fg ), this.termMean( bg ) ] );
			if ( mf === null || mb === null ) return null;
			if ( ! isNum( fg.value ) || ! isNum( bg.value ) ) this.warnOnce( 'mtlx:mix:mask', 'MaterialX mixes of a texture by a texture are read as the mask between the sides\' means' );
			return mixOf( this.shaped( mix, mf - mb, mb ) );

		}

		const w = mix.value, tf = isScalarTexture( fg ), tb = isScalarTexture( bg );
		if ( ! isNum( w ) || ! ( tf || tb ) ) return null;
		const [ mf, mb ] = await Promise.all( [ this.termMean( fg ), this.termMean( bg ) ] );
		if ( mf === null || mb === null ) return null;
		if ( tf && tb ) this.warnOnce( 'mtlx:mix:2', 'MaterialX mixes of two textures are read as the larger part and the other\'s mean' );
		return mixOf( tf && ( ! tb || w >= 0.5 ) ? this.shaped( fg, w, mb * ( 1 - w ) ) : this.shaped( bg, 1 - w, mf * w ) );

	}

	mtlxArithmetic( node, a, b ) {

		const ops = {
			multiply: ( x, y ) => x * y, divide: ( x, y ) => ( y ? x / y : 0 ), add: ( x, y ) => x + y, subtract: ( x, y ) => x - y,
			min: Math.min, max: Math.max, power: ( x, y ) => Math.max( x, 0 ) ** y, modulo: ( x, y ) => ( y ? x - y * Math.floor( x / y ) : 0 ),
		};

		if ( isValue( a?.value ) && isValue( b?.value ) ) return { value: zip( a.value, b.value, ops[ node ] ) };

		// A UV set scaled or moved by constants: Blender's Mapping node is a chain of these.
		const uv = a?.uv ?? b?.uv;
		const other = a?.uv ? b?.value : a?.value;
		if ( uv && isValue( other ) && ( node === 'multiply' || node === 'add' || ( a?.uv && ( node === 'divide' || node === 'subtract' ) ) ) ) {

			const v = isNum( other ) ? [ other, other ] : other;
			if ( node === 'multiply' ) return { uv: { ...uv, m: uvScale( uv.m, v ) } };
			if ( node === 'divide' ) return { uv: { ...uv, m: uvScale( uv.m, v.map( x => ( x ? 1 / x : 1 ) ) ) } };
			return { uv: { ...uv, m: uvTranslate( uv.m, node === 'add' ? v : v.map( x => - x ) ) } };

		}

		// A texture times a constant is a texture with a gain, which the engine carries.
		const texture = a?.texture ? a : b?.texture ? b : null;
		const gain = a?.texture ? b?.value : a?.value;
		if ( texture && isValue( gain ) && ( node === 'multiply' || ( a?.texture && node === 'divide' ) ) ) {

			const by = node === 'divide' ? each( gain, x => ( x ? 1 / x : 1 ) ) : gain;
			const scale = zip( texture.texture.scale ?? [ 1, 1, 1 ], by, ( s, x ) => s * x );
			return { ...texture, texture: { ...texture.texture, scale: isNum( scale ) ? [ scale, scale, scale ] : scale } };

		}

		if ( texture ) this.warnOnce( `mtlx:${node}`, `MaterialX ${node} of a texture is read as the texture alone` );
		return texture ?? a ?? b;

	}

	mtlxHsv( term, amount ) {

		if ( ! Array.isArray( term?.value ) ) {

			if ( term?.texture && ( amount[ 0 ] || amount[ 1 ] !== 1 || amount[ 2 ] !== 1 ) ) this.warnOnce( 'mtlx:hsv', 'MaterialX hue, saturation and value changes to a texture are not applied' );
			return term;

		}

		// MaterialX's hsvadjust: to HSV (hexcone), hue turned by amount.x (wrapping), saturation and value scaled, back;
		// saturation kept within [0, 1] (MaterialX lets it pass 1, which gives negative channels). No change, no trip.
		if ( amount[ 0 ] === 0 && amount[ 1 ] === 1 && amount[ 2 ] === 1 ) return term;
		const [ r, g, b ] = term.value;
		const max = Math.max( r, g, b ), d = max - Math.min( r, g, b );
		const turn = d > 0 ? ( max === r ? ( g - b ) / d : max === g ? ( b - r ) / d + 2 : ( r - g ) / d + 4 ) / 6 : 0;
		const h = ( ( ( turn + amount[ 0 ] ) % 1 ) + 1 ) % 1 * 6;
		const s = Math.min( 1, Math.max( 0, ( max > 0 ? d / max : 0 ) * amount[ 1 ] ) ), v = max * amount[ 2 ];
		const channel = ( n ) => {

			const k = ( n + h ) % 6;
			return v - v * s * Math.max( 0, Math.min( k, 4 - k, 1 ) );

		};

		return { value: [ channel( 5 ), channel( 3 ), channel( 1 ) ] };

	}

	/** A normal or height map from a MaterialX normal input. */
	async mtlxNormal( mat, term, surface ) {

		// A normal the graph computes itself (not a normal map's or a height's) is the readers'.
		if ( term?.graph && ! term.normal ) term = await this.term( term.prim, term.name, 0, true );
		if ( term?.graph ) {

			this._mtlxUnread.delete( term );
			const kind = term.normal.kind;
			if ( term.mesh ) return this.mtlxMeshLater( surface, { term, use: kind, mapSlot: kind === 'height' ? 'bumpMap' : 'normalMap' } );
			const baked = await this.mtlxBake( term, kind );
			if ( baked ) {

				if ( term.normal.kind === 'normal' ) {

					mat.normalMap = baked.map;
					mat.normalScale.set( term.normal.scale, term.normal.scale );

				} else {

					// As a height map read below: slopes per UV unit over 16, the bake's spread put back.
					mat.bumpMap = baked.map;
					mat.bumpScale = term.normal.scale * baked.range * Math.sqrt( baked.map.image.width * baked.map.image.height ) / 16;

				}

				surface.uvSet = baked.uvSet;
				return;

			}

			term = await this.term( term.prim, term.name, 0, true );

		}

		if ( ! term?.texture ) return;
		const map = this.transformTexture( await this.image( term.texture, false ), term.transform, term.texture.udim );
		if ( ! map ) return;
		if ( term.bump !== undefined ) {

			// MaterialX's heighttonormal slopes a height per whole UV unit, over 16, and a normal map after it scales them
			// (Blender writes its Bump node so: Strength, then Distance, negative when inverted); bumpScale slopes per
			// texel. A map that is not square comes out √aspect off along each axis.
			const { width = 0, height = 0 } = map.image ?? {};
			if ( ! ( width * height > 0 ) ) this.warnOnce( 'mtlx:bumpsize', 'MaterialX height maps of unknown size are read one texel per UV unit' );
			mat.bumpMap = map;
			mat.bumpScale = term.bump * ( term.normalScale ?? 1 ) * ( width * height > 0 ? Math.sqrt( width * height ) / 16 : 1 );

		} else {

			mat.normalMap = map;
			mat.normalScale.set( term.normalScale ?? 1, term.normalScale ?? 1 );

		}

		surface.uvSet = term.texture.uvSet;

	}

	/** The clear coat's own normal map, read only under a coat. The engine has no coat bump map. */
	async mtlxCoatNormal( mat, term, surface ) {

		if ( ! term?.texture || mat.clearcoat <= 0 ) return;
		if ( term.bump !== undefined ) {

			this.warnOnce( 'mtlx:coatbump', 'MaterialX coat normals from a height map are not read' );
			return;

		}

		const map = this.transformTexture( await this.image( term.texture, false ), term.transform, term.texture.udim );
		if ( ! map ) return;
		mat.clearcoatNormalMap = map;
		mat.clearcoatNormalScale.set( term.normalScale ?? 1, term.normalScale ?? 1 );
		surface.uvSet = term.texture.uvSet;

	}

	/**
	 * Coverage: a constant below 1, the colour map's own alpha, or a graph over texture coordinates baked with the base
	 * colour (`color`: its input and the weight the colour was scaled by) into one map (mtlxCutout).
	 */
	async mtlxOpacity( mat, term, surface = null, color = null ) {

		if ( term?.graph && ! term.mesh && surface && color && await this.mtlxCutout( mat, term, surface, color ) ) {

			this._mtlxUnread.delete( term );
			return;

		}

		if ( term?.graph ) return;
		if ( isValue( term?.value ) && mean( term.value ) < 1 ) {

			mat.opacity = mean( term.value );
			mat.transparent = true;

		} else if ( term?.texture ) {

			if ( term.texture.path === mat.map?.userData.usdPath && term.channel === 'a' ) mat.transparent = true;
			else this.warnOnce( 'opacitymap', 'USD opacity from a texture other than the colour map\'s alpha is not supported' );

		}

	}

	/**
	 * A coverage graph baked with the base colour into one map: the colour's graph in RGB (white under a constant
	 * colour, which the material keeps), coverage in A — a cut-out (alphaTest ½) where nearly every texel is 0 or 1,
	 * else blended. False where the colour's graph cannot be baked with it here.
	 */
	async mtlxCutout( mat, opacity, surface, { input, weight = 1 } ) {

		const raw = await this.mtlxGraph( opacity.prim, `inputs:${input}` );
		const colour = raw?.node ? simplifyGraph( raw ) : null;
		// Named for both graphs: materials sharing a coverage graph may differ in colour.
		const name = `${opacity.graph.node.name}|${opacity.graph.output}|${colour?.node ? `${colour.node.name}|${colour.output}` : 'white'}`;
		const rgb = colour?.node ?? { category: 'constant', type: 'color3', name: `${name}|rgb`, inputs: { value: { value: [ 1, 1, 1 ] } } };
		const graph = opacity.graph.node.type === 'float' ? opacity.graph
			: { node: { category: 'dotproduct', type: 'float', name: `${name}|mean`, inputs: { in1: opacity.graph, in2: { value: [ 1 / 3, 1 / 3, 1 / 3 ] } } }, output: 'out' };
		const root = { node: { category: 'combine4', type: 'color4', name, inputs: { in1: { node: rgb, output: colour?.output ?? 'out' }, in2: graph } }, output: 'out' };
		const program = compileGraph( root );
		if ( program.unsupported.size || [ ...program.uses ].some( ( u ) => u !== 'uv' ) ) return false;
		const baked = await this.mtlxBake( { graph: root }, 'coloralpha' );
		if ( ! baked ) return false;
		const { data } = baked.map.image;
		let crisp = 0;
		for ( let i = 3; i < data.length; i += 4 ) if ( data[ i ] < 8 || data[ i ] > 247 ) crisp ++;
		mat.map = baked.map;
		if ( colour?.node ) mat.color.setRGB( weight * baked.gain, weight * baked.gain, weight * baked.gain );
		else if ( colour ) {

			const c = [ colour.value ].flat();
			mat.color.setRGB( c[ 0 ] * weight, ( c[ 1 ] ?? c[ 0 ] ) * weight, ( c[ 2 ] ?? c[ 0 ] ) * weight );

		}

		if ( crisp >= 0.97 * data.length / 4 ) mat.alphaTest = 0.5;
		else mat.transparent = true;
		surface.uvSet = baked.uvSet;
		return true;

	}

	/** A weight × colour pair onto a colour slot: the weight scales the colour, or the texture's gain. */
	async mtlxWeighted( mat, slot, colorTerm, weight, surface, mapSlot ) {

		await this.applyColor( mat, slot, colorTerm, surface, mapSlot );
		if ( isNum( weight ) ) mat[ slot ].multiplyScalar( weight );

	}

	mtlxSurfaceOf( mat ) {

		return { material: mat, perMesh: null, uvSet: 'st' };

	}

	/**
	 * A metal's edge, from `specular_color` × its weight: OpenPBR's tint at 82° as it stands, Standard Surface's
	 * (`artistic`) the edge colour of an artistic index, its tint found from that index's Fresnel. Where the metalness or
	 * the colour varies, one specularColor serves metal and dielectric: OpenPBR's as it stands (the weight is the
	 * dielectric's own there), while an artistic edge is no tint, so the metal keeps Schlick's curve.
	 */
	mtlxMetalEdge( mat, metalness, color, weight, artistic = false ) {

		if ( isNum( metalness?.value ) ? metalness.value <= 0 : ! metalness ) return;
		const plain = ! color || isValue( color.value );
		if ( plain && metalness.value >= 1 ) {

			const edge = mat.specularColor.toArray().map( v => Math.min( 1, v * weight ) );
			// A mapped base has no one colour: its edge is a bright metal's.
			const base = mat.map ? [ 0.8, 0.8, 0.8 ] : mat.color.toArray();
			mat.specularColor.setRGB( 1, 1, 1 );
			setMetalEdgeTint( mat, artistic ? edge.map( ( v, i ) => artisticEdgeTint( base[ i ], v ) ) : edge );

		} else if ( ! artistic && ( ! plain || mat.specularColor.toArray().some( v => v !== 1 ) ) ) mat.metalEdgeTint = true;

	}

	/** A diffuse roughness input as a constant; one a texture drives is not read. */
	mtlxDiffuseRoughness( term ) {

		if ( term?.texture ) this.warnOnce( 'mtlx:diffuseroughness', 'MaterialX diffuse roughness from a texture is not read' );
		return isNum( term?.value ) ? term.value : 0;

	}

	/**
	 * MaterialX's mix of two surfaces, as pbrt's mix material: factors lerped by the amount; one a texture drives bakes the
	 * colours and finish by it (the scene builder's bakeMaterialMix), the rest weighed by its mean.
	 */
	async mixSurface( shader ) {

		const side = async ( name ) => {

			const source = await this.stage.connectionSource( shader, `inputs:${name}` );
			const read = MTLX_SURFACES[ mtlxNode( source?.prim.value( 'info:id' ) ?? 'ND_' ) ];
			if ( ! read ) return null;
			const side = await this[ read ]( source.prim );
			this.mtlxSayUnread( source.prim );
			// A side's graphs over the surface's position wait for its own material, which the mix replaces.
			if ( side?.material && this._mtlxMeshJobs.has( side.material ) ) this.warnOnce( 'mtlx:mixmesh', 'MaterialX graphs over a surface\'s position inside a mix of surfaces are not baked — left at their defaults' );
			return side;

		};

		const [ fg, bg ] = await Promise.all( [ side( 'fg' ), side( 'bg' ) ] );
		if ( ! fg || ! bg ) return fg ?? bg;
		const amount = await this.term( shader, 'mix' );
		let t = isNum( amount?.value ) ? Math.min( 1, Math.max( 0, amount.value ) ) : 0.5;
		let baked = null;
		if ( amount?.texture ) {

			const mask = await this.termMap( amount, false );
			baked = mask && await this.bakes?.bakeMaterialMix( bg.material, fg.material, this.transformTexture( mask, amount.transform, amount.texture.udim ), 'MaterialX mix of surfaces' );
			if ( baked ) t = baked.mean;
			else this.warnOnce( 'mtlx:mixsurface', 'MaterialX mixes of surfaces driven by a texture are read as an even split' );

		}

		const larger = t < 0.5 ? bg : fg;
		return { ...larger, material: mixMaterials( new MeshPhysicalMaterial( { side: DoubleSide } ), bg.material, fg.material, t, baked ) };

	}

	/** OpenPBR Surface 1.1, which Blender writes for its Principled BSDF. */
	async openPbrSurface( shader ) {

		const t = name => this.term( shader, name );
		const num = async ( name, fallback ) => {

			const term = await t( name );
			if ( term?.graph ) {

				// A number over the surface's position has no map to hold it: said with the shader's other unread inputs.
				if ( term.mesh ) return fallback;
				this._mtlxUnread.delete( term );
				return ( await this.mtlxGraphMean( term ) ) ?? fallback;

			}

			return isNum( term?.value ) ? term.value : fallback;

		};

		const mat = new MeshPhysicalMaterial( { side: DoubleSide } );
		const surface = this.mtlxSurfaceOf( mat );
		mat.color.setRGB( 0.8, 0.8, 0.8 );
		await this.mtlxWeighted( mat, 'color', await t( 'base_color' ), await num( 'base_weight', 1 ), surface, 'map' );
		mat.metalness = 0;
		const metalness = await t( 'base_metalness' );
		await this.applyScalar( mat, 'metalness', metalness, surface, 'metalnessMap', 'b' );
		mat.roughness = 0.3;
		await this.applyScalar( mat, 'roughness', await t( 'specular_roughness' ), surface, 'roughnessMap', 'g' );
		const specularWeight = await num( 'specular_weight', 1 ), specularColor = await t( 'specular_color' );
		mat.specularIntensity = Math.min( 1, specularWeight );
		await this.applyColor( mat, 'specularColor', specularColor, surface, 'specularColorMap' );
		this.mtlxMetalEdge( mat, metalness, specularColor, specularWeight );
		mat.ior = await num( 'specular_ior', 1.5 );
		mat.anisotropy = await num( 'specular_roughness_anisotropy', 0 );
		mat.diffuseRoughness = this.mtlxDiffuseRoughness( await t( 'base_diffuse_roughness' ) );

		const transmission = await num( 'transmission_weight', 0 );
		if ( transmission > 0 ) {

			mat.transmission = transmission;
			await this.mtlxTransmissionColor( mat, transmission, await t( 'transmission_color' ), await num( 'transmission_depth', 0 ) );

			const abbe = await num( 'transmission_dispersion_abbe_number', 20 );
			const scale = await num( 'transmission_dispersion_scale', 0 );
			if ( scale > 0 && abbe > 0 ) mat.dispersion = scale * 20 / abbe;

		}

		const subsurface = await num( 'subsurface_weight', 0 );
		if ( subsurface > 0 ) {

			// OpenPBR's fallbacks: a colour of its own (0.8), not the base's; a radius scale of (1, 0.5, 0.25).
			const color = this.mtlxFallback( await t( 'subsurface_color' ), [ 0.8, 0.8, 0.8 ] );
			const radius = await num( 'subsurface_radius', 1 );
			const scale = this.mtlxFallback( await t( 'subsurface_radius_scale' ), [ 1, 0.5, 0.25 ] );
			mat.subsurface = subsurface;
			mat.subsurfaceColor = Array.isArray( color ) ? new Color().setRGB( color[ 0 ], color[ 1 ], color[ 2 ] ) : mat.color.clone();
			mat.subsurfaceRadius = Array.isArray( scale ) ? [ ...scale ] : [ 1, 1, 1 ];
			mat.subsurfaceRadiusScale = radius;
			mat.subsurfaceAnisotropy = await num( 'subsurface_scatter_anisotropy', 0 );

		}

		mat.clearcoat = 0;
		await this.applyScalar( mat, 'clearcoat', await t( 'coat_weight' ), surface, 'clearcoatMap', 'r' );
		mat.clearcoatRoughness = 0;
		await this.applyScalar( mat, 'clearcoatRoughness', await t( 'coat_roughness' ), surface, 'clearcoatRoughnessMap', 'g' );

		const fuzz = await num( 'fuzz_weight', 0 );
		if ( fuzz > 0 ) {

			mat.sheen = Math.min( 1, fuzz );
			mat.sheenColor.setRGB( 1, 1, 1 );
			await this.applyColor( mat, 'sheenColor', await t( 'fuzz_color' ), surface, 'sheenColorMap' );
			mat.sheenRoughness = await num( 'fuzz_roughness', 0.5 );

		}

		const film = await num( 'thin_film_weight', 0 );
		if ( film > 0 ) {

			// OpenPBR states the film in micrometres, the engine in nanometres.
			const thickness = await num( 'thin_film_thickness', 0.5 ) * 1000;
			mat.iridescence = Math.min( 1, film );
			mat.iridescenceIOR = await num( 'thin_film_ior', 1.4 );
			mat.iridescenceThicknessMinimum = mat.iridescenceThicknessMaximum = thickness;

		}

		const luminance = await num( 'emission_luminance', 0 );
		if ( luminance > 0 ) {

			mat.emissive.setRGB( 1, 1, 1 );
			await this.applyColor( mat, 'emissive', await t( 'emission_color' ), surface, 'emissiveMap' );
			mat.emissiveIntensity = luminance;

		}

		await this.mtlxOpacity( mat, await t( 'geometry_opacity' ), surface, { input: 'base_color', weight: await num( 'base_weight', 1 ) } );
		await this.mtlxNormal( mat, await t( 'geometry_normal' ), surface );
		await this.mtlxCoatNormal( mat, await t( 'geometry_coat_normal' ), surface );
		return surface;

	}

	/** Autodesk Standard Surface, which Maya, Houdini and Omniverse write. */
	async standardSurface( shader ) {

		const t = name => this.term( shader, name );
		const num = async ( name, fallback ) => {

			const term = await t( name );
			if ( term?.graph ) {

				// A number over the surface's position has no map to hold it: said with the shader's other unread inputs.
				if ( term.mesh ) return fallback;
				this._mtlxUnread.delete( term );
				return ( await this.mtlxGraphMean( term ) ) ?? fallback;

			}

			return isNum( term?.value ) ? term.value : fallback;

		};

		const mat = new MeshPhysicalMaterial( { side: DoubleSide } );
		const surface = this.mtlxSurfaceOf( mat );
		mat.color.setRGB( 0.8, 0.8, 0.8 );
		await this.mtlxWeighted( mat, 'color', await t( 'base_color' ), await num( 'base', 1 ), surface, 'map' );
		mat.metalness = 0;
		const metalness = await t( 'metalness' );
		await this.applyScalar( mat, 'metalness', metalness, surface, 'metalnessMap', 'b' );
		mat.roughness = 0.2;
		await this.applyScalar( mat, 'roughness', await t( 'specular_roughness' ), surface, 'roughnessMap', 'g' );
		const specularWeight = await num( 'specular', 1 ), specularColor = await t( 'specular_color' );
		mat.specularIntensity = Math.min( 1, specularWeight );
		await this.applyColor( mat, 'specularColor', specularColor, surface, 'specularColorMap' );
		this.mtlxMetalEdge( mat, metalness, specularColor, specularWeight, true );
		mat.ior = await num( 'specular_IOR', 1.5 );
		mat.anisotropy = await num( 'specular_anisotropy', 0 );
		mat.anisotropyRotation = await num( 'specular_rotation', 0 ) * Math.PI * 2;
		// MaterialX renders this one without energy compensation; EON returns what that loses.
		mat.diffuseRoughness = this.mtlxDiffuseRoughness( await t( 'diffuse_roughness' ) );

		const transmission = await num( 'transmission', 0 );
		if ( transmission > 0 ) {

			mat.transmission = transmission;
			await this.mtlxTransmissionColor( mat, transmission, await t( 'transmission_color' ), await num( 'transmission_depth', 0 ) );

			const abbe = await num( 'transmission_dispersion', 0 );
			if ( abbe > 0 ) mat.dispersion = 20 / abbe;

		}

		const subsurface = await num( 'subsurface', 0 );
		if ( subsurface > 0 ) {

			const color = this.mtlxFallback( await t( 'subsurface_color' ), [ 1, 1, 1 ] );
			const radius = ( await t( 'subsurface_radius' ) )?.value;
			mat.subsurface = subsurface;
			mat.subsurfaceColor = Array.isArray( color ) ? new Color().setRGB( color[ 0 ], color[ 1 ], color[ 2 ] ) : mat.color.clone();
			mat.subsurfaceRadius = Array.isArray( radius ) ? [ ...radius ] : [ 1, 1, 1 ];
			mat.subsurfaceRadiusScale = await num( 'subsurface_scale', 1 );
			mat.subsurfaceAnisotropy = await num( 'subsurface_anisotropy', 0 );

		}

		const sheen = await num( 'sheen', 0 );
		if ( sheen > 0 ) {

			mat.sheen = Math.min( 1, sheen );
			mat.sheenColor.setRGB( 1, 1, 1 );
			await this.applyColor( mat, 'sheenColor', await t( 'sheen_color' ), surface, 'sheenColorMap' );
			mat.sheenRoughness = await num( 'sheen_roughness', 0.3 );

		}

		mat.clearcoat = 0;
		await this.applyScalar( mat, 'clearcoat', await t( 'coat' ), surface, 'clearcoatMap', 'r' );
		mat.clearcoatRoughness = 0.1;
		await this.applyScalar( mat, 'clearcoatRoughness', await t( 'coat_roughness' ), surface, 'clearcoatRoughnessMap', 'g' );

		const film = await num( 'thin_film_thickness', 0 );
		if ( film > 0 ) {

			mat.iridescence = 1;
			mat.iridescenceIOR = await num( 'thin_film_IOR', 1.5 );
			mat.iridescenceThicknessMinimum = mat.iridescenceThicknessMaximum = film;

		}

		const emission = await num( 'emission', 0 );
		if ( emission > 0 ) {

			mat.emissive.setRGB( 1, 1, 1 );
			await this.applyColor( mat, 'emissive', await t( 'emission_color' ), surface, 'emissiveMap' );
			mat.emissiveIntensity = emission;

		}

		await this.mtlxOpacity( mat, await t( 'opacity' ), surface, { input: 'base_color', weight: await num( 'base', 1 ) } );
		await this.mtlxNormal( mat, await t( 'normal' ), surface );
		await this.mtlxCoatNormal( mat, await t( 'coat_normal' ), surface );
		return surface;

	}

	/** MaterialX's glTF PBR surface: glTF's own parameters, one to one. */
	async gltfPbrSurface( shader ) {

		const t = name => this.term( shader, name );
		const num = async ( name, fallback ) => {

			const term = await t( name );
			if ( term?.graph ) {

				// A number over the surface's position has no map to hold it: said with the shader's other unread inputs.
				if ( term.mesh ) return fallback;
				this._mtlxUnread.delete( term );
				return ( await this.mtlxGraphMean( term ) ) ?? fallback;

			}

			return isNum( term?.value ) ? term.value : fallback;

		};

		const mat = new MeshPhysicalMaterial( { side: DoubleSide } );
		const surface = this.mtlxSurfaceOf( mat );
		await this.applyColor( mat, 'color', await t( 'base_color' ), surface, 'map' );
		mat.metalness = 1;
		await this.applyScalar( mat, 'metalness', await t( 'metallic' ), surface, 'metalnessMap', 'b' );
		mat.roughness = 1;
		await this.applyScalar( mat, 'roughness', await t( 'roughness' ), surface, 'roughnessMap', 'g' );
		mat.ior = await num( 'ior', 1.5 );
		mat.specularIntensity = await num( 'specular', 1 );
		await this.applyColor( mat, 'specularColor', await t( 'specular_color' ), surface, 'specularColorMap' );
		mat.transmission = await num( 'transmission', 0 );
		mat.thickness = await num( 'thickness', 0 );
		const attenuation = ( await t( 'attenuation_color' ) )?.value;
		if ( Array.isArray( attenuation ) ) mat.attenuationColor.setRGB( attenuation[ 0 ], attenuation[ 1 ], attenuation[ 2 ] );
		const distance = await num( 'attenuation_distance', 0 );
		if ( distance > 0 ) mat.attenuationDistance = distance;
		mat.dispersion = await num( 'dispersion', 0 );
		mat.clearcoat = await num( 'clearcoat', 0 );
		mat.clearcoatRoughness = await num( 'clearcoat_roughness', 0 );
		const sheen = ( await t( 'sheen_color' ) )?.value;
		if ( Array.isArray( sheen ) && mean( sheen ) > 0 ) {

			mat.sheen = 1;
			mat.sheenColor.setRGB( sheen[ 0 ], sheen[ 1 ], sheen[ 2 ] );
			mat.sheenRoughness = await num( 'sheen_roughness', 0 );

		}

		const iridescence = await num( 'iridescence', 0 );
		if ( iridescence > 0 ) {

			const thickness = await num( 'iridescence_thickness', 100 );
			mat.iridescence = iridescence;
			mat.iridescenceIOR = await num( 'iridescence_ior', 1.3 );
			mat.iridescenceThicknessMinimum = mat.iridescenceThicknessMaximum = thickness;

		}

		await this.applyColor( mat, 'emissive', await t( 'emissive' ), surface, 'emissiveMap' );
		mat.emissiveIntensity = await num( 'emissive_strength', 1 );

		// alpha_mode: 0 opaque, 1 mask, 2 blend.
		const mode = await num( 'alpha_mode', 0 );
		if ( mode > 0 ) {

			await this.mtlxOpacity( mat, await t( 'alpha' ), surface, { input: 'base_color' } );
			if ( mode === 1 ) mat.alphaTest = await num( 'alpha_cutoff', 0.5 );
			else if ( mat.alphaTest > 0 ) {

				// glTF's blend: coverage as it is, never cut.
				mat.alphaTest = 0;
				mat.transparent = true;

			}

		}

		await this.mtlxNormal( mat, await t( 'normal' ), surface );
		await this.mtlxCoatNormal( mat, await t( 'clearcoat_normal' ), surface );
		return surface;

	}

	/**
	 * MaterialX's `surface` over a BSDF graph (pbrlib), as Blender writes its node shaders: the graph's lobes with their
	 * weights, made into the engine's one material. Read as the graph says; where the weights cannot be met (a lobe mix
	 * driven by a texture), the even split stands in.
	 */
	async bsdfSurface( shader ) {

		// A mix a texture drives at the top (Blender's Mix Shader): each side a material, mixed as pbrt's mix material.
		const top = this.bakes && await this.stage.connectionSource( shader, 'inputs:bsdf' );
		if ( top && mtlxNode( top.prim.value( 'info:id' ) ?? 'ND_' ) === 'mix_bsdf' ) {

			const amount = await this.term( top.prim, 'mix' );
			const mask = amount?.texture && await this.termMap( amount, false );
			if ( mask ) {

				const [ fg, bg ] = await Promise.all( [ this.lobeSurface( shader, top.prim, 'inputs:fg' ), this.lobeSurface( shader, top.prim, 'inputs:bg' ) ] );
				const baked = await this.bakes.bakeMaterialMix( bg.material, fg.material, this.transformTexture( mask, amount.transform, amount.texture.udim ), 'MaterialX BSDF mix' );
				if ( baked ) return { ...( baked.mean < 0.5 ? bg : fg ), material: mixMaterials( new MeshPhysicalMaterial( { side: DoubleSide } ), bg.material, fg.material, baked.mean, baked ) };

			}

		}

		return this.lobeSurface( shader, shader, 'inputs:bsdf' );

	}

	/** The material the BSDF graph below `prim`'s `attribute` makes, with `shader`'s emission and opacity. */
	async lobeSurface( shader, prim, attribute ) {

		const lobes = [];
		const emission = [];
		await this.mtlxLobes( prim, attribute, 1, lobes, 0 );
		await this.mtlxEmission( shader, 'inputs:edf', 1, emission, 0 );

		const mat = new MeshPhysicalMaterial( { side: DoubleSide } );
		const surface = this.mtlxSurfaceOf( mat );
		const sum = kinds => lobes.filter( l => kinds.includes( l.kind ) ).reduce( ( s, l ) => s + l.w, 0 );
		const base = sum( [ 'diffuse', 'conductor', 'transmission' ] );

		// The base colour: each base lobe's colour by its share; one texture, the largest share's, is kept.
		if ( base > 0 ) {

			const shares = lobes.filter( l => [ 'diffuse', 'conductor', 'transmission' ].includes( l.kind ) && l.w > 0 );
			const textured = shares.filter( l => l.color?.texture ).sort( ( a, b ) => b.w - a.w )[ 0 ];
			const rgb = [ 0, 0, 0 ];
			for ( const l of shares ) {

				const c = isValue( l.color?.value ) ? l.color.value : l.color?.texture ? ( l.color.texture.scale ?? [ 1, 1, 1 ] ) : [ 0.8, 0.8, 0.8 ];
				for ( let i = 0; i < 3; i ++ ) rgb[ i ] += ( isNum( c ) ? c : c[ i ] ) * l.w / base;

			}

			if ( textured && textured.w / base >= 0.5 ) {

				await this.applyColor( mat, 'color', textured.color, surface, 'map' );
				if ( shares.some( l => l !== textured && l.w > 0 ) ) this.warnOnce( 'mtlx:lobecolor', 'MaterialX lobes of different colours over a texture are read as the texture' );

			} else {

				mat.color.setRGB( rgb[ 0 ], rgb[ 1 ], rgb[ 2 ] );

			}

			mat.metalness = sum( [ 'conductor' ] ) / base;
			mat.transmission = sum( [ 'transmission' ] ) / base;
			const diffuse = lobes.filter( l => l.kind === 'diffuse' && l.w > 0 );
			const diffuseWeight = sum( [ 'diffuse' ] );
			if ( diffuseWeight > 0 ) mat.diffuseRoughness = diffuse.reduce( ( s, l ) => s + l.roughness * l.w, 0 ) / diffuseWeight;

		} else {

			mat.color.setRGB( 0, 0, 0 );

		}

		// Roughness from the specular lobes by weight; a surface with no specular lobe reflects nothing specular.
		const specular = lobes.filter( l => [ 'conductor', 'transmission', 'reflection' ].includes( l.kind ) && l.w > 0 );
		const specularWeight = specular.reduce( ( s, l ) => s + l.w, 0 );
		mat.roughness = specularWeight > 0 ? specular.reduce( ( s, l ) => s + l.roughness * l.w, 0 ) / specularWeight : 1;
		const glossy = lobes.filter( l => [ 'transmission', 'reflection' ].includes( l.kind ) && l.w > 0 );
		mat.ior = glossy.length ? glossy.reduce( ( s, l ) => s + l.ior * l.w, 0 ) / glossy.reduce( ( s, l ) => s + l.w, 0 ) : 1.5;
		const reflection = lobes.filter( l => l.kind === 'reflection' && l.w > 0 );
		if ( reflection.length ) {

			const tint = reflection.find( l => isValue( l.tint ) )?.tint;
			if ( Array.isArray( tint ) ) mat.specularColor.setRGB( tint[ 0 ], tint[ 1 ], tint[ 2 ] );
			mat.specularIntensity = Math.min( 1, sum( [ 'reflection' ] ) );

		} else if ( mat.transmission === 0 ) {

			mat.specularIntensity = 0;

		}

		// The metal's edge has specularColor where it is the larger share (a dielectric's tint has it otherwise).
		const metals = lobes.filter( l => l.kind === 'conductor' && l.w > 0 );
		const metalWeight = metals.reduce( ( s, l ) => s + l.w, 0 );
		if ( metalWeight > 0 && metalWeight >= sum( [ 'reflection' ] ) ) {

			setMetalEdgeTint( mat, [ 0, 1, 2 ].map( i => metals.reduce( ( s, l ) => s + ( l.edge?.[ i ] ?? 1 ) * l.w, 0 ) / metalWeight ) );

		}

		const sheen = lobes.find( l => l.kind === 'sheen' );
		if ( sheen ) {

			mat.sheen = Math.min( 1, sum( [ 'sheen' ] ) );
			if ( Array.isArray( sheen.color ) ) mat.sheenColor.setRGB( sheen.color[ 0 ], sheen.color[ 1 ], sheen.color[ 2 ] );
			mat.sheenRoughness = sheen.roughness;

		}

		const subsurface = lobes.find( l => l.kind === 'subsurface' );
		if ( subsurface && base + subsurface.w > 0 ) {

			mat.subsurface = Math.min( 1, sum( [ 'subsurface' ] ) / ( base + sum( [ 'subsurface' ] ) ) );
			mat.subsurfaceColor = Array.isArray( subsurface.color ) ? new Color().setRGB( subsurface.color[ 0 ], subsurface.color[ 1 ], subsurface.color[ 2 ] ) : mat.color.clone();
			mat.subsurfaceRadius = Array.isArray( subsurface.radius ) ? [ ...subsurface.radius ] : [ 1, 1, 1 ];
			mat.subsurfaceAnisotropy = subsurface.anisotropy;

		}

		const translucent = lobes.find( l => l.kind === 'translucent' );
		if ( translucent ) {

			const share = sum( [ 'translucent' ] ) / ( sum( [ 'diffuse' ] ) + sum( [ 'translucent' ] ) );
			mat.diffuseTransmission = Math.min( 1, share );
			mat.diffuseTransmissionColor = Array.isArray( translucent.color ) ? new Color().setRGB( translucent.color[ 0 ], translucent.color[ 1 ], translucent.color[ 2 ] ) : new Color( 1, 1, 1 );

		}

		if ( emission.length ) {

			const textured = emission.find( e => e.color?.texture );
			if ( textured ) {

				mat.emissive.setRGB( 1, 1, 1 );
				await this.applyColor( mat, 'emissive', textured.color, surface, 'emissiveMap' );
				mat.emissiveIntensity = textured.w;

			} else {

				const rgb = [ 0, 0, 0 ];
				for ( const e of emission ) {

					const c = isValue( e.color?.value ) ? e.color.value : [ 1, 1, 1 ];
					for ( let i = 0; i < 3; i ++ ) rgb[ i ] += ( isNum( c ) ? c : c[ i ] ) * e.w;

				}

				const peak = Math.max( ...rgb );
				if ( peak > 0 ) {

					mat.emissive.setRGB( rgb[ 0 ] / peak, rgb[ 1 ] / peak, rgb[ 2 ] / peak );
					mat.emissiveIntensity = peak;

				}

			}

		}

		await this.mtlxNormal( mat, lobes.find( l => l.normal?.texture )?.normal, surface );
		await this.mtlxOpacity( mat, await this.term( shader, 'opacity' ) );
		return surface;

	}

	/** The BSDF lobes below `attribute`, each with its weight in the whole. */
	async mtlxLobes( prim, attribute, w, lobes, hops ) {

		const source = hops < 32 ? await this.stage.connectionSource( prim, attribute ) : null;
		const id = source?.prim.value( 'info:id' );
		if ( ! id || w <= 0 ) return;
		const node = source.prim;
		const t = name => this.term( node, name, hops + 1 );
		const num = async ( name, fallback ) => {

			const v = ( await t( name ) )?.value;
			return isNum( v ) ? v : Array.isArray( v ) ? mean( v ) : fallback;

		};

		const weight = w * await num( 'weight', 1 );
		// A microfacet lobe's `roughness` is GGX α (MaterialX's fallback 0.05); the engine's roughness is √α.
		const alphaRoughness = async () => Math.sqrt( Math.min( 1, Math.max( 0, await num( 'roughness', 0.05 ) ) ) );
		switch ( mtlxNode( id ) ) {

			case 'oren_nayar_diffuse_bsdf':
				lobes.push( { kind: 'diffuse', w: weight, color: await t( 'color' ), normal: await t( 'normal' ), roughness: this.mtlxDiffuseRoughness( await t( 'roughness' ) ) } );
				return;
			case 'burley_diffuse_bsdf':
				lobes.push( { kind: 'diffuse', w: weight, color: await t( 'color' ), normal: await t( 'normal' ), roughness: 0 } );
				return;
			case 'conductor_bsdf': {

				const ior = await t( 'ior' );
				let color = ior?.artistic?.reflectivity ?? null, tint = null;
				const triple = v => ( isNum( v ) ? [ v, v, v ] : v );
				if ( color && isValue( color.value ) ) {

					const edge = triple( ior.artistic.edge?.value ) ?? [ 0.998, 0.981, 0.751 ];
					tint = triple( color.value ).map( ( r, i ) => artisticEdgeTint( r, edge[ i ] ) );

				}

				if ( ! color ) {

					// F0 from a complex index: ((n − 1)² + k²) / ((n + 1)² + k²) per channel.
					const n = isValue( ior?.value ) ? ior.value : [ 0.18, 0.42, 1.37 ];
					const k = ( await t( 'extinction' ) )?.value ?? [ 3.42, 2.35, 1.77 ];
					color = { value: zip( n, k, ( a, b ) => conductorReflectance( a, b, 1 ) ) };
					tint = triple( zip( n, k, ( a, b ) => edgeTintOf( conductorReflectance( a, b, 1 ), conductorReflectance( a, b, EDGE_COSINE ) ) ) );

				}

				lobes.push( { kind: 'conductor', w: weight, color, edge: tint, roughness: await alphaRoughness(), normal: await t( 'normal' ) } );
				return;

			}

			case 'dielectric_bsdf':
			case 'generalized_schlick_bsdf': {

				const mode = ( await t( 'scatter_mode' ) )?.value ?? 'R';
				const roughness = await alphaRoughness();
				const normal = await t( 'normal' );
				if ( mtlxNode( id ) === 'generalized_schlick_bsdf' ) {

					// A Schlick lobe as bright as a metal's is one; a dim one is a dielectric's specular.
					const color0 = ( await t( 'color0' ) )?.value ?? [ 1, 1, 1 ];
					if ( mean( color0 ) > 0.2 && mode === 'R' ) lobes.push( { kind: 'conductor', w: weight, color: { value: color0 }, edge: ( await t( 'color82' ) )?.value, roughness, normal } );
					else lobes.push( { kind: mode === 'R' ? 'reflection' : 'transmission', w: weight, tint: [ 1, 1, 1 ], color: { value: [ 1, 1, 1 ] }, ior: 1.5, roughness, normal } );
					return;

				}

				const tint = ( await t( 'tint' ) )?.value ?? [ 1, 1, 1 ];
				const ior = await num( 'ior', 1.5 );
				lobes.push( { kind: mode === 'R' ? 'reflection' : 'transmission', w: weight, tint, color: { value: tint }, ior, roughness, normal } );
				return;

			}

			case 'sheen_bsdf':
				lobes.push( { kind: 'sheen', w: weight, color: ( await t( 'color' ) )?.value ?? [ 1, 1, 1 ], roughness: await num( 'roughness', 0.3 ) } );
				return;
			case 'subsurface_bsdf':
				lobes.push( { kind: 'subsurface', w: weight, color: ( await t( 'color' ) )?.value, radius: ( await t( 'radius' ) )?.value, anisotropy: await num( 'anisotropy', 0 ) } );
				return;
			case 'translucent_bsdf':
				lobes.push( { kind: 'translucent', w: weight, color: ( await t( 'color' ) )?.value } );
				return;
			case 'mix_bsdf': {

				const mix = ( await t( 'mix' ) )?.value;
				if ( ! isNum( mix ) ) this.warnOnce( 'mtlx:mixbsdf', 'MaterialX BSDF mixes driven by a texture are read as an even split' );
				const m = isNum( mix ) ? Math.min( 1, Math.max( 0, mix ) ) : 0.5;
				await this.mtlxLobes( node, 'inputs:fg', w * m, lobes, hops + 1 );
				await this.mtlxLobes( node, 'inputs:bg', w * ( 1 - m ), lobes, hops + 1 );
				return;

			}

			case 'add_bsdf':
				await this.mtlxLobes( node, 'inputs:in1', w, lobes, hops + 1 );
				await this.mtlxLobes( node, 'inputs:in2', w, lobes, hops + 1 );
				return;
			case 'layer':
			case 'layer_bsdf':
				await this.mtlxLobes( node, 'inputs:top', w, lobes, hops + 1 );
				await this.mtlxLobes( node, 'inputs:base', w, lobes, hops + 1 );
				return;
			case 'multiply_bsdfC':
			case 'multiply_bsdfF': {

				const by = ( await t( 'in2' ) )?.value;
				const start = lobes.length;
				await this.mtlxLobes( node, 'inputs:in1', w * ( isNum( by ) ? by : 1 ), lobes, hops + 1 );
				if ( Array.isArray( by ) ) for ( const l of lobes.slice( start ) ) if ( isValue( l.color?.value ) ) l.color = { value: zip( l.color.value, by, ( a, b ) => a * b ) };
				return;

			}

			case 'thin_film_bsdf':
				return;

		}

		this.warnOnce( `mtlx:${mtlxNode( id )}`, `MaterialX node "${mtlxNode( id )}" is not read — its lobe left out` );

	}

	/** The emission below `attribute`: uniform EDFs, added, mixed and scaled. */
	async mtlxEmission( prim, attribute, w, out, hops ) {

		const source = hops < 32 ? await this.stage.connectionSource( prim, attribute ) : null;
		const id = source?.prim.value( 'info:id' );
		if ( ! id || w <= 0 ) return;
		const node = source.prim;
		const t = name => this.term( node, name, hops + 1 );
		switch ( mtlxNode( id ) ) {

			case 'uniform_edf':
			case 'conical_edf':
			case 'measured_edf':
				out.push( { w, color: await t( 'color' ) } );
				return;
			case 'add_edf':
				await this.mtlxEmission( node, 'inputs:in1', w, out, hops + 1 );
				await this.mtlxEmission( node, 'inputs:in2', w, out, hops + 1 );
				return;
			case 'mix_edf': {

				const mix = ( await t( 'mix' ) )?.value;
				const m = isNum( mix ) ? mix : 0.5;
				await this.mtlxEmission( node, 'inputs:fg', w * m, out, hops + 1 );
				await this.mtlxEmission( node, 'inputs:bg', w * ( 1 - m ), out, hops + 1 );
				return;

			}

			case 'multiply_edfC':
			case 'multiply_edfF': {

				const by = ( await t( 'in2' ) )?.value;
				await this.mtlxEmission( node, 'inputs:in1', w * ( isValue( by ) ? mean( by ) : 1 ), out, hops + 1 );
				return;

			}

		}

		this.warnOnce( `mtlx:${mtlxNode( id )}`, `MaterialX node "${mtlxNode( id )}" is not read — its emission left out` );

	}

	// ── cameras and lights ───────────────────────────────────────

	camera( prim, matrix, motion ) {

		const authored = [ prim.value( 'horizontalAperture' ), prim.value( 'verticalAperture' ) ];
		const [ h, v ] = [ authored[ 0 ] ?? 20.955, authored[ 1 ] ?? 15.2908 ];
		const focal = prim.value( 'focalLength' ) ?? 50;
		const clipping = prim.value( 'clippingRange' );
		const [ near, far ] = clipping ?? [ 1, 1000000 ];
		const camera = prim.value( 'projection' ) === 'orthographic' ? new OrthographicCamera() : new PerspectiveCamera();
		Object.assign( camera, { near, far } );
		frameAperture( camera, h, v, focal );
		camera.name = prim.name;
		// The shape it is given (Blender writes the render size's there); the fallback's 1.37 is nobody's choice.
		if ( authored.some( ( a ) => a !== undefined ) ) camera.userData.aspect = h / v;
		// An authored near clip is a clip plane the path tracer honours (UsdGeom's fallback of 1 would clip every camera).
		if ( clipping && near > 0 ) camera.userData.clipStart = near;
		const scale = new Vector3();
		matrix.decompose( camera.position, camera.quaternion, scale );
		camera.updateMatrixWorld( true );
		this.cameras.push( camera );
		this._cameraPrims.set( prim.path, { camera, h, v, focal, fStop: prim.value( 'fStop' ) ?? 0, focusDistance: prim.value( 'focusDistance' ) ?? 0 } );
		const zoom = this.changing( prim, 'focalLength' );
		if ( [ 'focusDistance', 'fStop' ].some( ( name ) => this.changing( prim, name ) ) ) this.warnOnce( 'motion:focus', 'USD animation: a camera\'s focus and aperture are held at the first frame' );
		if ( motion || zoom ) this._movers.push( { object: camera, motion, tracks: () => ( zoom && camera.isPerspectiveCamera ? [ this.zoomTrack( camera, zoom, focal ) ] : [] ) } );

	}

	/** Whether an array has samples to play: told from their times, as comparing them would read every one. */
	changes( prim, name ) {

		const { start, end } = this.clock;
		return end > start && ( prim.timeline( name )?.times.filter( ( t ) => t >= start && t <= end ).length ?? 0 ) > 1;

	}

	/** An attribute's samples where they change something between the stage's start and end, else null. */
	changing( prim, ...names ) {

		for ( const name of names ) {

			const timeline = prim.timeline( name );
			if ( timeline ) return timeline.varies( this.clock.start, this.clock.end ) ? timeline : null;

		}

		return null;

	}

	// The view's angle through the aperture it was framed with, whichever way the picture's shape cut it.
	zoomTrack( camera, zoom, focal ) {

		const half = Math.tan( camera.fov * DEG / 2 ) * focal;
		return this.track( NumberKeyframeTrack, `${camera.uuid}.fov`, [ zoom ], ( t ) => [ 2 * Math.atan( half / ( zoom.at( t ) ?? 50 ) ) / DEG ] );

	}

	/** A keyframe track of `values( time )` at the samples of `timelines`, its times made seconds with the motions'. */
	track( Track, name, timelines, values ) {

		const keys = this.keys( timelines, values );
		return () => new Track( name, ...keys() );

	}

	/** What `track` plays, made once: `() => [ times in seconds, values ]`. */
	keys( timelines, values ) {

		const { start, end, rate } = this.clock;
		const times = refineValues( [ ...new Set( timesOf( timelines ).map( ( t ) => Math.min( Math.max( t, start ), end ) ) ) ], values, rate );
		const keyed = this.motions.add( { times } );
		let made = null;
		return () => {

			if ( made ) return made;
			const first = values( times[ 0 ] ), all = new Float32Array( times.length * first.length );
			times.forEach( ( t, i ) => all.set( values( t ), i * first.length ) );
			return ( made = [ Array.from( keyed.times ), all ] );

		};

	}

	/** `object` plays the tracks `tracks()` makes, once the clip's times are known. */
	mover( object, tracks, motion = null ) {

		this._movers.push( { object, motion, tracks } );

	}

	/** Every motion's times as seconds, and the scene's clip where anything moves. */
	finishMotion() {

		const movers = this._movers.map( ( { object, motion, tracks } ) => ( { object, motion: motion && this.motions.of( motion ), tracks: tracks() } ) );
		for ( const pose of this.motions.poses ) movers.push( { object: pose.mover, motion: this.motions.of( { pose } ), tracks: [] } );
		if ( this.motions.slants ) this.warn( 'USD animation: an object is slanted by a turn that changes over time — it plays without the slant' );
		this.ir.movingNodes = this.motions.nodes;
		if ( this.motions.left ) this.warn( `USD animation: ${this.motions.left.toLocaleString()} moving object(s) past what fits in memory held at the first frame` );
		const clip = this.motions.finish( this.stage.defaultPrim || 'Animation' );
		if ( ! clip ) return;
		this.ir.animation = clip;
		this.ir.animatedObjects = movers.map( ( { object, motion, tracks } ) => ( { object, motion, tracks: tracks.map( ( make ) => make() ) } ) );

	}

	/**
	 * The RenderSettings the stage names (`renderSettingsPrimPath`), else its only one, as what the scene asks for: its
	 * size, and its camera first, the view fitted to the image's shape as its `aspectRatioConformPolicy` says.
	 */
	renderRequest() {

		const settings = this.renderSettings.find( ( s ) => s.path === this.stage.renderSettingsPath )
			?? ( this.renderSettings.length === 1 ? this.renderSettings[ 0 ] : null );
		if ( ! settings ) return null;
		const [ width, height ] = settings.resolution;
		let aspect = width * settings.pixelAspectRatio / height;
		const shot = this._cameraPrims.get( settings.camera );
		if ( shot ) {

			const { camera, h, v, focal } = shot;
			// Pixels stretched to cover the aperture: the picture has the aperture's shape.
			if ( settings.policy === 'adjustPixelAspectRatio' ) aspect = h / v;
			else {

				// The aperture's height stays and its width follows the image, or the other way round. An unknown policy
				// is expandAperture's, as in Hydra.
				const wider = aspect > h / v;
				const keepHeight = { cropAperture: ! wider, adjustApertureWidth: true, adjustApertureHeight: false }[ settings.policy ] ?? wider;
				frameAperture( camera, keepHeight ? v * aspect : h, keepHeight ? v : h / aspect, focal );

			}

			camera.userData.aspect = aspect;
			this.cameras.splice( this.cameras.indexOf( camera ), 1 );
			this.cameras.unshift( camera );

		}

		return { width, height, aspect };

	}

	/**
	 * A Volume prim: the grids its `field:` relationships name (OpenVDBAsset prims) as one of the engine's volumes, in
	 * the files' own space under the fields' transform; files over time (`filePath.timeSamples`) as a sequence on the
	 * timeline. Volumes of the same files share their voxels.
	 */
	async volume( prim, matrix, out, binding ) {

		const read = []; // what each field is for, the grid it names, its prim and its files over time
		for ( const property of prim.propertyNames() ) {

			const [ target ] = property.startsWith( 'field:' ) ? prim.targets( property ) : [];
			const asset = target && await this.stage.primAt( target );
			if ( ! asset ) continue;
			if ( asset.typeName !== 'OpenVDBAsset' ) {

				this.warnOnce( `volume:type:${asset.typeName}`, `USD ${asset.typeName} volume fields are not read (OpenVDBAsset is)` );
				continue;

			}

			const files = asset.assetSamples( 'filePath' );
			if ( ! files.length ) continue;
			if ( files.some( ( f ) => f.path ) ) read.push( { as: property.slice( 6 ), grid: asset.value( 'fieldName' ) || property.slice( 6 ), prim: asset, files } );
			else if ( files.every( ( f ) => f.omitted ) ) this.stage.omittedArcs += this.dry ? 0 : 1;
			else this.warnOnce( `volume:${files[ 0 ].asset}`, `USD volume file "${files[ 0 ].asset}" not found` );

		}

		if ( ! read.length ) return;
		// One run of files a volume, the density's: a simulator writes every grid of a frame into one.
		const main = read.find( ( f ) => f.as === 'density' ) ?? read[ 0 ];
		const paths = new Set( main.files.map( ( f ) => f.path ) );
		const beside = read.filter( ( f ) => f.files.some( ( { path } ) => path && paths.has( path ) ) );
		const elsewhere = read.filter( ( f ) => ! beside.includes( f ) ).map( ( f ) => f.as );
		if ( elsewhere.length ) this.warnOnce( `volume:files:${prim.path}`, `USD volume "${prim.path}": ${elsewhere.join( ', ' )} in other files than its ${main.as} — not read` );
		if ( binding ) this.warnOnce( 'volume:material', 'USD volume materials are not read — each volume takes the engine\'s own look' );

		// UsdVol: a grid stands where its field prim does, whatever volume draws it.
		const placed = await Promise.all( beside.map( ( f ) => this.fieldTransform( prim, f.prim ) ) );
		const own = placed[ beside.indexOf( main ) ];
		if ( placed.some( ( m ) => ! m.equals( own ) ) ) this.warnOnce( `volume:placed:${prim.path}`, `USD volume "${prim.path}": its fields stand apart — all take its ${main.as}'s place` );

		const fields = Object.fromEntries( beside.map( ( f ) => [ f.as, f.grid ] ) );
		const steps = this.volumeSteps( main.files, prim.path );
		const key = JSON.stringify( [ fields, steps ] );
		if ( this.dry ) {

			this.cost.volumes.add( key );
			return;

		}

		if ( ! this._volumes.has( key ) ) {

			if ( this._volumes.size >= VOLUME_LAYOUT.MAX ) {

				this.volumesPast();
				return;

			}

			this._volumes.set( key, await this.readVolume( prim, fields, steps ) );

		}

		const volume = this._volumes.get( key );
		if ( ! volume ) return;
		const copy = volume.clone();
		copy.name = prim.name;
		out.volume( copy, new Matrix4().multiplyMatrices( matrix, own ) );

	}

	volumesPast() {

		this.warnOnce( 'volumes', `USD volumes past the first ${VOLUME_LAYOUT.MAX} are left out` );

	}

	/** A field prim's transform as seen from its volume's: under it as a rule, though it may stand anywhere. */
	async fieldTransform( volume, field ) {

		const names = ( prim ) => prim.path.split( '/' ).filter( Boolean );
		const from = names( volume ), to = names( field );
		let shared = 0;
		while ( shared < Math.min( from.length, to.length ) && from[ shared ] === to[ shared ] ) shared ++;
		const down = async ( path ) => {

			let matrix = new Matrix4();
			for ( let i = shared; i < path.length; i ++ ) {

				const prim = await this.stage.primAt( `/${path.slice( 0, i + 1 ).join( '/' )}` );
				const { matrix: local, reset } = prim ? localTransform( prim, this.clock ) : { matrix: new Matrix4() };
				matrix = reset ? local : matrix.multiply( local );

			}

			return matrix;

		};

		const asset = await down( to );
		return from.length > shared ? ( await down( from ) ).invert().multiply( asset ) : asset;

	}

	/**
	 * A volume's files as a sequence plays them: each once, and the one every step of `fps` shows, a sample held until the
	 * next as USD holds it; from the stage's start to its end where it says them. One file is a still.
	 */
	volumeSteps( files, path ) {

		const missing = files.filter( ( f ) => ! f.path && ! f.omitted );
		if ( missing.length ) this.warnOnce( `volume:missing:${path}`, `USD volume "${path}": ${missing.length} of its ${files.length} files not found (the first is "${missing[ 0 ].asset}") — the one before each is held` );
		const found = files.filter( ( f ) => f.path );
		const { clock } = this;
		const start = Number.isFinite( clock.start ) ? clock.start : found[ 0 ].time, end = Math.max( start, Math.min( clock.end, found[ found.length - 1 ].time ) );
		const inside = found.filter( ( f, i ) => i === 0 || f.time <= end ).filter( ( f, i, all ) => i === all.length - 1 || all[ i + 1 ].time > start );
		const paths = [ ...new Set( inside.map( ( f ) => f.path ) ) ];
		if ( paths.length === 1 ) return { paths };

		let step = Infinity;
		for ( let i = 1; i < files.length; i ++ ) step = Math.min( step, files[ i ].time - files[ i - 1 ].time );
		// Every file at one time (a layer offset scaled by 0): a still.
		if ( ! ( step > 0 ) ) return { paths: [ paths[ 0 ] ] };
		const order = [];
		for ( let k = 0, i = 0; start + k * step <= end + step * 1e-3; k ++ ) {

			while ( i + 1 < inside.length && inside[ i + 1 ].time <= start + ( k + 1e-3 ) * step ) i ++;
			order.push( paths.indexOf( inside[ i ].path ) );

		}

		return { paths, order: order.every( ( p, k ) => p === k ) && order.length === paths.length ? null : order, fps: clock.rate / step };

	}

	async readVolume( prim, fields, { paths, order, fps } ) {

		// Nothing here holds the reader: a sequence's files are read for as long as the scene lives.
		const { files } = this.stage;
		// Half the engine's voxels among the volumes: a sequence's place has room to grow.
		const maxVoxels = Math.floor( MAX_VOLUME_VOXELS / 2 / Math.min( this.volumeCount, VOLUME_LAYOUT.MAX ) );
		const name = prim.name;
		try {

			if ( paths.length > 1 ) {

				const { volumeSequenceFromOpenVDB } = await import( '../../../loaders/OpenVDBSequence.js' );
				const frames = paths.map( ( path ) => () => files.read( path ) );
				return ( await volumeSequenceFromOpenVDB( frames, { name, fields, up: 'y', fps, order, maxVoxels } ) ).children[ 0 ];

			}

			const { volumeFromOpenVDB } = await import( '../../../loaders/OpenVDB.js' );
			return volumeFromOpenVDB( await files.read( paths[ 0 ] ), { name, fields, up: 'y', maxVoxels: maxVoxels * 2 } ).children[ 0 ];

		} catch ( error ) {

			this.warn( `USD volume "${prim.path}": ${error.message}` );
			return null;

		}

	}

	light( prim, type, matrix, motion ) {

		const read = ( name, fallback ) => prim.value( `inputs:${name}` ) ?? prim.value( name ) ?? fallback;
		const color = read( 'color', [ 1, 1, 1 ] );
		const [ hue, dimmer, stops ] = [ 'color', 'intensity', 'exposure' ].map( ( name ) => this.changing( prim, `inputs:${name}`, name ) );
		const [ intensity, exposure ] = [ read( 'intensity', type === 'DistantLight' ? 50000 : 1 ), read( 'exposure', 0 ) ];
		const level = ( t ) => ( dimmer?.at( t ) ?? intensity ) * 2 ** ( stops?.at( t ) ?? exposure );
		const colorAt = ( t ) => hue?.at( t ) ?? color;
		const { start, end } = this.clock;
		const over = [ hue, dimmer, stops ].filter( Boolean );
		// Built at its brightest: a light may start dark.
		const times = [ start, ...timesOf( over ).map( ( t ) => Math.min( Math.max( t, start ), end ) ) ];
		const radiance = type.startsWith( 'DomeLight' ) ? level( start ) : Math.max( ...times.map( level ) );
		// UsdLux: the colour times a blackbody's of luminance 1, 1000–10000 K.
		const temperature = read( 'enableColorTemperature', false ) ? Math.min( Math.max( read( 'colorTemperature', 6500 ), 1000 ), 10000 ) : null;
		if ( prim.propertyNames().some( name => name.startsWith( 'collection:lightLink' ) || name.startsWith( 'collection:shadowLink' ) ) && ! type.startsWith( 'DomeLight' ) ) {

			this.warnOnce( 'linking', 'USD light linking is not supported — every light lights everything' );

		}

		if ( type === 'DomeLight' || type === 'DomeLight_1' ) {

			// DomeLight's pole is its +Y; DomeLight_1's is poleAxis, the stage's up axis by default: Z turns +Y onto +Z.
			const pole = type === 'DomeLight_1' ? prim.value( 'poleAxis' ) ?? 'scene' : 'Y';
			if ( ( pole === 'scene' ? this.stage.upAxis : pole ) === 'Z' ) matrix = matrix.clone().multiply( new Matrix4().makeRotationX( Math.PI / 2 ) );
			if ( temperature !== null ) this.warnOnce( 'temperature', 'USD dome light colour temperature is not applied' );
			const file = prim.assetPath( 'inputs:texture:file' ) ?? prim.assetPath( 'texture:file' );
			const excludes = prim.targets( 'collection:lightLink:excludes' );
			const top = this.stage.pseudoRoot.childNames().map( name => `/${name}` );
			this.domes.push( {
				name: prim.name, file: file?.path ?? null, asset: file?.asset ?? null, intensity: radiance, matrix: matrix.clone(), color,
				lightsScene: ! excludes.some( path => top.includes( path ) ),
			} );
			return;

		}

		// UsdLux: `normalize` divides the radiance by the light's size (its surface area; a distant light's disc).
		const normalize = !! read( 'normalize', false );
		let light;
		if ( type === 'RectLight' || type === 'DiskLight' ) {

			const disk = type === 'DiskLight';
			const radius = read( 'radius', 0.5 );
			light = new RectAreaLight( new Color(), radiance, disk ? radius * 2 : read( 'width', 1 ), disk ? radius * 2 : read( 'height', 1 ) );
			light.userData.normalize = normalize;
			if ( disk ) light.userData.shape = 'disk';
			// Normalized, the radiance is intensity ÷ world area, so the power is π × intensity whatever the size.
			if ( normalize ) {

				light.intensity = Math.PI * radiance;
				light.userData.__radianceConverted = true;

			}

		} else if ( type === 'SphereLight' || type === 'CylinderLight' ) {

			const radius = read( 'radius', 0.5 );
			const cone = read( 'shaping:cone:angle', 180 );
			const area = type === 'SphereLight' ? 4 * Math.PI * radius * radius : 2 * Math.PI * radius * read( 'length', 1 );
			// The engine's point and spot lights take their power, π × radiance × area for a surface of radiance L.
			const intensity = Math.PI * radiance * ( normalize ? 1 : area );
			if ( cone < 90 ) {

				light = new SpotLight( new Color(), intensity );
				light.angle = cone * DEG;
				light.penumbra = Math.min( 1, Math.max( 0, read( 'shaping:cone:softness', 0 ) ) );

			} else {

				light = new PointLight( new Color(), intensity );

			}

			light.decay = 2;
			light.distance = 0;
			// Its size softens its shadows (a disc facing the lit point, LightSerializer); treatAsPoint says it has none.
			if ( ! read( 'treatAsPoint', false ) && radius > 0 ) light.userData.radius = radius;
			light.userData.__candelaConverted = true;
			if ( type === 'CylinderLight' ) this.warnOnce( 'cylinder', 'USD cylinder lights are placed as point lights' );

		} else {

			// The irradiance on a surface facing the light: a disc of half-angle θ and radiance L gives π·sin²θ·L
			// (UsdLux's sizeFactor), so a normalized light's intensity is that irradiance.
			const angle = Math.max( read( 'angle', 0.53 ), 0 ) * DEG;
			const half = Math.min( angle / 2, Math.PI );
			const sin2 = Math.sin( half ) ** 2;
			const sizeFactor = half === 0 ? 1 : half <= Math.PI / 2 ? Math.PI * sin2 : Math.PI * ( 2 - sin2 );
			light = new DirectionalLight( new Color(), radiance * ( normalize ? 1 : sizeFactor ) );
			// The disc's angular diameter, which softens its shadows. Blender writes half its sun angle here.
			light.userData.angle = angle;
			light.userData.__luxConverted = true;

		}

		const peakAt = ( t ) => Math.max( ...colorAt( t ) );
		if ( ! times.some( ( t ) => peakAt( t ) * level( t ) > 0 ) ) return;
		const unit = light.intensity / radiance;
		const strength = ( t ) => unit * level( t ) * peakAt( t );
		const tint = ( t ) => Array.from( colorAt( t ), ( c ) => ( peakAt( t ) > 0 ? c / peakAt( t ) : 1 ) );
		light.color.setRGB( ...tint( start ) );
		light.intensity = strength( start );
		light.name = prim.name;
		// The engine's own light temperature (LightSerializer), so it stays apart from the colour and editable.
		if ( temperature !== null ) Object.assign( light.userData, { useTemperature: true, temperature } );
		matrix.decompose( light.position, light.quaternion, light.scale );
		if ( light.target ) {

			// A child of the light, so the light's own rotation aims it down its −Z.
			light.target.position.set( 0, 0, - 1 );
			light.add( light.target );

		}

		this.lights.push( light );
		if ( motion || over.length ) this._movers.push( { object: light, motion, tracks: () => [
			...( over.length ? [ this.track( NumberKeyframeTrack, `${light.uuid}.intensity`, over, ( t ) => [ strength( t ) ] ) ] : [] ),
			...( hue ? [ this.track( ColorKeyframeTrack, `${light.uuid}.color`, [ hue ], tint ) ] : [] ),
		] } );

	}

	/**
	 * The dome light to install as the environment: the first that lights the scene. Its texture is a lat-long with +Y up
	 * and its centre facing +Z (OpenEXR's convention); the engine's equirect centre faces +X, a quarter turn about Y.
	 */
	pickDome() {

		const dome = this.domes.find( d => d.lightsScene && d.file ) ?? null;
		if ( this.domes.length > 1 ) this.warnOnce( 'domes', `${this.domes.length} USD dome lights; "${dome?.name ?? this.domes[ 0 ].name}" lights the scene` );
		if ( ! dome ) {

			const named = this.domes.find( d => d.asset );
			if ( named ) this.warnOnce( 'domefile', `USD dome light texture "${named.asset}" not found` );
			return null;

		}

		const pole = new Vector3( 0, 1, 0 ).transformDirection( dome.matrix );
		if ( pole.y < 0.999 ) this.warnOnce( 'domepole', 'USD dome light is tilted; only its turn about the up axis is applied' );
		const front = new Vector3( 0, 0, 1 ).transformDirection( dome.matrix );
		const yaw = Math.atan2( front.x, front.z ) / DEG;
		return { file: dome.file, intensity: dome.intensity * Math.max( ...dome.color ), rotation: 90 - yaw };

	}

}
