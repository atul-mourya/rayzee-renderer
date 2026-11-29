/**
 * AnimationManager — Drives animation clips for the path tracer.
 *
 * Deforming clips (a SkinnedMesh or morph track) return a per-mesh position reader for
 * PathTracerApp.refitBVH(), which reads only skinned and morphed meshes. Every mesh that only
 * moves is handed to `applyPoseCallback`, which updates placements only — a refit would bake world
 * positions into triangles that other placements share.
 */

import { AnimationClip, AnimationMixer, EventDispatcher, Timer, Vector3, LoopRepeat, LoopOnce, PropertyBinding } from 'three';
import { EngineEvents } from '../../EngineEvents.js';
import { isDeformable } from '../../scene/GeometryExtractor.js';
import { createLogger } from '../../Logger.js';

const log = createLogger( 'animation' );

/**
 * PropertyBinding.findNode from one walk of `root`: three walks the tree again for every track it binds. The first node
 * in pre-order whose name or uuid matches wins, as there.
 */
function nodeFinder( root ) {

	const first = new Map();
	for ( const child of root.children ?? [] ) child.traverse( node => {

		if ( ! first.has( node.name ) ) first.set( node.name, node );
		if ( ! first.has( node.uuid ) ) first.set( node.uuid, node );

	} );

	return ( nodeName ) => {

		if ( nodeName === undefined || nodeName === '' || nodeName === '.' || nodeName === - 1 || nodeName === root.name || nodeName === root.uuid ) return root;
		const bone = root.skeleton?.getBoneByName( nodeName );
		if ( bone !== undefined ) return bone;
		return first.get( nodeName ) ?? null;

	};

}

// A clip's light intensities in the engine's units: the loader converted each light's own (`__intensityScale`), so its
// intensity tracks are scaled alike, the rest shared. Per load, as the scale is the light's. Else the clip itself.
function inEngineUnits( clip, find ) {

	let changed = false;
	const tracks = clip.tracks.map( ( track ) => {

		const { nodeName, propertyName } = PropertyBinding.parseTrackName( track.name );
		const scale = propertyName === 'intensity' ? find( nodeName )?.userData?.__intensityScale : undefined;
		if ( ! ( scale > 0 ) || scale === 1 ) return track;
		changed = true;
		const out = track.clone();
		out.values = out.values.map( ( v ) => v * scale );
		// Bezier handles are ( time, value ) pairs.
		for ( const key of [ 'inTangents', 'outTangents' ] ) {

			const tangents = out.settings?.[ key ];
			if ( tangents ) out.settings[ key ] = tangents.map( ( v, i ) => ( i % 2 ? v * scale : v ) );

		}

		return out;

	} );

	return changed ? new AnimationClip( clip.name, clip.duration, tracks, clip.blendMode ) : clip;

}

// Runs `bind` with three's node search under `root` answered by `find`.
function boundWith( root, find, bind ) {

	const findNode = PropertyBinding.findNode;
	PropertyBinding.findNode = ( from, nodeName ) => from === root ? find( nodeName ) : findNode.call( PropertyBinding, from, nodeName );
	try {

		return bind();

	} finally {

		PropertyBinding.findNode = findNode;

	}

}

/** The nodes of `nodes` with no ancestor in it, or null when updating each would cost more than one pass over `root`. */
function subtreeRoots( nodes, root ) {

	const roots = [ ...nodes ].filter( node => {

		for ( let o = node.parent; o; o = o.parent ) if ( nodes.has( o ) ) return false;
		return true;

	} );

	let total = 0, covered = 0;
	root.traverse?.( () => total ++ );
	for ( const node of roots ) node.traverse?.( () => covered ++ );
	return covered + roots.length / 2 < total ? roots : null;

}

export class AnimationManager extends EventDispatcher {

	constructor() {

		super();

		this.mixer = null;
		this.timer = new Timer();
		this.actions = [];
		this.isPlaying = false;

		this._scene = null; // scene root (for matrixWorld updates)
		this._mixerRoot = null; // mixer target (GLTF model root for track resolution)
		this._meshes = null;
		this._meshTriRanges = null; // { start, count, uniqueVerts, indices }[]
		this._meshPositions = null; // per-mesh Float32Array(triCount * 9), allocated on first use
		this._tempVec = new Vector3();
		this._skinnedCache = null; // per-mesh Float32Array for skinned vertex positions
		this._clipsCache = null;
		this._savedTimeScale = 1;
		this.onFinished = null; // callback when a non-looping clip ends
		this._finished = false;

		this._rigid = false;
		this._plans = null; // per clip: { meshes: Int32Array, visibility: boolean, cameras: Camera[], lights: Light[], materials: { mesh, property }[] }
		this._sentMaterials = new Map(); // material → { property: value last handed to applyPoseCallback }
		this._posedClip = null; // the clip the last pose was of
		this._allPlan = null;
		this._activeClip = 0;
		this._slotOf = null; // meshIndex -> row in the two caches below, or -1
		this._lastWorld = null; // world matrix last handed to applyPoseCallback, 16 per row
		this._lastVisible = null; // 0 / 1, or 2 before the first pose
		this._lastMeshWorld = null; // deforming clips: world matrix at each mesh's last read, 16 per mesh
		this._lastMorphWeights = null;

		/** Injected by PathTracerApp — wakes the render loop after play/resume. */
		this.wakeCallback = null;

		/** Injected by PathTracerApp — receives `{ meshIndices, visibilityChanged, cameras, lights, materials }`. */
		this.applyPoseCallback = null;

	}

	/**
	 * Initialize with scene data and animation clips.
	 * Call after loadSceneData() completes.
	 *
	 * @param {Object3D} scene - Top-level scene (for full matrixWorld updates)
	 * @param {Object3D} mixerRoot - GLTF model root (for animation track name resolution)
	 * @param {Mesh[]} meshes - SceneProcessor.meshes (extraction order)
	 * @param {AnimationClip[]} animations - GLTF animation clips
	 */
	init( scene, mixerRoot, meshes, animations ) {

		this.dispose();

		if ( ! animations || animations.length === 0 ) return;

		this._scene = scene;
		this._mixerRoot = mixerRoot;
		this._meshes = meshes;

		// Try mixerRoot (GLTF model root) first for track resolution.
		// Fall back to scene if no tracks bind successfully.
		this.mixer = new AnimationMixer( mixerRoot );
		const find = nodeFinder( mixerRoot );
		let actions = boundWith( mixerRoot, find, () => animations.map( clip => this.mixer.clipAction( inEngineUnits( clip, find ) ) ) );

		// Check if any tracks actually bind to nodes in the mixer root hierarchy.
		// If not, retry with the top-level scene as mixer root.
		const hasBoundTracks = animations.some( clip => clip.tracks.some( track => find( PropertyBinding.parseTrackName( track.name ).nodeName ) ) );

		if ( ! hasBoundTracks && mixerRoot !== scene ) {

			log.debug( 'Tracks did not resolve from model root, retrying with scene root' );
			this.mixer = new AnimationMixer( scene );
			this._mixerRoot = scene;
			const sceneFind = nodeFinder( scene );
			actions = boundWith( scene, sceneFind, () => animations.map( clip => this.mixer.clipAction( inEngineUnits( clip, sceneFind ) ) ) );

		}

		this.actions = actions;

		this._rigid = ! meshes.some( m => m?.isSkinnedMesh ) &&
			! animations.some( clip => clip.tracks.some( t => t.name.includes( 'morphTargetInfluences' ) ) );
		this._planClips( animations );

		// Listen for non-looping clip completion
		this.mixer.addEventListener( 'finished', () => {

			// Reported once the last pose is applied: three fires this inside mixer.update(), before it is.
			this.isPlaying = false;
			this.timer.reset();
			this._finished = true;

		} );

		// Precompute per-mesh triangle ranges (must match GeometryExtractor traversal order)
		this._meshTriRanges = [];
		this._skinnedCache = [];
		let offset = 0;

		for ( const mesh of meshes ) {

			const geometry = mesh.geometry;
			const positions = geometry.attributes.position;
			const indices = geometry.index ? geometry.index.array : null;
			const count = indices ? indices.length / 3 : positions.count / 3;
			const uniqueVerts = positions.count;

			this._meshTriRanges.push( { start: offset, count, uniqueVerts, indices } );
			offset += count;

		}

		// Scratch is per mesh and allocated on first use. One scene-wide output buffer would be
		// 9 floats × every triangle — 1,030 MB at 30M, past what a renderer can allocate.
		this._skinnedCache = [];
		this._meshPositions = [];
		this._lastMeshWorld = this._rigid ? null : new Float64Array( meshes.length * 16 ).fill( NaN );
		this._lastMorphWeights = [];

		const skinnedCount = meshes.filter( m => m.isSkinnedMesh ).length;
		log.debug( `Init: ${animations.length} clips, ${meshes.length} meshes (${skinnedCount} skinned), ${offset} triangles, ${this._rigid ? 'rigid' : 'deforming'}` );

	}

	/** Which meshes, cameras and lights each clip moves, directly or through an ancestor. @private */
	_planClips( animations ) {

		const root = this._mixerRoot;
		const find = nodeFinder( root );

		const lights = [];
		root.traverse( o => o.isLight && lights.push( o ) );

		this._sentMaterials = new Map();
		this._plans = animations.map( clip => {

			const animated = new Set();
			const materials = [];
			let visibility = false;
			let unresolved = false;
			for ( const track of clip.tracks ) {

				const { nodeName, objectName, propertyName } = PropertyBinding.parseTrackName( track.name );
				const node = find( nodeName );
				if ( ! node ) {

					unresolved = true;
					continue;

				}

				// A material's property (`mesh.material.emissiveIntensity`): sent as an edit, the mesh left where it is.
				if ( objectName === 'material' ) {

					if ( node.isMesh && ! Array.isArray( node.material ) ) materials.push( { mesh: node, property: propertyName } );
					continue;

				}

				animated.add( node );
				if ( propertyName === 'visible' ) visibility = true;

			}

			const meshes = [];
			for ( let m = 0; m < this._meshes.length; m ++ ) {

				for ( let o = this._meshes[ m ]; o; o = o.parent ) {

					if ( animated.has( o ) ) {

						meshes.push( m );
						break;

					}

				}

			}

			const cameras = new Set();
			for ( const node of animated ) node.traverse( o => o.isCamera && cameras.add( o ) );

			// A light moves with its node, and turns with its target's.
			const moves = ( o ) => {

				for ( ; o; o = o.parent ) if ( animated.has( o ) ) return true;
				return false;

			};

			return { meshes: Int32Array.from( meshes ), visibility, cameras: [ ...cameras ], lights: lights.filter( l => moves( l ) || moves( l.target ) ), materials, nodes: unresolved ? null : animated, roots: unresolved ? null : subtreeRoots( animated, root ) };

		} );

		this._allPlan = null;
		if ( ! this._rigid ) return;

		this._slotOf = new Int32Array( this._meshes.length ).fill( - 1 );
		let rows = 0;
		for ( const plan of this._plans ) for ( const m of plan.meshes ) if ( this._slotOf[ m ] < 0 ) this._slotOf[ m ] = rows ++;

		// Unknown until the first pose, which therefore sends every animated mesh.
		this._lastWorld = new Float64Array( rows * 16 ).fill( NaN );
		this._lastVisible = new Uint8Array( rows ).fill( 2 );

	}

	/** The plan for a clip index, or the union of every clip for -1. @private */
	_planFor( clipIndex ) {

		if ( ! this._plans ) return null;
		if ( clipIndex >= 0 ) return this._plans[ clipIndex ] ?? null;

		if ( ! this._allPlan ) {

			const meshes = new Set(), cameras = new Set(), lights = new Set(), materials = [];
			let visibility = false;
			let nodes = new Set();
			for ( const plan of this._plans ) {

				plan.meshes.forEach( m => meshes.add( m ) );
				plan.cameras.forEach( c => cameras.add( c ) );
				plan.lights.forEach( l => lights.add( l ) );
				materials.push( ...plan.materials );
				visibility ||= plan.visibility;
				if ( nodes && plan.nodes ) plan.nodes.forEach( n => nodes.add( n ) );
				else nodes = null;

			}

			this._allPlan = { meshes: Int32Array.from( meshes ), visibility, cameras: [ ...cameras ], lights: [ ...lights ], materials, nodes, roots: nodes ? subtreeRoots( nodes, this._mixerRoot ) : null };

		}

		return this._allPlan;

	}

	/** Send meshes whose world matrix or visibility changed since the last pose. @private */
	_applyRigidPose( clipIndex ) {

		const plan = this._planFor( clipIndex );
		if ( ! plan ) return;

		const moved = [];
		let visibilityChanged = false;
		const last = this._lastWorld, lastVisible = this._lastVisible;

		for ( const m of plan.meshes ) {

			const mesh = this._meshes[ m ];
			const row = this._slotOf[ m ];
			const e = mesh.matrixWorld.elements;
			const o = row * 16;

			for ( let i = 0; i < 16; i ++ ) {

				if ( last[ o + i ] !== e[ i ] ) {

					for ( let j = 0; j < 16; j ++ ) last[ o + j ] = e[ j ];
					moved.push( m );
					break;

				}

			}

			if ( plan.visibility || lastVisible[ row ] === 2 ) {

				let visible = 1;
				for ( let n = mesh; n; n = n.parent ) if ( ! n.visible ) {

					visible = 0;
					break;

				}

				if ( lastVisible[ row ] !== visible ) {

					lastVisible[ row ] = visible;
					visibilityChanged = true;

				}

			}

		}

		const materials = this._changedMaterials();
		const lights = this._lightsFor( plan, clipIndex );
		if ( moved.length || visibilityChanged || plan.cameras.length || lights.length || materials.length ) {

			this.applyPoseCallback?.( { meshIndices: moved, visibilityChanged, cameras: plan.cameras, lights, materials } );

		}

	}

	/** The clip's lights; every clip's on its first pose, as starting it put the others' back. @private */
	_lightsFor( plan, clipIndex ) {

		if ( clipIndex === this._posedClip ) return plan.lights;
		this._posedClip = clipIndex;
		return this._planFor( - 1 )?.lights ?? plan.lights;

	}

	/**
	 * The keyed material properties whose value moved since it was last sent, `{ mesh, property, value }` each, the value
	 * a copy (a colour's). Each material once a property, however many meshes share it. Every clip's, not the active
	 * one's: stopping or switching clips puts the others' back.
	 * @private
	 */
	_changedMaterials() {

		const out = [];
		for ( const { mesh, property } of this._planFor( - 1 )?.materials ?? [] ) {

			const material = mesh.material;
			const value = material?.[ property ];
			if ( value === undefined ) continue;
			// A colour or vector by its components, never by the object a clip keeps writing into.
			const key = value?.toArray ? value.toArray().join() : value;
			let sent = this._sentMaterials.get( material );
			if ( ! sent ) this._sentMaterials.set( material, sent = {} );
			if ( sent[ property ] === key ) continue;
			sent[ property ] = key;
			out.push( { mesh, property, value: value?.clone ? value.clone() : value } );

		}

		return out;

	}

	/**
	 * Start playing an animation clip.
	 * @param {number} [clipIndex=0] - Index into the actions array, or -1 for all
	 */
	play( clipIndex = 0 ) {

		if ( ! this.mixer || this.actions.length === 0 ) return;

		this.mixer.stopAllAction();

		if ( clipIndex === - 1 ) {

			for ( const action of this.actions ) action.play();

		} else if ( clipIndex >= 0 && clipIndex < this.actions.length ) {

			this.actions[ clipIndex ].play();

		}

		this._activeClip = clipIndex;
		this.timer.reset();
		this.isPlaying = true;
		this.wakeCallback?.();
		this.dispatchEvent( { type: EngineEvents.ANIMATION_STARTED } );

	}

	/**
	 * Pause animation — preserves current time position.
	 */
	pause() {

		if ( ! this.mixer ) return;

		this.mixer.timeScale = 0;
		this.timer.reset();
		this.isPlaying = false;
		this.dispatchEvent( { type: EngineEvents.ANIMATION_PAUSED } );

	}

	/**
	 * Resume animation from paused state.
	 */
	resume() {

		if ( ! this.mixer ) return;

		this.mixer.timeScale = this._savedTimeScale || 1;
		this.timer.reset();
		this.isPlaying = true;
		this.wakeCallback?.();
		this.dispatchEvent( { type: EngineEvents.ANIMATION_STARTED } );

	}

	/**
	 * Stop animation — resets to beginning.
	 */
	stop() {

		if ( ! this.mixer ) return;

		// Restores every animated property to its loaded value.
		this.mixer.stopAllAction();
		this.mixer.timeScale = this._savedTimeScale || 1;
		this.timer.reset();
		this.isPlaying = false;

		// A deforming pose stays, lights and cameras with it, until its next play or seek refits it; materials go back now.
		if ( this._rigid ) {

			this._mixerRoot.updateMatrixWorld( true );
			this._applyRigidPose( - 1 );

		} else {

			const materials = this._changedMaterials();
			if ( materials.length ) this.applyPoseCallback?.( { meshIndices: [], visibilityChanged: false, cameras: [], lights: [], materials } );

		}

		this.dispatchEvent( { type: EngineEvents.ANIMATION_STOPPED } );

	}

	/**
	 * Set playback speed.
	 * @param {number} speed - Multiplier (1.0 = normal, 0.5 = half, 2.0 = double)
	 */
	setSpeed( speed ) {

		this._savedTimeScale = speed;
		if ( this.mixer && this.isPlaying ) this.mixer.timeScale = speed;

	}

	/**
	 * Set loop mode for all actions.
	 * @param {boolean} loop - true for LoopRepeat, false for LoopOnce
	 */
	setLoop( loop ) {

		const mode = loop ? LoopRepeat : LoopOnce;
		for ( const action of this.actions ) {

			action.setLoop( mode );
			action.clampWhenFinished = ! loop;

		}

	}

	/**
	 * Seek to an absolute time and prepare deformed vertex positions.
	 * Does not require playback — works from any state (stopped, paused, playing).
	 *
	 * @param {number} time - Absolute time in seconds
	 * @param {number} [clipIndex=0] - Clip to evaluate, or -1 for all active
	 * @returns {function(number): Float32Array|null} Per-mesh reader for refitBVH, or null if no
	 *   mixer or the clips are rigid
	 */
	seekTo( time, clipIndex = 0 ) {

		if ( ! this.mixer || this.actions.length === 0 ) return null;

		this._activeClip = clipIndex;

		// Ensure the target action(s) are active so setTime evaluates them.
		// Actions must NOT be paused — setTime() calls update() internally,
		// which skips paused actions entirely.
		this.mixer.stopAllAction();

		if ( clipIndex === - 1 ) {

			for ( const action of this.actions ) action.play();

		} else if ( clipIndex >= 0 && clipIndex < this.actions.length ) {

			this.actions[ clipIndex ].play();

		}

		// setTime() resets mixer.time to 0, resets all action times to 0,
		// then calls update(time) to evaluate at the absolute time position
		this.mixer.setTime( time );

		// Pause after evaluation to prevent further time advancement
		for ( const action of this.actions ) {

			if ( action.isRunning() ) action.paused = true;

		}

		return this._settle();

	}

	/**
	 * Get the current playback time of the mixer.
	 * @returns {number}
	 */
	get currentTime() {

		return this.mixer?.time || 0;

	}

	/**
	 * Advance animation and prepare deformed positions.
	 * Call once per frame from the animate loop.
	 *
	 * @returns {function(number): Float32Array|null} Per-mesh reader for refitBVH, or null if not
	 *   playing or the clips are rigid
	 */
	update() {

		if ( ! this.isPlaying || ! this.mixer ) return null;

		this.timer.update();
		const delta = this.timer.getDelta();
		this.mixer.update( delta );

		return this._settle();

	}

	/** The pose's reader, then a clip's end reported. @private */
	_settle() {

		const reader = this._poseReader();
		if ( this._finished ) {

			this._finished = false;
			this.onFinished?.();

		}

		return reader;

	}

	/** A reusable per-mesh buffer, grown only when that mesh is first skinned. @private */
	_scratch( cache, index, length ) {

		const have = cache[ index ];
		return have && have.length === length ? have : ( cache[ index ] = new Float32Array( length ) );

	}

	/**
	 * Settle the pose, then hand back a reader that skins one mesh at a time. The refit pulls each
	 * mesh as it needs it, so only one mesh's worth of deformed positions exists at any moment.
	 * @private
	 */
	_poseReader() {

		// Bones live outside mesh subtrees so per-mesh updateMatrixWorld() misses them. Doing it
		// once here, on mixerRoot rather than the scene, keeps unrelated static objects out of it.
		// A rigid clip moves only what its tracks name, so only those subtrees are updated.
		const roots = this._rigid ? this._planFor( this._activeClip )?.roots : null;
		if ( roots ) for ( const node of roots ) node.updateMatrixWorld( true );
		else this._mixerRoot.updateMatrixWorld( true );

		if ( this._rigid ) {

			this._applyRigidPose( this._activeClip );
			return null;

		}

		const plan = this._planFor( this._activeClip );
		const materials = this._changedMaterials();
		const lights = plan ? this._lightsFor( plan, this._activeClip ) : [];
		if ( plan?.cameras.length || lights.length || materials.length ) this.applyPoseCallback?.( { meshIndices: [], visibilityChanged: false, cameras: plan?.cameras ?? [], lights, materials } );

		// Decided once per reader: an expanded instanced emitter asks for one mesh several times.
		const moved = new Int8Array( this._meshes.length );
		const reader = m => {

			const mesh = this._meshes[ m ];
			if ( moved[ m ] === 0 ) moved[ m ] = isDeformable( mesh ) && ( mesh.isSkinnedMesh || this._poseChanged( m ) ) ? 1 : - 1;
			return moved[ m ] > 0 ? this._computeMeshPositions( m ) : null;

		};

		// A mesh that only moves goes by its placement (its triangles may be another mesh's too), once the refit has
		// landed, so it moves with the bent ones.
		reader.placed = [];
		for ( const m of plan?.meshes ?? [] ) if ( ! isDeformable( this._meshes[ m ] ) && this._poseChanged( m ) ) reader.placed.push( m );
		return reader;

	}

	/**
	 * Moves, by their placements, the meshes a deforming pose moved without bending. Call it once that pose's reader has
	 * been refit, so they reach the screen with the bent ones.
	 *
	 * @param {function(number): Float32Array|null} reader - what update() or seekTo() returned
	 */
	applyPlaced( reader ) {

		if ( reader?.placed?.length ) this.applyPoseCallback?.( { meshIndices: reader.placed, visibilityChanged: false, cameras: [] } );

	}

	/** Whether a mesh's world matrix or morph weights differ from when its positions were last read. @private */
	_poseChanged( m ) {

		const mesh = this._meshes[ m ];
		const last = this._lastMeshWorld;
		const e = mesh.matrixWorld.elements;
		const o = m * 16;
		let changed = false;

		for ( let i = 0; i < 16; i ++ ) {

			if ( last[ o + i ] !== e[ i ] ) {

				for ( let j = 0; j < 16; j ++ ) last[ o + j ] = e[ j ];
				changed = true;
				break;

			}

		}

		const weights = mesh.morphTargetInfluences;
		if ( weights?.length ) {

			const lastWeights = this._lastMorphWeights[ m ];
			if ( ! lastWeights || lastWeights.length !== weights.length || lastWeights.some( ( w, i ) => w !== weights[ i ] ) ) {

				this._lastMorphWeights[ m ] = Float64Array.from( weights );
				changed = true;

			}

		}

		return changed;

	}

	/**
	 * Skin one mesh into its own buffer. Two phases for indexed geometry: skin the unique
	 * vertices, then assemble triangles from the index buffer.
	 * @private
	 */
	_computeMeshPositions( m ) {

		const tempVec = this._tempVec;
		const mesh = this._meshes[ m ];
		const { count, uniqueVerts, indices } = this._meshTriRanges[ m ];
		const skinned = this._scratch( this._skinnedCache, m, uniqueVerts * 3 );
		const output = this._scratch( this._meshPositions, m, count * 9 );

		const worldMatrix = mesh.matrixWorld;

		// Phase 1: Compute world-space positions for all unique vertices
		for ( let v = 0; v < uniqueVerts; v ++ ) {

			// getVertexPosition handles morph targets + bone transforms (local space)
			mesh.getVertexPosition( v, tempVec );
			// Transform to world space (matches GeometryExtractor behavior)
			tempVec.applyMatrix4( worldMatrix );

			skinned[ v * 3 ] = tempVec.x;
			skinned[ v * 3 + 1 ] = tempVec.y;
			skinned[ v * 3 + 2 ] = tempVec.z;

		}

		// Phase 2: Assemble triangles
		if ( indices ) {

			for ( let t = 0; t < count; t ++ ) {

				const t3 = t * 3;
				const i0 = indices[ t3 ] * 3;
				const i1 = indices[ t3 + 1 ] * 3;
				const i2 = indices[ t3 + 2 ] * 3;
				const o = t * 9;

				output[ o ] = skinned[ i0 ];
				output[ o + 1 ] = skinned[ i0 + 1 ];
				output[ o + 2 ] = skinned[ i0 + 2 ];
				output[ o + 3 ] = skinned[ i1 ];
				output[ o + 4 ] = skinned[ i1 + 1 ];
				output[ o + 5 ] = skinned[ i1 + 2 ];
				output[ o + 6 ] = skinned[ i2 ];
				output[ o + 7 ] = skinned[ i2 + 1 ];
				output[ o + 8 ] = skinned[ i2 + 2 ];

			}

		} else {

			// Non-indexed: vertices are sequential triplets
			for ( let t = 0; t < count; t ++ ) {

				const v0 = ( t * 3 ) * 3;
				const v1 = ( t * 3 + 1 ) * 3;
				const v2 = ( t * 3 + 2 ) * 3;
				const o = t * 9;

				output[ o ] = skinned[ v0 ];
				output[ o + 1 ] = skinned[ v0 + 1 ];
				output[ o + 2 ] = skinned[ v0 + 2 ];
				output[ o + 3 ] = skinned[ v1 ];
				output[ o + 4 ] = skinned[ v1 + 1 ];
				output[ o + 5 ] = skinned[ v1 + 2 ];
				output[ o + 6 ] = skinned[ v2 ];
				output[ o + 7 ] = skinned[ v2 + 1 ];
				output[ o + 8 ] = skinned[ v2 + 2 ];

			}

		}

		return output;

	}

	/**
	 * Whether animation clips are available.
	 */
	get hasAnimations() {

		return this.actions.length > 0;

	}

	/**
	 * Get info about available animation clips.
	 * @returns {{ index: number, name: string, duration: number }[]}
	 */
	get clips() {

		if ( ! this._clipsCache ) {

			this._clipsCache = this.actions.map( ( action, index ) => {

				const clip = action.getClip();
				return { index, name: clip.name || `Clip ${index}`, duration: clip.duration };

			} );

		}

		return this._clipsCache;

	}

	dispose() {

		if ( this.mixer ) {

			// Stopping restores every node. Not uncacheRoot: three recounts the remaining bindings at each removal.
			this.mixer.stopAllAction();
			this.mixer = null;

		}

		this.actions = [];
		this.isPlaying = false;
		this.timer.reset();
		this._scene = null;
		this._mixerRoot = null;
		this._meshes = null;
		this._meshTriRanges = null;
		this._meshPositions = null;
		this._skinnedCache = null;
		this._clipsCache = null;
		this._rigid = false;
		this._plans = null;
		this._allPlan = null;
		this._sentMaterials = new Map();
		this._posedClip = null;
		this._activeClip = 0;
		this._slotOf = null;
		this._lastWorld = null;
		this._lastVisible = null;
		this._lastMeshWorld = null;
		this._lastMorphWeights = null;

	}

}
