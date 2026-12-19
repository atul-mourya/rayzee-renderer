import { describe, it, expect, vi, afterEach } from 'vitest';

// The few browser globals the stores reach for.
vi.hoisted( () => {

	globalThis.window ??= Object.assign( new EventTarget(), { devicePixelRatio: 1, location: { href: 'https://rayzee.test/' }, history: { state: null, replaceState() {} } } );
	globalThis.document ??= Object.assign( new EventTarget(), { visibilityState: 'visible', hidden: false } );
	globalThis.CustomEvent ??= class extends Event {};
	const memory = new Map();
	globalThis.localStorage ??= { getItem: key => memory.get( key ) ?? null, setItem: ( key, value ) => memory.set( key, String( value ) ), removeItem: key => memory.delete( key ) };

} );
import { STUDIO_FORMAT } from 'rayzee';
import { captureStudioFile, openStudio, saveStudio } from '@/lib/studio';
import { usePathTracerStore, useAssetsStore, useLightStore } from '@/store';
import { loadDefaultConfig, DEFAULT_COLOR_CONFIG, startupViewSettled } from '@/lib/colorManagement';

vi.mock( '@/lib/colorManagement', () => ( {
	loadDefaultConfig: vi.fn( async () => {} ), DEFAULT_COLOR_CONFIG: { id: 'ocio://default-config' }, startupViewSettled: vi.fn( async () => {} ),
} ) );

const studioOf = ( extra = {} ) => ( { format: STUDIO_FORMAT, v: 1, settings: { exposure: 2 }, environment: null, color: null, lights: [], ...extra } );

// A scene with an app as far as a studio reaches into it.
function app( studio = studioOf(), skipped = [] ) {

	return {
		isLoading: false,
		sceneModel: {},
		exportStudio: () => studio,
		importStudio: vi.fn( async () => ( { skipped } ) ),
		lightManager: { getAll: () => [ { uuid: 'l1', name: 'Key' } ] },
	};

}

const file = ( text, name = 'look.studio.json' ) => ( { name, text: async () => text } );

describe( 'studio files', () => {

	const pathTracer = usePathTracerStore.getState(), assets = useAssetsStore.getState();
	afterEach( () => {

		usePathTracerStore.setState( pathTracer, true );
		useAssetsStore.setState( assets, true );

	} );

	it( 'carry the engine\'s studio and the panel values showing its look, sky and view, nothing of the scene\'s or the mode\'s', () => {

		usePathTracerStore.setState( {
			exposure: 1.25, skyPreset: 'sunset', toneMapping: 'agx', fogThickness: 0.6,
			groundProjectionRadius: 40, debugMode: 3, nrdDebugMode: 2, bounces: 20, maxSamples: 30, enableOIDN: true, oidnQuality: 'high',
			resolution: 2048, aspectRatioPreset: '16:9', sceneAspect: 1.5, finalRenderResolution: 4096, enableDOF: true, cameraProjection: 'orthographic',
		} );
		useAssetsStore.setState( { model: 7, environment: { name: 'Studio Soft' }, selectedEnvironmentIndex: 4 } );
		const saved = JSON.parse( JSON.stringify( captureStudioFile( app() ) ) );

		expect( saved ).toMatchObject( { format: STUDIO_FORMAT, settings: { exposure: 2 } } );
		expect( saved.panels.pathTracer ).toMatchObject( { exposure: 1.25, skyPreset: 'sunset', toneMapping: 'agx', fogThickness: 0.6 } );
		for ( const key of [ 'groundProjectionRadius', 'debugMode', 'nrdDebugMode', 'bounces', 'maxSamples', 'enableOIDN', 'oidnQuality', 'resolution',
			'aspectRatioPreset', 'sceneAspect', 'finalRenderResolution', 'enableDOF', 'cameraProjection' ] ) expect( saved.panels.pathTracer, key ).not.toHaveProperty( key );
		expect( saved.panels.assets ).toEqual( { environment: { name: 'Studio Soft' } } );

	} );

	it( 'open onto the scene loaded: the engine first, then the panels, which then drive the engine', async () => {

		const target = app();
		const apply = vi.fn();
		usePathTracerStore.setState( { applyPanelToEngine: apply, bounces: 3 } );
		const studio = studioOf( { panels: { pathTracer: { exposure: 0.5, skyPreset: 'sunset', bounces: 20 }, assets: { environment: 'dusk' } } } );

		expect( await openStudio( target, file( JSON.stringify( studio ) ) ) ).toEqual( { skipped: [] } );
		expect( target.importStudio ).toHaveBeenCalledWith( studio, { resolve: expect.any( Function ) } );
		expect( usePathTracerStore.getState() ).toMatchObject( { exposure: 0.5, skyPreset: 'sunset', bounces: 3 } );
		expect( useAssetsStore.getState().environment ).toBe( 'dusk' );
		expect( apply ).toHaveBeenCalledOnce();
		expect( useLightStore.getState().lights.map( ( l ) => l.name ?? l.uuid ) ).toContain( 'Key' );

	} );

	it( 'keep this scene\'s sky and view on the panels where the engine kept them', async () => {

		usePathTracerStore.setState( { applyPanelToEngine: vi.fn(), skyPreset: 'clearDay', toneMapping: 'agx' } );
		const target = app( studioOf(), [ { section: 'environment', reason: 'local file' }, { section: 'color', reason: 'config unavailable' } ] );
		const studio = studioOf( { panels: { pathTracer: { exposure: 0.5, skyPreset: 'sunset', toneMapping: 'filmic' }, assets: { environment: 'dusk' } } } );
		await openStudio( target, file( JSON.stringify( studio ) ) );

		expect( usePathTracerStore.getState() ).toMatchObject( { exposure: 0.5, skyPreset: 'clearDay', toneMapping: 'agx' } );
		expect( useAssetsStore.getState().environment ).not.toBe( 'dusk' );

	} );

	it( 'keep this scene\'s sky on the panels but take the studio\'s view where only the sky stayed', async () => {

		usePathTracerStore.setState( { applyPanelToEngine: vi.fn(), skyPreset: 'clearDay', toneMapping: 'agx' } );
		const target = app( studioOf(), [ { section: 'environment', reason: 'local file' } ] );
		const studio = studioOf( { panels: { pathTracer: { skyPreset: 'sunset', toneMapping: 'filmic' }, assets: { environment: 'dusk' } } } );
		await openStudio( target, file( JSON.stringify( studio ) ) );
		expect( usePathTracerStore.getState() ).toMatchObject( { skyPreset: 'clearDay', toneMapping: 'filmic' } );

	} );

	it( 'save under the model\'s name: through the save dialog where there is one, else as a download', async () => {

		const studio = studioOf();
		const named = Object.assign( app( studio ), { sceneSource: { kind: 'url', url: 'https://x.test/models/a/b:c.glb' } } );
		let written = '';
		window.showSaveFilePicker = vi.fn( async ( { suggestedName } ) => ( {
			name: suggestedName,
			createWritable: async () => ( { write: async ( t ) => void ( written += t ), close: async () => {} } ),
		} ) );
		try {

			expect( await saveStudio( named ) ).toBe( 'b_c.studio.json' );
			expect( JSON.parse( written ) ).toMatchObject( { format: STUDIO_FORMAT } );

		} finally {

			delete window.showSaveFilePicker;

		}

		// No dialog (Firefox, Safari): a link to the file, clicked, let go of later.
		const link = { click: vi.fn() };
		const made = [];
		vi.stubGlobal( 'document', Object.assign( document, { createElement: () => link } ) );
		const createObjectURL = vi.spyOn( URL, 'createObjectURL' ).mockImplementation( ( blob ) => ( made.push( blob ), 'blob:x' ) );
		const revokeObjectURL = vi.spyOn( URL, 'revokeObjectURL' ).mockImplementation( () => {} );
		vi.useFakeTimers();
		try {

			expect( await saveStudio( Object.assign( app( studio ), { sceneModel: { name: '' } } ) ) ).toBe( 'Scene.studio.json' );
			expect( link ).toMatchObject( { href: 'blob:x', download: 'Scene.studio.json' } );
			expect( link.click ).toHaveBeenCalledOnce();
			expect( JSON.parse( await made[ 0 ].text() ) ).toMatchObject( { format: STUDIO_FORMAT } );
			vi.runAllTimers();
			expect( revokeObjectURL ).toHaveBeenCalledWith( 'blob:x' );

		} finally {

			vi.useRealTimers();
			createObjectURL.mockRestore();
			revokeObjectURL.mockRestore();
			vi.unstubAllGlobals();

		}

	} );

	it( 'load the built-in colour config a studio names, as a session does, and leave the rest to be reported', async () => {

		const target = app();
		await openStudio( target, file( JSON.stringify( studioOf() ) ) );
		const { resolve } = target.importStudio.mock.calls[ 0 ][ 1 ];

		expect( await resolve( { kind: 'colorConfig', config: { id: DEFAULT_COLOR_CONFIG.id } } ) ).toBe( true );
		expect( loadDefaultConfig ).toHaveBeenCalledOnce();
		expect( await resolve( { kind: 'colorConfig', config: { id: 'ocio://custom' } } ) ).toBe( null );
		expect( await resolve( { kind: 'environment', source: 'local-file:x' } ) ).toBe( null );

	} );

	it( 'wait for startup\'s default view to land before opening, or it lands over the studio\'s', async () => {

		let land;
		startupViewSettled.mockImplementationOnce( () => new Promise( ( resolve ) => ( land = resolve ) ) );
		const scene = app();
		const opening = openStudio( scene, file( JSON.stringify( studioOf() ) ) );
		await new Promise( ( resolve ) => setTimeout( resolve, 0 ) );
		expect( scene.importStudio ).not.toHaveBeenCalled();
		land();
		await opening;
		expect( scene.importStudio ).toHaveBeenCalledOnce();

	} );

	it( 'refuse a file that is not a studio, and wait for a model, or its load to end', async () => {

		expect( STUDIO_FORMAT ).toBe( 'rayzee-studio' );
		await expect( openStudio( app(), file( 'not json' ) ) ).rejects.toThrow( /not a Rayzee studio/ );
		await expect( openStudio( app(), file( JSON.stringify( { format: 'rayzee-project' } ) ) ) ).rejects.toThrow( /not a Rayzee studio/ );

		const text = JSON.stringify( studioOf() );
		const loading = Object.assign( app(), { isLoading: true } );
		await expect( openStudio( loading, file( text ) ) ).rejects.toThrow( /finish loading/ );
		const empty = Object.assign( app(), { sceneModel: null } );
		await expect( openStudio( empty, file( text ) ) ).rejects.toThrow( /Open a model first/ );
		expect( loading.importStudio ).not.toHaveBeenCalled();
		expect( empty.importStudio ).not.toHaveBeenCalled();

	} );

} );
