/**
 * SceneMetadata.js
 * Scene-level authoring metadata carried inside an asset file.
 *
 * glTF/GLB carries it in `extras`, which three's GLTFLoader surfaces in three
 * places depending on where the exporter wrote it: top-level `extras` becomes
 * `gltf.userData`, `asset.extras` stays on `gltf.asset.extras`, and a scene's
 * `extras` becomes `gltf.scene.userData`. All three are scanned, and the payload
 * may sit at the root or be namespaced under a `rayzee` key.
 *
 * Recognised payload:
 *   {
 *     "environment": {
 *       "sourceFile": "https://.../brown_photostudio_02_1k.hdr",
 *       "rotation": 0,      // degrees around Y, matches the environmentRotation setting
 *       "intensity": 1      // drives both environmentIntensity and backgroundIntensity
 *     },
 *     "render": {           // what the file asks the renderer for; the engine reports it and applies none of it
 *       "maxBounces": 15, "samples": 1024, "width": 1920, "height": 1080
 *     }
 *   }
 *
 * Once the model is read, `render.aspect` joins it (withSceneAspect, from AssetLoader.onModelLoad): width ÷ height of the
 * size asked for, else of the camera the scene opens on. A pbrt scene's also carries `integrator` and `exposure`, and where
 * its file says, `pathRegularization` and `mergeRadius` (sppm's, in scene units).
 *
 * Values may also arrive as JSON strings — DCC custom-property round-trips often
 * stringify nested objects — so every container is parsed leniently.
 */

const ENV_URL_KEYS = [ 'sourceFile', 'url', 'file' ];

function asObject( value ) {

	if ( typeof value === 'string' ) {

		try {

			const parsed = JSON.parse( value );
			return ( parsed && typeof parsed === 'object' ) ? parsed : null;

		} catch {

			return null;

		}

	}

	return ( value && typeof value === 'object' ) ? value : null;

}

function asNumber( value ) {

	const n = typeof value === 'string' ? parseFloat( value ) : value;
	return Number.isFinite( n ) ? n : undefined;

}

function pickPayload( container ) {

	const obj = asObject( container );
	if ( ! obj ) return null;

	const has = ( o ) => o && ( o.environment !== undefined || o.render !== undefined );
	const scoped = asObject( obj.rayzee );
	if ( has( scoped ) ) return scoped;

	return has( obj ) ? obj : null;

}

function normalizeEnvironment( raw ) {

	const env = asObject( raw );
	if ( ! env ) return null;

	const sourceFile = ENV_URL_KEYS
		.map( key => env[ key ] )
		.find( value => typeof value === 'string' && value.trim() );
	if ( ! sourceFile ) return null;

	const rotation = asNumber( env.rotation );
	const intensity = asNumber( env.intensity );

	const normalized = { sourceFile: sourceFile.trim() };
	if ( rotation !== undefined ) normalized.rotation = rotation;
	if ( intensity !== undefined ) normalized.intensity = Math.max( 0, intensity );

	return normalized;

}

const RENDER_KEYS = [ 'maxBounces', 'samples', 'width', 'height' ];

function normalizeRender( raw ) {

	const render = asObject( raw );
	if ( ! render ) return null;

	const normalized = {};
	for ( const key of RENDER_KEYS ) {

		const n = asNumber( render[ key ] );
		if ( n !== undefined && n > 0 ) normalized[ key ] = Math.round( n );

	}

	return Object.keys( normalized ).length ? normalized : null;

}

/**
 * Reads scene metadata out of one `extras`-shaped container.
 * @param {Object|string|null} container
 * @returns {{ environment?: { sourceFile: string, rotation?: number, intensity?: number }, render?: { maxBounces?: number, samples?: number, width?: number, height?: number } }|null}
 */
export function parseSceneMetadata( container ) {

	const payload = pickPayload( container );
	if ( ! payload ) return null;

	const environment = normalizeEnvironment( payload.environment );
	const render = normalizeRender( payload.render );
	if ( ! environment && ! render ) return null;
	return { ...( environment ? { environment } : {} ), ...( render ? { render } : {} ) };

}

/**
 * Reads scene metadata out of a GLTFLoader parse result.
 * @param {Object} gltf - The object GLTFLoader resolves with
 * @returns {ReturnType<typeof parseSceneMetadata>}
 */
export function extractSceneMetadata( gltf ) {

	if ( ! gltf ) return null;

	const containers = [ gltf.userData, gltf.asset?.extras, gltf.scene?.userData ];
	if ( Array.isArray( gltf.scenes ) ) containers.push( ...gltf.scenes.map( scene => scene?.userData ) );

	for ( const container of containers ) {

		const metadata = parseSceneMetadata( container );
		if ( metadata ) return metadata;

	}

	return null;

}

/**
 * `metadata` with `render.aspect`, the shape the scene asks for: width ÷ height of the size it requests, else of the
 * camera it opens on, where that camera was given one (`userData.aspect`). Unchanged when it asks for none.
 * @param {ReturnType<typeof parseSceneMetadata>} metadata
 * @param {import('three').Camera} [camera] - the scene's first camera
 */
export function withSceneAspect( metadata, camera ) {

	const render = metadata?.render;
	const aspect = render?.aspect ?? ( render?.width && render?.height ? render.width / render.height : camera?.userData.aspect );
	return aspect ? { ...metadata, render: { ...render, aspect } } : metadata;

}

// The settings a file's `render` may ask for, by the engine's own names (the importers write them so).
const REQUESTED_SETTINGS = [
	'integrator', 'maxBounces', 'transmissiveBounces', 'exposure', 'whiteBalance', 'sampleClamp', 'pixelFilter', 'pixelFilterRadius', 'pathRegularization',
	'cameraProjection', 'panoramaLonRange', 'panoramaLatRange', 'panoramaLevelHorizon',
];

/**
 * What a scene's `render` asks the renderer for, as pbrt renders a file: the settings by name, the sample count, and the
 * picture's size — the one asked for, else `width` × `height` reshaped to the asked aspect on its longer side. Null
 * when it asks for nothing.
 * @param {Object} [render] - `sceneMetadata.render`
 * @param {{width: number, height: number}} host - the size the host would render at
 * @returns {{settings: Object, samples?: number, width: number, height: number}|null}
 */
export function requestedRender( render, { width, height } ) {

	if ( ! render ) return null;

	const settings = {};
	for ( const key of REQUESTED_SETTINGS ) if ( render[ key ] !== undefined ) settings[ key ] = render[ key ];

	let size = { width, height };
	if ( render.width > 0 && render.height > 0 ) size = { width: render.width, height: render.height };
	else if ( render.aspect > 0 ) {

		const side = Math.max( width, height );
		size = render.aspect >= 1
			? { width: side, height: Math.max( 1, Math.round( side / render.aspect ) ) }
			: { width: Math.max( 1, Math.round( side * render.aspect ) ), height: side };

	}

	const samples = render.samples > 0 ? render.samples : undefined;
	if ( ! Object.keys( settings ).length && ! samples && size.width === width && size.height === height ) return null;
	return { settings, ...( samples ? { samples } : {} ), ...size };

}
