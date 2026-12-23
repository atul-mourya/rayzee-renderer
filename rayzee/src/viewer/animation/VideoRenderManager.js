/**
 * VideoRenderManager — Drives offline frame-by-frame animation rendering.
 *
 * Seeks the animation clip and the timeline, when given one, to each frame time, accumulates SPP
 * until convergence, optionally denoises, captures the output canvas, and delivers each frame via a
 * callback for encoding.
 */

import { EngineEvents, updateStats } from '../../EngineEvents.js';
import { PRODUCTION_RENDER_CONFIG, modePresetSettings } from '../../EngineDefaults.js';
import { getDisplaySamples } from '../../pipeline/CompletionTracker.js';
import { takeFrameStep } from '../../RayzeeRenderer.js';
import { createLogger } from '../../Logger.js';

const log = createLogger( 'video' );

// The video is Rec.709: drawing into a plain 2D canvas converts a Display P3 picture.
function srgbCopy( canvas ) {

	const copy = new OffscreenCanvas( canvas.width, canvas.height );
	copy.getContext( '2d' ).drawImage( canvas, 0, 0 );
	return copy;

}

export class VideoRenderManager {

	constructor( app ) {

		this._app = app;
		this._cancelled = false;
		this._rendering = false;

	}

	/**
	 * Render an animation clip frame-by-frame.
	 *
	 * @param {Object} options
	 * @param {number} [options.clipIndex=0]        - Animation clip index
	 * @param {number} [options.fps=30]             - Output frame rate
	 * @param {number} [options.samplesPerFrame]     - SPP per frame (defaults to PRODUCTION_RENDER_CONFIG.maxSamples)
	 * @param {boolean} [options.enableOIDN=true]    - Run OIDN denoiser per frame
	 * @param {boolean} [options.temporalDenoise=true] - Denoise each frame averaged with the frames before it, which
	 *   does not shimmer as frames denoised alone do
	 * @param {number} [options.speed=1]              - Playback speed multiplier (maps video time to animation time)
	 * @param {number} [options.totalFrames]         - Override total frame count (for looped animations)
	 * @param {number} [options.startFrame=0]        - First frame to render: a resumed export skips those it has
	 * @param {import('./TimelineManager.js').TimelineManager} [options.timeline] - Keyframes to
	 *   play in video time; without a clip the video lasts as long as they do
	 * @param {Function} [options.onFrame]           - async (ImageBitmap, frameIndex, totalFrames) => void
	 * @param {boolean} [options.captureFrame=true]  - false hands onFrame null, for a host that reads the frame itself
	 *   (`app.exportImage()`, at full precision)
	 * @param {Function} [options.onProgress]        - ({ frame, totalFrames, percent }) => void
	 * @param {Function} [options.onComplete]        - (success: boolean) => void
	 */
	async renderAnimation( options = {} ) {

		const {
			clipIndex = 0,
			fps = 30,
			speed = 1,
			samplesPerFrame = PRODUCTION_RENDER_CONFIG.maxSamples,
			enableOIDN = true,
			temporalDenoise = true,
			timeline = null,
			startFrame = 0,
			captureFrame = true,
			onFrame,
			onProgress,
			onComplete,
		} = options;

		const app = this._app;

		// Keyframes alone make a video too.
		const clip = app.animationManager?.hasAnimations ? app.animationManager.clips[ clipIndex ] : null;
		if ( ! clip && ! timeline?.animates ) {

			log.warn( app.animationManager?.hasAnimations ? `VideoRenderManager: Invalid clip index ${clipIndex}` : 'VideoRenderManager: No animation clips or keyframes' );
			onComplete?.( false );
			return;

		}

		const effectiveDuration = clip ? clip.duration / ( speed || 1 ) : timeline.duration;
		const totalFrames = options.totalFrames || Math.ceil( effectiveDuration * fps );
		const frameDuration = 1 / fps;
		if ( ! ( totalFrames > 0 ) ) {

			log.warn( 'VideoRenderManager: No frames to render' );
			onComplete?.( false );
			return;

		}

		this._cancelled = false;
		this._rendering = true;

		// Save current engine state
		const savedState = this._saveState( { view: !! timeline } );

		// Stop the rAF loop — we drive rendering manually
		app.stopAnimation();

		// Configure for high-quality offline rendering
		app.configureForMode( 'production' );

		// Auto exposure adapts in video time, once a frame, not to each pass's wall clock.
		const autoExposure = app.stages.autoExposure?.enabled ? app.stages.autoExposure : null;
		if ( autoExposure ) autoExposure.instant = false;

		const dm = app.denoisingManager;
		const steady = temporalDenoise && enableOIDN && !! dm?.finalDenoise && dm.beginFrameWindow();

		// Override samples per frame. 'frames': this loop never checks the deadline, so a 'timeOnly'
		// ceiling of Infinity would never finish a frame.
		app.settings.setMany( { maxSamples: samplesPerFrame, renderLimitMode: 'frames' }, { silent: true, reset: false } );
		app.stages.pathTracer?.updateCompletionThreshold?.();

		// Disable camera controls during render
		if ( app.cameraManager.controls ) app.cameraManager.controls.enabled = false;

		try {

			for ( let i = Math.max( 0, startFrame ); i < totalFrames; i ++ ) {

				if ( this._cancelled ) break;

				// Map video time to animation time via speed multiplier
				const animationTime = i * frameDuration * speed;

				// 1. Seek animation to frame time
				const positions = clip ? app.animationManager.seekTo( animationTime, clipIndex ) : null;

				// After the clip, which moves a followed model camera.
				if ( timeline?.seek( i * frameDuration, ! clip ) ) {

					// A moving camera changes what is under the focus point.
					app.cameraManager.resetAutoFocus();
					app.cameraManager.updateAutoFocus();

				}

				// A sequence's frame decodes before it can be rendered.
				await ( timeline ?? app.timeline )?.settled();

				// 2. Refit BVH with deformed positions (also calls reset())
				if ( positions ) {

					await app.refitBVH( positions );
					app.animationManager.applyPlaced( positions );

				} else {

					// No deformation (static frame) — just reset accumulation
					app.reset();

				}

				// reset() calls wake() which restarts the rAF loop —
				// kill it immediately so it doesn't race with our manual render loop
				app.stopAnimation();

				// Before accumulating: the stage meters as it goes, and a reading of this frame's view filed under the last
				// one read as a scene change, moving the room the whole way each frame.
				if ( autoExposure ) app._noteExposureView();

				// 3. Accumulate samples until convergence
				await this._accumulateFrame( app );

				if ( this._cancelled ) break;

				if ( autoExposure ) {

					await autoExposure.meter( app.pipeline.context );
					autoExposure.advance( i === Math.max( 0, startFrame ) ? Infinity : frameDuration );
					app._presentDisplay();

				}

				// 4. Denoise if enabled
				if ( steady ) dm.stepFrameWindow();
				if ( enableOIDN && app.denoisingManager?.finalDenoise ) {

					await this._waitForDenoise( app );

				}

				if ( this._cancelled ) break;

				// 5. Capture frame from output canvas
				const canvas = captureFrame ? app.getCanvas() : null;
				if ( ! captureFrame ) await onFrame?.( null, i, totalFrames );
				else if ( canvas && onFrame ) {

					const bitmap = await createImageBitmap( app.color?.canvasColorSpace === 'display-p3' ? srgbCopy( canvas ) : canvas );
					await onFrame( bitmap, i, totalFrames );
					bitmap.close();

				}

				// 6. Report progress
				const progress = {
					frame: i + 1,
					totalFrames,
					percent: ( ( i + 1 ) / totalFrames ) * 100,
				};

				onProgress?.( progress );
				app.dispatchEvent( {
					type: EngineEvents.VIDEO_RENDER_PROGRESS,
					...progress,
				} );

			}

		} catch ( error ) {

			log.error( 'VideoRenderManager: Render error:', error );
			this._cancelled = true;

		} finally {

			if ( steady ) dm.endFrameWindow();
			// Restore engine state
			this._restoreState( savedState );
			this._rendering = false;

			const success = ! this._cancelled;
			onComplete?.( success );
			app.dispatchEvent( {
				type: EngineEvents.VIDEO_RENDER_COMPLETE,
				success,
			} );

		}

	}

	/**
	 * Cancel an in-progress render.
	 */
	cancel() {

		this._cancelled = true;

	}

	get isRendering() {

		return this._rendering;

	}

	/**
	 * Drive pipeline.render() in a loop until the path tracer is complete.
	 * Yields to the browser periodically for UI responsiveness.
	 * @private
	 */
	async _accumulateFrame( app ) {

		const pathTracer = app.stages.pathTracer;
		if ( ! pathTracer?.isReady ) return;

		while ( ! pathTracer.isComplete && ! this._cancelled ) {

			const wait = pathTracer.readbackWait() ?? app.pipeline.compileWait();
			if ( wait ) {

				await wait;
				continue;

			}

			app.cameraManager.camera.updateMatrixWorld();
			takeFrameStep( app.renderer );
			app.pipeline.render();

			// Yield every 4 passes to keep UI responsive and update stats
			if ( pathTracer.frameCount % 4 === 0 ) {

				updateStats( { samples: getDisplaySamples( pathTracer ) } );
				await new Promise( r => setTimeout( r, 0 ) );

			}

		}

	}

	/**
	 * Trigger OIDN denoising and wait for completion.
	 * Wraps the event-based API in a promise with a timeout to prevent hangs.
	 * @private
	 */
	_waitForDenoise( app ) {

		const DENOISE_TIMEOUT_MS = 30_000;

		return new Promise( ( resolve ) => {

			let timer;

			const cleanup = () => {

				app.removeEventListener( EngineEvents.DENOISING_END, onEnd );
				clearTimeout( timer );

			};

			const onEnd = () => {

				cleanup();
				resolve();

			};

			timer = setTimeout( () => {

				log.warn( 'VideoRenderManager: Denoise timed out, skipping' );
				cleanup();
				resolve();

			}, DENOISE_TIMEOUT_MS );

			app.addEventListener( EngineEvents.DENOISING_END, onEnd );

			app.denoisingManager.onRenderComplete( {
				isStillComplete: () => ! this._cancelled,
				context: app.pipeline?.context,
			} );

		} );

	}

	/**
	 * Save engine state that we'll modify during video render.
	 * @param {Object} options
	 * @param {boolean} options.view - a timeline will move the camera, and auto-focus with it
	 * @private
	 */
	_saveState( { view } ) {

		const app = this._app;
		const effective = app.settings.getEffective();
		const keys = [ ...Object.keys( modePresetSettings( PRODUCTION_RENDER_CONFIG ) ), 'renderLimitMode' ];
		if ( view ) keys.push( 'focusDistance' );

		return {
			view: view ? app.cameraManager.captureView() : null,
			// Everything configureForMode( 'production' ) and the export overwrite, with who set it.
			settings: keys.map( key => [ key, effective[ key ] ] ),
			renderMode: app.stages.pathTracer?.renderMode?.value,
			controlsEnabled: app.cameraManager.controls?.enabled,
			oidnEnabled: app.denoisingManager?.finalDenoise,
			oidnQuality: app.denoisingManager?.oidnQuality,
			instantExposure: app.stages.autoExposure?.instant,
			holdExposureSamples: app.stages.autoExposure?.holdSamples,
			wasPlaying: app.animationManager?.isPlaying,
			pauseRendering: app.pauseRendering,
		};

	}

	/**
	 * Restore saved engine state after video render completes.
	 * @private
	 */
	_restoreState( state ) {

		const app = this._app;

		for ( const [ key, saved ] of state.settings ) {

			if ( saved ) app.settings.set( key, saved.value, { silent: true, reset: false, source: saved.source } );

		}

		if ( app.stages.pathTracer && state.renderMode !== undefined ) {

			app.stages.pathTracer?.setUniform( 'renderMode', parseInt( state.renderMode ) );

		}

		app.stages.pathTracer?.updateCompletionThreshold?.();

		if ( app.cameraManager.controls ) app.cameraManager.controls.enabled = state.controlsEnabled ?? true;

		if ( app.denoisingManager?.denoiser ) {

			app.denoisingManager.applyOIDNEnabled( state.oidnEnabled ?? false );
			if ( state.oidnQuality ) app.denoisingManager.applyOIDNQuality( state.oidnQuality );

		}

		app.pauseRendering = state.pauseRendering ?? false;
		if ( app.stages.autoExposure ) {

			app.stages.autoExposure.instant = state.instantExposure ?? false;
			// configureForMode( 'production' ) set it, and nothing switches the mode back: left on, it froze the exposure while orbiting.
			app.stages.autoExposure.holdSamples = state.holdExposureSamples ?? 0;

		}

		if ( state.view ) app.cameraManager.applyPose( state.view );

		// configureForMode( 'production' ) suspended the live-view refresh and nothing here switches
		// back, so the viewport would stay un-denoised until the host changed tab.
		app.denoisingManager?.setCadenceSuspended( false );

		// Stop animation playback that seekTo may have started
		app.animationManager?.stop();

		// Restart the rAF loop
		app.reset();
		app.wake();

	}

}
