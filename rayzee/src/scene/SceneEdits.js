import { SRGBColorSpace, LinearSRGBColorSpace } from 'three/webgpu';
import { ISSUE_CODES } from '../EngineIssues.js';
import { TRIANGLE_PATCH_PROPERTIES } from '../materials/MaterialDataManager.js';
import { usesTextureCoordinates } from './GeometryExtractor.js';
import { scheduleRespill } from '../memory/SceneSpill.js';
import { collectVolumes } from './Volumes.js';
import { VOLUME_LAYOUT } from './BufferLayout.js';
import { usesVertexColors } from '../shaders/VertexColor.js';

// A scene loaded past the in-memory line keeps its geometry packed on the GPU (PathTracerStage `compactLayout`).
function assertDeformable( app, what ) {

	if ( app.stages.pathTracer?.compactLayout ) throw new Error( `${what}: a scene past the in-memory line is loaded static (its geometry is packed); set memorySpill false before the load to deform it` );

}

// A replace load lets go of the scene's CPU data before it parses: geometry edits wait for the new scene.
const sceneHeld = ( app ) => !! app._sdf?.instanceTable;

export async function refitBVH( app, newPositions, newNormals ) {

	if ( ! sceneHeld( app ) ) return null;
	assertDeformable( app, 'refitBVH' );
	await app.ensureSceneResident();
	const { triRanges, bvhRanges, ...result } = await app._sdf.refitBVH( newPositions, newNormals ?? newPositions?.normals );

	app.stages.pathTracer.updateTriangleData( app._sdf.triangles, triRanges );
	app.stages.pathTracer.updateBVHData( app._sdf.bvh, bvhRanges );
	app.reset( false, { motion: true } );

	return result;

}

export function refitBLASes( app, affectedMeshIndices, newPositions, newNormals ) {

	if ( ! sceneHeld( app ) ) return null;
	assertDeformable( app, 'refitBLASes' );
	if ( app._sdf?.spilled ) throw new Error( 'refitBLASes: the scene is spilled to disk — await app.ensureSceneResident() first' );
	const result = app._sdf.refitBLASes( affectedMeshIndices, newPositions, newNormals ?? newPositions?.normals );

	const { triRanges, bvhRanges } = app._sdf.computeBLASDirtyRanges( affectedMeshIndices );
	app.stages.pathTracer.updateBufferRanges( triRanges, bvhRanges );
	app.reset( false, { motion: true } );

	// Kick off background rebuild for optimal SAH quality
	app._sdf.scheduleBackgroundRebuild( affectedMeshIndices, ( meshIndex ) => {

		// Swap complete — upload just that mesh's triangles and nodes, plus the TLAS. A whole
		// re-upload here is gigabytes on a large scene, for one mesh's worth of change.
		const dirty = app._sdf.computeBLASDirtyRanges( [ meshIndex ] );
		app.stages.pathTracer.updateBufferRanges( dirty.triRanges, dirty.bvhRanges );
		// The rebuild reordered its triangles.
		const vertexColors = app._sdf.vertexColorSource( { meshIndex } );
		if ( vertexColors ) app.stages.pathTracer.writeVertexColors( vertexColors );
		// The rebuilt tree may be deeper than the one it replaced.
		app.stages.pathTracer.remeasureTraversalStack( app._sdf.bvh );
		app.reset( false, { motion: true } );

	} );

	return result;

}

export function updateMeshTransforms( app, meshIndices ) {

	if ( ! sceneHeld( app ) ) return null;
	// A spilled scene's matrix lists, TLAS or copy records are on disk: the move lands once they are back.
	if ( app._sdf?.needsPageInForMove( meshIndices ) ) {

		app._sdf.ensureMovable( meshIndices )
			.then( () => app.updateMeshTransforms( meshIndices ) )
			.catch( error => app._issues.warn( ISSUE_CODES.STORAGE_READ_FAILED, `reading instance matrices back failed: ${error.message}` ) );
		return null;

	}

	app._notePlacementsMoving( meshIndices );
	const result = app._sdf.updateMeshTransforms( meshIndices );

	app.stages.pathTracer.updateBufferRanges( [], app._sdf.takeMoveRanges() );
	app.stages.pathTracer.refreshVolumes();
	app.reset( false, { motion: true } );
	scheduleRespill( app );

	return result;

}

export async function updateVolumes( app ) {

	const stage = app.stages.pathTracer;
	if ( ! stage || ! app.meshScene ) return;
	const volumes = collectVolumes( app.meshScene );
	const packed = stage._volumeEntries;
	const unchanged = Math.min( volumes.length, VOLUME_LAYOUT.MAX ) === packed.length && packed.every( ( entry, i ) => entry.volume === volumes[ i ]
		&& entry.source === volumes[ i ].grid && entry.sourceEmission === ( volumes[ i ].emissionGrid ?? null ) );
	if ( unchanged ) stage.refreshVolumes();
	else await stage.setVolumes( volumes );
	app.reset();

}

export function getMaterialProperty( app, materialIndex, property ) {

	return app.stages.pathTracer?.materialData.getMaterialProperty( materialIndex, property );

}

export function getMaterialPropertySource( app, materialIndex, property ) {

	return app.stages.pathTracer?.materialData.getMaterialPropertySource( materialIndex, property );

}

export function setMaterialProperty( app, materialIndex, property, value ) {

	setMaterialProperties( app, [ { materialIndex, property, value } ] );

}

/**
 * Material edits as one change: one emitter rebuild, one restart (none with `reset: false`, the caller's). `host: false`
 * keeps them out of the host's edits (an animation's values, which stop restores).
 * @param {Array<{ materialIndex: number, property: string, value: * }>} edits
 */
export function setMaterialProperties( app, edits, { host = true, reset = true } = {} ) {

	// These rewrite triangle records, which a spilled scene has to read back first.
	if ( app._sdf?.spilled && edits.some( e => TRIANGLE_PATCH_PROPERTIES.has( e.property ) ) ) {

		app.ensureSceneResident()
			.then( () => setMaterialProperties( app, edits, { host } ) )
			.catch( error => app._issues.warn( ISSUE_CODES.STORAGE_READ_FAILED, `reading the scene back for a material edit failed: ${error.message}` ) );
		return;

	}

	const materialData = app.stages.pathTracer?.materialData;
	for ( const { materialIndex, property, value } of edits ) materialData?.updateMaterialProperty( materialIndex, property, value, host );

	// Keep the emissive-NEE structure in sync unconditionally (not gated on the
	// sampling toggle) so edits made while NEE is off aren't lost on re-enable.
	const emissive = edits.filter( e => e.property === 'emissive' || e.property === 'emissiveIntensity' );
	if ( emissive.length && app._sdf ) {

		app._uploadEmissivePayload( emissive.length === 1
			? app._sdf.updateMaterialEmissive( emissive[ 0 ].materialIndex, emissive[ 0 ].property, emissive[ 0 ].value )
			: app._sdf.updateMaterialsEmissive( emissive ) );

	}

	// A side edit moves the faces an emitter glows from (its triangles' flags, patched above), as a transmission edit
	// can (it makes the material double-sided): the light list's one- or two-sided cones are rebuilt from them, or NEE
	// would keep drawing the old side.
	const emitters = app._sdf?.emissiveTriangleBuilder?.emissiveTriangles;
	if ( emitters && edits.some( e => ( e.property === 'side' || e.property === 'transmission' ) && emitters.some( ( t ) => t.materialIndex === e.materialIndex ) ) ) {

		app._uploadEmissivePayload( app._sdf.rebuildEmissiveColors() );

	}

	if ( reset ) app.reset();

}

/**
 * Upload a rebuilt emissive-NEE payload (sorted emissive data + Light BVH +
 * bit-trail map) to the path tracer stage. No-op for a null payload.
 * @param {object|null} payload
 */
export function uploadEmissivePayload( app, payload ) {

	if ( ! payload || ! app.stages.pathTracer ) return;

	app.stages.pathTracer.setEmissiveTriangleData(
		payload.rawData, payload.emissiveCount, payload.totalPower, payload.bitTrailMap,
	);
	if ( payload.lightBVHNodeData ) {

		app.stages.pathTracer.setLightBVHData( payload.lightBVHNodeData, payload.lightBVHNodeCount );

	}

}

/**
 * Re-derive the emissive-NEE sampled set from current per-mesh world-visibility
 * (InstanceTable is the source of truth — patched by the stage's visibility API).
 * Hidden meshes' triangles are dropped from the Light BVH so they stop casting
 * NEE light; the shadow ray can't do it (a hidden mesh no longer self-occludes).
 */
export function refreshEmissiveForVisibility( app ) {

	const table = app._sdf?.instanceTable;
	if ( ! table ) return;

	// The emitter list names meshes, the table placements.
	const hidden = new Set();
	for ( let i = 0; i < table.count; i ++ ) {

		if ( table.isSet[ i ] && ! table.visible[ i ] ) hidden.add( table.sourceMesh[ i ] );

	}

	app._uploadEmissivePayload( app._sdf.rebuildEmissiveForVisibility( hidden ) );

}

export function setEmissiveTriangleSampling( app, enabled ) {

	app._emissiveSamplingUserSet = true;
	app.settings.set( 'enableEmissiveTriangleSampling', enabled );

}

export function hasEmissiveGeometry( app ) {

	return ( app._sdf?.emissiveTriangleBuilder?.emissiveTriangles?.length
		?? app._sdf?.emissiveTriangleCount ?? 0 ) > 0;

}

export function setMeshVisibility( app, meshIndex, visible ) {

	whenTLASEditable( app, () => app.stages.pathTracer?.updateMeshVisibility( meshIndex, visible ) );

}

export function updateAllMeshVisibility( app ) {

	whenTLASEditable( app, () => {

		app.stages.pathTracer?.updateAllMeshVisibility();
		app.lightManager?.followVisibility();

	} );

}

/** Applies a visibility edit, then resets — once a spilled TLAS is back in memory. @private */
function whenTLASEditable( app, edit ) {

	const apply = () => {

		edit();
		app.stages.pathTracer?.refreshVolumes();
		app._refreshEmissiveForVisibility();
		app.reset();
		scheduleRespill( app );

	};

	const ready = app._sdf?.whenTLASEditable();
	if ( ! ready ) return apply();
	ready.then( apply ).catch( error => app._issues.warn( ISSUE_CODES.STORAGE_READ_FAILED, `reading the TLAS back failed: ${error.message}` ) );

}

export function setMeshVisibilityByUuid( app, uuid, visible ) {

	const object = app.getScene()?.getObjectByProperty( 'uuid', uuid );
	if ( ! object ) return null;
	const next = typeof visible === 'function' ? !! visible( object.visible ) : !! visible;
	object.visible = next;
	app.updateAllMeshVisibility();
	return next;

}

export function setTextureTransform( app, materialIndex, textureName, transform ) {

	app.stages.pathTracer?.materialData.updateTextureTransform( materialIndex, textureName, transform );
	app.reset();

}

export async function setTextureColorSpace( app, texture, choice ) {

	if ( ! texture?.isTexture ) throw new Error( 'setTextureColorSpace wants a three.js texture' );

	const ud = texture.userData ?? ( texture.userData = {} );
	if ( ud.__rayzeeOriginalColorSpace === undefined ) ud.__rayzeeOriginalColorSpace = texture.colorSpace;
	const original = ud.__rayzeeOriginalColorSpace;

	delete ud.ocioColorSpace;
	delete ud.__rayzeeColorSpaceChoice;

	if ( choice === null || choice === undefined ) {

		texture.colorSpace = original;
		delete ud.__rayzeeOriginalColorSpace;

	} else if ( choice === 'srgb' || choice === 'linear' ) {

		texture.colorSpace = choice === 'srgb' ? SRGBColorSpace : LinearSRGBColorSpace;
		ud.__rayzeeColorSpaceChoice = choice;

	} else {

		if ( ! app.color?.hasConfig ) throw new Error( `"${choice}" needs a colour config loaded` );
		ud.ocioColorSpace = choice;
		texture.colorSpace = SRGBColorSpace;

	}

	texture.needsUpdate = true;
	if ( app.stages.pathTracer?.sdfs ) await app.rebuildMaterials();

}

export function setMaterialXSetting( app, material, key, value, options ) {

	const latest = app._materialXLatest ??= new WeakMap();
	const edits = latest.get( material ) ?? new Map();
	latest.set( material, edits );
	const ticket = {};
	edits.set( key, ticket );
	// One edit and its rebuild at a time: a rebuild started under another frees arrays the first still binds.
	const run = ( app._materialXEdits ?? Promise.resolve() ).then( async () => {

		if ( edits.get( key ) !== ticket ) return false;
		const changed = await app.assetLoader.setMaterialXSetting( material, key, value, options );
		if ( ! changed?.length ) return false;
		await app.rebuildMaterials();
		// rebuildMaterials leaves the light list alone: it would keep the emission each material had before.
		const byUuid = new Map( changed.map( ( m ) => [ m.uuid, m ] ) );
		const emission = [];
		app._sdf?.materials?.forEach( ( record, materialIndex ) => {

			const m = record && byUuid.get( record.uuid );
			if ( m ) emission.push( { materialIndex, property: 'emissive', value: m.emissive }, { materialIndex, property: 'emissiveIntensity', value: m.emissiveIntensity } );

		} );
		if ( emission.length ) app._uploadEmissivePayload( app._sdf.updateMaterialsEmissive( emission ) );
		return true;

	} );
	app._materialXEdits = run.catch( () => {} );
	return run;

}

export async function rebuildMaterials( app, scene ) {

	await app.ensureSceneResident();
	const stage = app.stages.pathTracer;
	await stage?.rebuildMaterials( scene || app.meshScene );
	// Arrays the rebuild replaced are freed; the scene's processor no longer owns any.
	if ( app._sdf && stage?.materialData.srgbBuckets !== app._sdf.srgbBucketTextures ) app._sdf.srgbBucketTextures = app._sdf.linearBucketTextures = null;

	// Loaded without texture coordinates, and a material has a texture now, or shows vertex colours no material showed:
	// the triangles go up again from the records. Else the colours alone, for a material swapped or a new working space.
	const sdf = app._sdf?.triangles ? app._sdf : null;
	const vertexColors = sdf?.vertexColorSource() ?? null;
	const textured = stage?.triangleStorageNode?.withoutUV && sdf && usesTextureCoordinates( scene || app.meshScene );
	if ( textured || stage?.vertexColorsNeedBuffers( vertexColors ) ) {

		if ( textured ) sdf.textureCoordinates = true;
		stage.setTriangleData( sdf.triangles, sdf.triangleCount, { textureCoordinates: sdf.textureCoordinates, vertexColors } );
		stage.setupMaterial();

	} else if ( usesVertexColors( stage?.triangleStorageNode ) ) {

		const all = sdf?.vertexColorSource( { all: true } );
		if ( all ) stage.writeVertexColors( all );

	}

	app.reset();

}
