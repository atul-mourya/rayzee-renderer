import { describe, it, expect } from 'vitest';
import { OIDNDenoiser } from '@/core/viewer/denoise/OIDNDenoiser.js';
import { OIDNTemporalHistory } from '@/core/viewer/denoise/OIDNTemporalHistory.js';

describe( 'denoiser GPU memory', () => {

	it( 'counts OIDN\'s input buffers and its half-float output', () => {

		const pass = Object.assign( Object.create( OIDNDenoiser.prototype ), {
			_gpuInputBuffers: { color: { size: 1000 }, albedo: { size: 1000 }, normal: { size: 1000 } },
			_outGPUTexture: {},
			_outTexSize: { width: 10, height: 5 },
		} );

		expect( pass.gpuBytes() ).toBe( 3000 + 10 * 5 * 8 );

	} );

	it( 'counts the other frame size\'s picture while it is kept', () => {

		const pass = Object.assign( Object.create( OIDNDenoiser.prototype ), {
			_gpuInputBuffers: { color: null, albedo: null, normal: null },
			_outGPUTexture: {},
			_outTexSize: { width: 10, height: 5 },
			_retiredOut: { size: { width: 4, height: 2 } },
		} );

		expect( pass.gpuBytes() ).toBe( 10 * 5 * 8 + 4 * 2 * 8 );

	} );

	it( 'counts nothing before a denoise has allocated', () => {

		const pass = Object.assign( Object.create( OIDNDenoiser.prototype ), {
			_gpuInputBuffers: { color: null, albedo: null, normal: null },
			_outGPUTexture: null,
			_outTexSize: { width: 0, height: 0 },
		} );

		expect( pass.gpuBytes() ).toBe( 0 );

	} );

	it( 'counts both history sets, their geometry and the pick buffers', () => {

		// Allocated for the render; a moving camera's smaller frame uses a corner of it.
		const history = Object.assign( Object.create( OIDNTemporalHistory.prototype ), {
			_sets: [ {}, {} ], width: 2, height: 1, _capacity: { width: 4, height: 2 }, _picked: { size: 32 }, _copies: { size: 32 }, _motion: { size: 32 },
		} );

		expect( history.gpuBytes() ).toBe( 2 * ( 3 * 16 + 8 ) * 4 * 2 + 96 );
		expect( Object.assign( Object.create( OIDNTemporalHistory.prototype ), { _sets: null } ).gpuBytes() ).toBe( 0 );

	} );

} );
