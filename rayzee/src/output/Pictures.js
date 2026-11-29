import { HalfFloatType, RenderTarget, FloatType, RGBAFormat, NearestFilter, DataUtils, Matrix4, Vector3 } from 'three';
import { readPixels, TextureReadback } from './TextureReadback.js';
import { toneMapToRGBA8, toneMapToRGBA16, toneMapToDisplayLinear } from './ToneMapCPU.js';
import { whiteBalanceMatrix } from '../color/WhiteBalance.js';
import { PackedToneMapper } from './ToneMapGPU.js';
import { EngineIssueError, ISSUE_CODES } from '../EngineIssues.js';
import { VERSION } from '../Version.js';
import { createLogger } from '../Logger.js';
import { CAMERA_PROJECTION_IDS, isPanoramaProjection } from '../EngineDefaults.js';

const log = createLogger( 'engine' );

// A half-float target reads back as its bits.
function asFloat32( data ) {

	if ( data instanceof Float32Array ) return data;
	const out = new Float32Array( data.length );
	for ( let i = 0; i < data.length; i ++ ) out[ i ] = DataUtils.fromHalfFloat( data[ i ] );
	return out;

}

// Read in its own colour space, or in `colorSpace` (the browser converts).
function canvasPixels( canvas, colorSpace = null ) {

	const ctx = canvas.getContext( '2d' );
	colorSpace ??= ctx.getContextAttributes?.()?.colorSpace ?? 'srgb';
	const image = ctx.getImageData( 0, 0, canvas.width, canvas.height, { colorSpace } );
	return { data: image.data, width: canvas.width, height: canvas.height, displayColorSpace: image.colorSpace ?? colorSpace, source: 'upscaled' };

}

export function renderToBuffer( app, options ) {

	// One at a time: overlapping reads shared the tone mapper's buffers, and the second's map aborted the first's.
	const read = ( app._pictureReads ?? Promise.resolve() ).then( () => readToBuffer( app, options ) );
	app._pictureReads = read.catch( () => {} );
	return read;

}

async function readToBuffer( app, { colorSpace = 'srgb', preserveAlpha = false, source = 'accumulation', bitDepth = 8 } = {} ) {

	const named = colorSpace !== 'linear' && colorSpace !== 'srgb';
	if ( named && ! app.color?.hasConfig ) {

		throw new Error(
			`renderToBuffer: colorSpace must be 'linear' or 'srgb' without a colour config loaded, got "${colorSpace}"`
		);

	}

	const stage = app.stages?.pathTracer;
	const target = stage?.storageTextures?.readTarget;
	if ( ! target ) throw new Error( 'renderToBuffer: no render target — call init() and render at least one sample' );

	const { width, height } = stage;
	// The accumulation's alpha is always coverage; an opaque backdrop reads back opaque, as the Compositor draws it.
	const transparent = !! app.settings.get( 'transparentBackground' );

	if ( colorSpace === 'srgb' ) {

		// `colorSpace` stays 'srgb' — callers branch on it; the bytes are encoded for `displayColorSpace`.
		const picture = await app._readPicture( target, width, height, { source, preserveAlpha: preserveAlpha && transparent, output: bitDepth === 16 ? 'rgba16' : 'rgba8' } );
		return { ...picture, width, height, colorSpace };

	}

	const { data: linear, source: read } = source === 'display'
		? await app._readDisplaySource( target, width, height )
		: { data: await readPixels( app.renderer, target, width, height ), source: 'accumulation' };
	if ( ! transparent ) {

		const one = linear instanceof Uint16Array ? 0x3C00 : 1; // a half-float target reads back as its bits
		for ( let i = 3; i < linear.length; i += 4 ) linear[ i ] = one;

	}

	// `colorSpace` stays 'linear' — callers branch on it. `workingSpace` is the new, additive
	// answer to "linear in what primaries", which only means something once a config is loaded.
	if ( colorSpace === 'linear' ) {

		return { data: linear, width, height, colorSpace, workingSpace: app.color?.workingSpace ?? null, source: read };

	}

	// A named space is a delivery buffer, not a picture: scene-referred float in whatever the
	// config calls that space. Saving an EXR for a compositor and grading through an sRGB view
	// on screen are different questions, and this is the one that answers the first.
	const { rgba, colorSpace: got } = app.color.exportPixels( linear, colorSpace );
	return { data: rgba, width, height, colorSpace: got, source: read };

}

/** The picture through the view, as `output` (a PackedToneMapper output): on the card, or on the CPU if that fails. */
export async function readPicture( app, target, width, height, { source, preserveAlpha, output } ) {

	const shown = source === 'display' ? app._displaySource( target ) : null;
	const tone = {
		exposure: app.renderer.toneMappingExposure,
		toneMapping: app.renderer.toneMapping,
		saturation: app.settings.get( 'saturation' ) ?? 1,
		whiteBalance: whiteBalanceMatrix( app.settings.get( 'whiteBalance' ) ),
		preserveAlpha,
		gain: app._displayGain(),
	};

	const gpu = await app._toneMapOnGPU( shown?.texture ?? null, target, width, height, tone, output );
	const fn = ! gpu && tone.gain?.cpu ? await tone.gain.cpu() : null;
	const backdrop = tone.gain?.backdrop ?? 0;
	const cpu = { rgba8: toneMapToRGBA8, rgba16: toneMapToRGBA16, displayLinear: toneMapToDisplayLinear }[ output ];
	const data = gpu ?? cpu( shown
		? await app._readTexture( shown.texture, width, height )
		: await readPixels( app.renderer, target, width, height ), { ...tone, pixelGain: ( fn || backdrop ) ? { fn, width, height, backdrop } : null } );
	return { data, displayColorSpace: app.color?.canvasColorSpace ?? 'srgb', source: shown?.source ?? 'accumulation', toneMappedOn: gpu ? 'gpu' : 'cpu' };

}

/**
 * Display bytes tone-mapped on the card, or null to do it on the CPU. On the CPU it took 1.4 s at
 * 4096×2160 on an M-series Mac and 10 s on a cloud L4's host; the GPU pass matches it within one
 * level (`tests/gpu/toneMapParity.test.js`).
 */
export async function toneMapOnGPU( app, shown, accumulation, width, height, tone, output = 'rgba8' ) {

	const backend = app.renderer?.backend;
	if ( ! backend?.device ) return app._toneMapFallback( 'the renderer has no WebGPU device' );

	try {

		const texture = shown ? app._readbackPass().draw( shown, width, height ).texture : accumulation.textures[ 0 ];
		const gpuTexture = backend.get( texture ).texture;
		if ( ! gpuTexture ) return app._toneMapFallback( 'the picture has no GPU texture yet' );

		app._readbackToneMappers ??= new Map();
		let mapper = app._readbackToneMappers.get( output );
		if ( ! mapper ) app._readbackToneMappers.set( output, mapper = new PackedToneMapper( backend.device, `rayzee:readback-${output}`, { input: 'texture', output } ) );
		mapper.ensureSize( width, height );
		const read = { rgba8: 'toRGBA8', rgba16: 'toRGBA16', displayLinear: 'toDisplayLinear' }[ output ];
		return await mapper[ read ]( gpuTexture, tone );

	} catch ( error ) {

		if ( error instanceof EngineIssueError ) throw error;
		return app._toneMapFallback( 'the GPU pass threw', error );

	} finally {

		app._readbackToneMappers?.get( output )?.release();
		if ( shown ) app._textureReadback?.release();

	}

}

/** A warning, so strict keeps going: the CPU bytes match within a level, only slower. */
export function toneMapFallback( app, reason, error = null ) {

	const cause = error ? String( error?.message ?? error ) : null;
	const message = `renderToBuffer: tone mapped on the CPU — ${reason}${cause ? `: ${cause}` : ''}`;
	log.warn( message );
	app._issues.warn( ISSUE_CODES.OUTPUT_TONEMAP_FALLBACK, message, { reason, cause } );
	return null;

}

export function getCanvas( app ) {

	if ( ! app.renderer?.domElement ) return null;
	return app._displayCanvas() ?? app._pictureCanvas();

}

/** The render canvas's picture, readable now: the view itself, never the screen's HDR version of it. */
export function pictureCanvas( app ) {

	const canvas = app.renderer.domElement;
	const compositor = app.stages.compositor;
	const context = app.pipeline?.context;
	if ( ! compositor || ! context ) return canvas;

	// A presented WebGPU canvas only reads back what was drawn immediately before, so draw.
	// This also puts the denoised picture on it: the Compositor prefers it over the raw render.
	compositor.renderPicture( context );
	// An HDR canvas holds more than a picture can: copy what fits, 8 bits in its colour space, then redraw the screen.
	const extended = app.renderer.backend?.parameters?.outputType === HalfFloatType;
	if ( ! ( extended || compositor.showsCanvasTransform ) || app._headless || typeof document === 'undefined' ) return canvas;

	const colorSpace = canvas.getContext( 'webgpu' )?.getConfiguration?.()?.colorSpace ?? 'srgb';
	let copy = app._pictureCopy;
	if ( ! copy || copy.colorSpace !== colorSpace ) {

		copy = app._pictureCopy = { canvas: document.createElement( 'canvas' ), colorSpace };

	}

	if ( copy.canvas.width !== canvas.width || copy.canvas.height !== canvas.height ) {

		copy.canvas.width = canvas.width;
		copy.canvas.height = canvas.height;

	}

	const ctx = copy.canvas.getContext( '2d', { colorSpace } );
	ctx.clearRect( 0, 0, canvas.width, canvas.height );
	ctx.drawImage( canvas, 0, 0 );
	compositor.render( context );
	return copy.canvas;

}

export function screenshot( app, { type = 'image/png', quality } = {} ) {

	const canvas = app.getCanvas();
	if ( ! canvas ) return Promise.resolve( null );

	return new Promise( ( resolve ) => canvas.toBlob( resolve, type, quality ) );

}

export async function exportImage( app, { format = 'png', bitDepth = 8, quality = 0.92, gainMap = false, precision = 'half', asShown = false, colorSpace, passes = [], source = 'display', upscaled = true, alpha = true, metadata = true } = {} ) {

	const encoders = await import( './ImageEncoders.js' );
	const spec = encoders.IMAGE_FORMATS[ format ];
	if ( ! spec ) throw new Error( `exportImage: no format "${format}"; one of ${Object.keys( encoders.IMAGE_FORMATS ).join( ', ' )}` );

	const light = format === 'exr' || format === 'hdr';
	const text = metadata ? { ...exportDetails( app, format, light && asShown ), ...( typeof metadata === 'object' ? metadata : {} ) } : {};
	const file = async ( blob, read, rest = {} ) => ( {
		blob, mimeType: spec.mimeType, extension: spec.extension, width: read.width, height: read.height,
		colorSpace: read.displayColorSpace, source: read.source, passes: [], ...rest,
	} );

	if ( light ) return exportLight( app, encoders, file, { format, precision, asShown, colorSpace, passes, source, alpha, text, camera: !! metadata } );

	const heif = format === 'heic' || format === 'avif';
	if ( heif || ( format === 'jpeg' && gainMap ) ) {

		if ( gainMap && ! app.stages.compositor?.showsCanvasTransform ) throw new Error( 'exportImage: an HDR photo needs the screen showing HDR (color.setHdrOutput)' );
		const shown = upscaled ? app._displayCanvas() : null;
		// Past what the encoder takes (an 8K HEIC), the render is written.
		const fits = shown && ( ! heif || await encoders.canEncodeStill( format, shown.width, shown.height ) );
		if ( shown && ! fits ) log.warn( `exportImage: ${format} cannot hold the ${shown.width}×${shown.height} upscaled picture here; writing the render` );
		if ( fits && ! gainMap ) {

			const picture = canvasPixels( shown );
			return file( await encoders.encodeStill( { format, sdr: picture.data, width: picture.width, height: picture.height, colorSpace: picture.displayColorSpace, quality } ), picture );

		}

		// The upscaled picture over the render's gain map, read in the pair's colour space: viewers scale a smaller map.
		const hdr = gainMap ? asFloat32( ( await readShown( app, { source, preserveAlpha: false } ) ).data ) : null;
		const read = await app.renderToBuffer( { colorSpace: 'srgb', source } );
		const picture = fits ? canvasPixels( shown, read.displayColorSpace ) : null;
		const image = { sdr: read.data, hdr, width: read.width, height: read.height, colorSpace: read.displayColorSpace, quality, picture };
		return file( heif ? await encoders.encodeStill( { ...image, format } ) : await encoders.encodeGainMapJPEG( { ...image, text } ), picture ?? read );

	}

	const keepAlpha = alpha && format !== 'jpeg' && !! app.settings.get( 'transparentBackground' );
	if ( format === 'png' && bitDepth === 16 ) {

		const read = await app.renderToBuffer( { colorSpace: 'srgb', bitDepth: 16, source, preserveAlpha: keepAlpha } );
		return file( await encoders.encodePNG( { data: read.data, width: read.width, height: read.height, alpha: keepAlpha, colorSpace: read.displayColorSpace, text } ), read );

	}

	const shown = upscaled ? app._displayCanvas() : null;
	const read = shown ? canvasPixels( shown ) : await app.renderToBuffer( { colorSpace: 'srgb', source, preserveAlpha: keepAlpha } );
	const image = { data: read.data, width: read.width, height: read.height, colorSpace: read.displayColorSpace, text };
	return file( format === 'png'
		? await encoders.encodePNG( { ...image, alpha: keepAlpha } )
		: await encoders.encodeWithCanvas( { ...image, format, quality } ), read );

}

export function exportInfo( app ) {

	const stage = app.stages?.pathTracer;
	const shown = app._displayCanvas();
	const aux = !! stage?.hasAuxBuffers;
	return {
		width: stage?.width ?? 0,
		height: stage?.height ?? 0,
		upscaled: shown ? { width: shown.width, height: shown.height } : null,
		hdr: !! app.stages?.compositor?.showsCanvasTransform,
		layers: { albedo: aux, normal: aux, depth: !! ( stage?.bvhStorageAttr && stage.materialData?.materialStorageAttr ), variance: stage?.pixelVarianceState?.() === true },
	};

}

/** EXR or Radiance HDR: scene-referred float, with the EXR's extra layers. @private */
async function exportLight( app, encoders, file, { format, precision, asShown, colorSpace, passes, source, alpha, text, camera } ) {

	let read, delivered, chromaticities;
	if ( asShown ) {

		read = await readShown( app, { source, preserveAlpha: alpha && !! app.settings.get( 'transparentBackground' ) } );
		delivered = `${read.displayColorSpace}-linear`;
		chromaticities = encoders.DISPLAY_CHROMATICITIES[ read.displayColorSpace ];

	} else {

		const space = colorSpace === undefined ? app.color?.exportSpace ?? null : colorSpace;
		read = await app.renderToBuffer( { colorSpace: space ?? 'linear', source } );
		delivered = read.colorSpace === 'linear' ? read.workingSpace ?? app.color.workingSpace : read.colorSpace;
		const measured = app.color.chromaticities?.( delivered ) ?? null;
		chromaticities = measured && encoders.standardChromaticities( measured );

	}

	const data = asFloat32( read.data );
	const { width, height } = read;
	const result = { colorSpace: delivered };

	if ( format === 'hdr' ) return file( await encoders.encodeHDR( { data, width, height, chromaticities, text } ), read, result );

	const channels = [ 'R', 'G', 'B', ...( alpha ? [ 'A' ] : [] ) ].map( ( name, offset ) => ( { name, data, stride: 4, offset, type: precision } ) );
	const written = [];
	const missing = ( pass, why ) => app._issues.record( ISSUE_CODES.OUTPUT_PASS_UNAVAILABLE, `exportImage: no ${pass} layer — ${why}`, { pass } );
	const want = new Set( passes );

	if ( want.has( 'albedo' ) || want.has( 'normal' ) ) {

		const aux = await app.stages.pathTracer.readAuxBuffers();
		for ( const pass of [ 'albedo', 'normal' ] ) {

			if ( ! want.has( pass ) ) continue;
			if ( ! aux ) {

				missing( pass, 'the denoisers\' guides are written only while a denoiser is on' );
				continue;

			}

			const values = asFloat32( aux[ pass ] );
			if ( pass === 'albedo' ) {

				if ( ! asShown && delivered !== app.color.workingSpace ) app.color.exportPixels( values, delivered );

			} else {

				for ( let i = 0; i < values.length; i += 4 ) for ( let c = 0; c < 3; c ++ ) values[ i + c ] = values[ i + c ] * 2 - 1;

			}

			const names = pass === 'albedo' ? [ 'R', 'G', 'B' ] : [ 'X', 'Y', 'Z' ];
			channels.push( ...names.map( ( c, offset ) => ( { name: `${pass}.${c}`, data: values, stride: 4, offset, type: precision } ) ) );
			written.push( pass );

		}

	}

	if ( want.has( 'depth' ) ) {

		const { DepthPass } = await import( '../shaders/kernels/DepthPass.js' );
		const depth = await new DepthPass( app.renderer ).read( app.stages.pathTracer );
		if ( depth ) {

			channels.push( { name: 'depth.Z', data: depth, type: 'float' } );
			written.push( 'depth' );

		} else missing( 'depth', 'no scene is built' );

	}

	if ( want.has( 'variance' ) ) {

		const stage = app.stages.pathTracer;
		const stats = await stage.readPixelVariance?.();
		if ( ! stats ) {

			missing( 'variance', stage.pixelVarianceState?.() === 'freeze'
				? 'the pixel freeze stops pixels at different sample counts: render with usePixelFreeze off (deterministic mode is)'
				: 'the per-pixel statistics were not kept from the first sample: stages.pathTracer.requestOutput( \'variance\' ) before rendering' );

		} else if ( stats.width !== width || stats.height !== height ) missing( 'variance', `the picture is ${width} × ${height}, the render ${stats.width} × ${stats.height}` );
		else {

			channels.push( { name: 'variance.Y', data: stats.variance, type: 'float' } );
			written.push( 'variance' );

		}

	}

	const matrices = camera ? cameraMatrices( app, encoders ) : {};
	return file( await encoders.encodeEXR( { width, height, channels, chromaticities, text, matrices } ), read, { ...result, passes: written } );

}

/**
 * OpenEXR's worldToCamera and worldToNDC for the camera as traced: the stage's copies, else the camera's. Rays leave
 * through the world matrix, scale included, so its inverse maps them back exactly. A panorama has no NDC matrix, and its
 * camera space is the frame its rays are drawn in: unit axes, the yaw alone while a lat-long levels its horizon
 * (`cameraRayDirection`). @private
 */
function cameraMatrices( app, encoders ) {

	const camera = app.camera;
	if ( ! camera ) return {};
	const stage = app.stages?.pathTracer;
	const world = stage?.cameraWorldMatrix?.value ?? camera.matrixWorld;
	const projection = stage?.cameraProjection?.value ?? CAMERA_PROJECTION_IDS[ app.settings.get( 'cameraProjection' ) ];
	if ( ! isPanoramaProjection( projection ) ) {

		const view = new Matrix4().copy( world ).invert();
		return encoders.exrCameraMatrices( view.elements, ( stage?.cameraProjectionMatrix?.value ?? camera.projectionMatrix ).elements );

	}

	const [ right, up, back ] = [ new Vector3(), new Vector3(), new Vector3() ];
	world.extractBasis( right, up, back );
	const levelled = projection === CAMERA_PROJECTION_IDS.equirectangular && !! ( stage?.panoLevelHorizon?.value ?? app.settings.get( 'panoramaLevelHorizon' ) );
	if ( levelled ) {

		const mirrored = right.clone().cross( up ).dot( back ) < 0;
		// Square to the view's up, as the rays are levelled.
		const level = stage?.panoUp?.value ?? camera.up.clone().normalize();
		const flat = back.clone().addScaledVector( level, - back.dot( level ) );
		if ( flat.lengthSq() < 1e-8 ) flat.copy( up ).addScaledVector( level, - up.dot( level ) );
		back.copy( flat );
		up.copy( level );
		right.crossVectors( up, back.normalize() ).multiplyScalar( mirrored ? - 1 : 1 );

	}

	const frame = new Matrix4().makeBasis( right.normalize(), up.normalize(), back.normalize() ).setPosition( new Vector3().setFromMatrixPosition( world ) );
	return encoders.exrCameraMatrices( frame.invert().elements, null );

}

/**
 * The picture as the screen shows it, as light: display-linear in the canvas's primaries, 1 = SDR white. The canvas's
 * own version of the view when it has one (HDR), else the view through the readback tone mapper. @private
 */
async function readShown( app, { source, preserveAlpha } ) {

	const stage = app.stages?.pathTracer;
	const target = stage?.storageTextures?.readTarget;
	if ( ! target ) throw new Error( 'exportImage: no render target — call init() and render at least one sample' );
	const { width, height } = stage;
	const compositor = app.stages.compositor;
	const context = app.pipeline?.context;

	if ( compositor?.showsCanvasTransform && context ) {

		const shown = new RenderTarget( width, height, { type: FloatType, format: RGBAFormat, depthBuffer: false, minFilter: NearestFilter, magFilter: NearestFilter } );
		try {

			if ( compositor.renderShown( context, shown ) ) {

				const data = await readPixels( app.renderer, shown, width, height );
				return { data, width, height, displayColorSpace: app.color.canvasColorSpace, source: compositor.resolveLightSource( context )?.key.split( ':' )[ 0 ] ?? 'accumulation' };

			}

		} finally {

			shown.dispose();

		}

	}

	return { ...await app._readPicture( target, width, height, { source, preserveAlpha, output: 'displayLinear' } ), width, height };

}

/** What a saved file says about itself, under the names its format's readers look for. @private */
function exportDetails( app, format, asShown = false ) {

	const provenance = app.getProvenance();
	const render = provenance.render;
	const view = provenance.color?.view;
	const viewName = view && typeof view === 'object' ? [ view.view, view.look ].filter( Boolean ).join( ', ' ) : view;
	const summary = [ render && `${render.samples} samples`, render && `${render.width}×${render.height}`, viewName, asShown && 'as shown on screen' ].filter( Boolean ).join( ', ' );
	const settings = Object.fromEntries( Object.entries( provenance.settings ?? {} ).map( ( [ key, entry ] ) => [ key, entry?.value ] ) );
	const details = JSON.stringify( { engine: provenance.engine, render, color: provenance.color, settings, display: provenance.display, exposure: provenance.exposure, camera: provenance.camera } );
	const software = `Rayzee ${VERSION}`;
	const now = new Date();
	const pad = n => String( n ).padStart( 2, '0' );

	if ( format === 'exr' ) {

		const capDate = `${now.getFullYear()}:${pad( now.getMonth() + 1 )}:${pad( now.getDate() )} ${pad( now.getHours() )}:${pad( now.getMinutes() )}:${pad( now.getSeconds() )}`;
		return { software, comments: summary, capDate, rayzee: details };

	}

	if ( format === 'png' ) return { Software: software, 'Creation Time': now.toISOString(), Comment: summary, rayzee: details };
	return { Software: software, Comment: summary };

}

/**
 * What a `'display'` read shows: the texture a denoiser published, or null for the raw
 * accumulation — recorded as a fallback when a denoiser is in use and published nothing.
 */
export function displaySource( app, accumulation ) {

	const context = app.pipeline?.context;
	const found = context && app.stages.compositor?.resolveLightSource( context );
	if ( found && found.key !== 'pathtracer:color' ) {

		// A denoiser that handed the frame back publishes the accumulation itself: shown, not a fallback.
		return found.texture === accumulation.texture ? null : { texture: found.texture, source: found.key.split( ':' )[ 0 ] };

	}

	if ( app._denoiserInUse() ) {

		app._issues.record(
			ISSUE_CODES.OUTPUT_SOURCE_FALLBACK,
			'renderToBuffer: \'display\' was asked for, but no denoiser has published a picture — returned the raw accumulation',
			{ requested: 'display', read: 'accumulation' }
		);

	}

	return null;

}

/**
 * What the Compositor is drawing from, as linear float. Falls back to the accumulation when no
 * denoiser has published anything, which is also what the viewport shows then.
 */
export async function readDisplaySource( app, accumulation, width, height ) {

	const shown = app._displaySource( accumulation );
	if ( ! shown ) return { data: await readPixels( app.renderer, accumulation, width, height ), source: 'accumulation' };
	return { data: await app._readTexture( shown.texture, width, height ), source: shown.source };

}

export function readbackPass( app ) {

	return ( app._textureReadback ??= new TextureReadback( app.renderer ) );

}

export function readTexture( app, texture, width, height ) {

	return app._readbackPass().read( texture, width, height );

}
