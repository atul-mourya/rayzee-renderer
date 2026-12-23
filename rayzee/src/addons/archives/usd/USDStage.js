/**
 * USD composition over files read on demand: layer stacks (sublayers), references, payloads, inherits, specializes
 * and variant sets, composed one prim at a time. A composed prim keeps the tree of sites its opinions come from —
 * one node per layer stack and arc, strongest first, as OpenUSD's prim index does — and reads values, children and
 * relationship targets through it, each node mapping the paths it authors into the stage's namespace.
 */

import { composeListOps, composeTimes, parseUSDC, SAME_TIME } from './USDLayer.js';
import { Timeline, typeBlend } from './USDMotion.js';
import { parseUSDA } from './USDText.js';
import { materialXToUSDA, materialXIncludes } from './MaterialX.js';

const RANK = { local: 0, inherit: 1, variant: 2, reference: 3, payload: 4, specialize: 5 };
const MAX_CONNECTION_HOPS = 32;
// Arcs followed for one prim, past which its classes are followed no further out, and at twice as many nothing more is
// composed. Sixteen assets in one another, each of a class, take under 200; files full of loops never end.
const MAX_ARCS = 4096;

const MATERIALX_INCLUDE_DEPTH = 8;

function parseLayer( bytes, path ) {

	const crate = bytes.length >= 8 && bytes[ 0 ] === 0x50 && bytes[ 1 ] === 0x58 && bytes[ 2 ] === 0x52 && bytes[ 3 ] === 0x2D
		&& bytes[ 4 ] === 0x55 && bytes[ 5 ] === 0x53 && bytes[ 6 ] === 0x44 && bytes[ 7 ] === 0x43;
	if ( ! crate ) return parseUSDA( new TextDecoder().decode( bytes ), path );
	const whole = bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength;
	return parseUSDC( whole ? bytes.buffer : bytes.slice().buffer, path );

}

function normalize( path ) {

	const out = [];
	for ( const part of path.replace( /\\/g, '/' ).split( '/' ) ) {

		if ( part === '' || part === '.' ) continue;
		if ( part === '..' ) out.pop();
		else out.push( part );

	}

	return out.join( '/' );

}

const dirOf = path => ( path.includes( '/' ) ? path.slice( 0, path.lastIndexOf( '/' ) ) : '' );

export class USDFiles {

	/** `omitted`: files there but not read, those of the parts left out of a partial load. */
	constructor( paths, read, { omitted = [] } = {} ) {

		this.read = read;
		this.exact = new Map();
		this.lower = new Map();
		this.byName = new Map();
		this.omitted = new Set( omitted.map( path => normalize( path ).toLowerCase() ) );
		for ( const path of paths ) {

			const key = normalize( path );
			this.exact.set( key, path );
			this.lower.set( key.toLowerCase(), path );
			const name = key.split( '/' ).pop().toLowerCase();
			const bucket = this.byName.get( name );
			if ( bucket ) bucket.push( path );
			else this.byName.set( name, [ path ] );

		}

	}

	isOmitted( asset, from = '' ) {

		return this.omitted.has( this.key( asset, from ).toLowerCase() );

	}

	key( asset, from ) {

		const clean = asset.replace( /\\/g, '/' );
		return normalize( clean.startsWith( '/' ) ? clean : `${dirOf( from )}/${clean}` );

	}

	resolve( asset, from = '' ) {

		if ( ! asset ) return null;
		const clean = asset.replace( /\\/g, '/' );
		const key = this.key( asset, from );
		const hit = this.exact.get( key ) ?? this.lower.get( key.toLowerCase() );
		if ( hit ) return hit;
		const tail = normalize( clean ).toLowerCase();
		const bucket = this.byName.get( tail.split( '/' ).pop() ) ?? [];
		const suffix = bucket.filter( p => normalize( p ).toLowerCase().endsWith( `/${tail}` ) );
		return suffix.length === 1 ? suffix[ 0 ] : null;

	}

}

const identity = path => path;

/** Paths under `src` moved under `dst`, then through `next`; other paths only through `next`. */
function prefixMap( src, dst, next ) {

	if ( src === dst ) return next;
	return path => {

		if ( path === src ) return next( dst );
		const c = path.charCodeAt( src.length );
		if ( path.startsWith( src ) && ( c === 47 || c === 46 || c === 123 ) ) return next( dst + path.slice( src.length ) );
		return next( path );

	};

}

const childPath = ( parent, name ) => ( parent === '/' ? `/${name}` : `${parent}/${name}` );

/** Whether a path is another or lies below it. */
const nestedIn = ( path, above ) => path === above || path.startsWith( above === '/' ? above : `${above}/` );

const NONE = [];

class Node {

	/**
	 * `parent`: the node it is under, or the one whose arc it is being composed for; `time`: from the stack's time codes to
	 * the stage's.
	 */
	constructor( stack, path, map, arc, depth, parent = null, time = SAME_TIME ) {

		this.stack = stack;
		this.path = path;
		this.map = map;
		this.arc = arc;
		this.depth = depth;
		this.time = time;
		this.parent = parent;
		this.target = null; // the path its arc names, and the one it hangs from
		this.site = null;
		this.classes = NONE; // the paths of the classes it follows, with specs or without: `[ path, arc, depth ]`
		this.specs = [];
		this.layers = [];
		this.children = [];
		this.choice = null;
		this.doneSets = null;

	}

	/** Children stay in strength order: by arc, then the arc authored deeper in namespace first. */
	add( child ) {

		const rank = RANK[ child.arc ];
		let i = this.children.length;
		while ( i > 0 ) {

			const c = this.children[ i - 1 ];
			const r = RANK[ c.arc ];
			if ( r < rank || ( r === rank && c.depth >= child.depth ) ) break;
			i --;

		}

		this.children.splice( i, 0, child );
		child.parent = this;

	}

	/** Whether it is there for a class the prim `depth` down inherits itself, not one above it. */
	inherited( depth ) {

		for ( let node = this; node; node = node.parent ) if ( node.arc === 'inherit' && node.depth >= depth ) return true;
		return false;

	}

	/** Whether an arc from here to `path` comes back to itself: a site it is composed for lies on that path, as OpenUSD has it. */
	cycles( stack, path ) {

		for ( let node = this; node; node = node.parent ) if ( node.stack.id === stack.id && ( nestedIn( node.path, path ) || nestedIn( path, node.path ) ) ) return true;
		return false;

	}

}

const rateOf = layer => layer.meta.timeCodesPerSecond ?? layer.meta.framesPerSecond ?? 24;

/** Between two layers' time codes: OpenUSD keeps the seconds where their rates differ. */
const rateChange = ( to, from ) => ( rateOf( to ) === rateOf( from ) ? SAME_TIME : [ 0, rateOf( to ) / rateOf( from ) ] );

const hasArcs = node => node.specs.some( spec => spec.arcs );

/** The sites of `name` under a node's sites, its arcs not yet added; null when there are none (most lookups). */
function siteNode( parent, name ) {

	let node = null;
	for ( let k = 0; k < parent.specs.length; k ++ ) {

		const spec = parent.specs[ k ].child( name );
		if ( spec ) {

			node ??= nodeUnder( parent, name );
			node.specs.push( spec );
			node.layers.push( parent.layers[ k ] );

		}

	}

	for ( const sub of parent.children ) {

		const child = siteNode( sub, name );
		if ( ! child ) continue;
		node ??= nodeUnder( parent, name );
		node.children.push( child );
		child.parent = node;

	}

	return node;

}

/** Takes out of a tree the sites the one `node` is in has already: an asset's own opinions are no stronger for a class. */
function dropKnown( sub, node ) {

	const known = new Map();
	for ( const { stack, path, choice } of strength( node ) ) {

		if ( ! known.has( stack.id ) ) known.set( stack.id, new Set() );
		known.get( stack.id ).add( `${path}{${choice}` );

	}

	for ( const at of strength( sub ) ) if ( known.get( at.stack.id )?.has( `${at.path}{${at.choice}` ) ) at.specs = at.layers = [];

}

function nodeUnder( parent, name ) {

	const node = new Node( parent.stack, childPath( parent.path, name ), parent.map, parent.arc, parent.depth, parent.parent, parent.time );
	node.choice = parent.choice;
	node.target = parent.target;
	node.site = parent.site;
	if ( parent.classes.length ) node.classes = parent.classes.map( ( [ path, arc, depth ] ) => [ childPath( path, name ), arc, depth ] );
	return node;

}

/**
 * A node and everything under it, strongest first. What anything in it specializes is weaker than all the rest, the
 * scene's own before that of the assets it brings in.
 */
function strength( root ) {

	const out = [], last = [ root ];
	let special;
	const visit = ( node ) => {

		out.push( node );
		for ( const child of node.children ) if ( child.arc === 'specialize' ) special = true; else visit( child );

	};

	// A variant's own ahead of the prim's it is of, as its other opinions' are not: it is the more particular choice.
	const queue = ( node ) => {

		for ( const child of node.children ) if ( child.arc === 'variant' ) queue( child );
		for ( const child of node.children ) if ( child.arc === 'specialize' ) last.push( child );
		for ( const child of node.children ) if ( child.arc !== 'variant' && child.arc !== 'specialize' ) queue( child );

	};

	for ( let i = 0; i < last.length; i ++ ) {

		special = false;
		visit( last[ i ] );
		if ( special ) queue( last[ i ] );

	}

	return out;

}

/** The strongest variant selection for `set` in a node's tree. */
function selectionIn( node, set ) {

	for ( const { specs } of strength( node ) ) for ( const spec of specs ) {

		const choice = spec.variantSelection?.[ set ];
		if ( choice ) return choice;

	}

	return null;

}

function mapOp( op, map ) {

	const each = list => list.map( map );
	return { explicit: op.explicit ? each( op.explicit ) : null, prepend: each( op.prepend ), append: each( op.append ), add: each( op.add ), delete: each( op.delete ) };

}

class Prim {

	constructor( stage, path, root ) {

		this.stage = stage;
		this.path = path;
		this.root = root;
		this._sites = null;

	}

	get name() {

		return this.path === '/' ? '' : this.path.slice( this.path.lastIndexOf( '/' ) + 1 );

	}

	/** `[ node, spec, layer ]`, strongest first. */
	get sites() {

		if ( this._sites ) return this._sites;
		this._sites = [];
		for ( const node of strength( this.root ) ) for ( let k = 0; k < node.specs.length; k ++ ) this._sites.push( [ node, node.specs[ k ], node.layers[ k ] ] );
		return this._sites;

	}

	get typeName() {

		for ( const [ , spec ] of this.sites ) if ( spec.typeName ) return spec.typeName;
		return '';

	}

	/** Defined by some `def` or `class`, and not abstract: its strongest one a `class`, those it inherits itself aside. */
	get isDefined() {

		const depth = this.path.split( '/' ).length - 1;

		for ( const [ node, spec ] of this.sites ) {

			if ( spec.specifier === 'def' ) return true;
			if ( spec.specifier === 'class' && ! node.inherited( depth ) ) return false;

		}

		return false;

	}

	meta( key ) {

		for ( const [ , spec ] of this.sites ) if ( spec.meta[ key ] !== undefined ) return spec.meta[ key ];
		return undefined;

	}

	property( name ) {

		let found = null;
		for ( const [ , spec ] of this.sites ) {

			const prop = spec.props?.get( name );
			if ( prop && ( prop.hasValue || prop.timeSamples ) ) {

				found = prop;
				break;

			}

		}

		// A value the host set since (USDStage.override), over every layer's; a load sets none.
		const over = this.stage.overrides.size ? this.stage.overrides.get( `${this.path}.${name}` ) : undefined;
		return over ? { ...found, hasValue: true, value: over.value, timeSamples: null } : found;

	}

	/** The strongest value, a time sample's at the stage's start where it has any; undefined when unauthored or blocked. */
	value( name ) {

		const prop = this.property( name );
		if ( ! prop ) return undefined;
		// Samples beat the default beside them, as at any time in OpenUSD.
		if ( prop.timeSamples?.size ) {

			const start = this.stage.startTime ?? - Infinity, blend = typeBlend( prop.type );
			return blend ? this.timeline( name ).at( start, blend ) : this.timeline( name ).held( start );

		}

		return prop.value ?? undefined;

	}

	/** An attribute's samples in the stage's time codes, or null where it has none. */
	timeline( name ) {

		const prop = this.property( name );
		if ( ! prop?.timeSamples?.size ) return null;
		const [ node, , layer ] = this.sites.find( ( [ , spec ] ) => spec.props?.get( name ) === prop );
		return new Timeline( prop.timeSamples, composeTimes( node.time, node.stack.times.get( layer ) ?? SAME_TIME ) );

	}

	propertyMeta( name, key ) {

		for ( const [ , spec ] of this.sites ) {

			const value = spec.props?.get( name )?.meta[ key ];
			if ( value !== undefined ) return value;

		}

		return undefined;

	}

	/**
	 * An asset-valued attribute as the file it names, resolved against the layer that authored the value; `rename` makes
	 * the name of a pattern (UDIM) a file's.
	 */
	assetPath( name, rename = null ) {

		for ( const [ , spec, layer ] of this.sites ) {

			const prop = spec.props?.get( name );
			if ( ! prop?.hasValue ) continue;
			const value = rename && typeof prop.value === 'string' ? rename( prop.value ) : prop.value;
			return typeof value === 'string' && value ? { asset: value, path: this.stage.files.resolve( value, layer.path ) } : null;

		}

		return null;

	}

	/** An asset-valued attribute's files over the stage's time, `[ { time, asset, path, omitted } ]` in order, its one value at 0. */
	assetSamples( name ) {

		for ( const [ node, spec, layer ] of this.sites ) {

			const prop = spec.props?.get( name );
			if ( ! prop?.hasValue && ! prop?.timeSamples ) continue;
			// Samples beat the default beside them, as at any time in OpenUSD.
			const [ offset, scale ] = composeTimes( node.time, node.stack.times.get( layer ) ?? SAME_TIME );
			const samples = prop.timeSamples?.size ? Array.from( prop.timeSamples, ( [ time, asset ] ) => [ offset + scale * time, asset ] ) : [[ 0, prop.value ]];
			const { files } = this.stage;
			return samples.filter( ( [ , asset ] ) => typeof asset === 'string' && asset )
				.map( ( [ time, asset ] ) => ( { time, asset, path: files.resolve( asset, layer.path ), omitted: files.isOmitted( asset, layer.path ) } ) )
				.sort( ( a, b ) => a.time - b.time );

		}

		return [];

	}

	propertyNames() {

		const names = new Set();
		for ( const [ , spec ] of this.sites ) for ( const name of spec.props?.keys() ?? [] ) names.add( name );
		return [ ...names ];

	}

	_paths( name, field ) {

		const ops = [];
		for ( const [ node, spec ] of this.sites ) {

			const op = spec.props?.get( name )?.[ field ];
			if ( op ) ops.push( mapOp( op, node.map ) );

		}

		return composeListOps( ops ).map( item => item.value );

	}

	targets( name ) {

		return this._paths( name, 'targets' );

	}

	/** Whether a relationship says what it points to, if only that it is nothing (`= None`). */
	aims( name ) {

		return this.sites.some( ( [ , spec ] ) => spec.props?.get( name )?.targets );

	}

	connections( name ) {

		return this._paths( name, 'connections' );

	}

	childNames() {

		const names = new Set();
		for ( const [ , spec ] of this.sites ) for ( const name of spec.children?.keys() ?? [] ) names.add( name );
		return [ ...names ];

	}

	/**
	 * What two instanceable prims must share to share a prototype: the arcs on the prim itself and all they bring in.
	 * The sites that only hold the prim's own opinions — where an ancestor's arc brought it in — differ per copy and are
	 * left out, as OpenUSD leaves out an instance's local opinions.
	 */
	instanceKey() {

		const depth = this.path.split( '/' ).length - 1;
		const parts = [];
		const visit = node => {

			if ( node.arc !== 'local' && node.depth >= depth && node.specs.length ) parts.push( `${node.arc}|${node.stack.id}|${node.path}|${node.choice ?? ''}|${node.time}` );
			for ( const child of node.children ) visit( child );

		};

		visit( this.root );
		return parts.join( ';' );

	}

}

export class USDStage {

	constructor( files, { warn = () => {} } = {} ) {

		this.files = files;
		this.warn = warn;
		// Values set after the stage was read, by `${prim path}.${property}` (override), stronger than any layer's.
		this.overrides = new Map();
		this._layers = new Map();
		this._stacks = new Map();
		this._prims = new Map();
		this._warned = new Set();
		this._arcs = 0; // followed for the prim being composed
		this.omittedArcs = 0;
		this.root = null;
		this.pseudoRoot = null;

	}

	/** Sets a property's value over every layer's opinion, as a session layer would; `undefined` takes it back. */
	override( path, name, value ) {

		if ( value === undefined ) this.overrides.delete( `${path}.${name}` );
		else this.overrides.set( `${path}.${name}`, { value } );

	}

	warnOnce( key, message ) {

		if ( this._warned.has( key ) ) return;
		this._warned.add( key );
		this.warn( message );

	}

	async open( path ) {

		this.root = await this.stack( path );
		if ( ! this.root ) throw new Error( `USD layer "${path}" could not be read` );
		const meta = this.root.layers[ 0 ].meta;
		this.upAxis = meta.upAxis ?? 'Y';
		this.metersPerUnit = meta.metersPerUnit ?? 0.01;
		this.timeCodesPerSecond = rateOf( this.root.layers[ 0 ] );
		this.startTime = meta.startTimeCode ?? null;
		this.endTime = meta.endTimeCode ?? null;
		this.defaultPrim = meta.defaultPrim ?? '';
		this.renderSettingsPath = meta.renderSettingsPrimPath ?? '';
		this.pseudoRoot = new Prim( this, '/', this.rootNode( this.root, identity, 'local', 0 ) );
		this._prims.set( '/', this.pseudoRoot );
		return this.pseudoRoot;

	}

	layer( path ) {

		let pending = this._layers.get( path );
		if ( ! pending ) {

			pending = ( async () => {

				const bytes = await this.files.read( path );
				if ( ! bytes ) return null;
				try {

					if ( /\.mtlx$/i.test( path ) ) {

						const text = new TextDecoder().decode( bytes );
						const warn = ( key, message ) => this.warnOnce( key, message );
						return parseUSDA( materialXToUSDA( text, { warn, includes: await this.materialXIncludes( text, path ) } ), path );

					}

					return parseLayer( bytes, path );

				} catch ( error ) {

					this.warnOnce( `parse:${path}`, `USD layer "${path}" could not be parsed: ${error.message}` );
					return null;

				}

			} )();
			this._layers.set( path, pending );

		}

		return pending;

	}

	/** The documents a MaterialX document includes, nested ones too, each once: `{ href, text }`, `href` relative to it. */
	async materialXIncludes( text, path ) {

		const out = [], seen = new Set( [ path ] );
		const visit = async ( source, from, prefix, depth ) => {

			for ( const href of materialXIncludes( source ) ) {

				const file = this.files.resolve( href, from );
				if ( ! file ) {

					this.warnOnce( `missing:${href}`, `MaterialX include "${href}" (from "${from}") not found — skipped` );
					continue;

				}

				if ( seen.has( file ) || depth >= MATERIALX_INCLUDE_DEPTH ) continue;
				seen.add( file );
				const bytes = await this.files.read( file );
				if ( ! bytes ) continue;
				const inner = new TextDecoder().decode( bytes );
				const relative = normalize( prefix + href );
				out.push( { href: relative, text: inner } );
				await visit( inner, file, dirOf( relative ) ? `${dirOf( relative )}/` : '', depth + 1 );

			}

		};

		await visit( text, path, '', 0 );
		return out;

	}

	stack( path, seen = new Set() ) {

		let pending = this._stacks.get( path );
		if ( ! pending ) {

			pending = ( async () => {

				const layers = [], times = new Map();
				const add = async ( p, time, above ) => {

					if ( seen.has( p ) ) return;
					seen.add( p );
					const layer = await this.layer( p );
					if ( ! layer ) return;
					layers.push( layer );
					if ( above ) time = composeTimes( time, rateChange( above, layer ) );
					times.set( layer, time );
					for ( const [ i, sub ] of ( layer.meta.subLayers ?? [] ).entries() ) {

						const resolved = this.files.resolve( sub, p );
						if ( resolved ) await add( resolved, composeTimes( time, layer.meta.subLayerOffsets?.[ i ] ?? SAME_TIME ), layer );
						else this.warnOnce( `missing:${sub}`, `USD sublayer "${sub}" of "${p}" not found` );

					}

				};

				await add( path, SAME_TIME, null );
				if ( layers.length === 0 ) return null;
				return { id: path, layers, times, defaultPrim: layers[ 0 ].meta.defaultPrim ?? '' };

			} )();
			this._stacks.set( path, pending );

		}

		return pending;

	}

	rootNode( stack, map, arc, depth, parent = null, time = SAME_TIME ) {

		const node = new Node( stack, '/', map, arc, depth, parent, time );
		node.layers = stack.layers.slice();
		node.specs = stack.layers.map( layer => layer.root );
		return node;

	}

	async child( prim, name ) {

		const path = childPath( prim.path, name );
		const cached = this._prims.get( path );
		if ( cached ) return cached;
		const depth = path.split( '/' ).length - 1;
		this._arcs = 0;
		const root = await this.childNode( prim.root, name, depth );
		if ( ! root ) return null;
		await this.addVariants( root, depth );
		const child = new Prim( this, path, root );
		this._prims.set( path, child );
		return child;

	}

	async primAt( path ) {

		if ( ! this.pseudoRoot ) return null;
		const cached = this._prims.get( path );
		if ( cached ) return cached;
		let prim = this.pseudoRoot;
		for ( const name of path.split( '/' ).filter( Boolean ) ) {

			prim = await this.child( prim, name );
			if ( ! prim ) return null;

		}

		return prim;

	}

	/** Forgets composed prims and every layer outside the root layer stack, once a part of the stage is done with. */
	release() {

		this._prims.clear();
		this._prims.set( '/', this.pseudoRoot );
		const keep = new Set( this.root.layers.map( layer => layer.path ) );
		for ( const path of this._layers.keys() ) if ( ! keep.has( path ) ) this._layers.delete( path );
		for ( const path of this._stacks.keys() ) if ( path !== this.root.id ) this._stacks.delete( path );

	}

	async childNode( parent, name, depth ) {

		const node = siteNode( parent, name );
		if ( node ) await this.addArcsBelow( node, depth );
		return node;

	}

	/** Each node's arcs after its children's, as a walk composing each child in turn would add them. */
	async addArcsBelow( node, depth ) {

		// A copy: a class a child follows is added beside it.
		for ( const child of [ ...node.children ] ) if ( child.children.length || hasArcs( child ) ) await this.addArcsBelow( child, depth );
		if ( hasArcs( node ) ) await this.addArcs( node, depth );

	}

	async addArcs( node, depth ) {

		const arcs = key => composeListOps( node.specs.map( spec => spec.arcs?.[ key ] ?? null ), node.layers );
		for ( const { value } of arcs( 'inherits' ) ) await this.addClass( node, value, 'inherit', depth );
		for ( const { value, source } of arcs( 'references' ) ) await this.addReference( node, value, source, 'reference', depth );
		for ( const { value, source } of arcs( 'payload' ) ) await this.addReference( node, value, source, 'payload', depth );
		for ( const { value } of arcs( 'specializes' ) ) await this.addClass( node, value, 'specialize', depth );

	}

	async addClass( node, path, arc, depth, implied = false ) {

		node.classes = [ ...node.classes, [ path, arc, depth ]];
		const sub = await this.subtree( node, node.stack, path, arc, depth );
		if ( sub && implied ) dropKnown( sub, node );
		await this.addSub( node, sub );
		if ( node.parent?.children.includes( node ) ) await this.imply( node );

	}

	async addSub( node, sub ) {

		if ( ! sub ) return;
		node.add( sub );
		await this.imply( sub );

	}

	/**
	 * A class an asset follows is followed where the asset is brought in too, by the path it has there (one outside what
	 * is brought in keeps its own): so a scene restyles every asset of a class by writing that class itself.
	 */
	async imply( from ) {

		const { parent: to, target, site } = from;
		for ( const [ path, arc, depth ] of from.classes ) {

			const there = nestedIn( path, target ) ? site + path.slice( target.length ) : path;
			if ( this._arcs > MAX_ARCS ) {

				this.warnOnce( 'arcs', 'USD classes lead to one another too many times for one object — some of what the scene writes over them is left out' );
				return;

			}

			if ( to.cycles( to.stack, there ) || to.classes.some( ( known ) => known[ 0 ] === there && known[ 1 ] === arc ) ) continue;
			if ( to.stack.id === from.stack.id && there === path ) {

				to.classes = [ ...to.classes, [ there, arc, depth ]];
				if ( to.parent?.children.includes( to ) ) await this.imply( to );

			} else await this.addClass( to, there, arc, depth, true );

		}

	}

	async addReference( node, ref, layer, arc, depth ) {

		let stack = node.stack;
		if ( ref.asset ) {

			const path = this.files.resolve( ref.asset, layer?.path ?? '' );
			if ( ! path ) {

				if ( this.files.isOmitted( ref.asset, layer?.path ?? '' ) ) this.omittedArcs ++;
				else this.warnOnce( `missing:${ref.asset}`, `USD ${arc} "${ref.asset}" (from "${layer?.path}") not found — skipped` );
				return;

			}

			stack = await this.stack( path );
			if ( ! stack ) return;

		}

		const target = ref.path || ( stack.defaultPrim ? `/${stack.defaultPrim}` : '' );
		if ( ! target ) {

			this.warnOnce( `nodefault:${stack.id}`, `USD ${arc} to "${stack.id}" names no prim and the layer has no defaultPrim — skipped` );
			return;

		}

		// The arc's own offset, in the time of the layer that authored it, the seconds kept where the target's rate differs.
		const own = composeTimes( node.stack.times.get( layer ) ?? SAME_TIME, ref.time ?? SAME_TIME );
		const time = composeTimes( node.time, composeTimes( own, rateChange( layer ?? node.stack.layers[ 0 ], stack.layers[ 0 ] ) ) );
		await this.addSub( node, await this.subtree( node, stack, target, arc, depth, time ) );

	}

	/**
	 * The sites of `path` in a layer stack, composed from its root down with the arcs and variants of its ancestors, as
	 * the target of an arc from `from`, in its `time`. Its own variant sets are left for the prim it is composed into,
	 * where a stronger site may select them.
	 */
	async subtree( from, stack, path, arc, depth, time = from.time ) {

		if ( from.cycles( stack, path ) ) {

			this.warnOnce( `cycle:${stack.id}|${path}`, `USD composition cycle through "${path}" in "${stack.id}" — skipped` );
			return null;

		}

		if ( ++ this._arcs > 2 * MAX_ARCS ) {

			this.warnOnce( 'arcs:all', `USD arcs lead to one another too many times for one object (at "${path}" in "${stack.id}") — the rest are left out` );
			return null;

		}

		let node = this.rootNode( stack, prefixMap( path, from.path, from.map ), arc, depth, from, time );
		node.target = path;
		node.site = from.path;
		const names = path.split( '/' ).filter( Boolean );
		for ( let i = 0; i < names.length; i ++ ) {

			if ( i > 0 ) await this.addVariants( node, depth );
			node = await this.childNode( node, names[ i ], depth );
			if ( ! node ) return null;

		}

		return node;

	}

	/**
	 * Variant sets, evaluated once the other arcs are in: a selection may be authored by any site, the strongest wins,
	 * and a selected variant can bring arcs and variant sets of its own.
	 */
	async addVariants( root, depth ) {

		for ( let changed = true; changed; ) {

			changed = false;
			for ( const node of strength( root ) ) {

				if ( ! node.specs.some( spec => spec.arcs?.variantSetNames || spec.variantSets ) ) continue;
				const sets = new Set( composeListOps( node.specs.map( spec => spec.arcs?.variantSetNames ?? null ) ).map( item => item.value ) );
				for ( const spec of node.specs ) for ( const set of spec.variantSets?.keys() ?? [] ) sets.add( set );
				for ( const set of sets ) {

					node.doneSets ??= new Set();
					if ( node.doneSets.has( set ) ) continue;
					node.doneSets.add( set );
					const choice = this.selection( root, set );
					if ( ! choice ) continue;

					const variant = new Node( node.stack, node.path, node.map, 'variant', depth, node, node.time );
					variant.choice = `${set}=${choice}`;
					for ( let k = 0; k < node.specs.length; k ++ ) {

						const spec = node.specs[ k ].variant( set, choice );
						if ( spec ) {

							variant.specs.push( spec );
							variant.layers.push( node.layers[ k ] );

						}

					}

					if ( variant.specs.length === 0 ) continue;
					node.add( variant );
					if ( hasArcs( variant ) ) await this.addArcs( variant, depth );
					changed = true;

				}

			}

		}

	}

	selection( root, set ) {

		return selectionIn( root, set );

	}

	async connectionSource( prim, attribute ) {

		let [ target ] = prim.connections( attribute );
		for ( let hop = 0; target && hop < MAX_CONNECTION_HOPS; hop ++ ) {

			const dot = target.lastIndexOf( '.' );
			const source = await this.primAt( target.slice( 0, dot ) );
			if ( ! source ) return null;
			const name = target.slice( dot + 1 );
			const next = source.connections( name )[ 0 ];
			if ( ! next || source.value( 'info:id' ) ) return { prim: source, name };
			target = next;

		}

		return null;

	}

}

