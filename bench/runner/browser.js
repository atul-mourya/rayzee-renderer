/**
 * Headless Chrome driver for the bench harness.
 *
 * Uses puppeteer-core against the system Chrome install — no bundled browser download.
 * Verified on Apple Metal-3: headless yields a real GPU adapter with `timestamp-query`
 * and the full 10 storage buffers/stage the wavefront kernels require.
 */

import puppeteer from 'puppeteer-core';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { CHROME, PATHS, TIMEOUTS } from './config.js';

function isAppleSilicon() {

	if ( process.platform !== 'darwin' ) return false;

	try {

		return execFileSync( '/usr/sbin/sysctl', [ '-n', 'hw.optional.arm64' ], { encoding: 'utf8' } ).trim() === '1';

	} catch {

		return false;

	}

}

/**
 * Launch options that start a browser natively on Apple Silicon. Without them an Intel parent
 * process (Homebrew's x86_64 `timeout`) starts a universal browser under Rosetta.
 *
 * @param {string} executablePath
 * @returns {{ executablePath: string, env?: Object }}
 */
export function nativeLaunchOptions( executablePath ) {

	if ( ! isAppleSilicon() ) return { executablePath };

	return {
		executablePath: path.join( PATHS.benchRoot, 'runner', 'arm64.sh' ),
		env: { ...process.env, BENCH_BROWSER: executablePath },
	};

}

/** Resident memory of a process and every process under it, in bytes (a browser and its GPU and renderer processes). */
export function processTreeRSS( rootPid ) {

	const out = execFileSync( 'ps', [ '-A', '-o', 'pid=,ppid=,rss=' ], { encoding: 'utf8' } );
	const rows = out.trim().split( '\n' ).map( ( line ) => line.trim().split( /\s+/ ).map( Number ) );
	const children = new Map();
	for ( const [ pid, ppid ] of rows ) {

		if ( ! children.has( ppid ) ) children.set( ppid, [] );
		children.get( ppid ).push( pid );

	}

	const rss = new Map( rows.map( ( [ pid, , kb ] ) => [ pid, kb * 1024 ] ) );
	let total = 0;
	const stack = [ rootPid ];
	while ( stack.length ) {

		const pid = stack.pop();
		total += rss.get( pid ) ?? 0;
		stack.push( ...( children.get( pid ) ?? [] ) );

	}

	return total;

}

/**
 * Builds the harness URL. The harness lives outside the Vite root, so it is served
 * through Vite's /@fs escape hatch (enabled by `server.fs.allow` in app/vite.config.js).
 *
 * @param {string} baseURL - dev server origin, e.g. http://localhost:5174
 * @param {string} [harnessPath] - absolute path to the harness HTML
 */
export function harnessURL( baseURL, harnessPath = PATHS.harness ) {

	return `${baseURL}/@fs${path.resolve( harnessPath )}`;

}

/**
 * Launches headless Chrome. Exported so an A/B run can host both harnesses in ONE browser:
 * per-session GPU state (clock/power state, readback scheduling) shifts measured cost by
 * several percent, which is larger than the regressions the perf gate is trying to resolve,
 * so the two sides have to share a process.
 *
 * @returns {Promise<Object>} puppeteer Browser
 */
export function launchBrowser() {

	return puppeteer.launch( {
		...nativeLaunchOptions( CHROME.executablePath ),
		headless: true,
		args: CHROME.args,
		// Ground-truth renders are thousands of samples; the 180 s CDP default would
		// abort them mid-flight.
		protocolTimeout: TIMEOUTS.render,
	} );

}

/**
 * Opens the harness and waits for the engine to finish booting.
 *
 * @param {string} baseURL
 * @param {Object} [options]
 * @param {boolean} [options.verbose] - forward page console output
 * @param {string} [options.harnessPath]
 * @param {Object} [options.browser] - existing browser to open a tab in. When given, close()
 *   closes only this page, leaving the browser to the caller.
 * @returns {Promise<{ page: Object, browser: Object, bench: Object, close: function }>}
 */
export async function openHarness( baseURL, { verbose = false, harnessPath, browser: shared } = {} ) {

	const browser = shared ?? await launchBrowser();
	const page = await browser.newPage();

	// A shared browser belongs to the caller: tearing it down here would kill the other
	// harness in an interleaved A/B.
	const teardown = () => ( shared ? page.close() : browser.close() );

	const consoleErrors = [];

	page.on( 'console', ( message ) => {

		// Chrome logs a bare "Failed to load resource: 404" with no URL, which makes an
		// unreachable favicon indistinguishable from a missing engine asset. Attach the URL
		// the message came from so a real missing asset is diagnosable from the log alone.
		if ( message.type() === 'error' ) {

			const url = message.location?.()?.url;
			consoleErrors.push( url ? `${message.text()} [${url}]` : message.text() );

		}

		if ( verbose ) process.stdout.write( `  [page:${message.type()}] ${message.text()}\n` );

	} );

	page.on( 'pageerror', ( error ) => consoleErrors.push( `pageerror: ${error.message}` ) );

	// WebGPU is unavailable on about:blank — it is not a secure context and
	// requestAdapter() returns null there. Navigate to the real origin first.
	const url = harnessURL( baseURL, harnessPath );
	const response = await page.goto( url, { waitUntil: 'load', timeout: TIMEOUTS.boot } );

	// A Vite 403 (harness outside `server.fs.allow`) still loads — as an HTML error page.
	// The harness module never runs, so it sets neither __bench nor __benchBootError, and
	// without this the only symptom is a bare 180 s TimeoutError with no cause. Check the
	// status before committing to that wait.
	if ( response && ! response.ok() ) {

		await teardown();
		throw new Error(
			`bench harness returned HTTP ${response.status()} for ${url}\n` +
			'403 means the path is outside Vite\'s server.fs.allow — check that the harness ' +
			'and the dev server come from the same tree, with symlinks resolved.'
		);

	}

	try {

		await page.waitForFunction(
			'window.__bench !== undefined || window.__benchBootError !== undefined',
			{ timeout: TIMEOUTS.boot }
		);

	} catch ( error ) {

		// Neither global set means the module never finished evaluating — a failed import,
		// most often. The page's own errors are the only evidence, so surface them rather
		// than letting the timeout stand alone.
		await teardown();
		throw new Error(
			`bench harness never initialised within ${TIMEOUTS.boot} ms (${error.message}).\n` +
			( consoleErrors.length
				? `page errors:\n  ${consoleErrors.slice( 0, 10 ).join( '\n  ' )}`
				: 'the page logged no errors — window.__bench was never assigned, so the ' +
					'harness module probably failed to load.' )
		);

	}

	const bootError = await page.evaluate( () => globalThis.__benchBootError ?? null );
	if ( bootError ) {

		await teardown();
		throw new Error( `bench harness failed to boot:\n${bootError}` );

	}

	await page.evaluate( () => globalThis.__bench.ready );

	// Memoised as a promise, not a value: two concurrent callers would otherwise each see null
	// and open a second session.
	let cdpSession = null;

	/** Thin typed wrapper so suites never write raw page.evaluate strings. */
	const bench = {
		bringToFront: () => page.bringToFront(),
		fingerprint: () => page.evaluate( () => globalThis.__bench.fingerprint() ),
		scenes: () => page.evaluate( () => globalThis.__bench.scenes() ),
		loadScene: ( id ) => page.evaluate(
			( sceneId ) => globalThis.__bench.loadScene( sceneId ), id
		),
		// Null from a tree older than the call (an A/B base).
		workload: () => page.evaluate( () => globalThis.__bench.workload?.() ?? null ),
		render: ( spp, options = {} ) => page.evaluate(
			( n, opts ) => globalThis.__bench.render( n, opts ), spp, options
		),
		measureKernelGPU: ( count ) => page.evaluate(
			( n ) => globalThis.__bench.measureKernelGPU( n ), count
		),
		setRenderSize: ( width, height ) => page.evaluate(
			( w, h ) => globalThis.__bench.setRenderSize( w, h ), width, height
		),
		setShippingHeuristics: ( enabled ) => page.evaluate(
			( on ) => globalThis.__bench.setShippingHeuristics( on ), enabled
		),
		renderFreezeArm: ( spp, options ) => page.evaluate(
			( n, o ) => globalThis.__bench.renderFreezeArm( n, o ), spp, options ?? {}
		),
		renderLockstep: ( options ) => page.evaluate(
			( o ) => globalThis.__bench.renderLockstep( o ), options ?? {}
		),
		loadModelScene: ( url, cameraIndex, env ) => page.evaluate(
			( u, c, e ) => globalThis.__bench.loadModelScene( u, c, e ),
			url, cameraIndex ?? 1, env ?? 'procedural'
		),
		profileModelLoad: ( url ) => page.evaluate(
			( u ) => globalThis.__bench.profileModelLoad( u ), url
		),
		setSettings: ( values ) => page.evaluate(
			( v ) => globalThis.__bench.setSettings( v ), values
		),
		setSortMaterials: ( enabled ) => page.evaluate(
			( on ) => globalThis.__bench.setSortMaterials( on ), enabled
		),
		setSceneConfig: ( config ) => page.evaluate(
			( c ) => globalThis.__bench.setSceneConfig( c ), config
		),
		rebuildKernels: () => page.evaluate( () => globalThis.__bench.rebuildKernels() ),
		// Compute passes only, one sample a reading: render-pass timestamps overlap the compute on Apple GPUs. Read here,
		// not through the page, so both sides of an A/B measure alike whatever their harness (docs/design/BENCH.md).
		measureGPUPerSample: ( count ) => page.evaluate( async ( n ) => {

			const app = globalThis.__bench.__app?.() ?? globalThis.app;
			const samples = [];
			for ( let i = 0; i < n; i ++ ) {

				await app.renderFrames( 1, { reset: false, yieldEvery: 0 } );
				const timings = await app.getGPUTimings();
				if ( timings ) samples.push( timings.compute );

			}

			return samples;

		}, count ),
		measureWallPerSample: ( batches, samples ) => page.evaluate(
			( b, n ) => globalThis.__bench.measureWallPerSample( b, n ), batches, samples
		),
		setPerfMode: ( enabled ) => page.evaluate(
			( on ) => globalThis.__bench.setPerfMode( on ), enabled
		),
		setExposureMode: ( mode ) => page.evaluate(
			( m ) => globalThis.__bench.setExposureMode( m ), mode
		),
		setDenoiser: ( strategy, preset, options ) => page.evaluate(
			( s, p, o ) => globalThis.__bench.setDenoiser( s, p, o ), strategy, preset ?? null, options ?? {}
		),
		measureDenoiseGPU: ( options ) => page.evaluate( ( o ) => globalThis.__bench.measureDenoiseGPU( o ), options ?? {} ),
		denoiseWholeAndSplit: ( options ) => page.evaluate( ( o ) => globalThis.__bench.denoiseWholeAndSplit( o ), options ),
		awaitDenoise: ( timeoutMs ) => page.evaluate(
			( t ) => globalThis.__bench.awaitDenoise( t ?? undefined ), timeoutMs ?? null
		),
		captureDenoisedPNG: ( expected ) => page.evaluate(
			( e ) => globalThis.__bench.captureDenoisedPNG( e ?? undefined ), expected ?? null
		),
		upscaleRender: ( opts ) => page.evaluate(
			( o ) => globalThis.__bench.upscaleRender( o ), opts
		),
		disposeUpscaler: () => page.evaluate( () => globalThis.__bench.disposeUpscaler() ),
		toneMapParity: () => page.evaluate( () => globalThis.__bench.toneMapParity() ),
		denoisedNonFinite: () => page.evaluate( () => globalThis.__bench.denoisedNonFinite() ),
		shaderDiagnostics: () => page.evaluate( () => globalThis.__bench.shaderDiagnostics() ),
		bindingFindings: () => page.evaluate( () => globalThis.__bench.bindingFindings() ),
		clearBindingFindings: () => page.evaluate( () => globalThis.__bench.clearBindingFindings() ),
		isDeterministic: () => page.evaluate( () => globalThis.__bench.isDeterministic() ),
		capturePNG: () => page.evaluate( () => globalThis.__bench.capturePNG() ),
		probes: () => page.evaluate( () => globalThis.__bench.probes() ),
		snapshotReference: () => page.evaluate( () => globalThis.__bench.snapshotReference() ),
		rmseVsReference: () => page.evaluate( () => globalThis.__bench.rmseVsReference() ),
		memory: () => page.evaluate( () => globalThis.__bench.memory() ),
		resetPeakMemory: () => page.evaluate( () => globalThis.__bench.resetPeakMemory() ),
		gpuTimings: () => page.evaluate( () => globalThis.__bench.gpuTimings() ),
		frameCount: () => page.evaluate( () => globalThis.__bench.frameCount() ),
		unload: () => page.evaluate( () => globalThis.__bench.unload() ),
		// Drops the scene and an integrator's own buffers (~0.5 GB for bidirectional), which unload keeps. Works
		// against an older ref's harness too: one without integrators skips that half.
		release: () => page.evaluate( async () => {

			await globalThis.__bench.unload();
			const settings = globalThis.app?.settings;
			if ( settings?.getEffective?.().integrator ) settings.set( 'integrator', 'path', { silent: true, reset: false } );

		} ),
		appLifecycleCycle: ( sceneId, spp ) => page.evaluate(
			( id, n ) => globalThis.__bench.appLifecycleCycle( id, n ), sceneId, spp ?? 1
		),
		appLifecycleLive: () => page.evaluate( () => globalThis.__bench.appLifecycleLive() ),
		measureRealmMemory: () => page.evaluate( () => globalThis.__bench.measureRealmMemory() ),
		// The page cannot collect on demand, and both create/dispose metrics are only meaningful
		// after a collection: WeakRefs stay populated and freed backing stores stay counted.
		collectGarbage: async () => {

			cdpSession ??= page.createCDPSession().then( async ( session ) => {

				await session.send( 'HeapProfiler.enable' );
				return session;

			} );

			await ( await cdpSession ).send( 'HeapProfiler.collectGarbage' );

		},
		consoleErrors: () => consoleErrors.slice(),
	};

	return {
		page,
		browser,
		bench,
		close: teardown,
	};

}
