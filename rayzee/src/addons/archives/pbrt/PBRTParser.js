/**
 * Parser + graphics-state machine for pbrt-v4 scene files.
 *
 * Consumes the token stream from PBRTTokenizer and produces a plain-data
 * intermediate representation (IR). No Three.js types — the IR is converted
 * to a scene graph later by PBRTSceneBuilder, keeping this module unit-testable.
 *
 * The graphics state mirrors pbrt's: a current transformation matrix (CTM),
 * a current material, a current area-light emission, and a reverse-orientation
 * flag, all saved/restored by AttributeBegin/AttributeEnd.
 *
 * IR shape:
 * {
 *   film:   { xresolution, yresolution, filename } | null,
 *   camera: { type, params, cameraToWorld:number[16] } | null,
 *   namedMaterials: Map<name, { type, params }>,
 *   namedTextures:  Map<name, { dataType, class, params, ctm? }>,  (ctm: where a position mapping or a directionmix was declared)
 *   shapes: [ { type, params, ctm, ctmEnd?, material, areaLight, reverseOrientation, interior, exterior } ],
 *   lights: [ { type, params, ctm } ],
 *   instances: Map<name, { name, count, matrices, matricesEnd? }>,
 *   objects: Map<name, shapes[]>,
 *   media: Map<name, params>, mediumTransforms: Map<name, number[16]>,  (the ctm where each was declared)
 *   spectrumFiles: [ { type: 'spectrum', value: [ filename ] } ],  (the parameters themselves, filled in by the loader)
 *   transformTimes: { start, end },
 *   hasMotion: boolean,
 *   warnings: string[]
 * }
 *
 * `ctm` is pbrt's start transform. `ActiveTransform` can edit a second, end-of-shutter one,
 * recorded as `ctmEnd` / `cameraToWorldEnd` / `matricesEnd` only where it differs.
 */

import { resized } from './ArrayMemory.js';
import { TokenStream, TokenType } from './PBRTTokenizer.js';
import * as M from './PBRTMath.js';

// pbrt-v4's named spectra (`GetNamedSpectrum`, an exact lookup): metals, glasses, illuminants, camera sensors. Any other
// spectrum string is a file.
export const NAMED_SPECTRUM = new RegExp( '^(' + [
	'metal-(Ag|Al|Au|Cu|CuZn|MgO|TiO2)-(eta|k)', 'glass-(BK7|BAF10|FK51A|LASF9|F5|F10|F11)', 'stdillum-(A|D50|D65|F[1-9]|F1[0-2])',
	'illum-acesD60', 'canon_eos_(100d|1dx_mkii|200d|200d_mkii|5d|5d_mkii|5d_mkiii|5d_mkiv|5ds|m)_[rgb]',
	'hasselblad_l1d_20c_[rgb]', 'nikon_d8(10|50)_[rgb]', 'sony_ilce_(6400|7m3|7rm3|9)_[rgb]',
].join( '|' ) + ')$' );

// Vertex streams reach tens of millions of entries and every consumer narrows them to
// float32 / uint32 anyway, so hold them at that width instead of 8 bytes a number.
// Below this a typed array costs more than it saves: an ArrayBuffer plus its view runs to
// ~100 bytes of overhead, and most parameters are one number or three.
const TYPED_ARRAY_THRESHOLD = 8;

const START = 1, END = 2, BOTH = 3;

// pbrt-v4's default radius of each pixel filter the engine draws; Mitchell and Lanczos are reported ignored.
const PIXEL_FILTER_RADIUS = { box: 0.5, triangle: 2, gaussian: 1.5 };

// pbrt-v4's integrators that take `regularize`.
const REGULARIZING_INTEGRATORS = new Set( [ 'path', 'volpath', 'bdpt', 'mlt' ] );

// Directives whose effect outlives the file that holds them, or that tie its shapes to
// something other than the transform it was included under. A file containing none of them
// builds the same shapes wherever it is included, so a repeat is placed rather than re-read.
const INCLUDE_SIDE_EFFECTS = new Set( [
	'Identity', 'Transform', 'CoordinateSystem', 'CoordSysTransform', 'ActiveTransform', 'TransformTimes',
	'Camera', 'Film', 'WorldBegin', 'MakeNamedMaterial', 'Texture', 'MakeNamedMedium',
	'LightSource', 'AreaLightSource', 'ObjectBegin', 'ObjectEnd', 'ObjectInstance', 'Attribute'
] );

// pbrt-v4's `Attribute` targets: each sets defaults for the directives it names (scene.cpp BasicSceneBuilder::Attribute).
const ATTRIBUTE_TARGETS = new Set( [ 'shape', 'light', 'material', 'medium', 'texture' ] );

function sameMatrix( a, b ) {

	if ( a === b ) return true;
	for ( let i = 0; i < 16; i ++ ) if ( a[ i ] !== b[ i ] ) return false;
	return true;

}

const NUMERIC_STORAGE = {
	integer: Int32Array,
	point3: Float32Array,
	point2: Float32Array,
	vector3: Float32Array,
	vector2: Float32Array,
	vector: Float32Array,
	normal: Float32Array,
	rgb: Float32Array
};

// The directive `ParamUsage.translate` is in, and each directive open until `ParamUsage.finish`.
let current = null;
const scopes = new Map();

// pbrt's textures over a point in space (TextureMapping3D: the point in the space the Texture was declared in).
export const SOLID_TEXTURES = new Set( [ 'fbm', 'wrinkled', 'windy', 'marble' ] );

/** A directive's parameter, counted as used: every translator reads through this, as pbrt-v4's lookups mark theirs. */
export function param( params, name ) {

	if ( current !== null && current.params === params ) current.read.push( name );
	else if ( scopes.size !== 0 ) scopes.get( params )?.read.push( name );
	return params?.[ name ];

}

/**
 * A parameter read but not honoured exactly: a texture's mean where the engine takes one value,
 * a default for a type it cannot read.
 */
export function approximated( params, name ) {

	const scope = current !== null && current.params === params ? current : scopes.get( params );
	if ( scope ) ( scope.approximated ??= new Set() ).add( name );

}

// A curve's batchable kind: its type, basis and degree (each its default when unset) and its point count, or null for one
// with any other parameter (a ribbon's normals, a texture, a split depth) or a value not plain.
const CURVE_BATCH_PARAMS = new Set( [ 'type', 'basis', 'degree', 'P', 'width', 'width0', 'width1' ] );
// Curves a batch, at most: each batch is a mesh, its tree built on a worker of its own.
const CURVE_BATCH_MAX = 65536;
function curveKey( { params } ) {

	for ( const name in params ) if ( ! CURVE_BATCH_PARAMS.has( name ) ) return null;
	const text = ( name, dflt ) => ( params[ name ] ? ( params[ name ].type === 'string' ? params[ name ].value[ 0 ] : null ) : dflt );
	const number = ( name ) => ( params[ name ] ? ( typeof params[ name ].value[ 0 ] === 'number' && params[ name ].value.length === 1 ? params[ name ].value[ 0 ] : NaN ) : 0 );
	const P = params.P?.value;
	if ( ! ArrayBuffer.isView( P ) || params.P.type !== 'point3' ) return null;
	const type = text( 'type', 'flat' ), basis = text( 'basis', 'bezier' ), degree = number( 'degree' ) || 3;
	if ( type === null || basis === null || [ 'width', 'width0', 'width1' ].some( ( w ) => Number.isNaN( number( w ) ) ) ) return null;
	return `${type}|${basis}|${degree}|${P.length}`;

}

/**
 * Curves of one kind as arrays: each one's P (all the same length), width0 and width1, pbrt's defaults applied (width 1;
 * width0 and width1 that width). `params` is the first curve's, its P and widths left out: the builder reads the kind
 * there, the rest here.
 */
export class CurveBatch {

	constructor( key, first ) {

		this.key = key;
		this.stride = first.P.value.length;
		this.count = 0;
		this.P = new Float32Array( this.stride * 64 );
		// Widths as parsed (doubles), as a curve on its own passes them.
		this.width0 = new Float64Array( 64 );
		this.width1 = new Float64Array( 64 );
		this.params = {};
		for ( const name of [ 'type', 'basis', 'degree' ] ) if ( first[ name ] ) this.params[ name ] = first[ name ];

	}

	/** Lets go of the arrays once the curves are built; the count stays. */
	release() {

		this.P = new Float32Array( 0 );
		this.width0 = this.width1 = new Float64Array( 0 );

	}

	add( params ) {

		if ( this.count === this.width0.length ) {

			const grow = ( a, n ) => {

				const b = new a.constructor( n );
				b.set( a );
				return b;

			};

			this.P = grow( this.P, this.P.length * 2 );
			this.width0 = grow( this.width0, this.width0.length * 2 );
			this.width1 = grow( this.width1, this.width1.length * 2 );

		}

		// Read here, not through param(): an Attribute that set one counts as used.
		for ( const name of [ 'P', 'width', 'width0', 'width1' ] ) if ( params[ name ]?.fromAttribute ) params[ name ].fromAttribute.read = true;
		const width = params.width?.value[ 0 ] ?? 1;
		this.P.set( params.P.value, this.count * this.stride );
		this.width0[ this.count ] = params.width0?.value[ 0 ] ?? width;
		this.width1[ this.count ] = params.width1?.value[ 0 ] ?? width;
		this.count ++;

	}

}

/**
 * What one load did not honour, as pbrt's ReportUnused: each translated directive's parameters that nothing looked up,
 * or that were approximated, counted per `directive type: name`. Holds nothing per directive once it is accounted for.
 */
export class ParamUsage {

	constructor() {

		this.unused = new Map();
		this.approximated = new Map();
		// Attribute parameters: each `{ label, name, read }`, reported once if no directive read it.
		this._attributes = [];

	}

	/** An Attribute parameter, read through the directives it defaults: reported under its Attribute if none does. */
	attribute( record ) {

		this._attributes.push( record );

	}

	/**
	 * Runs `read`, which looks up every parameter it uses before it returns, and accounts for the directive at once.
	 * `consumed` names one read before, where nothing counted it. A directive left open is accounted for by `finish`.
	 */
	translate( params, label, read, consumed = null ) {

		if ( scopes.has( params ) ) return read();
		const outer = current;
		const scope = current = { params, label, approximated: null, read: [ consumed ] };
		try {

			return read();

		} finally {

			current = outer;
			for ( const name in params ) this._account( scope, params, name );

		}

	}

	/** Accounts for a directive read across awaits, from here to `finish`. */
	open( params, label, consumed = null ) {

		if ( params && ! scopes.has( params ) ) scopes.set( params, { usage: this, label, approximated: null, read: [ consumed ] } );

	}

	/** @returns {{unused: Object<string, number>, approximated: Object<string, number>}} */
	finish() {

		for ( const [ params, scope ] of scopes ) {

			if ( scope.usage !== this ) continue;
			scopes.delete( params );
			for ( const name in params ) this._account( scope, params, name );

		}

		for ( const record of this._attributes ) if ( ! record.read ) this._count( record, record.name, true );
		this._attributes = [];

		const flat = ( counts ) => [ ...counts ].flatMap( ( [ label, byName ] ) => [ ...byName ].map( ( [ name, n ] ) => [ `${label}: ${name}`, n ] ) );
		const sorted = ( counts ) => Object.fromEntries( flat( counts ).sort( ( a, b ) => ( a[ 0 ] < b[ 0 ] ? - 1 : 1 ) ) );
		return { unused: sorted( this.unused ), approximated: sorted( this.approximated ) };

	}

	// pbrt's mayBeUnused: an attribute's parameter is not the directive's to read; it counts as read for its Attribute.
	_account( scope, params, name ) {

		const read = scope.read.includes( name ), attribute = params[ name ]?.fromAttribute;
		if ( attribute && read ) attribute.read = true;
		this._count( scope, name, ! read && ! attribute );

	}

	_count( scope, name, unused ) {

		const counts = scope.approximated?.has( name ) ? this.approximated : unused ? this.unused : null;
		if ( ! counts ) return;
		let byName = counts.get( scope.label );
		if ( ! byName ) counts.set( scope.label, byName = new Map() );
		byName.set( name, ( byName.get( name ) ?? 0 ) + 1 );

	}

}

export class PBRTParser {

	/**
	 * @param {object} [opts]
	 * @param {(path:string)=>string} [opts.resolveInclude] - returns the text of
	 *        an Include/Import target, resolved relative to the current file.
	 * @param {boolean} [opts.instanceIncludes=true] - a file included again under the same
	 *        material becomes placements of one template instead of a second copy.
	 */
	constructor( opts = {} ) {

		this.releaseInclude = opts.releaseInclude || null;
		this.resolveInclude = opts.resolveInclude || ( () => {

			throw new Error( 'PBRTParser: Include used but no resolveInclude provided' );

		} );

		// Placements past this are counted and dropped as they are read, not after: the peak
		// is the parse itself, so a limit applied later saves nothing.
		this.maxPlacements = opts.maxPlacements ?? Infinity;
		this.instanceIncludes = opts.instanceIncludes !== false;
		this.usage = opts.usage ?? null;
		this._includes = new Map();
		this._stateIds = new WeakMap();
		this._nextStateId = 1;
		this._effects = 0;
		this._movedShapes = false;

		// IR accumulators
		this.ir = {
			film: null,
			camera: null,
			namedMaterials: new Map(),
			namedTextures: new Map(),
			shapes: [],
			lights: [],
			// name -> { name, count, matrices } with the transforms packed end to end. One object
			// and one 4x4 per placement measured 3.7 GB on isCoastline's 2.5M; this is 64 bytes
			// each and allocates nothing per placement.
			instances: new Map(),
			instanceCount: 0,
			skippedInstances: 0,
			objects: new Map(),
			media: new Map(),
			mediumTransforms: new Map(),
			spectrumFiles: [],
			transformTimes: { start: 0, end: 1 },
			hasMotion: false,
			warnings: []
		};

		// Graphics state. `ctmEnd` is null while it equals `ctm`.
		this.ctm = M.identity();
		this.ctmEnd = null;
		this.activeTransform = BOTH;
		this._ctmSource = null;
		this._ctmValue = null;
		this.state = { material: null, areaLight: null, reverseOrientation: false, interior: null, exterior: null, attributes: null };
		this.attributeStack = [];
		this.coordSystems = new Map();

		// Object capture (ObjectBegin/End)
		this.currentObject = null; // name being captured, or null

		// Directory stack for resolving nested Includes
		this.dirStack = [ '' ];

		// Token cursor (swapped during Include recursion)
		this.stream = null;

		this._warnedUnknown = new Set();

	}

	/**
	 * Parse a top-level pbrt source.
	 * @param {string|Uint8Array} src - bytes are preferred; a scene file can be larger
	 *        than the longest string JavaScript will build.
	 * @param {string} [baseDir] - directory of the source file, for Include paths
	 * @returns {object} IR
	 */
	async parse( src, baseDir = '' ) {

		this.dirStack = [ baseDir ];
		await this._run( new TokenStream( src ) );
		if ( this._movedShapes ) this.ir.shapes = this.ir.shapes.filter( Boolean );
		// Grown by doubling: up to half of every list is spare, 240 MB at 9M placements.
		for ( const list of this.ir.instances.values() ) {

			list.matrices = resized( list.matrices, list.count * 16 );
			if ( list.matricesEnd ) list.matricesEnd = resized( list.matricesEnd, list.count * 16 );

		}

		return this.ir;

	}

	// ── token helpers ──────────────────────────────────────────────

	/** Record one placement, copying the CTM straight into the template's matrix buffer. */
	_addInstance( name, m = this.ctm ) {

		if ( this.ir.instanceCount >= this.maxPlacements ) {

			this.ir.skippedInstances ++;
			return;

		}

		let list = this.ir.instances.get( name );
		if ( ! list ) this.ir.instances.set( name, list = { name, count: 0, matrices: new Float32Array( 16 * 32 ), matricesEnd: null } );

		const need = ( list.count + 1 ) * 16;
		if ( need > list.matrices.length ) {

			const length = Math.max( need, list.matrices.length * 2 );
			list.matrices = resized( list.matrices, length );
			if ( list.matricesEnd ) list.matricesEnd = resized( list.matricesEnd, length );

		}

		const o = list.count * 16;
		for ( let i = 0; i < 16; i ++ ) list.matrices[ o + i ] = m[ i ];

		// Allocated once a placement of this template moves.
		const end = this._ctmEndSnapshot();
		if ( end && ! list.matricesEnd ) list.matricesEnd = list.matrices.slice();
		if ( list.matricesEnd ) {

			const e = end || m;
			for ( let i = 0; i < 16; i ++ ) list.matricesEnd[ o + i ] = e[ i ];

		}

		list.count ++;
		this.ir.instanceCount ++;

	}

	/**
	 * The CTM as the IR should hold it. Consumers treat it as read-only, so consecutive
	 * shapes under one transform share a single copy — Moana's ground cover emits five
	 * million shapes without touching the CTM between them.
	 */
	_ctmSnapshot() {

		if ( this._ctmSource !== this.ctm ) {

			this._ctmSource = this.ctm;
			this._ctmValue = this.ctm.slice();

		}

		return this._ctmValue;

	}

	/** The end-of-shutter CTM when it differs from the start one, else null. */
	_ctmEndSnapshot() {

		if ( this.ctmEnd === null || sameMatrix( this.ctmEnd, this.ctm ) ) return null;
		this.ir.hasMotion = true;
		return this.ctmEnd.slice();

	}

	/** Right-multiply `m` into whichever CTMs ActiveTransform selects. */
	_concat( m ) {

		if ( this.activeTransform === BOTH && this.ctmEnd === null ) {

			this.ctm = M.multiply( this.ctm, m );
			return;

		}

		const end = this.ctmEnd ?? this.ctm;
		this.ctmEnd = this.activeTransform & END ? M.multiply( end, m ) : end;
		if ( this.activeTransform & START ) this.ctm = M.multiply( this.ctm, m );

	}

	/** Replace whichever CTMs ActiveTransform selects. */
	_setCTM( m ) {

		if ( this.activeTransform === BOTH ) {

			this.ctm = m;
			this.ctmEnd = null;
			return;

		}

		const end = this.ctmEnd ?? this.ctm;
		this.ctmEnd = this.activeTransform & END ? m : end;
		if ( this.activeTransform & START ) this.ctm = m;

	}

	_pushGraphicsState() {

		this.attributeStack.push( {
			ctm: this.ctm,
			ctmEnd: this.ctmEnd,
			activeTransform: this.activeTransform,
			material: this.state.material,
			areaLight: this.state.areaLight,
			reverseOrientation: this.state.reverseOrientation,
			interior: this.state.interior,
			exterior: this.state.exterior,
			attributes: this.state.attributes
		} );

	}

	_popGraphicsState() {

		const s = this.attributeStack.pop();
		if ( ! s ) return;
		this.ctm = s.ctm;
		this.ctmEnd = s.ctmEnd;
		this.activeTransform = s.activeTransform;
		this.state = { material: s.material, areaLight: s.areaLight, reverseOrientation: s.reverseOrientation, interior: s.interior, exterior: s.exterior, attributes: s.attributes };

	}

	_peek() {

		return this.stream.peek();

	}

	_next() {

		return this.stream.next();

	}

	_expectNumber( what ) {

		const t = this._next();
		if ( ! t || t.type !== TokenType.NUMBER ) {

			throw new Error( `PBRT parser: expected number for ${what}, got ${t ? t.value : 'EOF'}` );

		}

		return t.value;

	}

	_expectString( what ) {

		const t = this._next();
		if ( ! t || t.type !== TokenType.STRING ) {

			throw new Error( `PBRT parser: expected string for ${what}, got ${t ? t.value : 'EOF'}` );

		}

		return t.value;

	}

	_readNumbers( count ) {

		const out = [];
		for ( let i = 0; i < count; i ++ ) out.push( this._expectNumber( 'matrix/transform' ) );
		return out;

	}

	/**
	 * Reads a `[ ... ]` bracketed list of numbers (transforms use this form,
	 * but pbrt also accepts the 16 bare numbers without brackets).
	 */
	_readBracketedOrBareNumbers( count ) {

		if ( this._peek() && this._peek().type === TokenType.LBRACKET ) {

			this._next(); // [
			const out = [];
			while ( this._peek() && this._peek().type !== TokenType.RBRACKET ) {

				out.push( this._expectNumber( 'transform element' ) );

			}

			this._next(); // ]
			return out;

		}

		return this._readNumbers( count );

	}

	/**
	 * Parse a pbrt parameter list: a run of `"type name" value(s)` pairs.
	 * Stops when the next token is not a declarator string.
	 * @returns {Object<string, {type:string, value:Array}>}
	 */
	_parseParams() {

		const params = {};

		while ( this._peek() && this._peek().type === TokenType.STRING ) {

			const decl = this._next().value.trim().split( /\s+/ );
			const type = decl[ 0 ];
			const name = decl[ 1 ] !== undefined ? decl[ 1 ] : decl[ 0 ];

			const value = this._parseParamValue( type );
			params[ name ] = { type, value };
			if ( type === 'spectrum' && value.length === 1 && typeof value[ 0 ] === 'string' && ! NAMED_SPECTRUM.test( value[ 0 ] ) ) {

				this.ir.spectrumFiles.push( params[ name ] );

			}

		}

		return params;

	}

	/** Read a single parameter value: a bracketed array or one bare token. */
	_parseParamValue( declaredType ) {

		const bracketed = this._peek() && this._peek().type === TokenType.LBRACKET;
		if ( bracketed ) this._next();

		const more = () => {

			const t = this._peek();
			return bracketed ? t && t.type !== TokenType.RBRACKET : false;

		};

		if ( ! bracketed ) return [ this._coerceValueToken( this._next() ) ];

		// A long all-number list goes typed; a short one does not. See TYPED_ARRAY_THRESHOLD.
		if ( this._peek() && this._peek().type === TokenType.NUMBER ) {

			const small = [];
			while ( more() && small.length < TYPED_ARRAY_THRESHOLD ) {

				const t = this._next();
				if ( t.type !== TokenType.NUMBER ) return this._finishMixedValue( small, small.length, t );
				small.push( t.value );

			}

			if ( ! more() ) {

				this._next(); // ]
				return small;

			}

			const Storage = NUMERIC_STORAGE[ declaredType ] || Float64Array;
			let buf = new Storage( TYPED_ARRAY_THRESHOLD * 4 );
			buf.set( small );
			let n = small.length;

			while ( more() ) {

				const t = this._next();
				if ( t.type !== TokenType.NUMBER ) return this._finishMixedValue( buf, n, t );
				if ( n === buf.length ) buf = resized( buf, buf.length * 2 );

				buf[ n ++ ] = t.value;

			}

			this._next(); // ]
			return n === buf.length ? buf : resized( buf, n );

		}

		const out = [];
		while ( more() ) out.push( this._coerceValueToken( this._next() ) );
		this._next(); // ]
		return out;

	}

	/** A list that started numeric but turned out to be mixed — finish it as a plain array. */
	_finishMixedValue( buf, n, pending ) {

		const out = [];
		for ( let i = 0; i < n; i ++ ) out.push( buf[ i ] );
		out.push( this._coerceValueToken( pending ) );
		while ( this._peek() && this._peek().type !== TokenType.RBRACKET ) {

			out.push( this._coerceValueToken( this._next() ) );

		}

		this._next(); // ]
		return out;

	}

	_coerceValueToken( t ) {

		if ( ! t ) throw new Error( 'PBRT parser: unexpected EOF in parameter value' );
		if ( t.type === TokenType.NUMBER ) return t.value;
		if ( t.type === TokenType.STRING ) return t.value;
		if ( t.type === TokenType.WORD ) {

			if ( t.value === 'true' ) return true;
			if ( t.value === 'false' ) return false;
			return t.value;

		}

		throw new Error( `PBRT parser: unexpected token in parameter value: ${t.type}` );

	}

	// ── main directive loop ────────────────────────────────────────

	async _run( stream ) {

		// Save/restore so Include can recurse on a fresh stream.
		const saved = this.stream;
		this.stream = stream;

		for ( let t = this._next(); t !== null; t = this._next() ) {

			if ( t.type !== TokenType.WORD ) {

				throw new Error( `PBRT parser: expected directive, got ${t.type} ${t.value ?? ''}` );

			}

			if ( INCLUDE_SIDE_EFFECTS.has( t.value ) ) this._effects ++;

			// Only Include suspends; every other directive returns undefined and the loop
			// stays synchronous, so an await per token is not paid.
			const pending = this._directive( t.value );
			if ( pending !== undefined ) await pending;

		}

		this.stream = saved;

	}

	_directive( name ) {

		switch ( name ) {

			// ── transforms ──
			case 'Identity': this._setCTM( M.identity() ); break;
			case 'Translate': {

				const [ x, y, z ] = this._readNumbers( 3 );
				this._concat( M.translate( x, y, z ) );
				break;

			}

			case 'Scale': {

				const [ x, y, z ] = this._readNumbers( 3 );
				this._concat( M.scale( x, y, z ) );
				break;

			}

			case 'Rotate': {

				const [ angle, x, y, z ] = this._readNumbers( 4 );
				this._concat( M.rotate( angle, x, y, z ) );
				break;

			}

			case 'LookAt': {

				const v = this._readNumbers( 9 );
				const camToWorld = M.lookAtCameraToWorld(
					[ v[ 0 ], v[ 1 ], v[ 2 ] ], [ v[ 3 ], v[ 4 ], v[ 5 ] ], [ v[ 6 ], v[ 7 ], v[ 8 ] ]
				);
				// pbrt sets CTM to world-to-camera = inverse(cameraToWorld).
				this._concat( M.invert( camToWorld ) );
				break;

			}

			case 'Transform': {

				this._setCTM( this._readBracketedOrBareNumbers( 16 ) );
				break;

			}

			case 'ConcatTransform': {

				this._concat( this._readBracketedOrBareNumbers( 16 ) );
				break;

			}

			// Both ends, whatever ActiveTransform says — as pbrt does.
			case 'CoordinateSystem': this.coordSystems.set( this._expectString( 'CoordinateSystem' ), { ctm: this.ctm, ctmEnd: this.ctmEnd } ); break;
			case 'CoordSysTransform': {

				const csName = this._expectString( 'CoordSysTransform' );
				const cs = this.coordSystems.get( csName );
				if ( cs ) {

					this.ctm = cs.ctm;
					this.ctmEnd = cs.ctmEnd;

				} else this._warnOnce( `coordsys:${csName}`, `CoordSysTransform: no coordinate system named "${csName}"` );

				break;

			}

			// ── scene-wide options ──
			case 'Camera': {

				const type = this._expectString( 'Camera type' );
				const params = this._parseParams();
				// Camera-to-world is the inverse of the CTM at the Camera directive.
				this.ir.camera = { type, params, cameraToWorld: M.invert( this.ctm ) };
				const end = this._ctmEndSnapshot();
				if ( end ) this.ir.camera.cameraToWorldEnd = M.invert( end );
				// pbrt names it: `CoordSysTransform "camera"` places what follows in camera space.
				this.coordSystems.set( 'camera', { ctm: this.ir.camera.cameraToWorld, ctmEnd: this.ctmEnd ? M.invert( this.ctmEnd ) : null } );
				break;

			}

			case 'Film': {

				const type = this._expectString( 'Film type' );
				const params = this._parseParams();
				this._translate( params, `${name} ${type}`, () => {

					this.ir.film = {
						xresolution: this._num( param( params, 'xresolution' ), 1280 ),
						yresolution: this._num( param( params, 'yresolution' ), 720 ),
						resolutionGiven: Boolean( params.xresolution || params.yresolution ),
						filename: this._str( param( params, 'filename' ), null ),
						iso: this._num( param( params, 'iso' ), 100 ),
						whiteBalance: this._num( param( params, 'whitebalance' ), 0 ),
						sensor: this._str( param( params, 'sensor' ), 'cie1931' ),
						maxcomponentvalue: this._num( param( params, 'maxcomponentvalue' ), Infinity ),
					};
					// A camera's response curves are not modelled; its white balance is (PBRTSceneBuilder renderRequest).
					if ( this.ir.film.sensor !== 'cie1931' ) approximated( params, 'sensor' );

				} );
				break;

			}

			// What the scene asks the renderer for; reported, not applied (PBRTSceneBuilder renderRequest).
			case 'Integrator': {

				const type = this._expectString( 'Integrator type' );
				const params = this._parseParams();
				this._translate( params, `${name} ${type}`, () => {

					this.ir.integrator = { type };
					if ( params.maxdepth ) this.ir.integrator.maxdepth = this._num( param( params, 'maxdepth' ), 5 );
					if ( REGULARIZING_INTEGRATORS.has( type ) && params.regularize ) {

						const on = this._num( param( params, 'regularize' ), false );
						this.ir.integrator.regularize = on === true || on === 'true';

					}

					// sppm's first search radius, in scene units.
					if ( type === 'sppm' && params.radius ) this.ir.integrator.radius = this._num( param( params, 'radius' ), 1 );

				} );
				break;

			}

			case 'Sampler': {

				const type = this._expectString( 'Sampler type' );
				const params = this._parseParams();
				this._translate( params, `${name} ${type}`, () => {

					if ( params.pixelsamples ) this.ir.sampler = { pixelsamples: this._num( param( params, 'pixelsamples' ), 16 ) };

				} );
				break;

			}

			// The box, triangle and Gaussian filters are the engine's (PBRTSceneBuilder renderRequest); pbrt-v4's radius defaults.
			case 'PixelFilter': {

				const type = this._peek()?.type === TokenType.STRING ? this._next().value : 'gaussian';
				const params = this._parseParams();
				this._translate( params, `${name} ${type}`, () => {

					// One it does not draw (Mitchell, Lanczos): the plain pixel, its parameters reported.
					this.ir.pixelFilter = null;
					if ( ! Object.hasOwn( PIXEL_FILTER_RADIUS, type ) ) return;
					const radius = this._num( param( params, 'xradius' ), PIXEL_FILTER_RADIUS[ type ] );
					// One radius for both axes: a different y radius takes x's.
					if ( this._num( param( params, 'yradius' ), radius ) !== radius ) approximated( params, 'yradius' );
					// The engine's Gaussian has σ = radius / 3, pbrt's 0.5 at its default 1.5: another σ is approximated (reported on
					// the parameter the file gives, σ or the radius).
					if ( type === 'gaussian' && Math.abs( this._num( param( params, 'sigma' ), 0.5 ) - radius / 3 ) > 1e-6 ) approximated( params, params.sigma ? 'sigma' : 'xradius' );
					this.ir.pixelFilter = { type, radius };

				} );
				break;

			}

			// Consumed for completeness; not used by the engine.
			case 'Filter':
			case 'Accelerator':
			case 'ColorSpace': {

				const type = this._peek()?.type === TokenType.STRING ? this._next().value : '';
				this._translate( this._parseParams(), `${name} ${type}` );
				break;

			}

			// `Option "type name" value`: one parameter, no type before it.
			case 'Option': this._translate( this._parseParams(), name ); break;

			// ── world block ──
			case 'WorldBegin':
				this.ctm = M.identity();
				this.ctmEnd = null;
				this.coordSystems.set( 'world', { ctm: this.ctm, ctmEnd: null } );
				this.activeTransform = BOTH;
				// pbrt's WorldBegin resets the transform only: attributes set before it carry in.
				this.state = { material: null, areaLight: null, reverseOrientation: false, interior: null, exterior: null, attributes: this.state.attributes };
				break;
			case 'WorldEnd': break; // legacy v3

			case 'AttributeBegin': this._pushGraphicsState(); break;
			case 'AttributeEnd': this._popGraphicsState(); break;

			// pbrt-v4 reads the deprecated pair as AttributeBegin/End: the whole graphics state, not only the transform (v3).
			case 'TransformBegin': this._pushGraphicsState(); break;
			case 'TransformEnd': this._popGraphicsState(); break;

			case 'ReverseOrientation': this.state.reverseOrientation = ! this.state.reverseOrientation; break;

			// Defaults for what follows in this attribute block: a directive's own parameters win, then the latest Attribute.
			case 'Attribute': {

				const target = this._expectString( 'Attribute target' );
				const params = this._parseParams();
				if ( ! ATTRIBUTE_TARGETS.has( target ) ) {

					this._warn( `Attribute "${target}" is not a target pbrt knows (shape, light, material, medium, texture) — ignored` );
					break;

				}

				const set = new Map( this.state.attributes?.[ target ] );
				for ( const key in params ) {

					const record = { label: `${name} ${target}`, name: key, read: false };
					this.usage?.attribute( record );
					set.set( key, { ...params[ key ], fromAttribute: record } );

				}

				this.state.attributes = { ...this.state.attributes, [ target ]: set };
				break;

			}

			case 'ActiveTransform': {

				const t = this._next();
				const which = t?.value;
				if ( which === 'StartTime' ) this.activeTransform = START;
				else if ( which === 'EndTime' ) this.activeTransform = END;
				else if ( which === 'All' ) this.activeTransform = BOTH;
				else this._warn( `ActiveTransform "${which}" not recognised` );
				break;

			}

			case 'TransformTimes': {

				const [ start, end ] = this._readNumbers( 2 );
				this.ir.transformTimes = { start, end };
				break;

			}

			case 'MediumInterface': {

				// "interior" "exterior"; a single name is both.
				const interior = this._peek()?.type === TokenType.STRING ? this._next().value : '';
				const exterior = this._peek()?.type === TokenType.STRING ? this._next().value : interior;
				this.state.interior = interior || null;
				this.state.exterior = exterior || null;
				break;

			}

			case 'MakeNamedMedium': {

				const mediumName = this._expectString( 'MakeNamedMedium name' );
				this.ir.media.set( mediumName, this._withAttributes( 'medium', this._parseParams() ) );
				this.ir.mediumTransforms.set( mediumName, this.ctm.slice() );
				break;

			}

			// ── materials ──
			case 'Material': {

				const type = this._expectString( 'Material type' );
				const params = this._withAttributes( 'material', this._parseParams() );
				this.state.material = { type, params };
				break;

			}

			case 'MakeNamedMaterial': {

				const matName = this._expectString( 'MakeNamedMaterial name' );
				const params = this._withAttributes( 'material', this._parseParams() );
				const type = this._str( params.type, 'diffuse' );
				this.ir.namedMaterials.set( matName, { type, params } );
				break;

			}

			case 'NamedMaterial': {

				const ref = this._expectString( 'NamedMaterial name' );
				const def = this.ir.namedMaterials.get( ref );
				this.state.material = def || { type: 'diffuse', params: {}, _missingRef: ref };
				if ( ! def ) this._warn( `NamedMaterial "${ref}" referenced before definition` );
				break;

			}

			case 'Texture': {

				const texName = this._expectString( 'Texture name' );
				const dataType = this._expectString( 'Texture data type' ); // float | spectrum
				const texClass = this._expectString( 'Texture class' ); // imagemap | scale | ...
				const params = this._withAttributes( 'texture', this._parseParams() );
				const def = { dataType, class: texClass, params };
				if ( this._str( params.mapping, 'uv' ) !== 'uv' || texClass === 'directionmix' || SOLID_TEXTURES.has( texClass ) ) def.ctm = this._ctmSnapshot();
				this.ir.namedTextures.set( texName, def );
				break;

			}

			// ── lights ──
			case 'AreaLightSource': {

				const type = this._expectString( 'AreaLightSource type' );
				const params = this._withAttributes( 'light', this._parseParams() );
				this.state.areaLight = { type, params };
				break;

			}

			case 'LightSource': {

				const type = this._expectString( 'LightSource type' );
				const params = this._withAttributes( 'light', this._parseParams() );
				if ( this.ctmEnd !== null && ! sameMatrix( this.ctmEnd, this.ctm ) ) this._warnOnce( 'animated-light', 'animated LightSource transforms are not supported — using the start transform' );
				this.ir.lights.push( { type, params, ctm: this._ctmSnapshot() } );
				break;

			}

			// ── geometry ──
			case 'Shape': {

				const type = this._expectString( 'Shape type' );
				const params = this._withAttributes( 'shape', this._parseParams() );
				// pbrt: a shape of alpha 0 is never hit, and an area light on it emits nothing.
				const alpha = params.alpha;
				if ( alpha?.type === 'float' && alpha.value[ 0 ] <= 0 ) break;
				const shape = {
					type,
					params,
					ctm: this._ctmSnapshot(),
					material: this.state.material,
					areaLight: this.state.areaLight,
					reverseOrientation: this.state.reverseOrientation,
					interior: this.state.interior,
					exterior: this.state.exterior
				};
				const end = this.currentObject === null ? this._ctmEndSnapshot() : null;
				if ( end ) shape.ctmEnd = end;
				else if ( this.currentObject !== null && this.ctmEnd !== null && ! sameMatrix( this.ctmEnd, this.ctm ) ) {

					this._warnOnce( 'animated-template', 'animated transforms inside ObjectBegin are not supported — using the start transform' );

				}

				this._emitShape( shape );
				break;

			}

			// ── instancing ──
			case 'ObjectBegin': {

				const objName = this._expectString( 'ObjectBegin name' );
				// pbrt implicitly pushes graphics state.
				this._pushGraphicsState();
				this.currentObject = objName;
				if ( ! this.ir.objects.has( objName ) ) this.ir.objects.set( objName, [] );
				break;

			}

			case 'ObjectEnd': {

				this.currentObject = null;
				this._popGraphicsState();
				break;

			}

			case 'ObjectInstance': {

				const objName = this._expectString( 'ObjectInstance name' );
				this._addInstance( objName );
				break;

			}

			// ── file inclusion ──
			case 'Include':
			case 'Import': {

				const path = this._expectString( name );
				return this._include( path );

			}

			default:
				this._warnUnknown( name );
				// Best effort, to stay in sync: its type name and any bare values, then its parameter list.
				this._skipArguments();
				this._translate( this._parseParams(), name );
				break;

		}

	}

	// ── directive support ──────────────────────────────────────────

	_emitShape( shape ) {

		// pbrt keeps a template shape's whole transform and puts each placement's on top of it,
		// whatever the transform was at ObjectBegin (kroken defines under one and places at Identity).
		const list = this.currentObject !== null ? this.ir.objects.get( this.currentObject ) : this.ir.shapes;
		if ( this._batchCurve( list, shape ) ) return;
		list.push( shape );

	}

	/**
	 * A one-segment `curve` like the shape before it (same state, kind and size) joins it as a `CurveBatch`: hair writes a
	 * strand a directive, 3.3M of them in pbrt's curly-hair, at 1.2 KB a shape object. A batch never spans an Include,
	 * so a repeated include's shapes stay its own.
	 * @returns {boolean} whether it was batched
	 */
	_batchCurve( list, shape ) {

		const key = shape.type === 'curve' ? curveKey( shape ) : null;
		const last = list[ list.length - 1 ];
		if ( key === null || ! last || last !== this._lastCurve || last.batch?.count >= CURVE_BATCH_MAX ) {

			this._lastCurve = key === null ? null : shape;
			return false;

		}

		const same = last.ctm === shape.ctm && last.material === shape.material && last.areaLight === null && shape.areaLight === null &&
			last.reverseOrientation === shape.reverseOrientation && last.interior === shape.interior && last.exterior === shape.exterior &&
			! last.ctmEnd && ! shape.ctmEnd && ( last.batch ? last.batch.key : curveKey( last ) ) === key;
		if ( ! same ) {

			this._lastCurve = shape;
			return false;

		}

		if ( ! last.batch ) {

			last.batch = new CurveBatch( key, last.params );
			last.batch.add( last.params );
			last.params = last.batch.params;

		}

		last.batch.add( shape.params );
		return true;

	}

	async _include( path ) {

		this._lastCurve = null;
		const dir = this.dirStack[ this.dirStack.length - 1 ];
		const key = this._includeKey( path, dir );
		if ( key !== null && this._placeRepeat( key, path ) ) return;

		const source = await this.resolveInclude( path, dir );
		if ( source == null ) {

			this._warn( `Include target not found: ${path}` );
			return;

		}

		const before = key === null ? null : this._includeState();
		const childDir = path.includes( '/' ) ? path.slice( 0, path.lastIndexOf( '/' ) ) : '';
		this.dirStack.push( childDir );
		try {

			await this._run( new TokenStream( source ) );

		} finally {

			this._lastCurve = null;
			this.dirStack.pop();
			// Depth-first, so only the open chain is live. Releasing here is what keeps a
			// multi-gigabyte scene's text from all being resident at once; a file included
			// again is simply resolved again.
			this.releaseInclude?.( path, dir, source );

		}

		if ( before && this._sameIncludeState( before ) && ! this._includes.has( key ) ) {

			this._includes.set( key, { start: before.shapes, end: this.ir.shapes.length, ctm: before.ctm.slice(), template: null } );

		}

	}

	/** Null when this include cannot be reused: inside an object, moving, or emitting light. */
	_includeKey( path, dir ) {

		if ( ! this.instanceIncludes || this.currentObject !== null ) return null;
		if ( this.ctmEnd !== null || this.activeTransform !== BOTH || this.state.areaLight ) return null;
		return `${dir}\0${path}\0${this._stateId( this.state.material )}\0${this.state.reverseOrientation}\0${this.state.interior}\0${this.state.exterior}\0${this._stateId( this.state.attributes )}`;

	}

	_stateId( object ) {

		if ( ! object ) return 0;
		let id = this._stateIds.get( object );
		if ( id === undefined ) this._stateIds.set( object, id = this._nextStateId ++ );
		return id;

	}

	_includeState() {

		return {
			shapes: this.ir.shapes.length,
			effects: this._effects,
			ctm: this.ctm,
			attributes: this.attributeStack.length,
			material: this.state.material,
			reverseOrientation: this.state.reverseOrientation,
			interior: this.state.interior,
			exterior: this.state.exterior
		};

	}

	_sameIncludeState( before ) {

		return this._effects === before.effects && this.ctmEnd === null && this.activeTransform === BOTH &&
			sameMatrix( this.ctm, before.ctm ) && this.attributeStack.length === before.attributes &&
			this.state.material === before.material &&
			this.state.areaLight === null && this.state.reverseOrientation === before.reverseOrientation &&
			this.state.interior === before.interior && this.state.exterior === before.exterior;

	}

	/**
	 * Place a repeated include as another instance of the shapes its first reading made,
	 * turning those into a template the first time. False when they can no longer be moved.
	 */
	_placeRepeat( key, path ) {

		const record = this._includes.get( key );
		if ( ! record ) return false;

		if ( record.template === null ) {

			const { start, end } = record;
			if ( end === start || this.ir.instanceCount + 2 > this.maxPlacements ) return false;
			for ( let k = start; k < end; k ++ ) if ( ! this.ir.shapes[ k ] ) {

				this._includes.delete( key );
				return false;

			}

			const name = `${path}#${this.ir.objects.size}`;
			const inverse = M.invert( record.ctm );
			const template = [];
			let ctm = null, relative = null;
			for ( let k = start; k < end; k ++ ) {

				const shape = this.ir.shapes[ k ];
				if ( shape.ctm !== ctm ) relative = M.multiply( inverse, ctm = shape.ctm );
				shape.relativeCTM = relative;
				template.push( shape );
				this.ir.shapes[ k ] = null;

			}

			this.ir.objects.set( name, template );
			this._addInstance( name, record.ctm );
			record.template = name;
			this._movedShapes = true;

		}

		this._addInstance( record.template );
		return true;

	}

	/**
	 * A directive's parameters with the attribute block's defaults for `target` it does not set itself. Each directive
	 * gets its own copy of an array: the builder frees a shape's arrays once it has merged them.
	 */
	_withAttributes( target, params ) {

		const defaults = this.state.attributes?.[ target ];
		if ( defaults ) for ( const [ key, value ] of defaults ) {

			if ( ! ( key in params ) ) params[ key ] = ArrayBuffer.isView( value.value ) ? { ...value, value: value.value.slice() } : value;

		}

		return params;

	}

	/** Runs `read` over a directive's parameters, and counts what it leaves unread: all of them by default. */
	_translate( params, label, read = () => {} ) {

		return this.usage ? this.usage.translate( params, label, read ) : read();

	}

	/** Skips up to the next directive or parameter declarator ("type name": two words, where a type name is one). */
	_skipArguments() {

		for ( let t = this._peek(); t && ( t.type !== TokenType.WORD || t.value === 'true' || t.value === 'false' ); t = this._peek() ) {

			if ( t.type === TokenType.STRING && /\s/.test( t.value.trim() ) ) return;
			this._next();

		}

	}

	// ── param coercion helpers ─────────────────────────────────────

	_num( p, dflt ) {

		return p && p.value.length ? p.value[ 0 ] : dflt;

	}

	_str( p, dflt ) {

		return p && p.value.length ? p.value[ 0 ] : dflt;

	}

	// ── diagnostics ────────────────────────────────────────────────

	_warn( msg ) {

		this.ir.warnings.push( msg );

	}

	_warnOnce( key, msg ) {

		if ( this._warnedUnknown.has( key ) ) return;
		this._warnedUnknown.add( key );
		this._warn( msg );

	}

	_warnUnknown( name ) {

		if ( this._warnedUnknown.has( name ) ) return;
		this._warnedUnknown.add( name );
		this._warn( `Unsupported directive ignored: ${name}` );

	}

}

/** Convenience: parse a string into IR with no Include support. */
export function parsePBRT( src, opts ) {

	return new PBRTParser( opts ).parse( src );

}
