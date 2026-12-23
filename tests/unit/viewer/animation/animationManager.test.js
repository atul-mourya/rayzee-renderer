import { describe, it, expect, vi, beforeEach } from 'vitest';

// Mock Three.js dependencies before importing AnimationManager
vi.mock( 'three', async ( importOriginal ) => {

	const LoopRepeat = 2201;
	const LoopOnce = 2200;

	class Clock {

		constructor( autoStart ) {

			this.running = autoStart !== false;
			this._delta = 1 / 60;

		}

		start() {

			this.running = true;

		}
		stop() {

			this.running = false;

		}
		getDelta() {

			return this._delta;

		}

	}

	class Timer {

		constructor() {

			this._delta = 1 / 60;

		}

		reset() {}
		update() {}
		getDelta() {

			return this._delta;

		}

	}

	class Vector3 {

		constructor( x = 0, y = 0, z = 0 ) {

			this.x = x; this.y = y; this.z = z;

		}

		applyMatrix4() {

			return this;

		}

	}

	class AnimationMixer {

		constructor() {

			this.time = 0;
			this.timeScale = 1;
			this._actions = [];
			this._listeners = {};

		}

		addEventListener( type, fn ) {

			if ( ! this._listeners[ type ] ) this._listeners[ type ] = [];
			this._listeners[ type ].push( fn );

		}

		removeEventListener( type, fn ) {

			if ( ! this._listeners[ type ] ) return;
			this._listeners[ type ] = this._listeners[ type ].filter( l => l !== fn );

		}

		clipAction( clip ) {

			const action = {
				_clip: clip,
				_loop: LoopRepeat,
				paused: false,
				clampWhenFinished: false,
				play: vi.fn( function () {

					this.paused = false; return this;

				} ),
				stop: vi.fn().mockReturnThis(),
				isRunning: vi.fn( () => true ),
				getClip: () => clip,
				setLoop: vi.fn( function ( mode ) {

					this._loop = mode;

				} ),
			};
			this._actions.push( action );
			return action;

		}

		update( delta ) {

			this.time += delta * this.timeScale;

		}
		setTime( t ) {

			this.time = 0; this._actions.forEach( a => {

				a.time = 0;

			} ); this.update( t );

		}
		stopAllAction() {

			this._actions.forEach( a => a.stop() );

		}
		uncacheRoot() {}

	}

	class EventDispatcher {

		constructor() {

			this._listeners = {};

		}
		addEventListener( type, fn ) {

			( this._listeners[ type ] ??= [] ).push( fn );

		}
		removeEventListener( type, fn ) {

			const a = this._listeners[ type ]; if ( a ) {

				const i = a.indexOf( fn ); if ( i >= 0 ) a.splice( i, 1 );

			}

		}
		dispatchEvent( event ) {

			( this._listeners[ event.type ] || [] ).forEach( fn => fn( event ) );

		}

	}

	const PropertyBinding = {
		parseTrackName( name ) {

			const dot = name.lastIndexOf( '.' );
			return { nodeName: name.slice( 0, dot ), propertyName: name.slice( dot + 1 ) };

		}
	};

	return { ...await importOriginal(), AnimationMixer, Clock, Timer, Vector3, LoopRepeat, LoopOnce, EventDispatcher, PropertyBinding };

} );

vi.mock( '@/core/EngineEvents.js', () => ( {
	EngineEvents: {
		ANIMATION_STARTED: 'ANIMATION_STARTED',
		ANIMATION_PAUSED: 'ANIMATION_PAUSED',
		ANIMATION_STOPPED: 'ANIMATION_STOPPED',
	}
} ) );

const { AnimationManager } = await import( '@/core/viewer/animation/AnimationManager.js' );

describe( 'AnimationManager', () => {

	let manager;
	let mockScene;
	let mockMixerRoot;
	let mockMeshes;
	let mockAnimations;

	beforeEach( () => {

		manager = new AnimationManager();

		mockScene = {
			name: 'Scene',
			updateMatrixWorld: vi.fn(),
			getObjectByName: vi.fn( () => null ),
			traverse( visit ) {

				visit( this );

			},
		};

		mockMixerRoot = {
			name: 'ModelRoot',
			children: [ { name: 'Bone1', uuid: 'bone-1', traverse( visit ) {

				visit( this );

			} } ],
			getObjectByName: vi.fn( ( name ) => name === 'Bone1' ? {} : undefined ),
			updateMatrixWorld: vi.fn(),
			traverse( visit ) {

				visit( this );
				this.children.forEach( ( c ) => c.traverse( visit ) );

			},
		};

		// Mock mesh with geometry
		const positions = new Float32Array( [ 0, 0, 0, 1, 0, 0, 0, 1, 0 ] );
		const indices = new Uint16Array( [ 0, 1, 2 ] );
		// Skinned, so clips deform and positions come back for a refit.
		mockMeshes = [ {
			isSkinnedMesh: true,
			matrixWorld: { elements: new Float32Array( 16 ) },
			geometry: {
				attributes: {
					position: { array: positions, count: 3, itemSize: 3 },
				},
				morphAttributes: {},
				index: { array: indices },
			},
			updateMatrixWorld: vi.fn(),
		} ];

		mockAnimations = [
			{ name: 'Walk', duration: 2.0, tracks: [ { name: 'Bone1.position' } ] },
			{ name: 'Run', duration: 1.5, tracks: [ { name: 'Bone1.quaternion' } ] },
		];

	} );

	describe( 'init', () => {

		it( 'creates actions for all clips', () => {

			manager.init( mockScene, mockMixerRoot, mockMeshes, mockAnimations );
			expect( manager.actions ).toHaveLength( 2 );
			expect( manager.hasAnimations ).toBe( true );

		} );

		it( 'precomputes mesh triangle ranges', () => {

			manager.init( mockScene, mockMixerRoot, mockMeshes, mockAnimations );
			expect( manager._meshTriRanges ).toHaveLength( 1 );
			expect( manager._meshTriRanges[ 0 ].start ).toBe( 0 );
			expect( manager._meshTriRanges[ 0 ].count ).toBe( 1 );
			expect( manager._meshTriRanges[ 0 ].uniqueVerts ).toBe( 3 );

		} );

		it( 'allocates no position storage until a mesh is skinned', () => {

			manager.init( mockScene, mockMixerRoot, mockMeshes, mockAnimations );
			expect( manager._meshPositions ).toEqual( [] );
			expect( manager._skinnedCache ).toEqual( [] );

			manager._poseMesh( 0 );
			expect( manager._meshPositions[ 0 ] ).toBeInstanceOf( Float32Array );
			expect( manager._meshPositions[ 0 ].length ).toBe( 9 ); // that mesh alone

		} );

		it( 'skips init for empty animations', () => {

			manager.init( mockScene, mockMixerRoot, mockMeshes, [] );
			expect( manager.hasAnimations ).toBe( false );
			expect( manager.mixer ).toBeNull();

		} );

		it( 'falls back to scene root if tracks do not resolve from mixerRoot', () => {

			mockMixerRoot.getObjectByName = vi.fn( () => undefined );
			mockMixerRoot.children = [];
			mockMixerRoot.name = 'NoMatch';

			manager.init( mockScene, mockMixerRoot, mockMeshes, mockAnimations );
			expect( manager._mixerRoot ).toBe( mockScene );

		} );

	} );

	describe( 'play / pause / resume / stop', () => {

		it( 'starts playback and sets isPlaying', () => {

			manager.init( mockScene, mockMixerRoot, mockMeshes, mockAnimations );
			manager.play( 0 );
			expect( manager.isPlaying ).toBe( true );
			expect( manager.actions[ 0 ].play ).toHaveBeenCalled();

		} );

		it( 'pauses playback', () => {

			manager.init( mockScene, mockMixerRoot, mockMeshes, mockAnimations );
			manager.play( 0 );
			manager.pause();
			expect( manager.isPlaying ).toBe( false );
			expect( manager.mixer.timeScale ).toBe( 0 );

		} );

		it( 'resumes from pause', () => {

			manager.init( mockScene, mockMixerRoot, mockMeshes, mockAnimations );
			manager.play( 0 );
			manager.pause();
			manager.resume();
			expect( manager.isPlaying ).toBe( true );

		} );

		it( 'stops playback', () => {

			manager.init( mockScene, mockMixerRoot, mockMeshes, mockAnimations );
			manager.play( 0 );
			manager.stop();
			expect( manager.isPlaying ).toBe( false );

		} );

		it( 'plays all clips with clipIndex -1', () => {

			manager.init( mockScene, mockMixerRoot, mockMeshes, mockAnimations );
			manager.play( - 1 );
			expect( manager.actions[ 0 ].play ).toHaveBeenCalled();
			expect( manager.actions[ 1 ].play ).toHaveBeenCalled();

		} );

	} );

	describe( 'setSpeed / setLoop', () => {

		it( 'sets saved timeScale', () => {

			manager.init( mockScene, mockMixerRoot, mockMeshes, mockAnimations );
			manager.setSpeed( 2.0 );
			expect( manager._savedTimeScale ).toBe( 2.0 );

		} );

		it( 'applies timeScale when playing', () => {

			manager.init( mockScene, mockMixerRoot, mockMeshes, mockAnimations );
			manager.play( 0 );
			manager.setSpeed( 2.0 );
			expect( manager.mixer.timeScale ).toBe( 2.0 );

		} );

		it( 'sets loop mode on all actions', () => {

			manager.init( mockScene, mockMixerRoot, mockMeshes, mockAnimations );
			manager.setLoop( false );
			expect( manager.actions[ 0 ].setLoop ).toHaveBeenCalledWith( 2200 ); // LoopOnce
			expect( manager.actions[ 0 ].clampWhenFinished ).toBe( true );

		} );

	} );

	describe( 'clips', () => {

		it( 'returns clip info array', () => {

			manager.init( mockScene, mockMixerRoot, mockMeshes, mockAnimations );
			const clips = manager.clips;
			expect( clips ).toHaveLength( 2 );
			expect( clips[ 0 ] ).toEqual( { index: 0, name: 'Walk', duration: 2.0 } );
			expect( clips[ 1 ] ).toEqual( { index: 1, name: 'Run', duration: 1.5 } );

		} );

	} );

	describe( 'update', () => {

		it( 'returns null when not playing', () => {

			manager.init( mockScene, mockMixerRoot, mockMeshes, mockAnimations );
			expect( manager.update() ).toBeNull();

		} );

		it( 'returns position buffer when playing', () => {

			manager.init( mockScene, mockMixerRoot, mockMeshes, mockAnimations );
			manager.play( 0 );
			const result = manager.update();
			// A per-mesh reader, not one buffer for the scene.
			expect( typeof result ).toBe( 'function' );
			expect( result( 0 ) ).toBeInstanceOf( Float32Array );
			expect( result( 0 ).length ).toBe( 9 );

		} );

		it( 'tells the clip\'s own time with each pose', () => {

			manager.init( mockScene, mockMixerRoot, mockMeshes, mockAnimations );
			manager.timeCallback = vi.fn();
			manager.play( 1 );
			manager.actions[ 1 ].time = 0.25;
			manager.update();
			expect( manager.timeCallback.mock.calls ).toEqual( [[ 0.25 ]] );
			manager.play( - 1 );
			manager.update();
			expect( manager.timeCallback ).toHaveBeenLastCalledWith( manager.mixer.time );

		} );

		it( 'calls mixerRoot.updateMatrixWorld', () => {

			manager.init( mockScene, mockMixerRoot, mockMeshes, mockAnimations );
			manager.play( 0 );
			manager.update();
			expect( mockMixerRoot.updateMatrixWorld ).toHaveBeenCalledWith( true );

		} );

	} );

	describe( 'seekTo', () => {

		it( 'returns null when no mixer', () => {

			expect( manager.seekTo( 1.0 ) ).toBeNull();

		} );

		it( 'seeks to the given time and returns positions', () => {

			manager.init( mockScene, mockMixerRoot, mockMeshes, mockAnimations );
			const result = manager.seekTo( 1.0, 0 );
			expect( typeof result ).toBe( 'function' );
			expect( result( 0 ) ).toHaveLength( 9 );
			expect( manager.mixer.time ).toBe( 1.0 );

		} );

		it( 'activates the correct clip action', () => {

			manager.init( mockScene, mockMixerRoot, mockMeshes, mockAnimations );
			manager.seekTo( 0.5, 1 );
			expect( manager.actions[ 1 ].play ).toHaveBeenCalled();

		} );

		it( 'pauses actions after seeking to prevent further advancement', () => {

			manager.init( mockScene, mockMixerRoot, mockMeshes, mockAnimations );
			manager.seekTo( 1.0, 0 );
			expect( manager.actions[ 0 ].paused ).toBe( true );

		} );

		it( 'plays all clips with clipIndex -1', () => {

			manager.init( mockScene, mockMixerRoot, mockMeshes, mockAnimations );
			manager.seekTo( 0.5, - 1 );
			expect( manager.actions[ 0 ].play ).toHaveBeenCalled();
			expect( manager.actions[ 1 ].play ).toHaveBeenCalled();

		} );

		it( 'works from stopped state', () => {

			manager.init( mockScene, mockMixerRoot, mockMeshes, mockAnimations );
			manager.stop();
			const result = manager.seekTo( 0.5 );
			expect( typeof result ).toBe( 'function' );

		} );

	} );

	describe( 'rigid clips', () => {

		// A root with two meshes: `mover` is animated through its parent group, `still` is not.
		function rigidScene() {

			const node = ( name, extra = {} ) => ( {
				name, uuid: `uuid-${name}`, visible: true, parent: null, children: [],
				matrixWorld: { elements: [ 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1 ] },
				updateMatrixWorld: vi.fn(),
				traverse( fn ) {

					fn( this );
					this.children.forEach( c => c.traverse( fn ) );

				},
				getObjectByName( n ) {

					let hit;
					this.traverse( o => {

						if ( ! hit && o !== this && o.name === n ) hit = o;

					} );
					return hit;

				},
				...extra
			} );

			const geometry = { attributes: { position: { count: 3 } }, index: null };
			const root = node( 'Root' );
			const group = node( 'Group' );
			const mover = node( 'Mover', { geometry } );
			const still = node( 'Still', { geometry } );
			const camera = node( 'Cam', { isCamera: true } );
			const link = ( parent, child ) => {

				child.parent = parent;
				parent.children.push( child );

			};

			link( root, group );
			link( group, mover );
			link( root, still );
			link( root, camera );

			const clips = [ {
				name: 'Move', duration: 1,
				tracks: [ { name: 'Group.position' }, { name: 'Group.visible' }, { name: 'Cam.quaternion' } ]
			} ];

			return { root, group, mover, still, camera, clips, meshes: [ still, mover ] };

		}

		it( 'returns no positions and hands the moved meshes to applyPoseCallback', () => {

			const { root, mover, clips, meshes, camera } = rigidScene();
			const poses = [];
			manager.applyPoseCallback = pose => poses.push( pose );
			manager.init( root, root, meshes, clips );

			manager.play( 0 );
			expect( manager.update() ).toBeNull();

			// The first pose sends every animated mesh, whatever the renderer held before.
			expect( poses ).toHaveLength( 1 );
			expect( poses[ 0 ].meshIndices ).toEqual( [ 1 ] );
			expect( poses[ 0 ].visibilityChanged ).toBe( true );
			expect( poses[ 0 ].cameras ).toEqual( [ camera ] );

			// Unchanged since: nothing to move.
			manager.update();
			expect( poses[ 1 ].meshIndices ).toEqual( [] );
			expect( poses[ 1 ].visibilityChanged ).toBe( false );

			mover.matrixWorld.elements = mover.matrixWorld.elements.map( ( v, i ) => i === 12 ? 5 : v );
			manager.update();
			expect( poses[ 2 ].meshIndices ).toEqual( [ 1 ] );

		} );

		it( 'updates only the subtrees its tracks name', () => {

			const { root, group, camera, still, clips, meshes } = rigidScene();
			manager.init( root, root, meshes, clips );
			manager.play( 0 );
			manager.update();

			expect( group.updateMatrixWorld ).toHaveBeenCalledWith( true );
			expect( camera.updateMatrixWorld ).toHaveBeenCalledWith( true );
			expect( root.updateMatrixWorld ).not.toHaveBeenCalled();
			expect( still.updateMatrixWorld ).not.toHaveBeenCalled();

		} );

		it( 'updates the whole model in one pass when most of it moves', () => {

			const { root, group, clips, meshes } = rigidScene();
			clips[ 0 ].tracks.push( { name: 'Still.position' } );
			manager.init( root, root, meshes, clips );
			manager.play( 0 );
			manager.update();

			expect( root.updateMatrixWorld ).toHaveBeenCalledWith( true );
			expect( group.updateMatrixWorld ).not.toHaveBeenCalled();

		} );

		it( 'updates the whole model when a track names a node it cannot find', () => {

			const { root, group, clips, meshes } = rigidScene();
			clips[ 0 ].tracks.push( { name: 'Missing.position' } );
			manager.init( root, root, meshes, clips );
			manager.play( 0 );
			manager.update();

			expect( root.updateMatrixWorld ).toHaveBeenCalledWith( true );
			expect( group.updateMatrixWorld ).not.toHaveBeenCalled();

		} );

		it( 'reports a visibility change inherited from an ancestor', () => {

			const { root, group, clips, meshes } = rigidScene();
			const poses = [];
			manager.applyPoseCallback = pose => poses.push( pose );
			manager.init( root, root, meshes, clips );
			manager.seekTo( 0 );

			group.visible = false;
			manager.seekTo( 0.5 );
			expect( poses[ 1 ].visibilityChanged ).toBe( true );

		} );

		it( 'seekTo returns null and applies the pose', () => {

			const { root, clips, meshes } = rigidScene();
			const poses = [];
			manager.applyPoseCallback = pose => poses.push( pose );
			manager.init( root, root, meshes, clips );

			expect( manager.seekTo( 0.5, 0 ) ).toBeNull();
			expect( poses ).toHaveLength( 1 );

		} );

		it( 're-applies the restored pose on stop', () => {

			const { root, mover, clips, meshes } = rigidScene();
			const poses = [];
			manager.applyPoseCallback = pose => poses.push( pose );
			manager.init( root, root, meshes, clips );
			manager.play( 0 );
			manager.update();

			mover.matrixWorld.elements = mover.matrixWorld.elements.map( ( v, i ) => i === 13 ? 2 : v );
			manager.stop();
			expect( poses.at( - 1 ).meshIndices ).toEqual( [ 1 ] );

		} );

		it( 'stays deforming when a mesh is skinned', () => {

			const { root, clips, meshes } = rigidScene();
			meshes[ 0 ].isSkinnedMesh = true;
			manager.init( root, root, meshes, clips );
			manager.play( 0 );
			expect( typeof manager.update() ).toBe( 'function' );

		} );

	} );

	describe( 'deforming clips', () => {

		// Skinned, plain and morphed, each under the bone the clips animate.
		function deformingScene() {

			const bone = mockMixerRoot.children[ 0 ];
			const corners = { array: new Float32Array( 9 ), count: 3, itemSize: 3 };
			const mesh = ( extra = {} ) => ( {
				parent: bone,
				matrixWorld: { elements: [ 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1 ] },
				geometry: { attributes: { position: corners }, morphAttributes: {}, index: null },
				...extra
			} );

			const morphed = { attributes: { position: corners }, index: null, morphAttributes: { position: [ corners, corners ] } };
			return [ mesh( { isSkinnedMesh: true } ), mesh(), mesh( { geometry: morphed, morphTargetInfluences: [ 0, 0.5 ] } ) ];

		}

		const read = ( reader, count ) => Array.from( { length: count }, ( _, m ) => reader( m ) !== null );

		it( 'reads only the skinned and morphed meshes that changed, and moves the others by their placements', () => {

			const meshes = deformingScene();
			const placed = [];
			manager.applyPoseCallback = pose => placed.push( pose.meshIndices );
			manager.init( mockScene, mockMixerRoot, meshes, mockAnimations );
			manager.play( 0 );

			// Placed only once the refit has landed (applyPlaced), so they move with the skinned meshes.
			const pose = () => {

				const reader = manager.update();
				const got = read( reader, 3 );
				expect( placed ).toHaveLength( 0 );
				manager.applyPlaced( reader );
				return got;

			};

			expect( pose() ).toEqual( [ true, false, true ] );
			expect( placed ).toEqual( [[ 1 ]] );
			placed.length = 0;
			expect( pose() ).toEqual( [ true, false, false ] );
			expect( placed ).toHaveLength( 0 );

			meshes[ 1 ].matrixWorld.elements[ 12 ] = 2;
			meshes[ 2 ].morphTargetInfluences[ 1 ] = 0.75;
			expect( pose() ).toEqual( [ true, false, true ] );
			expect( placed ).toEqual( [[ 1 ]] );
			expect( read( manager.seekTo( 0.5 ), 3 ) ).toEqual( [ true, false, false ] );

		} );

		it( 'never reads a mesh that only moved, even one the clip does not name', () => {

			const meshes = deformingScene();
			meshes[ 1 ].parent = null;
			manager.init( mockScene, mockMixerRoot, meshes, mockAnimations );
			manager.play( 0 );
			meshes[ 1 ].matrixWorld.elements[ 12 ] = 3;
			expect( manager.update()( 1 ) ).toBeNull();

		} );

		it( 'answers the same for a mesh asked for twice by one reader', () => {

			const meshes = deformingScene();
			manager.init( mockScene, mockMixerRoot, meshes, mockAnimations );
			manager.play( 0 );

			const reader = manager.update();
			expect( reader( 2 ) ).toBeInstanceOf( Float32Array );
			expect( reader( 2 ) ).toBeInstanceOf( Float32Array );

		} );

		it( 'hands over smooth normals with the positions, none for a flat-shaded mesh or one it did not read', () => {

			const meshes = deformingScene();
			const up = { array: Float32Array.from( { length: 9 }, ( _, i ) => ( i % 3 === 1 ? 1 : 0 ) ), count: 3, itemSize: 3 };
			for ( const mesh of meshes ) mesh.geometry = { ...mesh.geometry, attributes: { ...mesh.geometry.attributes, normal: up } };
			manager.init( mockScene, mockMixerRoot, meshes, mockAnimations );
			manager.play( 0 );
			let reader = manager.update();
			for ( const m of [ 0, 1, 2 ] ) reader( m );
			expect( Array.from( reader.normals( 0 ) ) ).toEqual( Array.from( up.array ) );
			expect( reader.normals( 1 ) ).toBeNull();
			expect( reader.normals( 2 ) ).toHaveLength( 9 );

			meshes[ 0 ].material = { flatShading: true };
			reader = manager.update();
			reader( 0 );
			expect( reader.normals( 0 ) ).toBeNull();

		} );

		it( 'reads every mesh again after a new init', () => {

			const meshes = deformingScene();
			manager.init( mockScene, mockMixerRoot, meshes, mockAnimations );
			manager.play( 0 );
			manager.update()( 2 );

			manager.init( mockScene, mockMixerRoot, meshes, mockAnimations );
			manager.play( 0 );
			expect( manager.update()( 2 ) ).toBeInstanceOf( Float32Array );

		} );

	} );

	describe( 'dispose', () => {

		it( 'clears all state', () => {

			manager.init( mockScene, mockMixerRoot, mockMeshes, mockAnimations );
			manager.dispose();
			expect( manager.mixer ).toBeNull();
			expect( manager.actions ).toHaveLength( 0 );
			expect( manager.isPlaying ).toBe( false );
			expect( manager._meshPositions ).toBeNull();

		} );

	} );

} );
