/**
 * Structured record of what the engine degraded rather than failed on. Lenient hosts read
 * `app.issues`; strict hosts throw at the point of degradation.
 *
 * Codes are API surface — add, never rename or repurpose.
 */
export const ISSUE_CODES = Object.freeze( {
	ADAPTER_SOFTWARE: 'adapter.software',
	ADAPTER_UNAVAILABLE: 'adapter.unavailable',
	DEVICE_UNAVAILABLE: 'device.unavailable',
	WEBGPU_UNAVAILABLE: 'webgpu.unavailable',
	ASSET_UNREACHABLE: 'asset.unreachable',
	ASSET_AMBIGUOUS_ENTRY: 'asset.ambiguous_entry',
	ASSET_ARCHIVE_TOO_LARGE: 'asset.archive_too_large',
	ASSET_ENTRY_TOO_LARGE: 'asset.entry_too_large',
	ASSET_PARAMETERS_IGNORED: 'asset.parameters_ignored',
	TEXTURE_BUILD_FAILED: 'texture.build_failed',
	TEXTURE_PROCESSING_FALLBACK: 'texture.processing_fallback',
	TEXTURE_LIMIT_EXCEEDED: 'texture.limit_exceeded',
	ENVIRONMENT_LOAD_FAILED: 'environment.load_failed',
	SETTING_UNKNOWN_KEY: 'setting.unknown_key',
	RENDER_SIZE_DECLINED: 'render.size_declined',
	STAGE_RENDER_FAILED: 'stage.render_failed',
	RENDER_RESERVE_CAPPED: 'render.reserve_capped',
	SCENE_MEMORY_BUDGET: 'scene.memory_budget',
	EMISSIVE_INSTANCES_COLLAPSED: 'emissive.instances_collapsed',
	REFIT_SHARED_GEOMETRY: 'refit.shared_geometry',
	VIEW_TRANSFORM_DISPLAY_MISMATCH: 'viewTransform.display_mismatch',
	VIEW_TRANSFORM_BAKE_FAILED: 'viewTransform.bake_failed',
	COLOR_CONFIG_LOAD_FAILED: 'color.config_load_failed',
	STORAGE_UNAVAILABLE: 'storage.unavailable',
	STORAGE_QUOTA_EXCEEDED: 'storage.quota_exceeded',
	STORAGE_WRITE_FAILED: 'storage.write_failed',
	STORAGE_READ_FAILED: 'storage.read_failed',
	STORAGE_ENTRY_CORRUPT: 'storage.entry_corrupt',
	STORAGE_CACHE_MISMATCH: 'storage.cache_mismatch',
	DENOISER_UNAVAILABLE: 'denoiser.unavailable',
	DENOISER_NON_FINITE_INPUT: 'denoiser.non_finite_input',
	OUTPUT_SOURCE_FALLBACK: 'output.source_fallback',
	OUTPUT_TONEMAP_FALLBACK: 'output.tonemap_fallback',
	OUTPUT_PASS_UNAVAILABLE: 'output.pass_unavailable',
	LIGHT_PLACEHOLDER_SKIPPED: 'light.placeholder_skipped',
	LIGHT_AREA_SKIPPED: 'light.area_skipped',
	CAPABILITY_MISSING: 'capability.missing',
	SETTING_IGNORED: 'setting.ignored',
	RENDER_NON_FINITE_SAMPLES: 'render.non_finite_samples',
	VOLUME_DOWNSAMPLED: 'volume.downsampled',
	VERTEX_COLORS_DROPPED: 'geometry.vertex_colors_dropped',
	SEARCH_DISAGREES: 'search.disagrees', // no longer recorded since 12.12.1
} );

/** Strict throws on ERROR only. */
export const ISSUE_SEVERITY = Object.freeze( { ERROR: 'error', WARNING: 'warning' } );

export class EngineIssueError extends Error {

	constructor( issue, options ) {

		super( `[${issue.code}] ${issue.message}`, options );
		this.name = 'EngineIssueError';
		this.code = issue.code;
		this.detail = issue.detail;

	}

}

export class IssueLog {

	/** @param {{strict?: boolean, onIssue?: function(Object): void}} [options] */
	constructor( { strict = false, onIssue = null } = {} ) {

		this.strict = strict === true;
		this._onIssue = onIssue;
		this._entries = [];

	}

	/** @throws {EngineIssueError} when strict and severity is 'error' */
	record( code, message, detail = {}, severity = ISSUE_SEVERITY.ERROR ) {

		const issue = this._add( code, message, detail, severity );
		if ( this.strict && severity === ISSUE_SEVERITY.ERROR ) throw new EngineIssueError( issue );
		return issue;

	}

	/** For what nothing can continue past: records an error and throws it, strict or not. */
	fail( code, message, detail = {}, cause ) {

		throw new EngineIssueError( this._add( code, message, detail, ISSUE_SEVERITY.ERROR ), cause === undefined ? undefined : { cause } );

	}

	_add( code, message, detail, severity ) {

		const issue = Object.freeze( { code, message, detail, severity, at: Date.now() } );
		this._entries.push( issue );
		this._onIssue?.( issue );
		return issue;

	}

	warn( code, message, detail ) {

		return this.record( code, message, detail, ISSUE_SEVERITY.WARNING );

	}

	/** @returns {Object[]} a copy */
	get list() {

		return this._entries.slice();

	}

	get errors() {

		return this._entries.filter( ( issue ) => issue.severity === ISSUE_SEVERITY.ERROR );

	}

	clear() {

		this._entries.length = 0;

	}

	/** Call from dispose(): onIssue captures the app, and this log outlives it via injectees. */
	detach() {

		this._onIssue = null;
		this.strict = false;

	}

}
