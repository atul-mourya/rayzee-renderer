import { describe, it, expect, vi, beforeEach } from 'vitest';
import { DirectionalLight, Group, MathUtils, Object3D, PointLight, RectAreaLight, Scene, SpotLight } from 'three';
import { areaLightScale, LightManager } from '@/core/lights/LightManager.js';

// ── Helpers ──────────────────────────────────────────────────

function createMockScene() {

	const children = [];

	return {
		add( obj ) {

			children.push( obj );

		},
		remove( obj ) {

			const i = children.indexOf( obj ); if ( i > - 1 ) children.splice( i, 1 );

		},
		getObjectsByProperty( prop, value ) {

			return children.filter( c => c[ prop ] === value );

		},
		getObjectByProperty( prop, value ) {

			return children.find( c => c[ prop ] === value );

		},
		_children: children,
	};

}

function createMockSceneHelpers() {

	return {
		visible: false,
		sync: vi.fn(),
		clear: vi.fn(),
		remove: vi.fn(),
	};

}

function createMockPathTracer() {

	return {
		updateLights: vi.fn(),
	};

}

// ── Tests ────────────────────────────────────────────────────

describe( 'LightManager', () => {

	let scene, sceneHelpers, pathTracer, manager;

	beforeEach( () => {

		scene = createMockScene();
		sceneHelpers = createMockSceneHelpers();
		pathTracer = createMockPathTracer();
		manager = new LightManager( scene, sceneHelpers, pathTracer );

	} );

	// ── addLight ─────────────────────────────────────────────

	describe( 'addLight', () => {

		it( 'should return a descriptor for DirectionalLight', () => {

			const result = manager.addLight( 'DirectionalLight' );

			expect( result ).not.toBeNull();
			expect( result ).toHaveProperty( 'uuid' );
			expect( result ).toHaveProperty( 'type', 'DirectionalLight' );
			expect( result ).toHaveProperty( 'intensity', 1.0 );

		} );

		it( 'should return a descriptor for PointLight', () => {

			const result = manager.addLight( 'PointLight' );

			expect( result ).not.toBeNull();
			expect( result ).toHaveProperty( 'uuid' );
			expect( result ).toHaveProperty( 'type', 'PointLight' );
			expect( result ).toHaveProperty( 'intensity', 1000 ); // Power in Watts (Blender-style)

		} );

		it( 'should return a descriptor for SpotLight', () => {

			const result = manager.addLight( 'SpotLight' );

			expect( result ).not.toBeNull();
			expect( result ).toHaveProperty( 'uuid' );
			expect( result ).toHaveProperty( 'type', 'SpotLight' );
			expect( result ).toHaveProperty( 'intensity', 1000 ); // Power in Watts (Blender-style)

		} );

		it( 'should return a descriptor for RectAreaLight', () => {

			const result = manager.addLight( 'RectAreaLight' );

			expect( result ).not.toBeNull();
			expect( result ).toHaveProperty( 'uuid' );
			expect( result ).toHaveProperty( 'type', 'RectAreaLight' );
			expect( result ).toHaveProperty( 'intensity', 100 ); // Watts (Blender-style)
			expect( result ).toHaveProperty( 'normalize', true );
			expect( result ).toHaveProperty( 'shape', 'rectangle' );

		} );

		it( 'should return null for an invalid light type', () => {

			const result = manager.addLight( 'InvalidType' );

			expect( result ).toBeNull();

		} );

		it( 'should add the created light to the scene', () => {

			manager.addLight( 'DirectionalLight' );

			const lights = scene.getObjectsByProperty( 'isLight', true );
			expect( lights.length ).toBe( 1 );
			expect( lights[ 0 ].isDirectionalLight ).toBe( true );

		} );

		it( 'should call pathTracer.updateLights after adding a light', () => {

			manager.addLight( 'PointLight' );

			expect( pathTracer.updateLights ).toHaveBeenCalled();

		} );

	} );

	// ── removing lights ──────────────────────────────────────

	describe( 'setIntensity', () => {

		it( 'edits the traced light, uploads it and restarts accumulation', () => {

			const onReset = vi.fn();
			manager = new LightManager( scene, sceneHelpers, pathTracer, { onReset } );
			const { uuid } = manager.addLight( 'PointLight' );
			pathTracer.updateLights.mockClear();
			onReset.mockClear();

			expect( manager.setIntensity( uuid, 42 ) ).toBe( true );
			expect( manager.getLight( uuid ).intensity ).toBe( 42 );
			expect( pathTracer.updateLights ).toHaveBeenCalledOnce();
			expect( onReset ).toHaveBeenCalledOnce();

		} );

		it( 'returns false for a UUID the tracer does not hold', () => {

			expect( manager.setIntensity( 'not-a-light', 1 ) ).toBe( false );
			expect( manager.getLight( 'not-a-light' ) ).toBeNull();

		} );

	} );

	describe( 'onLightRemoved', () => {

		let onLightRemoved;

		beforeEach( () => {

			onLightRemoved = vi.fn();
			manager = new LightManager( scene, sceneHelpers, pathTracer, { onLightRemoved } );

		} );

		it( 'reports a light while it is still in the scene', () => {

			const { uuid } = manager.addLight( 'PointLight' );
			const light = scene.getObjectByProperty( 'uuid', uuid );
			light.removeFromParent = () => scene.remove( light );
			let inSceneWhenReported = false;
			onLightRemoved.mockImplementation( l => {

				inSceneWhenReported = scene._children.includes( l );

			} );

			manager.removeLight( uuid );

			// A selected light must be let go of before it leaves; the gizmo warned every frame.
			expect( onLightRemoved ).toHaveBeenCalledWith( light );
			expect( inSceneWhenReported ).toBe( true );

		} );

		it( 'reports every light that clearLights removes', () => {

			manager.addLight( 'PointLight' );
			manager.addLight( 'DirectionalLight' );
			const lights = scene.getObjectsByProperty( 'isLight', true );

			manager.clearLights();

			expect( onLightRemoved ).toHaveBeenCalledTimes( 2 );
			expect( onLightRemoved.mock.calls.map( c => c[ 0 ] ) ).toEqual( lights );

		} );

		it( 'is dropped on dispose', () => {

			manager.addLight( 'PointLight' );

			manager.dispose();

			expect( onLightRemoved ).not.toHaveBeenCalled();
			expect( manager._onLightRemoved ).toBeNull();

		} );

	} );

	// ── dispose ──────────────────────────────────────────────

	describe( 'dispose', () => {

		it( 'should clear sceneHelpers before nulling the ref', () => {

			manager.addLight( 'DirectionalLight' );
			const helpersRef = sceneHelpers;

			manager.dispose();

			expect( helpersRef.clear ).toHaveBeenCalled();

		} );

		it( 'should remove all lights from the scene', () => {

			manager.addLight( 'DirectionalLight' );
			manager.addLight( 'PointLight' );
			manager.addLight( 'SpotLight' );

			// Pre-check: three lights present (SpotLight adds a target → 4 children, but only 3 with isLight=true)
			expect( scene.getObjectsByProperty( 'isLight', true ).length ).toBe( 3 );

			manager.dispose();

			expect( scene.getObjectsByProperty( 'isLight', true ).length ).toBe( 0 );

		} );

		it( 'should null external refs so the manager releases scene/pathTracer', () => {

			manager.dispose();

			expect( manager.scene ).toBeNull();
			expect( manager.pathTracer ).toBeNull();
			expect( manager.sceneHelpers ).toBeNull();
			expect( manager._onReset ).toBeNull();

		} );

		it( 'should be idempotent — calling dispose twice does not throw', () => {

			manager.addLight( 'PointLight' );

			expect( () => {

				manager.dispose();
				manager.dispose();

			} ).not.toThrow();

		} );

		it( 'should not call sceneHelpers.clear on the second dispose call', () => {

			manager.dispose();
			sceneHelpers.clear.mockClear();

			manager.dispose();

			expect( sceneHelpers.clear ).not.toHaveBeenCalled();

		} );

		it( 'should work even when no lights were added', () => {

			expect( () => manager.dispose() ).not.toThrow();
			expect( manager.scene ).toBeNull();

		} );

	} );

} );

describe( 'LightManager in a three.js scene', () => {

	function setup( options ) {

		const scene = new Scene();
		const helpers = { visible: false, sync: vi.fn(), clear: vi.fn(), remove: vi.fn(), update: vi.fn() };
		const tracer = { updateLights: vi.fn() };
		return { scene, helpers, tracer, manager: new LightManager( scene, helpers, tracer, options ) };

	}

	const lightsOf = scene => scene.getObjectsByProperty( 'isLight', true );

	it( 'copies a model\'s lights in at their world placement, an area light\'s scale baked into its size', () => {

		const { scene, tracer, manager } = setup();
		const model = new Scene();
		const group = new Group();
		group.position.set( 10, 0, 0 );
		group.scale.setScalar( 2 );
		model.add( group );
		const panel = new RectAreaLight( 0xffffff, 5, 1, 3 );
		panel.position.set( 1, 0, 0 );
		const spot = new SpotLight();
		spot.position.set( 0, 2, 0 );
		const aim = new Object3D();
		aim.position.set( 0, - 1, 0 );
		spot.target = aim;
		group.add( panel, spot, aim );
		const sun = new DirectionalLight();
		sun.target.position.set( 0, 0, - 4 );
		model.add( sun );

		manager.transferSceneLights( model );

		const [ panelCopy, spotCopy, sunCopy ] = lightsOf( scene );
		expect( panelCopy ).not.toBe( panel );
		expect( panelCopy.position.toArray() ).toEqual( [ 12, 0, 0 ] );
		expect( [ panelCopy.width, panelCopy.height ] ).toEqual( [ 2, 6 ] );
		expect( panelCopy.scale.toArray() ).toEqual( [ 1, 1, 1 ] );
		expect( spotCopy.position.toArray() ).toEqual( [ 10, 4, 0 ] );
		expect( spotCopy.target ).not.toBe( aim );
		expect( spotCopy.target.parent ).toBe( scene );
		expect( spotCopy.target.position.toArray() ).toEqual( [ 10, - 2, 0 ] );
		expect( sunCopy.target.position.toArray() ).toEqual( [ 0, 0, - 4 ] );
		expect( panel.parent ).toBe( group );
		expect( tracer.updateLights ).toHaveBeenCalledOnce();

	} );

	it( 'keeps an area light\'s size positive when a mirrored node holds it', () => {

		const { scene, manager } = setup();
		const model = new Scene();
		const mirror = new Group();
		mirror.scale.set( - 2, 1, 1 );
		const panel = new RectAreaLight( 0xffffff, 5, 1, 3 );
		mirror.add( panel );
		model.add( mirror );

		manager.transferSceneLights( model );
		const [ copy ] = lightsOf( scene );
		expect( [ copy.width, copy.height ] ).toEqual( [ 2, 3 ] );

		mirror.scale.x = - 4;
		manager.followSources( [ panel ] );
		expect( [ copy.width, copy.height ] ).toEqual( [ 4, 3 ] );

	} );

	it( 'copies a light under another light once, at its own place', () => {

		for ( const parent of [ new RectAreaLight( 0xffffff, 1, 1, 1 ), new PointLight() ] ) {

			const { scene, manager } = setup();
			const model = new Scene();
			parent.scale.setScalar( 2 );
			const bulb = new SpotLight();
			bulb.position.set( 1, 0, 0 );
			parent.add( bulb );
			model.add( parent );

			manager.transferSceneLights( model );

			expect( lightsOf( scene ) ).toHaveLength( 2 );
			expect( scene.getObjectsByProperty( 'isSpotLight', true ).map( ( light ) => light.position.toArray() ) ).toEqual( [[ 2, 0, 0 ]] );
			expect( parent.children ).toEqual( [ bulb ] );

		}

	} );

	it( 'lets a host scale one side of a copied glTF area light', () => {

		const { scene, manager } = setup();
		const model = new Scene();
		const panel = new RectAreaLight( 0xffffff, 5, 1, 1 );
		panel.userData.__gltfAreaLight = true;
		panel.scale.set( 1, 1, 2 );
		model.add( panel );

		manager.transferSceneLights( model );
		const [ copy ] = lightsOf( scene );
		expect( [ copy.width, copy.height ] ).toEqual( [ 2, 2 ] );

		copy.scale.x = 3;
		expect( areaLightScale( copy ) ).toEqual( [ 3, 1 ] );

	} );

	it( 'keeps an area light\'s size and aim through a scale of zero', () => {

		const { scene, manager } = setup();
		const model = new Scene();
		const panel = new RectAreaLight( 0xffffff, 5, 1, 3 );
		panel.rotation.x = - Math.PI / 2;
		panel.scale.setScalar( 0 );
		model.add( panel );

		manager.transferSceneLights( model );
		const [ copy ] = lightsOf( scene );
		expect( [ copy.width, copy.height ] ).toEqual( [ 0, 0 ] );
		expect( copy.quaternion.angleTo( panel.quaternion ) ).toBeCloseTo( 0, 6 );

		panel.scale.setScalar( 2 );
		manager.followSources( [ panel ] );
		expect( [ copy.width, copy.height ] ).toEqual( [ expect.closeTo( 2, 6 ), expect.closeTo( 6, 6 ) ] );

	} );

	it( 'grows an area light back from zero after a session restores it there, or at the size a host set there', () => {

		for ( const [ saved, restoredAt ] of [[ 0, 0 ], [ 0, 1 ], [ 1, 0 ]] ) for ( const width of [ undefined, 4 ] ) {

			const { manager } = setup();
			const model = new Scene();
			const panel = new RectAreaLight( 0xffffff, 5, 1, 3 );
			model.add( panel );
			panel.scale.setScalar( saved );
			manager.transferSceneLights( model );
			const records = manager.serialize();
			panel.scale.setScalar( restoredAt );
			manager.transferSceneLights( model );

			const [ copy ] = manager.restore( records );
			panel.scale.setScalar( 0 );
			manager.followSources( [ panel ] );
			if ( width ) copy.width = width;
			panel.scale.setScalar( 1 );
			manager.followSources( [ panel ] );
			expect( [ copy.width, copy.height ] ).toEqual( [ width ?? 1, 3 ] );

		}

	} );

	it( 'aims a flattened area light as an unflattened one, under a mirrored parent too', () => {

		const aim = ( mirror, z ) => {

			const { scene, manager } = setup();
			const model = new Scene();
			const parent = new Group();
			parent.scale.set( ...mirror );
			const panel = new RectAreaLight( 0xffffff, 5, 1, 1 );
			panel.rotation.set( 0.3, 0.8, 0.2 );
			panel.scale.set( 2, 2, z );
			model.add( parent.add( panel ) );
			manager.transferSceneLights( model );
			return lightsOf( scene )[ 0 ].quaternion;

		};

		for ( const mirror of [[ 1, 1, 1 ], [ - 1, 1, 1 ], [ 1, 1, - 1 ], [ - 1, - 1, - 1 ]] ) expect( aim( mirror, 0 ).angleTo( aim( mirror, 1 ) ) ).toBeCloseTo( 0, 6 );

	} );

	it( 'aims an area light by its nodes under a flattened one', () => {

		const { scene, manager } = setup();
		const model = new Scene();
		const top = new Group();
		top.rotation.set( 0.3, 0.7, 0.2 );
		const flat = new Group();
		flat.rotation.set( 0.1, 0.4, 0.9 );
		flat.scale.set( 2, 2, 0 );
		const panel = new RectAreaLight( 0xffffff, 5, 1, 1 );
		panel.rotation.set( - 1.1, 0.5, 0.3 );
		model.add( top.add( flat.add( panel ) ) );

		manager.transferSceneLights( model );

		const aim = top.quaternion.clone().multiply( flat.quaternion ).multiply( panel.quaternion );
		expect( lightsOf( scene )[ 0 ].quaternion.angleTo( aim ) ).toBeCloseTo( 0, 6 );
		expect( lightsOf( scene )[ 0 ].quaternion.length() ).toBeCloseTo( 1, 6 );

	} );

	it( 'moves the copies of lights an animation moved, and their targets, and nothing else', () => {

		const { scene, tracer, manager } = setup();
		const model = new Scene();
		const group = new Group();
		group.scale.setScalar( 2 );
		model.add( group );
		const panel = new RectAreaLight( 0xffffff, 5, 1, 3 );
		const spot = new SpotLight();
		spot.position.set( 0, 0, 0 );
		const aim = new Object3D();
		spot.target = aim;
		const lamp = new PointLight();
		group.add( panel, spot, aim );
		model.add( lamp );
		manager.transferSceneLights( model );
		const [ panelCopy, spotCopy, lampCopy ] = lightsOf( scene );
		tracer.updateLights.mockClear();

		group.position.set( 5, 0, 0 );
		group.scale.setScalar( 3 );
		aim.position.set( 0, - 1, 0 );
		model.updateMatrixWorld( true );
		expect( manager.followSources( [ panel, spot ] ) ).toBe( true );
		// The aim's world matrix too: three reads a spot's direction from it.
		expect( spotCopy.target.matrixWorld.elements.slice( 12, 15 ) ).toEqual( [ 5, - 3, 0 ] );

		expect( panelCopy.position.toArray() ).toEqual( [ 5, 0, 0 ] );
		expect( [ panelCopy.width, panelCopy.height ] ).toEqual( [ 3, 9 ] );
		expect( panelCopy.scale.toArray() ).toEqual( [ 1, 1, 1 ] );
		expect( spotCopy.position.toArray() ).toEqual( [ 5, 0, 0 ] );
		expect( spotCopy.target.position.toArray() ).toEqual( [ 5, - 3, 0 ] );
		expect( lampCopy.position.toArray() ).toEqual( [ 0, 0, 0 ] );
		expect( tracer.updateLights ).toHaveBeenCalledOnce();

		// A pose that moved nothing changes nothing.
		tracer.updateLights.mockClear();
		expect( manager.followSources( [ panel, spot ] ) ).toBe( false );
		expect( tracer.updateLights ).not.toHaveBeenCalled();

		// Turned, and a host's edit of the size kept through the next scale.
		group.rotation.set( 0, Math.PI / 2, 0 );
		panelCopy.width = 6;
		group.scale.setScalar( 1.5 );
		model.updateMatrixWorld( true );
		expect( manager.followSources( [ panel ] ) ).toBe( true );
		expect( panelCopy.quaternion.toArray().map( ( v ) => + v.toFixed( 6 ) ) ).toEqual( [ 0, + Math.SQRT1_2.toFixed( 6 ), 0, + Math.SQRT1_2.toFixed( 6 ) ] );
		expect( [ panelCopy.width, panelCopy.height ] ).toEqual( [ 3, 4.5 ] );

		// A light not copied in (a host's own), or whose copy is gone, moves nothing.
		expect( manager.followSources( [ new PointLight() ] ) ).toBe( false );
		manager.transferSceneLights( new Scene() );
		expect( manager.followSources( [ panel ] ) ).toBe( false );

	} );

	it( 'gives a copy the intensity, colour, visibility, range, falloff and cone its source was animated to', () => {

		const { scene, tracer, manager } = setup();
		const model = new Scene();
		const lamp = new PointLight( 0xffffff, 2, 10, 2 );
		const spot = new SpotLight( 0xffffff, 3, 0, Math.PI / 6, 0.1 );
		model.add( lamp, spot );
		manager.transferSceneLights( model );
		const [ lampCopy, spotCopy ] = lightsOf( scene );
		tracer.updateLights.mockClear();

		lamp.intensity = 7;
		lamp.color.setRGB( 1, 0.5, 0.25 );
		lamp.distance = 4;
		lamp.decay = 1;
		spot.angle = Math.PI / 4;
		spot.penumbra = 0.6;
		spot.visible = false;
		expect( manager.followSources( [ lamp, spot ] ) ).toBe( true );
		expect( [ lampCopy.intensity, lampCopy.distance, lampCopy.decay, ...lampCopy.color.toArray() ] ).toEqual( [ 7, 4, 1, 1, 0.5, 0.25 ] );
		expect( [ spotCopy.angle, spotCopy.penumbra, spotCopy.visible ] ).toEqual( [ Math.PI / 4, 0.6, false ] );
		expect( spotCopy.intensity ).toBe( 3 );
		expect( tracer.updateLights ).toHaveBeenCalledOnce();

		// Unchanged: nothing to upload. A host's edit stays until the clip changes that property again.
		tracer.updateLights.mockClear();
		lampCopy.intensity = 100;
		expect( manager.followSources( [ lamp, spot ] ) ).toBe( false );
		expect( lampCopy.intensity ).toBe( 100 );
		expect( tracer.updateLights ).not.toHaveBeenCalled();
		lamp.color.setRGB( 0, 1, 0 );
		expect( manager.followSources( [ lamp ] ) ).toBe( true );
		expect( [ lampCopy.intensity, ...lampCopy.color.toArray() ] ).toEqual( [ 100, 0, 1, 0 ] );
		lamp.intensity = 1;
		spot.visible = true;
		expect( manager.followSources( [ lamp, spot ] ) ).toBe( true );
		expect( [ lampCopy.intensity, spotCopy.visible ] ).toEqual( [ 1, true ] );

	} );

	it( 'shows a copy only while its source and every parent are shown, a host\'s edit kept until they change', () => {

		const { scene, tracer, manager } = setup();
		const model = new Scene();
		const hiddenGroup = new Group();
		hiddenGroup.visible = false;
		const shownGroup = new Group();
		const kept = new PointLight();
		const lamp = new PointLight();
		hiddenGroup.add( kept );
		shownGroup.add( lamp );
		model.add( hiddenGroup, shownGroup );
		manager.transferSceneLights( model );
		const [ keptCopy, lampCopy ] = lightsOf( scene );
		expect( [ keptCopy.visible, lampCopy.visible ] ).toEqual( [ false, true ] );

		// A clip hides the lamp's parent, then shows it.
		shownGroup.visible = false;
		expect( manager.followSources( [ lamp ] ) ).toBe( true );
		expect( lampCopy.visible ).toBe( false );
		shownGroup.visible = true;
		expect( manager.followSources( [ lamp ] ) ).toBe( true );
		expect( lampCopy.visible ).toBe( true );

		// The outliner hides a group: its lights go out.
		tracer.updateLights.mockClear();
		shownGroup.visible = false;
		expect( manager.followVisibility() ).toBe( true );
		expect( lampCopy.visible ).toBe( false );
		expect( tracer.updateLights ).toHaveBeenCalledOnce();
		expect( manager.followVisibility() ).toBe( false );

		// A clip turns a parent back on.
		hiddenGroup.visible = true;
		expect( manager.followSources( [ kept ] ) ).toBe( true );
		expect( keptCopy.visible ).toBe( true );

		// The host switched a copy on by hand: kept until its source is shown or hidden again.
		lampCopy.visible = true;
		expect( manager.followVisibility() ).toBe( false );
		expect( lampCopy.visible ).toBe( true );
		shownGroup.visible = true;
		lamp.visible = false;
		expect( manager.followVisibility() ).toBe( false );
		lamp.visible = true;
		hiddenGroup.visible = false;
		expect( manager.followVisibility() ).toBe( true );
		expect( [ keptCopy.visible, lampCopy.visible ] ).toEqual( [ false, true ] );

	} );

	it( 'still moves a model light\'s copy after a saved session restores the lights', () => {

		const { scene, manager } = setup();
		const model = new Scene();
		const rig = new Group();
		const lamp = new PointLight();
		lamp.name = 'lamp';
		rig.add( lamp );
		model.add( rig );
		manager.transferSceneLights( model );
		manager.addLight( 'PointLight' );
		const saved = manager.serialize();
		// The clip ran on before the session came back: the session's brightness wins until the clip changes it again.
		lamp.intensity = 5;

		const [ restored, host ] = manager.restore( saved );
		rig.position.set( 0, 0, 4 );
		model.updateMatrixWorld( true );
		expect( manager.followSources( [ lamp ] ) ).toBe( true );
		expect( restored.position.toArray() ).toEqual( [ 0, 0, 4 ] );
		expect( host.position.toArray() ).toEqual( [ 0, 2, 0 ] );
		expect( lightsOf( scene ) ).toEqual( [ restored, host ] );
		expect( restored.intensity ).toBe( 1 );
		lamp.intensity = 3;
		expect( manager.followSources( [ lamp ] ) ).toBe( true );
		expect( restored.intensity ).toBe( 3 );

	} );

	it( 'leaves a copy the host removed, and relinks restored copies by name', () => {

		const { scene, tracer, manager } = setup();
		const model = new Scene();
		const rigs = [ 'a', 'b' ].map( ( name ) => {

			const rig = new Group();
			const lamp = new PointLight();
			lamp.name = name;
			rig.add( lamp );
			model.add( rig );
			return { rig, lamp };

		} );
		manager.transferSceneLights( model );
		const [ copyA ] = lightsOf( scene );

		// Removed by the host: an animation no longer moves it, nor uploads.
		manager.removeLight( copyA.uuid );
		tracer.updateLights.mockClear();
		rigs[ 0 ].rig.position.set( 1, 0, 0 );
		model.updateMatrixWorld( true );
		expect( manager.followSources( [ rigs[ 0 ].lamp ] ) ).toBe( false );
		expect( copyA.position.toArray() ).toEqual( [ 0, 0, 0 ] );
		expect( tracer.updateLights ).not.toHaveBeenCalled();

		// Saved without it: the one restored copy is b's, by name, not the first of its type.
		const [ restored ] = manager.restore( manager.serialize() );
		rigs[ 1 ].rig.position.set( 0, 3, 0 );
		model.updateMatrixWorld( true );
		expect( manager.followSources( [ rigs[ 0 ].lamp ] ) ).toBe( false );
		expect( manager.followSources( [ rigs[ 1 ].lamp ] ) ).toBe( true );
		expect( restored.position.toArray() ).toEqual( [ 0, 3, 0 ] );

	} );

	it( 'empties the light scene for a model without lights and still uploads', () => {

		const { scene, helpers, tracer, manager } = setup();
		const model = new Scene();
		model.add( new PointLight() );
		manager.transferSceneLights( model );
		tracer.updateLights.mockClear();

		manager.transferSceneLights( new Scene() );

		expect( lightsOf( scene ) ).toEqual( [] );
		expect( tracer.updateLights ).toHaveBeenCalledOnce();
		expect( helpers.sync ).not.toHaveBeenCalled();

	} );

	it( 'removes a light together with its target, and refuses anything that is not a light', () => {

		const onReset = vi.fn();
		const { scene, helpers, manager } = setup( { onReset } );
		const { uuid } = manager.addLight( 'SpotLight' );
		const light = manager.getLight( uuid );
		const target = light.target;
		onReset.mockClear();

		expect( manager.removeLight( target.uuid ) ).toBe( false );
		expect( manager.removeLight( 'nobody' ) ).toBe( false );
		expect( onReset ).not.toHaveBeenCalled();

		expect( manager.removeLight( uuid ) ).toBe( true );
		expect( scene.children ).toEqual( [] );
		expect( helpers.remove ).toHaveBeenCalledWith( light );
		expect( onReset ).toHaveBeenCalledOnce();

	} );

	it( 'keeps the helpers in step with the lights while they are shown, and clears them when hidden', () => {

		const { scene, helpers, manager } = setup();
		manager.addLight( 'PointLight' );
		manager.updateLights();
		expect( helpers.sync ).not.toHaveBeenCalled();
		expect( helpers.update ).not.toHaveBeenCalled();

		manager.showHelpers( true );
		expect( helpers.visible ).toBe( true );
		expect( helpers.sync ).toHaveBeenLastCalledWith( lightsOf( scene ) );

		manager.addLight( 'SpotLight' );
		expect( helpers.sync ).toHaveBeenCalledTimes( 2 );
		expect( helpers.sync.mock.lastCall[ 0 ] ).toHaveLength( 2 );
		expect( helpers.update ).toHaveBeenCalled();

		manager.setShowLightHelper( false );
		expect( helpers.visible ).toBe( false );
		expect( helpers.clear ).toHaveBeenCalledOnce();

	} );

	it( 'answers to the short names too', () => {

		const { scene, tracer, manager } = setup();
		const { uuid } = manager.add( 'PointLight' );
		manager.add( 'DirectionalLight' );
		expect( manager.getAll().map( l => l.type ) ).toEqual( [ 'PointLight', 'DirectionalLight' ] );

		tracer.updateLights.mockClear();
		manager.sync();
		expect( tracer.updateLights ).toHaveBeenCalledOnce();

		expect( manager.remove( uuid ) ).toBe( true );
		manager.clear();
		expect( lightsOf( scene ) ).toEqual( [] );

	} );

	it( 'describes a sun\'s size in degrees and its gobo with a scale', () => {

		const { scene, manager } = setup();
		const sun = new DirectionalLight();
		sun.userData = { angle: Math.PI / 180, gobo: { name: 'bars', intensity: 0.5 } };
		scene.add( sun );

		const [ described ] = manager.getLights();

		expect( described.angle ).toBeCloseTo( 1, 9 );
		expect( described ).toMatchObject( { gobo: 'bars', goboIntensity: 0.5, goboInverted: false, goboScale: 5 } );

	} );

	it( 'describes a spot light\'s gobo without a scale, and its IES profile', () => {

		const { scene, manager } = setup();
		const spot = new SpotLight();
		spot.userData = { gobo: { name: 'leaves', intensity: 1, inverted: true, scale: 9 }, ies: { name: 'beam' } };
		scene.add( spot );

		const [ described ] = manager.getLights();

		expect( described ).toMatchObject( { gobo: 'leaves', goboInverted: true, ies: 'beam', iesIntensity: 1, fixtureLumens: null } );
		expect( described ).not.toHaveProperty( 'goboScale' );

	} );

	it( 'names an area light\'s shape and emission', () => {

		const { scene, manager } = setup();
		const shapes = [ 'square', 'disk', 'ellipse', 1, 0, 'rect', undefined ];
		for ( const shape of shapes ) {

			const panel = new RectAreaLight( 0xffffff, 1, 2, 2 );
			panel.position.set( 0, 3, 0 );
			panel.lookAt( 0, 0, 0 );
			panel.userData = { shape, normalize: false, spread: Math.PI / 2 };
			scene.add( panel );

		}

		const described = manager.getLights();

		expect( described.map( d => d.shape ) ).toEqual( [ 'square', 'disk', 'ellipse', 'ellipse', 'rectangle', 'rectangle', 'rectangle' ] );
		expect( described[ 0 ] ).toMatchObject( { normalize: false, spread: 90, width: 2, height: 2 } );

	} );

	it( 'puts an area light\'s target in front of it, so aiming at that target leaves it as it was', () => {

		const { scene, manager } = setup();
		const panel = new RectAreaLight( 0xffffff, 1, 2, 2 );
		panel.position.set( 0, 3, 4 );
		panel.lookAt( 0, 0, 0 );
		scene.add( panel );
		const facing = panel.quaternion.clone();

		const [ described ] = manager.getLights();
		[ 0, 2.4, 3.2 ].forEach( ( v, i ) => expect( described.target[ i ] ).toBeCloseTo( v, 6 ) );

		panel.lookAt( ...described.target );
		expect( panel.quaternion.angleTo( facing ) ).toBeLessThan( 1e-6 );

	} );

	it( 'adds each kind where it shows, named by count, aimed, with the emission defaults, and restarts the render', () => {

		const onReset = vi.fn();
		const { scene, tracer, manager } = setup( { onReset } );
		const added = [ 'PointLight', 'SpotLight', 'DirectionalLight', 'RectAreaLight' ].map( ( type ) => manager.getLight( manager.addLight( type ).uuid ) );
		const [ point, spot, sun, panel ] = added;

		expect( added.map( ( l ) => l.name ) ).toEqual( [ 'Point 1', 'Spot 2', 'Directional 3', 'RectArea 4' ] );
		expect( added.map( ( l ) => l.position.toArray() ) ).toEqual( [[ 0, 2, 0 ], [ 0, 1, 0 ], [ 1, 1, 1 ], [ 0, 2, 0 ]] );
		expect( spot.angle ).toBeCloseTo( Math.PI / 12, 12 );
		expect( spot.target.parent ).toBe( scene );
		// The panel faces −Z after lookAt: down at the origin (three nudges a straight-down aim by 1e-4).
		manager.getLights()[ 3 ].target.forEach( ( v, i ) => expect( v ).toBeCloseTo( [ 0, 1, 0 ][ i ], 3 ) );
		expect( panel.userData ).toMatchObject( { normalize: true, spread: Math.PI, shape: 'rectangle' } );
		for ( const light of [ point, spot, sun, panel ] ) expect( light.userData ).toMatchObject( { temperature: 6500, useTemperature: false, exposure: 0 } );
		expect( onReset ).toHaveBeenCalledTimes( 4 );
		expect( tracer.updateLights ).toHaveBeenCalledTimes( 4 );

	} );

	it( 'tells the path tracer and restarts when a light goes or all do, the helpers cleared', () => {

		const onReset = vi.fn();
		const { scene, helpers, tracer, manager } = setup( { onReset } );
		const a = manager.addLight( 'PointLight' ), b = manager.addLight( 'SpotLight' );
		[ onReset, tracer.updateLights, helpers.clear ].forEach( ( f ) => f.mockClear() );

		manager.removeLight( a.uuid );
		expect( tracer.updateLights ).toHaveBeenCalledOnce();
		expect( onReset ).toHaveBeenCalledOnce();

		manager.clearLights();
		expect( lightsOf( scene ) ).toEqual( [] );
		expect( scene.getObjectByProperty( 'uuid', b.uuid ) ).toBeUndefined();
		expect( helpers.clear ).toHaveBeenCalledOnce();
		expect( tracer.updateLights ).toHaveBeenCalledTimes( 2 );
		expect( onReset ).toHaveBeenCalledTimes( 2 );

	} );

	it( 'restores saved lights with the helpers redrawn, the path tracer told and the render restarted', () => {

		const onReset = vi.fn();
		const { helpers, tracer, manager } = setup( { onReset } );
		manager.addLight( 'PointLight' );
		const records = JSON.parse( JSON.stringify( manager.serialize() ) );
		manager.showHelpers( true );
		[ onReset, tracer.updateLights, helpers.clear, helpers.sync ].forEach( ( f ) => f.mockClear() );

		manager.restore( records );

		expect( helpers.clear ).toHaveBeenCalled();
		expect( helpers.sync ).toHaveBeenCalled();
		expect( tracer.updateLights ).toHaveBeenCalled();
		expect( onReset ).toHaveBeenCalledOnce();

	} );

	it( 'keeps no model light from a model since replaced, and lets go of its callbacks when disposed', () => {

		const onReset = vi.fn(), onLightRemoved = vi.fn();
		const { manager } = setup( { onReset, onLightRemoved } );
		const first = new Scene().add( new PointLight() );
		manager.transferSceneLights( first );
		const second = new Scene().add( new SpotLight() );
		manager.transferSceneLights( second );

		expect( [ ...manager._copies.keys() ] ).toEqual( [ second.children[ 0 ] ] );
		manager.dispose();
		expect( manager._onReset ).toBeNull();
		expect( manager._onLightRemoved ).toBeNull();

	} );

	it( 'follows a light with no target, and redraws shown helpers when a model\'s lights come in', () => {

		const { scene, helpers, manager } = setup();
		manager.showHelpers( true );
		helpers.sync.mockClear();
		const model = new Scene();
		const lamp = new PointLight();
		model.add( lamp );
		manager.transferSceneLights( model );
		expect( helpers.sync ).toHaveBeenLastCalledWith( lightsOf( scene ) );

		lamp.position.set( 0, 4, 0 );
		model.updateMatrixWorld( true );
		expect( manager.followSources( [ lamp ] ) ).toBe( true );
		expect( lightsOf( scene )[ 0 ].position.toArray() ).toEqual( [ 0, 4, 0 ] );

	} );

	it( 'describes each kind for the light panel: a spot light\'s cone in degrees, aim, range and falloff, a bulb\'s, a panel\'s defaults', () => {

		const { scene, manager } = setup();
		const spot = new SpotLight( 0xffffff, 10, 8, Math.PI / 6, 0.25, 1.5 );
		spot.target.position.set( 1, 0, 2 );
		const bulb = new PointLight( 0xffffff, 3, 5, 0 );
		const panel = new RectAreaLight( 0xffffff, 1, 2, 3 );
		const sun = new DirectionalLight();
		sun.userData.angle = MathUtils.degToRad( 0.5 );
		scene.add( spot, bulb, panel, sun );

		const [ s, b, p, d ] = manager.getLights();
		expect( s ).toMatchObject( { target: [ 1, 0, 2 ], distance: 8, penumbra: 0.25, decay: 1.5 } );
		expect( s.angle ).toBeCloseTo( 30, 9 );
		// Decay 0 is no falloff, not "unset".
		expect( b ).toMatchObject( { distance: 5, decay: 0, angle: 0 } );
		expect( p ).toMatchObject( { normalize: true, spread: 180, shape: 'rectangle', width: 2, height: 3 } );
		expect( d.angle ).toBeCloseTo( 0.5, 9 );
		// A sun has a target too, but no cone, range or falloff; a model's light has no emission settings yet.
		expect( d ).not.toHaveProperty( 'penumbra' );
		expect( d ).toMatchObject( { temperature: 6500, useTemperature: false, exposure: 0 } );
		spot.decay = 0;
		expect( manager.getLights()[ 0 ].decay ).toBe( 0 );

	} );

	it( 'saves a point light\'s range and falloff, and skips a kind of light it cannot make', () => {

		const { scene, manager } = setup();
		const bulb = new PointLight( 0xffffff, 3, 5, 1 );
		scene.add( bulb );
		const records = manager.serialize();
		expect( records[ 0 ] ).toMatchObject( { type: 'PointLight', distance: 5, decay: 1 } );

		const restored = manager.restore( [ { ...records[ 0 ], type: 'AmbientLight' }, records[ 0 ] ] );

		expect( restored ).toHaveLength( 1 );
		expect( restored[ 0 ] ).toMatchObject( { isPointLight: true, distance: 5, decay: 1, intensity: 3 } );
		expect( lightsOf( scene ) ).toEqual( restored );

	} );

} );
