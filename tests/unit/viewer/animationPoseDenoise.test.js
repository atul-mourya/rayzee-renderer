/**
 * What an animation pose tells the denoisers: moved placements are noted for a video export's frame window even with
 * the live history off, and a moved light cuts the window. Called off the prototype, as sceneBudgets does.
 */
import { describe, expect, it, vi } from 'vitest';
import { PathTracerApp } from '@/core/viewer/PathTracerApp.js';

const proto = PathTracerApp.prototype;

function app( dm ) {

	const table = {
		placementRunOf: () => ( { start: 0, count: 2 } ),
		tlasLeafIndex: [ 5, 6 ],
		matrixWorldOf: ( p ) => new Float32Array( 16 ).fill( p ),
	};
	return {
		denoisingManager: dm,
		_sdf: { instanceTable: table, updateMeshTransforms: vi.fn(), takeMoveRanges: () => [], movesEmitters: () => false },
		stages: { pathTracer: { updateBufferRanges: vi.fn() } },
		animationManager: { isPlaying: true },
		lightManager: { followSources: () => true },
		reset: vi.fn(),
		_notePlacementsMoving: proto._notePlacementsMoving,
		_followAnimatedCamera: () => false,
	};

}

const pose = ( over ) => ( { meshIndices: [], visibilityChanged: false, cameras: [], lights: [], ...over } );

describe( 'PathTracerApp — animation poses and the denoisers', () => {

	it( 'notes moved placements for an export\'s frame window, the live history off', () => {

		const dm = { historyActive: false, frameWindowActive: true, notePlacementMoving: vi.fn(), noteLightingChanged: vi.fn() };
		const a = app( dm );
		proto._applyAnimationPose.call( a, pose( { meshIndices: [ 0 ] } ) );

		expect( dm.notePlacementMoving.mock.calls.map( ( c ) => c[ 0 ] ) ).toEqual( [ 5, 6 ] );
		expect( dm.notePlacementMoving.mock.calls[ 1 ][ 1 ]()[ 0 ] ).toBe( 1 );
		expect( dm.noteLightingChanged ).not.toHaveBeenCalled();
		expect( a.reset ).toHaveBeenCalledWith( false, { motion: true } );

		dm.frameWindowActive = false;
		proto._applyAnimationPose.call( a, pose( { meshIndices: [ 0 ] } ) );
		expect( dm.notePlacementMoving ).toHaveBeenCalledTimes( 2 );

	} );

	it( 'cuts the frame window and restarts in full when a light moves', () => {

		const dm = { historyActive: true, frameWindowActive: true, notePlacementMoving: vi.fn(), noteLightingChanged: vi.fn() };
		const a = app( dm );
		proto._applyAnimationPose.call( a, pose( { lights: [ {} ] } ) );

		expect( dm.noteLightingChanged ).toHaveBeenCalledTimes( 1 );
		expect( a.reset ).toHaveBeenCalledWith();

	} );

} );
