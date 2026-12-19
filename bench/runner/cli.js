/**
 * Bench CLI.
 *
 *   node bench/runner/cli.js run [--only a,b] [--verbose]   quality + freeze + lockstep + denoise + memory + perf
 *   node bench/runner/cli.js lockstep [--only a,b]
 *   node bench/runner/cli.js quality [--only a,b] [--truth]
 *   node bench/runner/cli.js denoise [--only a,b] [--bless]
 *   node bench/runner/cli.js memory  [--scene id] [--cycles n]
 *   node bench/runner/cli.js perf    [--only a,b]
 *   node bench/runner/cli.js exposure [--only a,b] [--size 1024x1024]   auto (and local) exposure against neither
 *   node bench/runner/cli.js bless   [--only a,b] [--truth]
 *   node bench/runner/cli.js ab <baseRef> [--head <ref>] [--only a,b]   head defaults to the working tree
 *   node bench/runner/cli.js ab --release   the newest release tag against the one before it
 *   node bench/runner/cli.js trend   writes bench/results/trend.html from the perf and A/B logs
 *   node bench/runner/cli.js load [--chrome | --firefox | --safari] [--ab <ref> | --base-dir <path>] [--head-dir <path>] [--only a,b] [--rounds n] [--heavy] [--strict] [--config f.json] [--json out.json]
 *   node bench/runner/cli.js list
 *   node bench/runner/cli.js storage [--size MiB] [--gz archive.tar.gz] [--firefox]
 *   node bench/runner/cli.js storage --engine [--tar scene.tar] [--gz scene.tar.gz]
 *   node bench/runner/cli.js examples [--only a,b] [--verbose]   every example in rayzee/examples runs to the end
 */

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

import { launchBrowser, openHarness } from './browser.js';
import { startDevServer } from './devserver.js';
import { CALIBRATION, PATHS } from './config.js';
import {
	appSnippet, calibrationStale, formatBanner, formatComparison, formatReport, measureHarness, readCalibration,
	writeCalibration,
} from './calibrate.js';
import { appendTrend, comparePerf, runExposurePerf, runPerf, runPerfInterleaved } from './perf.js';
import { runDenoise } from './denoise.js';
import { runUpscale } from './upscale.js';
import { runMemory } from './memory.js';
import { runQuality } from './quality.js';
import { writeQualityReport, writeTrendReport } from './report.js';
import { runFreeze } from './freeze.js';
import { runLockstep } from './lockstep.js';
import { formatProfile, runKernelProfile } from './kernels.js';
import { formatStorage, runArchiveScenarios, runStorage } from './storage.js';
import { commandLoad } from './load.js';
import { runExamples } from './examples.js';

const exec = promisify( execFile );

const GREEN = '\x1b[32m';
const RED = '\x1b[31m';
const YELLOW = '\x1b[33m';
const DIM = '\x1b[2m';
const RESET = '\x1b[0m';

function parseArgs( argv ) {

	const [ command = 'run', ...rest ] = argv;
	const flags = {};
	const positional = [];

	for ( let i = 0; i < rest.length; i ++ ) {

		const token = rest[ i ];
		if ( token.startsWith( '--' ) ) {

			const key = token.slice( 2 );
			const next = rest[ i + 1 ];
			if ( next && ! next.startsWith( '--' ) ) {

				flags[ key ] = next;
				i ++;

			} else {

				flags[ key ] = true;

			}

		} else {

			positional.push( token );

		}

	}

	return { command, flags, positional };

}

const log = ( message ) => process.stdout.write( `${message}\n` );

/** Boots dev server + harness, runs `body`, and always tears both down. */
async function withHarness( { cwd = PATHS.repoRoot, verbose }, body ) {

	log( `${DIM}starting dev server…${RESET}` );
	const server = await startDevServer( { cwd, verbose } );
	log( `${DIM}dev server at ${server.url}${RESET}` );

	// The harness must come from the SAME tree the dev server runs in. Vite's
	// `server.fs.allow` resolves to that tree's root, so serving the main repo's harness
	// to an A/B worktree's server returns 403 and the boot silently times out.
	const harnessPath = path.join( cwd, 'bench', 'harness', 'index.html' );

	let harness;
	try {

		log( `${DIM}booting harness…${RESET}` );
		harness = await openHarness( server.url, { verbose, harnessPath } );
		return await body( { ...harness, serverURL: server.url } );

	} finally {

		// Independently guarded: a throwing browser close must not skip the server stop,
		// or a failed run leaves vite holding the port.
		try {

			await harness?.close();

		} catch ( error ) {

			log( `${YELLOW}browser close failed: ${error.message}${RESET}` );

		}

		await server.stop();

	}

}

function reportLockstep( report ) {

	let failed = 0;

	for ( const entry of report.results ) {

		if ( ! entry.pass ) failed ++;
		const verdict = entry.pass ? `identical across ${entry.runs} pacings and in bands` : `differed across ${entry.runs} pacings or in bands`;
		log( `  ${entry.pass ? GREEN + 'pass' : RED + 'FAIL'}${RESET} ${entry.scene}${DIM}  ${entry.samples} spp (${entry.retiredBy}), ${verdict}${RESET}` );
		for ( const failure of entry.failures ) log( `       ${RED}${failure}${RESET}` );

	}

	return failed;

}

function reportFreeze( report ) {

	let failed = 0;

	for ( const entry of report.results ) {

		if ( entry.blessed ) {

			log( `  ${GREEN}blessed${RESET} ${entry.scene}${DIM} ratio ${entry.ratio.toFixed( 4 )} @ ${entry.samples} spp, moved ${( entry.engagedFraction * 100 ).toFixed( 2 )} %${RESET}` );
			continue;

		}

		const ok = entry.pass !== false;
		if ( ! ok ) failed ++;

		log( `  ${ok ? GREEN + 'pass' : RED + 'FAIL'}${RESET} ${entry.scene}` );

		if ( typeof entry.ratio === 'number' ) {

			const drift = typeof entry.increase === 'number'
				? `  ${entry.increase >= 0 ? '+' : ''}${( entry.increase * 100 ).toFixed( 2 ) } % vs blessed`
				: '';
			log( `${DIM}       ratio ${entry.ratio.toFixed( 4 )}x  moved ${( entry.engagedFraction * 100 ).toFixed( 2 )} % of pixels${drift}${RESET}` );

		}

		for ( const failure of entry.failures ?? [] ) log( `       ${RED}${failure}${RESET}` );

	}

	return failed;

}

function reportQuality( report ) {

	let failed = 0;

	for ( const entry of report.results ) {

		if ( entry.blessed ) {

			const furnace = entry.furnaceRatio !== undefined
				? `${DIM} furnace ${entry.furnaceRatio.toFixed( 5 )}${RESET}`
				: '';
			log( `  ${GREEN}blessed${RESET} ${entry.scene}${furnace}${entry.moved ? `  ${YELLOW}moved${RESET}` : ''}` );
			continue;

		}

		const ok = entry.pass !== false;
		if ( ! ok ) failed ++;

		log( `  ${ok ? `${GREEN}pass${RESET}` : `${RED}FAIL${RESET}`} ${entry.scene}` );

		if ( entry.vsTruth ) {

			const bias = entry.biasRatio !== undefined
				? `${( ( entry.biasRatio - 1 ) * 100 ).toFixed( 3 )} %`
				: 'n/a';
			log( `${DIM}       vs truth  rmse ${entry.vsTruth.rmse.toFixed( 5 )}  ` +
				`ssim ${entry.vsTruth.ssim.toFixed( 4 )}  bias ${bias}${RESET}` );

		}

		if ( entry.vsGolden ) {

			log( `${DIM}       vs golden rmse ${entry.vsGolden.rmse.toFixed( 5 )}  ` +
				`differing ${( entry.vsGolden.fractionOverThreshold * 100 ).toFixed( 3 )} %  ` +
				`${entry.vsGolden.identical ? 'bit-identical' : ''}${RESET}` );

		}

		if ( entry.furnace ) {

			// Deviation from 1.0 is an outstanding bug, not a regression — coloured, never fatal.
			const pp = ( entry.furnace.deviation * 100 ).toFixed( 3 );
			const tint = entry.furnace.deviation > 0.01 ? YELLOW : DIM;
			log( `${DIM}       furnace   ratio ${entry.furnace.ratio.toFixed( 5 )}  ` +
				`${tint}${pp} pp from energy conserving${RESET}` );

		}

		for ( const failure of entry.failures ?? [] ) log( `       ${RED}${failure}${RESET}` );

	}

	return failed;

}

function reportUpscale( report ) {

	let failed = 0;

	for ( const entry of report.results ) {

		const label = `${entry.scene} ${entry.size ?? ''}`.trim();
		const ok = entry.pass !== false;
		if ( ! ok ) failed ++;

		const detail = entry.detailRatio === undefined ? '' :
			` detail ${entry.detailRatio.toFixed( 3 )}x`;
		const rmseText = entry.rmse === undefined ? '' : ` rmse ${entry.rmse.toFixed( 3 )}`;
		const toneText = entry.toneMapDelta === undefined ? '' : ` worst ${entry.toneMapDelta} level(s)`;
		log( `  ${ok ? GREEN + 'ok     ' : RED + 'FAIL   '}${RESET}${label.padEnd( 44 )}${DIM}${rmseText}${detail}${toneText}${RESET}` );
		for ( const f of entry.failures ?? [] ) log( `    ${RED}${f}${RESET}` );

	}

	return failed;

}

function reportDenoise( report ) {

	let failed = 0;

	for ( const entry of report.results ) {

		const label = `${entry.scene} ${entry.strategy ?? ''} @${entry.spp ?? '?'} spp`.trim();

		if ( entry.blessed ) {

			log( `  ${GREEN}blessed${RESET} ${label.padEnd( 44 )}${entry.ratio < 1 ? DIM : YELLOW} ratio ${entry.ratio.toFixed( 3 )}${RESET}` );
			continue;

		}

		const ok = entry.pass !== false;
		if ( ! ok ) failed ++;

		// The absolute ratio is printed on every line, pass or fail. The ratchet only says
		// "no worse than last time"; without the number a scene sitting at 2.3x reads as clean.
		const ratio = entry.ratio !== undefined
			? `${entry.ratio < 1 ? GREEN : YELLOW}ratio ${entry.ratio.toFixed( 3 )}${RESET}` +
				`${DIM} (rmse ${entry.rawRmse.toFixed( 5 )} → ${entry.denoisedRmse.toFixed( 5 )})${RESET}`
			: `${DIM}${entry.note ?? ''}${RESET}`;

		log( `  ${ok ? `${GREEN}pass${RESET}` : `${RED}FAIL${RESET}`} ${label.padEnd( 44 )}${ratio}` );

		for ( const failure of entry.failures ?? [] ) log( `       ${RED}${failure}${RESET}` );

	}

	return failed;

}

/** Structural guard, not a metric — see rayzee/src/pipeline/BindingAudit.js. */
async function reportBindingAudit( bench ) {

	const findings = await bench.bindingFindings();
	if ( ! findings.length ) return 0;

	log( `\n${RED}texture binding audit${RESET}` );
	for ( const finding of findings ) log( `  ${RED}${finding.message}${RESET}` );

	return findings.length;

}

async function reportShaderErrors( bench, label = '' ) {

	const { entries, unanswered } = await bench.shaderDiagnostics();

	if ( unanswered.length ) {

		log( `\n${YELLOW}${unanswered.length} shader module(s) gave no compilation status${label ? ` (${label})` : ''}: ${unanswered.slice( 0, 8 ).join( ', ' )}${RESET}` );

	}

	if ( ! entries.length ) return 0;

	// A kernel that fails to compile is absent from the dispatch, so every timing-based suite
	// reports it as free. That reads as a large performance WIN, not as a failure.
	log( `\n${RED}shader compilation errors${label ? ` (${label})` : ''}${RESET}` );
	for ( const d of entries.slice( 0, 8 ) ) {

		const at = d.lineNum > 0 ? ` at line ${d.lineNum}${d.linePos > 0 ? `:${d.linePos}` : ''}` : '';
		log( `  ${RED}[${d.label}]${at} ${d.message}${RESET}` );
		if ( d.source ) log( `${DIM}    ${d.source}${RESET}` );

	}

	return entries.length;

}

/** The measured revision; `dirty` means the working tree differs from it. */
async function gitRevision() {

	try {

		const { stdout } = await exec( 'git', [ 'rev-parse', 'HEAD' ], { cwd: PATHS.repoRoot } );
		// Baselines are rewritten by the bench itself, so they would mark every run dirty.
		const dirty = await exec(
			'git', [ 'diff', '--quiet', 'HEAD', '--', '.', ':(exclude)bench/baselines' ], { cwd: PATHS.repoRoot }
		).then( () => false, () => true );
		return { commit: stdout.trim(), dirty };

	} catch {

		return null;

	}

}

/** The newest release tag reachable from HEAD and the one before it, as `[ base, head ]`. */
async function releasePair() {

	const { stdout } = await exec( 'git', [ 'tag', '--merged', 'HEAD', '--sort=-v:refname', '--list', 'v[0-9]*' ], { cwd: PATHS.repoRoot } );
	const [ head, base ] = stdout.split( '\n' ).filter( Boolean );
	if ( ! base ) throw new Error( 'ab --release needs two release tags reachable from HEAD' );
	return [ base, head ];

}

/**
 * node_modules is not copied into a worktree. A ref locking the packages this install has shares it (a symlink, no npm
 * ci); one locking others — a release from before a dependency upgrade (v11.16.1 is on three r186, which r187's
 * install cannot boot) — gets an APFS clone of it with each differing package from the tarball its lockfile names,
 * checked against the lockfile's integrity.
 */
async function installPackages( worktree ) {

	const install = path.join( PATHS.repoRoot, 'node_modules' );
	const target = path.join( worktree, 'node_modules' );
	const locked = async ( dir ) => JSON.parse( await fs.readFile( path.join( dir, 'package-lock.json' ), 'utf8' ) ).packages ?? {};
	const [ ours, theirs ] = await Promise.all( [ locked( PATHS.repoRoot ), locked( worktree ) ] );
	const differing = Object.entries( theirs ).filter( ( [ key, entry ] ) =>
		key.startsWith( 'node_modules/' ) && ! entry.link && entry.integrity && entry.integrity !== ours[ key ]?.integrity );
	if ( ! differing.length ) return fs.symlink( install, target, 'dir' );

	log( `${DIM}  its own packages: ${differing.map( ( [ key, entry ] ) => `${key.slice( 13 )} ${entry.version}` ).join( ', ' )}${RESET}` );
	await exec( 'cp', [ '-c', '-R', install, target ] );
	// The clone's prebundled deps are this install's.
	await fs.rm( path.join( target, '.vite' ), { recursive: true, force: true } );
	const tarball = path.join( worktree, '.package.tgz' );
	for ( const [ key, entry ] of differing ) {

		if ( ! entry.resolved ) throw new Error( `${key} ${entry.version}: no tarball in the lockfile` );
		const response = await fetch( entry.resolved );
		if ( ! response.ok ) throw new Error( `${key}: ${entry.resolved} answered ${response.status}` );
		const bytes = Buffer.from( await response.arrayBuffer() );
		const [ algorithm, digest ] = entry.integrity.split( /-(.*)/s );
		if ( createHash( algorithm ).update( bytes ).digest( 'base64' ) !== digest ) throw new Error( `${key}: tarball does not match the lockfile's integrity` );
		const dir = path.join( worktree, key );
		await fs.rm( dir, { recursive: true, force: true } );
		await fs.mkdir( dir, { recursive: true } );
		await fs.writeFile( tarball, bytes );
		await exec( 'tar', [ '-xzf', tarball, '-C', dir, '--strip-components', '1' ] );

	}

	await fs.rm( tarball, { force: true } );

}

const commitOf = async ( ref ) => ( await exec( 'git', [ 'rev-parse', `${ref}^{commit}` ], { cwd: PATHS.repoRoot } ) ).stdout.trim();

async function commandAB( baseRef, flags ) {

	const only = flags.only ? String( flags.only ).split( ',' ) : undefined;
	const verbose = !! flags.verbose;
	const headRef = typeof flags.head === 'string' ? flags.head : null;
	// --model /models/a.glb,/models/b.zip: real models (app/public/models, git-ignored) instead of the corpus;
	// --camera picks each one's camera (default 1, its first authored one), --env its sky.
	const models = flags.model ? String( flags.model ).split( ',' ).map( ( url ) => {

		if ( ! /\.(glb|gltf)$/i.test( url ) ) throw new Error( `bench:ab --model takes glTF models by URL (/models/name.glb), not ${url}` );
		return url;

	} ).map( ( url ) => ( {
		url, camera: flags.camera !== undefined ? Number( flags.camera ) : 1, env: flags.env ? String( flags.env ) : 'procedural',
	} ) ) : null;

	const worktrees = [];
	const servers = [];
	let browser;
	let baseHarness;
	let headHarness;

	try {

		// A worktree gives a ref its own checkout, so both sides can be measured without
		// stashing the working tree.
		//
		// realpath is load-bearing on macOS: os.tmpdir() is /var/folders/… , a symlink to
		// /private/var/folders/… . Vite builds `server.fs.allow` from process.cwd(), which Node
		// reports resolved, so a /@fs URL carrying the symlinked path lands outside the allow
		// list and returns 403 — the harness module then never executes, so it sets neither
		// __bench nor __benchBootError and the runner just times out after 180 s.
		const checkout = async ( ref ) => {

			const worktree = await fs.realpath( await fs.mkdtemp( path.join( os.tmpdir(), 'rayzee-bench-ab-' ) ) );
			log( `${DIM}creating worktree for ${ref} at ${worktree}${RESET}` );
			await exec( 'git', [ 'worktree', 'add', '--detach', worktree, ref ], { cwd: PATHS.repoRoot } );
			worktrees.push( worktree );
			await installPackages( worktree );
			if ( models ) await fs.symlink( path.join( PATHS.repoRoot, 'app', 'public', 'models' ), path.join( worktree, 'app', 'public', 'models' ), 'dir' );
			return worktree;

		};

		const baseTree = await checkout( baseRef );
		const headTree = headRef ? await checkout( headRef ) : PATHS.repoRoot;

		log( `${DIM}starting a dev server for each tree…${RESET}` );

		// Each tree serves its own harness: Vite's `server.fs.allow` resolves to the tree the
		// server runs in, so serving one tree's harness from the other's server returns 403.
		const baseServer = await startDevServer( { cwd: baseTree, verbose } );
		servers.push( baseServer );
		const headServer = await startDevServer( { cwd: headTree, verbose } );
		servers.push( headServer );
		log( `${DIM}base ${baseServer.url} · head ${headServer.url}${RESET}` );

		// ONE browser for both harnesses — see runPerfInterleaved for why this is not
		// incidental. Two browsers means two GPU sessions, and the between-session offset is
		// larger than the regressions this gate exists to find.
		browser = await launchBrowser();

		log( `${DIM}booting both harnesses…${RESET}` );
		baseHarness = await openHarness( baseServer.url, {
			verbose, browser, harnessPath: path.join( baseTree, 'bench', 'harness', 'index.html' ),
		} );
		headHarness = await openHarness( headServer.url, {
			verbose, browser, harnessPath: path.join( headTree, 'bench', 'harness', 'index.html' ),
		} );

		// Same GPU by construction, so a mismatch means the two refs disagree about something
		// that changes what a "sample" costs — render size is in the fingerprint, and
		// comparing ms/sample across resolutions is meaningless.
		const baseFingerprint = await baseHarness.bench.fingerprint();
		const headFingerprint = await headHarness.bench.fingerprint();
		const differing = Object.keys( headFingerprint )
			.filter( ( key ) => baseFingerprint[ key ] !== headFingerprint[ key ] );

		if ( differing.length ) {

			throw new Error(
				`A/B fingerprints differ between ${baseRef} and ${headRef ?? 'the working tree'}, so ms/sample ` +
				'is not comparable:\n  ' +
				differing.map( ( k ) => `${k}: ${baseFingerprint[ k ]} vs ${headFingerprint[ k ]}` ).join( '\n  ' )
			);

		}

		// The same line every other command prints. A/B compares GPU time, which the harness does
		// measure honestly — but this is the command whose output reads most like a verdict, so the
		// scope of that verdict should be on screen with it.
		{

			const stored = await readCalibration();
			const fresh = stored && ! calibrationStale( stored, headFingerprint, stored.model );
			log( `${formatBanner( fresh ? stored : null, { DIM, GREEN, YELLOW, RESET } )}\n` );

		}

		const { measurements, absentFromBase } = await runPerfInterleaved(
			baseHarness.bench, headHarness.bench, { only, models, log }
		);

		const comparison = comparePerf( measurements );

		log( '\nA/B result' );
		for ( const entry of comparison.comparisons ) {

			const colour = entry.verdict === 'slower'
				? RED
				: entry.verdict === 'faster' ? GREEN : DIM;
			log(
				`  ${colour}${entry.verdict.padEnd( 12 )}${RESET} ${entry.scene.padEnd( 26 )} ` +
				`${entry.baseMedian.toFixed( 2 )} → ${entry.headMedian.toFixed( 2 )} ms ` +
				`(${entry.deltaPct >= 0 ? '+' : ''}${entry.deltaPct.toFixed( 1 )} %)`
			);
			// The floor is what makes a verdict readable: "+3 %, floor 7 %" is a clean pass,
			// "+3 %, floor 1 %" is a real finding, and the number alone cannot tell them apart.
			// Absolute spread is shown separately because a wide spread with a stable ratio is
			// machine drift the paired comparison already cancelled, not a bad measurement.
			log(
				`${DIM}               floor ±${entry.noiseFloorPct.toFixed( 1 )} %, ` +
				`per-round delta ${entry.roundDeltasPct.map( ( d ) => `${d >= 0 ? '+' : ''}${d.toFixed( 1 )}` ).join( ' / ' )} %, ` +
				`absolute spread base ${entry.baseSpreadPct.toFixed( 1 )} % / head ${entry.headSpreadPct.toFixed( 1 )} %${RESET}`
			);

		}

		// Printed unconditionally, including on an otherwise-clean pass: a run that compared
		// 4 of 9 scenes and said nothing about the other 5 reads as full coverage.
		if ( absentFromBase.length ) {

			log( `  ${YELLOW}not compared${RESET} (absent from ${baseRef}): ${absentFromBase.join( ', ' )}` );

		}

		if ( ! comparison.measured ) {

			log( `  ${YELLOW}no verdict: ${comparison.reason}${RESET}` );

		}

		// Both sides, because a compile failure on one side only is exactly what fakes a win.
		const shaderErrors = await reportShaderErrors( baseHarness.bench, baseRef )
			+ await reportShaderErrors( headHarness.bench, headRef ?? 'HEAD' );

		// Only a comparison of two commits is history: uncommitted code is an experiment.
		const base = { ref: baseRef, commit: await commitOf( baseRef ) };
		const head = headRef ? { ref: headRef, commit: await commitOf( headRef ), dirty: false } : await gitRevision();
		if ( shaderErrors === 0 && head && ! head.dirty && head.commit !== base.commit ) {

			await appendTrend( {
				at: new Date().toISOString(),
				base,
				head: { ref: headRef, commit: head.commit },
				fingerprint: headFingerprint,
				measure: 'compute',
				...( only && { only } ),
				scenes: comparison.comparisons.map( ( c ) => ( {
					scene: c.scene,
					baseMs: c.baseMedian,
					headMs: c.headMedian,
					deltaPct: c.deltaPct,
					floorPct: c.noiseFloorPct,
					roundsPct: c.roundDeltasPct,
					verdict: c.verdict,
					workloadChanges: c.workloadChanges,
				} ) ),
				notCompared: absentFromBase,
			}, PATHS.abLog );
			log( `${DIM}  appended to ${path.relative( PATHS.repoRoot, PATHS.abLog )}${RESET}` );

		} else if ( head?.dirty ) {

			log( `${DIM}  not logged: the working tree has uncommitted changes${RESET}` );

		}

		return comparison.passed && shaderErrors === 0 ? 0 : 1;

	} finally {

		// Each teardown is independently guarded: a throwing page close must not strand a
		// dev server on its port or leave the worktree registered in git.
		for ( const harness of [ baseHarness, headHarness ] ) {

			try {

				await harness?.close();

			} catch ( error ) {

				log( `${YELLOW}harness close failed: ${error.message}${RESET}` );

			}

		}

		try {

			await browser?.close();

		} catch ( error ) {

			log( `${YELLOW}browser close failed: ${error.message}${RESET}` );

		}

		for ( const server of servers ) await server.stop();

		for ( const worktree of worktrees ) {

			await exec( 'git', [ 'worktree', 'remove', '--force', worktree ], { cwd: PATHS.repoRoot } )
				.catch( ( error ) => log( `${YELLOW}worktree cleanup failed: ${error.message}${RESET}` ) );

		}

	}

}

/**
 * Confirms the dev server actually serves a model at `url`. Vite answers an unknown path with
 * index.html rather than a 404, so the content type matters as much as the status.
 */
async function assertModelServed( serverURL, url ) {

	const full = new URL( url, serverURL ).href;
	let response;

	try {

		response = await fetch( full, { method: 'HEAD' } );

	} catch ( error ) {

		throw new Error( `cannot reach the dev server at ${full}: ${error.message}` );

	}

	const type = response.headers.get( 'content-type' ) ?? '';
	if ( response.ok && ! type.includes( 'text/html' ) ) return;

	throw new Error(
		`no model served at ${url} (HTTP ${response.status}${type ? `, ${type}` : ''}).\n` +
		'  Calibration needs a real model with many meshes — corpus scenes have too few tasks to\n' +
		'  show per-task overhead. Models are gitignored, so put one under app/public/models/ and\n' +
		'  pass it explicitly:  npm run bench:calibrate -- --model /models/your-model.glb'
	);

}

const COMMANDS = [ 'run', 'quality', 'denoise', 'upscale', 'freeze', 'lockstep', 'memory', 'perf', 'exposure', 'kernels', 'bless', 'ab', 'list', 'calibrate', 'storage', 'load', 'examples', 'trend' ];

/** Parses `--cycles`; a bare flag or a bad value must fail rather than quietly run once. */
function positiveIntFlag( value, name ) {

	if ( value === undefined ) return undefined;

	// A bare `--cycles` parses as boolean true, and Number( true ) === 1 — which would
	// quietly collapse the leak loop to a single cycle that can never detect growth.
	const parsed = typeof value === 'string' ? Number( value ) : NaN;

	if ( ! Number.isInteger( parsed ) || parsed < 1 ) {

		throw new Error( `--${name} needs a positive integer, got "${value}"` );

	}

	return parsed;

}

async function main() {

	const { command, flags, positional } = parseArgs( process.argv.slice( 2 ) );
	const only = flags.only ? String( flags.only ).split( ',' ) : undefined;
	const verbose = !! flags.verbose;

	// Silently doing nothing and exiting 0 would read as "all checks passed" in CI.
	if ( ! COMMANDS.includes( command ) ) {

		process.stderr.write( `unknown command "${command}". Expected one of: ${COMMANDS.join( ', ' )}\n` );
		return 2;

	}

	// Validated before booting anything — a typo should not cost a harness start.
	const cycles = positiveIntFlag( flags.cycles, 'cycles' );

	if ( command === 'list' ) {

		return withHarness( { verbose }, async ( { bench } ) => {

			for ( const scene of await bench.scenes() ) {

				log( `  ${scene.id.padEnd( 26 )} ${DIM}${scene.covers}${RESET}` );

			}

			return 0;

		} );

	}

	// Before/after for a CPU change, both arms captured in the app. No browser needed: the "before"
	// is the app half already stored by a previous calibration.
	if ( command === 'calibrate' && flags.compare ) {

		const stored = await readCalibration();
		if ( ! stored?.app ) throw new Error( 'no stored app reference to compare against — run `npm run bench:calibrate` first' );

		const after = JSON.parse( await fs.readFile( String( flags.compare ), 'utf8' ) );
		log( `app before/after on ${stored.model}` );
		log( formatComparison( stored.app, after, { DIM, GREEN, YELLOW, RESET } ) );
		return 0;

	}

	// Printing the snippet needs no browser, and a stored-but-unverified reference otherwise hides
	// the instructions for replacing it.
	if ( command === 'calibrate' && flags.snippet ) {

		log( appSnippet( flags.model ? String( flags.model ) : CALIBRATION.defaultModel ) );
		return 0;

	}

	if ( command === 'storage' && flags.engine ) {

		const server = await startDevServer( { verbose } );
		try {

			const harness = await openHarness( server.url, { verbose, harnessPath: path.join( PATHS.benchRoot, 'harness', 'storage', 'engine.html' ) } );
			try {

				if ( flags.tar || flags.gz ) {

					const scenarios = [];
					if ( flags.tar ) scenarios.push( { label: '.tar', file: path.resolve( String( flags.tar ) ) } );
					if ( flags.gz ) {

						const gz = path.resolve( String( flags.gz ) );
						scenarios.push(
							{ label: '.tar.gz, first load (unpacks to storage)', file: gz },
							{ label: '.tar.gz, second load', file: gz },
							{ label: '.tar.gz, storage off (in memory, as before)', file: gz, storage: 'off' },
						);

					}

					await runArchiveScenarios( harness, scenarios, { log } );
					return 0;

				}

				const result = await harness.page.evaluate( ( opts ) => globalThis.__bench.storage.selfTest( opts ), { sizeMiB: positiveIntFlag( flags.size, 'size' ) ?? 512 } );
				log( JSON.stringify( result, null, 2 ) );
				return result.roundtrip && result.streamSizeOK ? 0 : 1;

			} finally {

				await harness.close();

			}

		} finally {

			await server.stop();

		}

	}

	if ( command === 'storage' ) {

		const sizeMiB = positiveIntFlag( flags.size, 'size' ) ?? 2048;
		const fixture = flags.gz ? path.resolve( String( flags.gz ) ) : null;
		log( `storage (OPFS throughput, ${sizeMiB} MiB${fixture ? `, gunzip ${path.basename( fixture )}` : ''})` );
		log( formatStorage( await runStorage( { sizeMiB, fixture, firefox: !! flags.firefox, log } ) ) );
		return 0;

	}

	// Node only: no dev server or browser.
	if ( command === 'load' ) return commandLoad( flags, { log, positiveInt: positiveIntFlag } );

	// Each browser example runs on a dev server of its own, not the harness's.
	if ( command === 'examples' ) return runExamples( { only, verbose, log } );

	if ( command === 'ab' && flags.release ) {

		const [ baseRef, headRef ] = await releasePair();
		log( `release A/B: ${baseRef} → ${headRef}` );
		return commandAB( baseRef, { ...flags, head: headRef } );

	}

	if ( command === 'ab' ) {

		const baseRef = positional[ 0 ];
		if ( ! baseRef ) throw new Error( 'ab requires a base ref, e.g. `bench ab main`' );
		return commandAB( baseRef, flags );

	}

	if ( command === 'trend' ) {

		const file = await writeTrendReport();
		log( `trend report: ${path.relative( PATHS.repoRoot, file )}` );
		return 0;

	}

	return withHarness( { verbose }, async ( { bench, serverURL } ) => {

		let exitCode = 0;
		let reportPath = null;

		if ( command === 'calibrate' ) {

			const model = flags.model ? String( flags.model ) : CALIBRATION.defaultModel;

			// Models are gitignored, so the default is only present on the machine that put it
			// there. Without this the failure surfaces from inside GLTFLoader, on Vite's HTML
			// fallback, as a parse error that says nothing about the real problem.
			await assertModelServed( serverURL, model );
			const stored = await readCalibration();
			const app = flags.app
				? JSON.parse( await fs.readFile( String( flags.app ), 'utf8' ) )
				: ( stored?.model === model ? stored.app : null );

			log( `calibrating CPU timing against the app, on ${model}` );
			const harness = await measureHarness( bench, { model, log } );

			const record = {
				model,
				recordedAt: new Date().toISOString(),
				fingerprint: await bench.fingerprint(),
				counts: harness.counts,
				harness: { totalMs: harness.totalMs, phases: harness.phases, workersBusy: harness.workersBusy },
				app: app ?? null,
			};
			await writeCalibration( record );

			log( `\n${formatReport( record, { DIM, GREEN, YELLOW, RESET } )}` );
			if ( ! app ) log( `\n${DIM}No app reference yet — the harness half is stored. To finish:${RESET}\n${appSnippet( model )}` );
			return 0;

		}

		// Printed before any suite: a reader should never have to wonder whether this browser's
		// CPU numbers are comparable to the app's. See docs/design/BENCH.md.
		if ( command !== 'bless' ) {

			const stored = await readCalibration();
			const fresh = stored && ! calibrationStale( stored, await bench.fingerprint(), stored.model );
			log( `${formatBanner( fresh ? stored : null, { DIM, GREEN, YELLOW, RESET } )}\n` );

		}

		if ( command === 'bless' ) {

			log( 'blessing baselines' );
			const report = await runQuality( bench, {
				bless: true, truth: !! flags.truth, only, log,
			} );
			reportQuality( report );

			const moved = report.results.filter( ( entry ) => entry.moved ).map( ( entry ) => entry.scene );
			if ( moved.length ) {

				log( `\n${YELLOW}${moved.length} golden(s) moved on this GPU: ${moved.join( ', ' )}.${RESET}` );
				log( `${YELLOW}The default render changed — say how renders change in the commit body (see CLAUDE.md).${RESET}` );

			}

			// After quality, so the ground truth it depends on is guaranteed to exist on a
			// first bless of a fresh machine.
			log( '\nfreeze (Tier-2 per-pixel freeze — the path deterministic mode hides)' );
			reportFreeze( await runFreeze( bench, { bless: true, only, log } ) );

			log( '\ndenoise' );
			const refused = reportDenoise( await runDenoise( bench, { bless: true, only, log } ) );

			log( `\n${GREEN}baselines written${RESET} to ${path.relative( PATHS.repoRoot, PATHS.baselines )}` );
			return refused > 0 ? 1 : 0;

		}

		if ( command === 'run' || command === 'quality' ) {

			log( 'quality' );
			const report = await runQuality( bench, { truth: !! flags.truth, only, log } );
			if ( reportQuality( report ) > 0 ) exitCode = 1;
			// A page that fails to write must not fail the gates it only illustrates.
			reportPath = await writeQualityReport( report, { scenes: await bench.scenes(), revision: await gitRevision() } )
				.catch( ( error ) => log( `${YELLOW}quality report not written: ${error.message}${RESET}` ) );

		}

		if ( command === 'run' || command === 'freeze' ) {

			// As with denoise: `bench freeze --bless` records this ratchet alone, so a change to
			// the freeze path does not force a re-bless of the path tracer's goldens.
			const blessFreeze = command === 'freeze' && !! flags.bless;

			log( `\nfreeze (Tier-2 per-pixel freeze — RMSE vs truth, frozen ÷ unfrozen)${blessFreeze ? ' — blessing' : ''}` );
			const report = await runFreeze( bench, { bless: blessFreeze, only, log } );
			if ( reportFreeze( report ) > 0 && ! blessFreeze ) exitCode = 1;
			if ( blessFreeze ) {

				log( `${GREEN}freeze ratchet written${RESET} to ${path.relative( PATHS.repoRoot, PATHS.freeze )}` );

			}

		}

		if ( command === 'run' || command === 'lockstep' ) {

			log( '\nlockstep (production path, adaptive sampling on — identical under every pacing)' );
			if ( reportLockstep( await runLockstep( bench, { only, log } ) ) > 0 ) exitCode = 1;

		}

		if ( command === 'run' || command === 'denoise' ) {

			// `bench denoise --bless` records the ratchet without touching the quality goldens,
			// so a denoiser change does not force a re-bless of the path tracer's baselines.
			const blessDenoise = command === 'denoise' && !! flags.bless;

			log( `\ndenoise (RMSE vs ground truth, denoised ÷ raw — below 1.0 is a win)${blessDenoise ? ' — blessing' : ''}` );
			const report = await runDenoise( bench, { bless: blessDenoise, only, log } );
			if ( reportDenoise( report ) > 0 ) exitCode = 1;
			if ( blessDenoise ) {

				log( `${GREEN}denoise ratchet written${RESET} to ${path.relative( PATHS.repoRoot, PATHS.denoise )}` );

			}

		}

		// Opt-in only — never part of `run`, because it fetches the model over the network.
		if ( command === 'upscale' ) {

			const blessUpscale = !! flags.bless;
			log( `\nupscale (neural super resolution vs native full-size render)${blessUpscale ? ' — blessing' : ''}` );
			const report = await runUpscale( bench, { bless: blessUpscale, only, log } );
			if ( reportUpscale( report ) > 0 && ! blessUpscale ) exitCode = 1;
			if ( blessUpscale ) {

				log( `${GREEN}upscale baseline written${RESET} to ${path.relative( PATHS.repoRoot, PATHS.upscale )}` );

			}

		}

		if ( command === 'run' || command === 'memory' ) {

			log( '\nmemory' );
			const report = await runMemory( bench, {
				sceneId: typeof flags.scene === 'string' ? flags.scene : undefined,
				cycles,
				log,
			} );

			for ( const failure of report.failures ) log( `  ${RED}${failure}${RESET}` );
			if ( ! report.passed ) exitCode = 1;
			else log( `  ${GREEN}no leak detected${RESET}` );

		}

		if ( command === 'run' || command === 'perf' ) {

			log( '\nperf (absolute — trend only, not a gate)' );
			const report = await runPerf( bench, { only, log } );
			await appendTrend( {
				at: new Date().toISOString(),
				revision: await gitRevision(),
				fingerprint: await bench.fingerprint(),
				measure: 'compute',
				...( only && { only } ),
				scenes: report.results.map( ( r ) => ( {
					scene: r.scene,
					...( r.measure && { measure: r.measure } ),
					computeMs: r.computeMsPerSample.median,
					computeP95Ms: r.computeMsPerSample.p95,
					cv: r.computeMsPerSample.cv,
					loadMs: r.loadMs,
					workload: r.workload,
				} ) ),
			} );
			log( `${DIM}  appended to ${path.relative( PATHS.repoRoot, PATHS.perfLog )}${RESET}` );
			log( `${DIM}  gate on regressions with: npm run bench:ab -- main${RESET}` );

		}

		if ( command === 'exposure' ) {

			const [ width, height ] = flags.size ? String( flags.size ).split( 'x' ).map( Number ) : [];
			const size = width > 0 && height > 0 ? { width, height } : null;
			log( `\nexposure — auto exposure, then auto + local exposure, against neither (interleaved, one session${size ? `, ${width}×${height}` : ''})` );
			const reports = await runExposurePerf( bench, { only, size, log } );
			for ( const [ mode, report ] of Object.entries( reports ) ) {

				log( `\n  ${mode}` );
				for ( const c of report.comparisons ) {

					const delta = `${c.deltaPct >= 0 ? '+' : ''}${c.deltaPct.toFixed( 1 )} %`;
					log( `    ${c.scene.padEnd( 26 )} ${c.baseMedian.toFixed( 3 )} → ${c.headMedian.toFixed( 3 )} ms/sample  ${delta.padStart( 8 )}  noise ±${c.noiseFloorPct.toFixed( 1 )} %  ${c.verdict}` );

				}

			}

		}

		if ( command === 'kernels' ) {

			// Deliberately NOT part of `run`: setRenderSize overrides the corpus render size, which
			// probes()/capturePNG() still assume, so this must not share a harness with the image suites.
			log( `\nper-kernel GPU profile (measurement, not a gate)` );
			await bench.setPerfMode( true );

			try {

				const report = await runKernelProfile( bench, { only, log, shipping: !! flags.shipping, model: flags.model ? String( flags.model ) : undefined, env: flags.env ? String( flags.env ) : undefined } );
				for ( const result of report.results ) log( formatProfile( result ) );
				log( `${DIM}  a change smaller than a kernel's between-round spread is not observable here${RESET}` );
				log( `${DIM}  gate regressions with: npm run bench:ab -- main${RESET}` );

			} finally {

				await bench.setPerfMode( false );

			}

		}

		// Only meaningful once stages have actually rendered, so it runs after every suite.
		if ( await reportBindingAudit( bench ) > 0 ) exitCode = 1;
		if ( await reportShaderErrors( bench ) > 0 ) exitCode = 1;

		const errors = bench.consoleErrors().filter( ( e ) => ! e.includes( 'favicon' ) );
		if ( errors.length ) {

			log( `\n${YELLOW}page console errors:${RESET}` );
			for ( const error of errors.slice( 0, 10 ) ) log( `  ${error}` );

		}

		if ( reportPath ) log( `\nreport ${pathToFileURL( reportPath ).href}` );

		return exitCode;

	} );

}

main()
	.then( ( code ) => process.exit( code ?? 0 ) )
	.catch( ( error ) => {

		process.stderr.write( `${RED}bench failed:${RESET} ${error.stack || error}\n` );
		process.exit( 1 );

	} );
