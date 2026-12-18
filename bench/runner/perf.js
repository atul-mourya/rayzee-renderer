/**
 * Performance regression suite.
 *
 * Two rules govern everything here.
 *
 * 1. Measure GPU time, not wall clock. `pipeline.getStats()` wraps stage.render() in
 *    performance.now(), which times command ENCODING and stays flat while GPU cost
 *    doubles. The numbers below come from WebGPU timestamp queries via
 *    app.getGPUTimings(), which are real GPU milliseconds — of the compute passes only: the
 *    render passes' timestamps overlap the compute before them on Apple GPUs and read either
 *    ~0 or most of it, which flipped small scenes between two speeds.
 *
 *    Measurement runs with `setPerfMode( true )`, which keeps `_useDynamicDispatch` and
 *    the per-bounce early exit ACTIVE. Those are real shipping behaviour; benchmarking
 *    with them pinned off (as image comparison requires) would measure a configuration
 *    production never runs and hide any regression confined to them. The trade is that
 *    output is no longer bit-reproducible during a perf pass, which does not matter here
 *    because nothing compares pixels.
 *
 * 2. Gate on a same-session interleaved A/B, never on a stored number. A laptop's absolute
 *    timings move with thermal state, so a baseline from last week produces false alarms
 *    and gets ignored within a month. `commandAB` in cli.js checks the base ref out into a
 *    git worktree, serves both trees at once, and drives both from ONE browser, alternating
 *    scene by scene (see runPerfInterleaved). The absolute numbers still go to a JSONL trend
 *    log, but only as monitoring — that is what catches the every-PR-is-+2 % drift that
 *    per-run thresholds never see.
 *
 *    Same-session is not a nicety. Measured in two separate browser sessions, identical code
 *    on an idle machine disagreed by up to 10 % on one scene, while the standard error each
 *    run reported was ±1.2 % — so the verdict logic, which trusts that SE as its noise floor,
 *    produced two false verdicts out of nine and a nonzero exit. Repeat measurements INSIDE
 *    one session agreed to 0.6-1.2 %, i.e. the SE is only honest within a session. Anything
 *    that reintroduces a session boundary between the two sides silently invalidates the
 *    thresholds in lib/stats.js.
 */

import fs from 'node:fs/promises';
import path from 'node:path';

import { compareReplicates, discardWarmup, summarise, trimOutliers } from '../lib/stats.js';
import { PATHS, PERF } from './config.js';

/**
 * Loads one scene and measures its steady-state GPU compute ms/sample.
 *
 * A scene load recompiles the wavefront to WGSL, so a warmup render is always discarded.
 *
 * Assumes `setPerfMode( true )` is already in effect on this harness.
 *
 * @param {Object} bench
 * @param {string} sceneId
 * @param {number} [samples] - measurements to take; defaults to PERF.measureSamples
 * @returns {Promise<{ scene: string, loadMs: number, computeMsPerSample: Object, raw: number[], workload: ?Object }>}
 */
export async function measureScene( bench, sceneId, samples = PERF.measureSamples, model = null ) {

	const load = model ? await bench.loadModelScene( model.url, model.camera, model.env ) : await bench.loadScene( sceneId );

	// Asserted per scene, after the load: loadScene re-asserts deterministic mode, and a
	// regression there would silently put us back in the pinned configuration this function
	// exists to avoid measuring. isDeterministic true means pinned.
	if ( await bench.isDeterministic() === true ) {

		throw new Error(
			`perf: dispatch heuristics are pinned while measuring ${sceneId} — ` +
			'this measures a configuration production never runs'
		);

	}

	// Warmup: pays the WGSL compile so it does not land inside a measured sample.
	await bench.render( PERF.warmupSamples );

	const perSample = await bench.measureGPUPerSample( samples );
	const workload = await bench.workload?.() ?? null;

	if ( ! perSample.length ) {

		throw new Error( 'perf: no GPU timings returned (timestamp-query unavailable?)' );

	}

	// Drop the first reading (the transition out of warmup still shows in it on some
	// drivers), then trim the slow tail of scheduling hiccups.
	const measured = trimOutliers( discardWarmup( perSample, 1 ), PERF.trimFraction );

	return {
		scene: sceneId,
		loadMs: load.loadMs,
		computeMsPerSample: summarise( measured ),
		raw: measured,
		workload,
	};

}

/**
 * relSe is what decides whether an A/B verdict is possible; cv is only descriptive.
 * Printing both makes an 'inconclusive' verdict diagnosable.
 */
function formatMeasurement( result ) {

	const s = result.computeMsPerSample;

	return (
		`${s.median.toFixed( 2 )} ms/sample GPU compute ` +
		`(±${( s.relSe * 100 ).toFixed( 1 )} % median SE, cv ${( s.cv * 100 ).toFixed( 1 )} %, ` +
		`n ${s.n})`
	);

}

/** Resolves `only` against a harness's corpus, refusing to silently measure nothing. */
async function selectScenes( bench, only ) {

	const all = await bench.scenes();
	const scenes = only?.length ? all.filter( ( s ) => only.includes( s.id ) ) : all;

	// A typo'd --only would otherwise measure nothing and exit 0, reading as a clean run.
	if ( ! scenes.length ) throw new Error( `perf: no matching scenes (asked for: ${only?.join( ', ' )})` );

	return scenes;

}

/**
 * Measures every scene on one harness. Absolute numbers, for the trend log.
 *
 * @param {Object} bench
 * @param {Object} [options]
 * @param {string[]} [options.only]
 * @param {function(string): void} [options.log]
 */
export async function runPerf( bench, { only, log = () => {} } = {} ) {

	const sceneIds = only?.filter( ( id ) => id !== 'oidn' );
	const scenes = only && ! sceneIds.length ? [] : await selectScenes( bench, sceneIds );
	const results = [];

	// Measure the dispatch configuration production actually uses (see header). Restored in
	// the finally below: a throw here would otherwise leave the heuristics active, and a
	// later image comparison in the same session would trip runQuality's reproducibility
	// assertion with a confusing error far from the real cause.
	await bench.setPerfMode( true );

	try {

		for ( const scene of scenes ) {

			log( `  ${scene.id}` );
			const result = await measureScene( bench, scene.id );
			results.push( result );
			log( `    ${formatMeasurement( result )}, load ${( result.loadMs / 1000 ).toFixed( 1 )} s` );

		}

		if ( ! only || only.includes( 'oidn' ) ) results.push( ...await measureDenoise( bench, log ) );

	} finally {

		// Restore reproducibility so a later image comparison in the same session is valid.
		await bench.setPerfMode( false );

	}

	return { results };

}

/** OIDN's network GPU ms a denoise, one trend entry a tier; the workload names what was measured. */
async function measureDenoise( bench, log ) {

	const { qualities, width, height, runs } = PERF.denoise;
	await bench.loadScene( 'spheres-gradient' );
	const results = [];

	for ( const quality of qualities ) {

		const { ms, tileSize, route, model, precision } = await bench.measureDenoiseGPU( { quality, width, height, runs } );
		const summary = summarise( ms );
		log( `  oidn-${quality} ${width}×${height}\n    ${summary.median.toFixed( 1 )} ms network GPU (${model}, ${precision}, cap ${tileSize}, ${route}, n ${summary.n})` );
		results.push( {
			scene: `oidn-${quality}`,
			measure: 'oidn',
			loadMs: null,
			computeMsPerSample: summary,
			raw: ms,
			workload: { width, height, model, precision, tileSize },
		} );

	}

	return results;

}

/**
 * Measures two harnesses scene by scene, in several alternating rounds per scene.
 *
 * Both harnesses live in ONE browser, and each scene is measured `PERF.abRepeats` times per
 * side, with the leading side flipped each round. The replication is not thoroughness for its
 * own sake — it is where the verdict's noise floor comes from, because the within-run standard
 * error demonstrably is not a valid one across two GPU devices (see compareReplicates).
 * Flipping the order stops any "second measurement is warmer" effect from landing entirely on
 * one side, where it would read as a one-directional regression.
 *
 * @param {Object} baseBench
 * @param {Object} headBench
 * @param {Object} [options]
 * @param {string[]} [options.only]
 * @param {function(string): void} [options.log]
 * @returns {Promise<{ measurements: Array<Object>, absentFromBase: string[] }>}
 */
export async function runPerfInterleaved( baseBench, headBench, { only, models = null, log = () => {} } = {} ) {

	// Models (`bench:ab --model`) are loaded by URL on each side's server, in place of the corpus.
	const headScenes = models ? models.map( ( model ) => ( { id: `model:${model.url}`, model } ) ) : await selectScenes( headBench, only );
	const baseIds = new Set( models ? headScenes.map( ( s ) => s.id ) : ( await baseBench.scenes() ).map( ( s ) => s.id ) );

	// Scenes added since the base ref cannot be compared. Measuring them anyway would cost
	// minutes and still produce no verdict, so they are dropped here and reported by the caller.
	const absentFromBase = headScenes.filter( ( s ) => ! baseIds.has( s.id ) ).map( ( s ) => s.id );
	const shared = headScenes.filter( ( s ) => baseIds.has( s.id ) );

	if ( ! shared.length ) {

		throw new Error(
			'perf A/B: no scenes in common between the two refs' +
			( absentFromBase.length ? ` (head-only: ${absentFromBase.join( ', ' )})` : '' )
		);

	}

	await baseBench.setPerfMode( true );
	await headBench.setPerfMode( true );

	const measurements = [];

	try {

		for ( const scene of shared ) {

			log( `  ${scene.id}` );

			const rounds = { base: [], head: [] };
			const workloads = {};

			for ( let round = 0; round < PERF.abRepeats; round ++ ) {

				const order = round % 2 === 1
					? [[ 'head', headBench ], [ 'base', baseBench ]]
					: [[ 'base', baseBench ], [ 'head', headBench ]];

				const line = [];

				for ( const [ label, bench ] of order ) {

					// Two sides each holding a bidirectional scene's buffers lost the WebGPU device; the other
					// side reloads its scene on its own turn anyway.
					if ( scene.integrator && scene.integrator !== 'path' ) {

						await ( bench === headBench ? baseBench : headBench ).release();

					}

					// Same tab state for both sides: without it the tab opened second read up to ~13 %
					// slower on identical code.
					await bench.bringToFront();
					const result = await measureScene( bench, scene.id, PERF.abMeasureSamples, scene.model );
					rounds[ label ].push( result.computeMsPerSample.median );
					workloads[ label ] = result.workload;
					line.push( `${label} ${result.computeMsPerSample.median.toFixed( 2 )}` );

				}

				// Printed per round so a single wild round is visible in the log rather than
				// only showing up as a widened noise floor.
				log( `    round ${round + 1}: ${line.join( '  ' )} ms/sample` );

			}

			measurements.push( {
				scene: scene.id, baseMedians: rounds.base, headMedians: rounds.head,
				workloadChanges: changedKeys( workloads.base, workloads.head ),
			} );

		}

	} finally {

		await baseBench.setPerfMode( false );
		await headBench.setPerfMode( false );

	}

	return { measurements, absentFromBase };

}

/**
 * Auto exposure, and auto + local exposure, against neither, in ONE harness: each scene measured in
 * alternating rounds as runPerfInterleaved measures two refs, so the verdicts use the same noise floor.
 * Wall clock, not timestamps: the setups draw differently, and render-pass timestamps do not add up
 * (see measureWallPerSample).
 *
 * @param {Object} bench
 * @param {Object} [options]
 * @param {string[]} [options.only]
 * @param {{width: number, height: number}} [options.size] - render size instead of the corpus's
 * @param {function(string): void} [options.log]
 * @returns {Promise<Object<string, Object>>} comparePerf's report per mode
 */
export async function runExposurePerf( bench, { only, size = null, log = () => {} } = {} ) {

	const scenes = await selectScenes( bench, only ?? PERF.exposure.scenes );
	const reports = {};
	await bench.setPerfMode( true );

	const measure = async ( sceneId, mode ) => {

		await bench.setExposureMode( mode );
		await bench.loadScene( sceneId );
		if ( size ) await bench.setRenderSize( size.width, size.height );
		await bench.render( PERF.warmupSamples );
		const perSample = await bench.measureWallPerSample( PERF.exposure.batches, PERF.exposure.batchSamples );
		return summarise( perSample ).median;

	};

	try {

		for ( const mode of [ 'auto', 'auto+local' ] ) {

			log( `  ${mode} against off` );
			const measurements = [];

			for ( const scene of scenes ) {

				const rounds = { base: [], head: [] };
				const line = [];

				for ( let round = 0; round < PERF.abRepeats; round ++ ) {

					const order = round % 2 === 1 ? [[ 'head', mode ], [ 'base', 'off' ]] : [[ 'base', 'off' ], [ 'head', mode ]];
					for ( const [ side, m ] of order ) rounds[ side ].push( await measure( scene.id, m ) );
					line.push( `${rounds.base.at( - 1 ).toFixed( 2 )} / ${rounds.head.at( - 1 ).toFixed( 2 )}` );

				}

				log( `    ${scene.id}: ${line.join( '   ' )} ms/sample (off / ${mode})` );
				measurements.push( { scene: scene.id, baseMedians: rounds.base, headMedians: rounds.head } );

			}

			reports[ mode ] = comparePerf( measurements );

		}

	} finally {

		await bench.setExposureMode( 'off' );
		await bench.setPerfMode( false );

	}

	return reports;

}

/**
 * Appends a run to a trend log. Monitoring only — never a gate.
 *
 * @param {Object} entry
 * @param {string} [file]
 */
export async function appendTrend( entry, file = PATHS.perfLog ) {

	await fs.mkdir( path.dirname( file ), { recursive: true } );
	await fs.appendFile( file, `${JSON.stringify( entry )}\n` );

}

/** @returns {Object[]} one entry a line; none when the log does not exist */
export async function readTrend( file ) {

	const text = await fs.readFile( file, 'utf8' ).catch( ( error ) => {

		if ( error.code === 'ENOENT' ) return '';
		throw error;

	} );
	return text.split( '\n' ).filter( ( line ) => line.trim() ).map( ( line ) => JSON.parse( line ) );

}

/**
 * The top-level keys whose values differ — of two scene workloads (`workload()` in the harness), or fingerprints.
 *
 * @returns {?string[]} null when either is missing
 */
export function changedKeys( before, after ) {

	if ( ! before || ! after ) return null;
	const keys = new Set( [ ...Object.keys( before ), ...Object.keys( after ) ] );
	return [ ...keys ].filter( ( key ) => canonical( before[ key ] ) !== canonical( after[ key ] ) );

}

function canonical( value ) {

	if ( Array.isArray( value ) ) return `[${value.map( canonical ).join( ',' )}]`;
	if ( value && typeof value === 'object' ) {

		return `{${Object.keys( value ).sort().map( ( key ) => `${JSON.stringify( key )}:${canonical( value[ key ] )}` ).join( ',' )}}`;

	}

	return JSON.stringify( value ) ?? 'null';

}

/**
 * Turns runPerfInterleaved's per-scene replicates into verdicts.
 *
 * @param {Array<{scene: string, baseMedians: number[], headMedians: number[]}>} measurements
 */
export function comparePerf( measurements ) {

	const comparisons = measurements.map( ( entry ) => {

		const result = compareReplicates( entry.baseMedians, entry.headMedians, {
			unchangedPct: PERF.abUnchangedPct,
		} );

		return {
			scene: entry.scene,
			baseMedian: result.base.median,
			headMedian: result.head.median,
			deltaPct: result.deltaPct,
			noiseFloorPct: result.noiseFloorPct,
			roundDeltasPct: result.ratios.map( ( r ) => ( r - 1 ) * 100 ),
			baseSpreadPct: result.base.spreadPct,
			headSpreadPct: result.head.spreadPct,
			verdict: result.verdict,
			workloadChanges: entry.workloadChanges ?? null,
		};

	} );

	const regressions = comparisons.filter( ( c ) => c.verdict === 'slower' );
	const decisive = comparisons.filter( ( c ) => c.verdict !== 'inconclusive' );

	// "No regressions" is only meaningful if something was actually compared decisively.
	// Zero overlapping scenes, or every scene too noisy to judge, is a failed measurement —
	// reporting it as a pass would wave through exactly the regression it could not see.
	const measured = comparisons.length > 0 && decisive.length > 0;

	return {
		comparisons,
		regressions,
		measured,
		passed: measured && regressions.length === 0,
		reason: measured
			? undefined
			: comparisons.length === 0
				? 'no scenes in common between the two runs'
				: 'every scene was too noisy to judge (machine under load?)',
	};

}
