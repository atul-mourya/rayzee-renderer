import { STUDIO_FORMAT } from 'rayzee';
import { snapshotPanels, restorePanels } from '@/lib/panelState';
import { describeSource, titleOf } from '@/lib/session';
import { usePathTracerStore, useLightStore } from '@/store';

const STUDIO_EXTENSION = '.studio.json';

// The panel values a studio carries: those showing its look settings, its sky and its view. Never quality, the
// picture's size or shape, the denoiser, the camera or debug views: the scene it opens on keeps its own.
const LOOK = [ 'exposure', 'saturation', 'whiteBalance', 'whiteBalanceTemperature', 'globalIlluminationIntensity', 'GIIntensity',
	'enableEnvironment', 'environmentIntensity', 'environmentRotation', 'showBackground', 'backgroundIntensity', 'backgroundBlurriness',
	'backgroundBlurSamples', 'backgroundColor', 'transparentBackground', 'groundProjectionEnabled', 'enableGroundCatcher', 'fog',
	'fogThickness', 'fogHeight', 'fogColor', 'fogAnisotropy', 'autoExposure', 'autoExposureStrength', 'localExposure',
	'localExposureHighlightContrast' ];
// Which sky: only where the engine took the studio's environment.
const SKY = [ 'environmentMode', 'skyPreset', 'solidSkyColor', 'skySunMode', 'skyTime', 'skyMonth', 'skyLatitude', 'skyNorthOffset',
	'skySunAzimuth', 'skySunElevation', 'skySunStrength', 'skySunSize', 'skyTurbidity', 'skyOzone', 'skyAirDensity', 'skyGroundAlbedo',
	'skyAltitude' ];
// The view: only where the engine took the studio's colour.
const VIEW = [ 'toneMapping' ];

const pick = ( values = {}, keys ) => Object.fromEntries( keys.filter( ( key ) => key in values ).map( ( key ) => [ key, values[ key ] ] ) );

/** The scene's studio (app.exportStudio) with the panel values that show it: plain JSON. */
export function captureStudioFile( app ) {

	const { pathTracer, assets } = snapshotPanels();
	return {
		...app.exportStudio(),
		panels: { pathTracer: pick( pathTracer, [ ...LOOK, ...SKY, ...VIEW ] ), assets: pick( assets, [ 'environment' ] ) },
	};

}

const fileName = ( title ) => `${( title || 'studio' ).replace( /\.[a-z0-9]+$/i, '' ).replace( /[\\/:*?"<>|]+/g, '_' ).trim() || 'studio'}${STUDIO_EXTENSION}`;

/** Writes the studio to a file the user picks (or a download), to share. @returns {Promise<string>} the file's name */
export async function saveStudio( app ) {

	const name = fileName( titleOf( describeSource( app.sceneSource ), app ) );
	const text = JSON.stringify( captureStudioFile( app ), null, '\t' );
	if ( typeof window.showSaveFilePicker === 'function' ) {

		const handle = await window.showSaveFilePicker( { suggestedName: name, types: [ { description: 'Rayzee studio', accept: { 'application/json': [ STUDIO_EXTENSION ] } } ] } );
		const writable = await handle.createWritable();
		await writable.write( text );
		await writable.close();
		return handle.name;

	}

	const url = URL.createObjectURL( new Blob( [ text ], { type: 'application/json' } ) );
	const link = Object.assign( document.createElement( 'a' ), { href: url, download: name } );
	link.click();
	setTimeout( () => URL.revokeObjectURL( url ), 10_000 );
	return name;

}

// The built-in colour config loads itself, as a session's does; any other a studio names is reported.
async function resolve( request ) {

	if ( request.kind !== 'colorConfig' ) return null;
	const { loadDefaultConfig, DEFAULT_COLOR_CONFIG } = await import( '@/lib/colorManagement' );
	if ( request.config.id !== DEFAULT_COLOR_CONFIG.id ) return null;
	await loadDefaultConfig();
	return true;

}

/**
 * Applies a studio file to the model on screen: its settings, sky, colour and added lights (placed round this model as
 * they were round the studio's), then the panels that show them. A sky from a file on the sharer's computer cannot
 * come with it: reported in `skipped`, and this scene keeps its own.
 * @returns {Promise<{skipped: Array<{section: string, reason: string}>}>}
 */
export async function openStudio( app, file ) {

	if ( app.isLoading ) throw new Error( 'Wait for the model to finish loading, then open the studio again.' );
	if ( ! app.sceneModel ) throw new Error( 'Open a model first: a studio lights the model on screen.' );

	let studio;
	try {

		studio = JSON.parse( await file.text() );

	} catch {

		studio = null;

	}

	if ( studio?.format !== STUDIO_FORMAT ) throw new Error( `${file.name} is not a Rayzee studio` );
	// Startup's default view lands first, not over the studio's.
	await ( await import( '@/lib/colorManagement' ) ).startupViewSettled();
	const report = await app.importStudio( studio, { resolve } );
	const took = ( section ) => ! report.skipped.some( ( s ) => s.section === section );
	const keys = [ ...LOOK, ...( took( 'environment' ) ? SKY : [] ), ...( took( 'color' ) ? VIEW : [] ) ];
	restorePanels( {
		pathTracer: pick( studio.panels?.pathTracer, keys ),
		assets: took( 'environment' ) ? pick( studio.panels?.assets, [ 'environment' ] ) : {},
	} );
	usePathTracerStore.getState().applyPanelToEngine();
	useLightStore.getState().setLights( app.lightManager.getAll() );
	return report;

}
