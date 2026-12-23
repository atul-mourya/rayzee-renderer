/**
 * USD scene loader for multi-file scenes in a folder or archive: layers are read only as composition reaches them, and
 * the stage is built by the pbrt importer's builder, so instancing, budgets and curve tessellation are shared.
 *
 *   const files = new USDFiles( paths, read );
 *   const { group, environment, cameras } = await loadUSDScene( { files, entryPath, resolveImage, resolveEnvironment } );
 */

import { PBRTSceneBuilder } from '../pbrt/PBRTSceneBuilder.js';
import { USDStage } from './USDStage.js';
import { MeshPhysicalMaterial } from 'three';
import { createLogger } from '../../../Logger.js';
import { USDSceneReader } from './USDScene.js';
import { materialXNames } from './MaterialX.js';

export { USDFiles, USDStage } from './USDStage.js';

/** Bumped whenever the same USD files translate to a different graph, so a stored one is not reused (the builder's own
 * changes bump PBRT_BUILD_REVISION). */
export const USD_BUILD_REVISION = 11;

export const USD_LAYER = /\.(usd|usda|usdc)$/i;

/** MaterialX documents, read as USD layers (MaterialX.js). */
export const MATERIALX = /\.mtlx$/i;

// Where materialXPreview's root layer sits among a load's files.
const MATERIALX_PREVIEW = '__materialx_preview__.usda';

const PREVIEW_SPACING = 1.25;

/**
 * A root layer showing each material of the MaterialX documents among `paths` on a sphere of its own (1 m across, Y up),
 * in a grid in document order; null when no document holds a material.
 * @param {string[]} paths
 * @param {function(string): Promise<?Uint8Array>} read
 * @param {function(string): void} [warn]
 */
export async function materialXPreview( paths, read, warn = () => {} ) {

	const docs = paths.filter( p => MATERIALX.test( p ) && ! p.split( '/' ).pop().startsWith( '._' ) );
	const placed = [];
	for ( const [ d, doc ] of docs.entries() ) {

		const bytes = await read( doc );
		if ( ! bytes ) continue;
		try {

			for ( const name of materialXNames( new TextDecoder().decode( bytes ) ) ) placed.push( { name, scope: `D${d}`, doc } );

		} catch ( error ) {

			warn( `MaterialX document "${doc}" could not be read: ${error.message}` );

		}

	}

	if ( placed.length === 0 ) return null;
	const columns = Math.ceil( Math.sqrt( placed.length ) ), rows = Math.ceil( placed.length / columns );
	const used = new Set();
	const spheres = placed.map( ( { name, scope }, i ) => {

		let prim = name;
		for ( let n = 1; used.has( prim ); n ++ ) prim = `${name}_${n}`;
		used.add( prim );
		const x = ( i % columns - ( columns - 1 ) / 2 ) * PREVIEW_SPACING, z = ( Math.floor( i / columns ) - ( rows - 1 ) / 2 ) * PREVIEW_SPACING;
		// UsdGeomSphere's poles are on z: turned onto y, so a texture's seam and poles face away from a level view.
		return `        def Sphere "${prim}" (
            prepend apiSchemas = ["MaterialBindingAPI"]
        )
        {
            double radius = 0.5
            double3 xformOp:translate = (${x}, 0.5, ${z})
            float xformOp:rotateX = -90
            uniform token[] xformOpOrder = ["xformOp:translate", "xformOp:rotateX"]
            rel material:binding = </MaterialX/Documents/${scope}/${name}>
        }`;

	} );
	const scopes = [ ...new Map( placed.map( p => [ p.scope, p.doc ] ) ) ].map( ( [ scope, doc ] ) => `        def "${scope}" (
            prepend references = ${doc.includes( '@' ) ? `@@@${doc}@@@` : `@${doc}@`}</MaterialX/Materials>
        )
        {
        }` );
	const text = `#usda 1.0
(
    defaultPrim = "MaterialX"
    metersPerUnit = 1
    upAxis = "Y"
)

def Xform "MaterialX"
{
    def "Documents"
    {
${scopes.join( '\n' )}
    }
    def Xform "Spheres"
    {
${spheres.join( '\n' )}
    }
}
`;
	return { path: MATERIALX_PREVIEW, text, documents: [ ...new Set( placed.map( p => p.doc ) ) ], materials: placed.length };

}

/** USD layers that could be a scene's root, best first: the shallowest, then the shortest name. */
export function listUSDRootLayers( paths ) {

	const layers = paths.filter( p => USD_LAYER.test( p ) && ! p.split( '/' ).pop().startsWith( '._' ) );
	if ( layers.length === 0 ) return [];
	const depth = p => p.split( '/' ).length;
	const top = Math.min( ...layers.map( depth ) );
	return layers.filter( p => depth( p ) === top ).sort( ( a, b ) => {

		const na = a.split( '/' ).pop(), nb = b.split( '/' ).pop();
		return na.length - nb.length || ( na < nb ? - 1 : na > nb ? 1 : 0 );

	} );

}

/** The parts a large scene loads by: prims under the root's top prims that bring in sibling directories (Moana's elements/). */
export async function listUSDParts( stage, listing ) {

	const parts = new Map();
	const root = stage.pseudoRoot;
	const rootDir = stage.root.id.includes( '/' ) ? stage.root.id.slice( 0, stage.root.id.lastIndexOf( '/' ) ) : '';
	for ( const top of root.childNames() ) {

		for ( const [ , spec, layer ] of ( await stage.child( root, top ) )?.sites ?? [] ) {

			for ( const [ name, child ] of spec.children ?? [] ) {

				for ( const key of [ 'references', 'payload' ] ) {

					const op = child.arcs?.[ key ];
					for ( const ref of [ ...( op?.explicit ?? [] ), ...( op?.prepend ?? [] ), ...( op?.append ?? [] ), ...( op?.add ?? [] ) ] ) {

						const file = stage.files.resolve( ref.asset, layer.path );
						if ( ! file?.includes( '/' ) ) continue;
						const prefix = file.slice( 0, file.lastIndexOf( '/' ) );
						if ( prefix === rootDir || ! prefix.startsWith( rootDir ) ) continue;
						if ( ! parts.has( prefix ) ) parts.set( prefix, { name, prefix, files: 0, bytes: 0, scenes: 1 } );

					}

				}

			}

		}

	}

	// A library referenced on its own beside the parts is not one.
	const byParent = new Map();
	for ( const part of parts.values() ) {

		const parent = part.prefix.slice( 0, part.prefix.lastIndexOf( '/' ) );
		if ( ! byParent.has( parent ) ) byParent.set( parent, [] );
		byParent.get( parent ).push( part );

	}

	const siblings = [ ...byParent.values() ].sort( ( a, b ) => b.length - a.length )[ 0 ] ?? [];
	for ( const part of siblings ) {

		for ( const entry of listing ) {

			if ( ! entry.path.startsWith( `${part.prefix}/` ) || ! USD_LAYER.test( entry.path ) ) continue;
			part.files ++;
			part.bytes += entry.size;

		}

	}

	return siblings.sort( ( a, b ) => a.bytes - b.bytes );

}

export async function loadUSDScene( args ) {

	const warnings = [];
	const warn = message => warnings.push( message );
	const builder = new PBRTSceneBuilder( {
		maxTriangles: args.maxTriangles, maxPlacements: args.maxPlacements, mergeShapesAbove: args.mergeShapesAbove,
		curveSteps: args.curveSteps, curveSides: args.curveSides, curveTolerance: args.curveTolerance, pause: args.pauseBuild,
		ptexMemory: args.ptexMemory, ptexPageSize: args.ptexPageSize, resolvePtex: args.resolvePtex, missingUV: 'zero',
	} );
	builder.keepMaterials = !! args.keepMaterialX;

	const parseStart = performance.now();
	const stage = new USDStage( args.files, { warn } );
	await stage.open( args.entryPath );
	const openMs = performance.now() - parseStart;
	const reader = new USDSceneReader( stage, {
		maxTriangles: builder.maxTriangles, maxPlacements: builder.maxPlacements, curveSteps: builder.curveSteps,
		resolveImage: args.resolveImage, warn, pause: args.pauseRead, bakes: builder, keepMaterialX: !! args.keepMaterialX,
		vertexColors: args.vertexColors,
		animation: args.animation !== false,
	} );
	let read, built, parseMs, buildStart;
	try {

		read = await reader.read();
		if ( stage.omittedArcs > 0 ) warn( `${stage.omittedArcs} reference(s) into the parts left out of this load skipped` );
		parseMs = performance.now() - parseStart;
		buildStart = performance.now();
		built = await builder.build( read.ir );

	} finally {

		builder.closePools();
		builder.releaseImages();

	}

	for ( const object of [ ...read.cameras, ...read.lights, ...read.volumes ] ) built.group.add( object );

	// MaterialX settings stay editable for as long as one of the materials that have them does.
	if ( args.keepMaterialX ) {

		// Edits bake through a builder of their own: the load's holds every material it built.
		const bakes = new PBRTSceneBuilder( { missingUV: 'zero' } );
		bakes.keepMaterials = true;
		const editor = new MaterialXEditor( reader, bakes );
		const materials = new Set();
		built.group.traverse( ( o ) => {

			if ( o.isMesh ) for ( const m of [ o.material ].flat() ) materials.add( m );

		} );
		for ( const material of materials ) await editor.adopt( material );
		// Nothing read for the bakes is kept past the load: an edit reads what it needs again.
		reader.mtlxForget();
		reader.forgetRead();
		reader.bakes = bakes;
		builder.releaseShared();

	}

	let environment = null;
	if ( read.dome ) {

		const texture = await args.resolveEnvironment( read.dome.file );
		if ( texture ) environment = { texture, intensity: read.dome.intensity, rotation: read.dome.rotation };
		else warn( `USD dome light texture "${read.dome.file}" could not be read` );

	}

	return {
		...built,
		environment,
		cameras: read.cameras,
		lights: read.lights,
		render: read.render,
		cost: read.cost,
		fitNote: reader.fitNote,
		warnings: [ ...warnings, ...built.warnings ],
		parseMs,
		readTimings: { openMs, ...reader.timings },
		buildMs: performance.now() - buildStart,
	};

}

// ── MaterialX settings ───────────────────────────────────────

const log = createLogger( 'usd' );

/** Each material a load kept MaterialX settings for: its editor and Material prim. */
const EDITORS = new WeakMap();
// How long an editor keeps its workers, the images it decoded and their shared copies for the next edit.
const EDIT_KEEP_MS = 10000;

/**
 * What a MaterialX material's settings are read and set through after its load: the stage it was read from (an edit
 * sets a value over it), the reader that read it, and a builder for its bakes. Lives as long as one of its materials does.
 */
class MaterialXEditor {

	constructor( reader, builder ) {

		this.reader = reader;
		this.builder = builder;
		this.settings = new Map();
		// By Material prim, each material as a WeakRef: a document's other materials are not kept by this one's.
		this.materials = new Map();
		// Material prims whose look is a draft (baked at half size): the same value again bakes it in full.
		this.drafts = new Set();
		this.queue = Promise.resolve();

	}

	async adopt( material ) {

		const path = this.reader.materialPaths.get( material );
		if ( ! path ) return;
		if ( ! this.settings.has( path ) ) this.settings.set( path, await this.reader.mtlxSettings( path ) );
		if ( ! this.settings.get( path ).length ) return;
		if ( ! this.materials.has( path ) ) this.materials.set( path, [] );
		this.materials.get( path ).push( new WeakRef( material ) );
		EDITORS.set( material, { editor: this, path } );

	}

	/** One edit at a time, in the order asked. */
	set( path, key, value, draft ) {

		const run = this.queue.then( () => this.apply( path, key, value, draft ) );
		this.queue = run.catch( () => {} );
		return run;

	}

	async apply( path, key, value, draft = false ) {

		const setting = this.settings.get( path ).find( ( s ) => s.key === key );
		if ( ! setting ) throw new Error( `MaterialX setting "${key}" is not one of this material's` );
		const next = settingValue( setting, value );
		const previous = setting.value;
		const same = JSON.stringify( Array.isArray( previous ) || ArrayBuffer.isView( previous ) ? Array.from( previous ) : previous ) === JSON.stringify( next );
		if ( same && ( draft || ! this.drafts.has( path ) ) ) return null;
		const { reader, builder } = this;
		// The input and every copy of it written in place (an image's tiling bound to it).
		const targets = [ { path: setting.path, name: setting.name }, ...setting.mirrors ];
		const put = ( v ) => targets.forEach( ( t ) => reader.stage.override( t.path, t.name, v ) );
		put( next );
		const warn = reader.warn;
		reader.warn = ( message ) => log.warn( `MaterialX setting "${setting.label}": ${message}` );
		clearTimeout( this.idle );
		reader.mtlxForget( { images: false } );
		reader.mtlxDraft = draft;
		builder.reopenPools();
		try {

			const read = new Map(), looks = [];
			for ( const ref of this.materials.get( path ) ) {

				const material = ref.deref();
				if ( ! material ) continue;
				const tile = reader.materialUdims.get( material );
				if ( ! read.has( tile ) ) read.set( tile, ( await reader.forTile( tile ).buildSurface( path ) )?.material );
				const fresh = read.get( tile );
				if ( ! fresh ) throw new Error( `MaterialX material "${path}" could not be read again` );
				// A copy baked per mesh, or a material whose new graphs read the surface, bakes for its geometry.
				const copy = reader.meshCopies.get( material );
				const from = copy ? ( await reader.mtlxMeshMaterial( { type: 'usd', material: fresh }, copy.params, copy.key ) ).material : fresh;
				looks.push( [ material, from ] );

			}

			for ( const [ material, from ] of looks ) adoptMaterial( material, from );
			setting.value = next;
			if ( draft ) this.drafts.add( path );
			else this.drafts.delete( path );
			return looks.map( ( [ material ] ) => material );

		} catch ( error ) {

			// The value as it was: the stage and the materials agree again.
			put( previous );
			throw error;

		} finally {

			reader.warn = warn;
			reader.mtlxDraft = false;
			reader.mtlxForget( { images: false } );
			this.rest();

		}

	}

	/**
	 * The workers, decoded images and their shared copies wait for the next edit, and go once edits stop: starting the
	 * workers and decoding the images again each time were much of an edit's cost.
	 */
	rest() {

		clearTimeout( this.idle );
		this.idle = setTimeout( () => {

			this.reader.mtlxForget();
			this.builder.closePools();
			this.builder.releaseImages();
			this.builder.releaseShared();

		}, EDIT_KEEP_MS );
		// A Node host's script ends without waiting for it.
		this.idle.unref?.();

	}

}

// A setting's value as its type holds it: a number, a whole number, true or false, or a vector of its size.
function settingValue( { type }, value ) {

	const size = { vector2: 2, vector3: 3, color3: 3, vector4: 4, color4: 4 }[ type ];
	if ( size ) {

		const v = Array.from( value ?? [], Number );
		if ( v.length !== size || v.some( ( x ) => ! Number.isFinite( x ) ) ) throw new Error( `MaterialX ${type} setting takes ${size} numbers` );
		return v;

	}

	if ( type === 'boolean' ) return !! value;
	const n = Number( value );
	if ( ! Number.isFinite( n ) ) throw new Error( `MaterialX ${type} setting takes a number` );
	return type === 'integer' ? Math.round( n ) : n;

}

// `source`'s look on `target`, which keeps its identity (uuid, name): what every mesh and the engine hold.
function adoptMaterial( target, source ) {

	const { uuid, name, userData } = target;
	const plain = new MeshPhysicalMaterial();
	// The engine's own properties (subsurface, diffuse transmission…) that the new reading has not set.
	for ( const key of Object.keys( target ) ) if ( ! key.startsWith( '_' ) && ! ( key in plain ) && ! ( key in source ) ) target[ key ] = undefined;
	target.copy( source );
	for ( const key of Object.keys( source ) ) if ( ! ( key in plain ) ) target[ key ] = source[ key ];
	target.uuid = uuid;
	target.name = name;
	// What a host keeps on it (the app's displacement mid level…) stays; the new reading's own notes win.
	target.userData = { ...userData, ...target.userData };
	target.needsUpdate = true;

}

/**
 * A material's MaterialX settings — `{ key, label, group, type, value, min, max, softMin, softMax }` each, copies — or
 * null where none were kept (it was not read from a MaterialX document, or has none).
 */
export function materialXSettings( material ) {

	const entry = EDITORS.get( material );
	return entry ? entry.editor.settings.get( entry.path ).map( ( { mirrors, ...s } ) => ( { ...s, value: typeof s.value === 'object' && s.value !== null ? Array.from( s.value ) : s.value } ) ) : null;

}

/**
 * Sets one of a material's MaterialX settings (`key` as materialXSettings gives it): the material is read again with
 * the new value, its maps baked again, and its look put on the material object itself, and on its per-mesh copies.
 * `draft` bakes at half size, for the steps of a drag: the same value sent again without it bakes in full. Resolves
 * the materials it changed (this one and its copies), or null for the value it has; the caller rebuilds the materials.
 * A failed read puts the value back.
 */
export function setMaterialXSetting( material, key, value, options ) {

	const entry = EDITORS.get( material );
	if ( ! entry ) return Promise.reject( new Error( 'This material has no MaterialX settings' ) );
	return entry.editor.set( entry.path, key, value, !! options?.draft );

}
