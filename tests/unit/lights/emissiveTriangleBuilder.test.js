import { describe, it, expect, vi, beforeEach } from 'vitest';

// Mock Three.js's DataTexture, which EmissiveTriangleBuilder makes
vi.mock( 'three', async ( importOriginal ) => ( {
	...( await importOriginal() ),
	DataTexture: class {

		constructor( data, w, h ) {

			this.image = { data, width: w, height: h };

		}

	},
} ) );

// Mock LightBVHBuilder to avoid its dependencies — minimal functional stand-in:
// single leaf node, identity permutation, zeroed bit-trails.
vi.mock( '@/core/lights/LightBVHBuilder.js', () => ( {
	LightBVHBuilder: class {

		build( tris ) {

			const n = tris.length;
			return {
				nodeData: new Float32Array( 16 ),
				nodeCount: 1,
				sortedPerm: Int32Array.from( { length: n }, ( _, i ) => i ),
				bitTrails: new Float32Array( n ),
			};

		}

	}
} ) );

import { EmissiveTriangleBuilder, emissionMapPyramid, emissionMapMean } from '@/core/lights/EmissiveTriangleBuilder.js';
import { TRI_EMIT_SIDE_SHIFT } from '@/core/scene/BufferLayout.js';
import { Texture, SRGBColorSpace, NoColorSpace, RepeatWrapping, MirroredRepeatWrapping, ClampToEdgeWrapping } from 'three';
import { straightBitmap } from '@/core/materials/UnpremultipliedPixels.js';

// TRIANGLE_DATA_LAYOUT: 20 uint lanes per tri; material flags at 18, meshIndex at 19
const FLOATS_PER_TRI = 20;
const MAT_FLAGS_OFFSET = 18;
const MESH_INDEX_OFFSET = 19;

function makeTriangleData( triangles ) {

	const data = new Uint32Array( triangles.length * FLOATS_PER_TRI );
	const f = new Float32Array( data.buffer );
	for ( let i = 0; i < triangles.length; i ++ ) {

		const t = triangles[ i ];
		const base = i * FLOATS_PER_TRI;
		f[ base + 0 ] = t.posA[ 0 ]; f[ base + 1 ] = t.posA[ 1 ]; f[ base + 2 ] = t.posA[ 2 ];
		f[ base + 4 ] = t.posB[ 0 ]; f[ base + 5 ] = t.posB[ 1 ]; f[ base + 6 ] = t.posB[ 2 ];
		f[ base + 8 ] = t.posC[ 0 ]; f[ base + 9 ] = t.posC[ 1 ]; f[ base + 10 ] = t.posC[ 2 ];
		data[ base + MAT_FLAGS_OFFSET ] = t.materialIndex;
		data[ base + MESH_INDEX_OFFSET ] = t.meshIndex ?? 0;

	}

	return data;

}

// Unit triangle in XY plane: A=(0,0,0), B=(1,0,0), C=(0,1,0) → area = 0.5
const UNIT_TRI = { posA: [ 0, 0, 0 ], posB: [ 1, 0, 0 ], posC: [ 0, 1, 0 ] };
const UNIT_TRI_CY = 1 / 3; // centroid y of UNIT_TRI

const IDENT = [ 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1 ];

/** The columns extractEmissiveTriangles reads off an InstanceTable. */
/**
 * Stands in for InstanceTable. Rows are placements; `template` says which mesh each one
 * belongs to, and defaults to one placement per mesh in order. Anything instanced pushes
 * later meshes' placements past their own index, which is the point of `placementRunOf`.
 */
function makeTable( placements ) {

	const n = placements.length;
	const table = {
		count: n, isSet: new Uint8Array( n ).fill( 1 ),
		world: new Float32Array( n * 16 ), tlasLeafIndex: new Int32Array( n ),
		sourceMesh: new Int32Array( n ),
		matrixRow( p ) {

			this.rowArray = this.world;
			return p * 16;

		},
		placementRunOf( mesh ) {

			const start = this.sourceMesh.indexOf( mesh );
			if ( start < 0 ) return null;
			let count = 0;
			while ( start + count < this.count && this.sourceMesh[ start + count ] === mesh ) count ++;
			return { start, count };

		},
	};
	placements.forEach( ( p, i ) => {

		table.world.set( p.matrixWorld || IDENT, i * 16 );
		table.tlasLeafIndex[ i ] = p.tlasLeafIndex;
		table.sourceMesh[ i ] = p.template ?? i;

	} );
	return table;

}

describe( 'EmissiveTriangleBuilder', () => {

	let builder;

	beforeEach( () => {

		builder = new EmissiveTriangleBuilder();

	} );

	// ── _calculateTriangleArea ────────────────────────────────

	describe( '_calculateTriangleArea', () => {

		it( 'unit right triangle has area 0.5', () => {

			const area = builder._calculateTriangleArea( 0, 0, 0, 1, 0, 0, 0, 1, 0 );
			expect( area ).toBeCloseTo( 0.5 );

		} );

		it( 'degenerate triangle (all same point) has area 0', () => {

			const area = builder._calculateTriangleArea( 1, 1, 1, 1, 1, 1, 1, 1, 1 );
			expect( area ).toBe( 0 );

		} );

		it( 'scaled right triangle has correct area', () => {

			const area = builder._calculateTriangleArea( 0, 0, 0, 2, 0, 0, 0, 3, 0 );
			expect( area ).toBeCloseTo( 3.0 );

		} );

		it( '3D triangle in arbitrary plane', () => {

			const area = builder._calculateTriangleArea( 0, 0, 0, 2, 0, 0, 1, Math.sqrt( 3 ), 0 );
			expect( area ).toBeCloseTo( Math.sqrt( 3 ) );

		} );

		it( 'collinear points have area 0', () => {

			const area = builder._calculateTriangleArea( 0, 0, 0, 1, 1, 1, 2, 2, 2 );
			expect( area ).toBeCloseTo( 0 );

		} );

	} );

	// ── constructor ───────────────────────────────────────────

	describe( 'constructor', () => {

		it( 'initializes with empty state', () => {

			expect( builder.emissiveTriangles ).toEqual( [] );
			expect( builder.emissiveCount ).toBe( 0 );
			expect( builder.totalEmissivePower ).toBe( 0 );

		} );

	} );

	// ── extractEmissiveTriangles ──────────────────────────────

	describe( 'extractEmissiveTriangles', () => {

		it( 'finds emissive triangles', () => {

			const triangleData = makeTriangleData( [
				{ ...UNIT_TRI, materialIndex: 0 },
				{ ...UNIT_TRI, materialIndex: 1 },
			] );
			const materials = [
				{ emissive: { r: 0, g: 0, b: 0 }, emissiveIntensity: 0 },
				{ emissive: { r: 1, g: 1, b: 1 }, emissiveIntensity: 5 },
			];

			const count = builder.extractEmissiveTriangles( triangleData, materials, 2 );
			expect( count ).toBe( 1 );
			expect( builder.emissiveTriangles[ 0 ].triangleIndex ).toBe( 1 );

		} );

		it( 'returns 0 for no emissive triangles', () => {

			const triangleData = makeTriangleData( [ { ...UNIT_TRI, materialIndex: 0 } ] );
			const materials = [ { emissive: { r: 0, g: 0, b: 0 }, emissiveIntensity: 0 } ];

			expect( builder.extractEmissiveTriangles( triangleData, materials, 1 ) ).toBe( 0 );

		} );

		it( 'leaves out a coloured emission at intensity 0, and black at any intensity', () => {

			const triangleData = makeTriangleData( [ { ...UNIT_TRI, materialIndex: 0 }, { ...UNIT_TRI, materialIndex: 1 } ] );
			const materials = [ { emissive: { r: 1, g: 0.5, b: 0 }, emissiveIntensity: 0 }, { emissive: { r: 0, g: 0, b: 0 }, emissiveIntensity: 9 } ];
			expect( builder.extractEmissiveTriangles( triangleData, materials, 2 ) ).toBe( 0 );

		} );

		it( 'skips triangles with missing material', () => {

			const triangleData = makeTriangleData( [ { ...UNIT_TRI, materialIndex: 99 } ] );
			expect( builder.extractEmissiveTriangles( triangleData, [], 1 ) ).toBe( 0 );

		} );

		it( 'ignores material visible flag (per-mesh visibility handled at BLAS-pointer level)', () => {

			const triangleData = makeTriangleData( [ { ...UNIT_TRI, materialIndex: 0 } ] );
			const materials = [ { emissive: { r: 1, g: 1, b: 1 }, emissiveIntensity: 5, visible: 0 } ];

			// Material visible flag no longer affects emissive extraction
			expect( builder.extractEmissiveTriangles( triangleData, materials, 1 ) ).toBe( 1 );

		} );

		it( 'calculates power as Rec.709 luma * intensity * area', () => {

			const triangleData = makeTriangleData( [ { ...UNIT_TRI, materialIndex: 0 } ] );
			const materials = [ { emissive: { r: 3, g: 6, b: 9 }, emissiveIntensity: 2 } ];

			builder.extractEmissiveTriangles( triangleData, materials, 1 );
			// Rec.709 luma must match the shader (calculateEmissiveLightPdf) for MIS consistency
			const luma = 0.2126 * 3 + 0.7152 * 6 + 0.0722 * 9;
			const expectedPower = luma * 2 * 0.5; // luma * intensity * area
			expect( builder.emissiveTriangles[ 0 ].power ).toBeCloseTo( expectedPower );

		} );

		it( 'computes centroid and AABB', () => {

			const triangleData = makeTriangleData( [ { ...UNIT_TRI, materialIndex: 0 } ] );
			const materials = [ { emissive: { r: 1, g: 1, b: 1 }, emissiveIntensity: 1 } ];

			builder.extractEmissiveTriangles( triangleData, materials, 1 );
			const tri = builder.emissiveTriangles[ 0 ];

			// Centroid of (0,0,0),(1,0,0),(0,1,0)
			expect( tri.cx ).toBeCloseTo( 1 / 3 );
			expect( tri.cy ).toBeCloseTo( 1 / 3 );
			expect( tri.cz ).toBeCloseTo( 0 );

			// AABB
			expect( tri.bMinX ).toBe( 0 );
			expect( tri.bMinY ).toBe( 0 );
			expect( tri.bMaxX ).toBe( 1 );
			expect( tri.bMaxY ).toBe( 1 );

		} );

		it( 'accumulates totalEmissivePower across triangles', () => {

			const triangleData = makeTriangleData( [
				{ ...UNIT_TRI, materialIndex: 0 },
				{ ...UNIT_TRI, materialIndex: 0 },
				{ ...UNIT_TRI, materialIndex: 0 },
			] );
			const materials = [ { emissive: { r: 1, g: 1, b: 1 }, emissiveIntensity: 1 } ];

			builder.extractEmissiveTriangles( triangleData, materials, 3 );
			const singlePower = builder.emissiveTriangles[ 0 ].power;
			expect( builder.totalEmissivePower ).toBeCloseTo( singlePower * 3 );

		} );

		it( 'builds emissiveIndicesArray and emissivePowerArray', () => {

			const triangleData = makeTriangleData( [
				{ ...UNIT_TRI, materialIndex: 0 },
				{ ...UNIT_TRI, materialIndex: 1 },
				{ ...UNIT_TRI, materialIndex: 0 },
			] );
			const materials = [
				{ emissive: { r: 1, g: 0, b: 0 }, emissiveIntensity: 2 },
				{ emissive: { r: 0, g: 0, b: 0 }, emissiveIntensity: 0 },
			];

			builder.extractEmissiveTriangles( triangleData, materials, 3 );
			expect( builder.emissiveIndicesArray ).toHaveLength( 2 );
			expect( builder.emissivePowerArray ).toHaveLength( 2 );
			expect( builder.emissiveIndicesArray[ 0 ] ).toBe( 0 );
			expect( builder.emissiveIndicesArray[ 1 ] ).toBe( 2 );

		} );

	} );

	// ── CDF ───────────────────────────────────────────────────

	describe( 'CDF', () => {

		it( 'builds normalized CDF summing to 1.0', () => {

			const triangleData = makeTriangleData( [
				{ ...UNIT_TRI, materialIndex: 0 },
				{ ...UNIT_TRI, materialIndex: 0 },
			] );
			const materials = [ { emissive: { r: 1, g: 1, b: 1 }, emissiveIntensity: 1 } ];
			builder.extractEmissiveTriangles( triangleData, materials, 2 );

			expect( builder.cdfArray ).toHaveLength( 2 );
			expect( builder.cdfArray[ 1 ] ).toBeCloseTo( 1.0 );

		} );

		it( 'equal-power triangles have evenly spaced CDF', () => {

			const triangleData = makeTriangleData( [
				{ ...UNIT_TRI, materialIndex: 0 },
				{ ...UNIT_TRI, materialIndex: 0 },
			] );
			const materials = [ { emissive: { r: 1, g: 1, b: 1 }, emissiveIntensity: 1 } ];
			builder.extractEmissiveTriangles( triangleData, materials, 2 );

			expect( builder.cdfArray[ 0 ] ).toBeCloseTo( 0.5 );
			expect( builder.cdfArray[ 1 ] ).toBeCloseTo( 1.0 );

		} );

		it( 'handles zero emissive count', () => {

			const triangleData = makeTriangleData( [ { ...UNIT_TRI, materialIndex: 0 } ] );
			const materials = [ { emissive: { r: 0, g: 0, b: 0 }, emissiveIntensity: 0 } ];
			builder.extractEmissiveTriangles( triangleData, materials, 1 );

			expect( builder.cdfArray ).toHaveLength( 1 );
			expect( builder.cdfArray[ 0 ] ).toBe( 0 );

		} );

	} );

	// ── sampleCDF ─────────────────────────────────────────────

	describe( 'sampleCDF', () => {

		it( 'returns -1 for empty set', () => {

			expect( builder.sampleCDF( 0.5 ) ).toBe( - 1 );

		} );

		it( 'returns 0 for single emissive triangle', () => {

			const triangleData = makeTriangleData( [ { ...UNIT_TRI, materialIndex: 0 } ] );
			const materials = [ { emissive: { r: 1, g: 1, b: 1 }, emissiveIntensity: 1 } ];
			builder.extractEmissiveTriangles( triangleData, materials, 1 );

			expect( builder.sampleCDF( 0.0 ) ).toBe( 0 );
			expect( builder.sampleCDF( 0.5 ) ).toBe( 0 );
			expect( builder.sampleCDF( 1.0 ) ).toBe( 0 );

		} );

		it( 'binary search selects correct index based on CDF', () => {

			// Two triangles with different power (big has 4x area → 4x power)
			const big = { posA: [ 0, 0, 0 ], posB: [ 2, 0, 0 ], posC: [ 0, 2, 0 ], materialIndex: 0 };
			const small = { ...UNIT_TRI, materialIndex: 0 };

			const triangleData = makeTriangleData( [ big, small ] );
			const materials = [ { emissive: { r: 1, g: 1, b: 1 }, emissiveIntensity: 1 } ];
			builder.extractEmissiveTriangles( triangleData, materials, 2 );

			// CDF[0] ≈ 0.8 (big tri has 4x power), CDF[1] = 1.0
			// u < CDF[0] → index 0 (big tri)
			expect( builder.sampleCDF( 0.0 ) ).toBe( 0 );
			// u > CDF[0] → index 1 (small tri)
			expect( builder.sampleCDF( 0.9 ) ).toBe( 1 );

		} );

	} );

	// ── getGPUData ────────────────────────────────────────────

	describe( 'getGPUData', () => {

		it( 'returns all required fields', () => {

			const triangleData = makeTriangleData( [ { ...UNIT_TRI, materialIndex: 0 } ] );
			const materials = [ { emissive: { r: 1, g: 1, b: 1 }, emissiveIntensity: 1 } ];
			builder.extractEmissiveTriangles( triangleData, materials, 1 );

			const data = builder.getGPUData();
			expect( data ).toHaveProperty( 'emissiveIndices' );
			expect( data ).toHaveProperty( 'emissivePower' );
			expect( data ).toHaveProperty( 'emissiveCDF' );
			expect( data.emissiveCount ).toBe( 1 );
			expect( data.totalPower ).toBeGreaterThan( 0 );

		} );

	} );

	// ── createEmissiveRawData ─────────────────────────────────

	describe( 'createEmissiveRawData', () => {

		it( 'returns 8-float dummy for zero emissives', () => {

			const data = builder.createEmissiveRawData();
			expect( data ).toHaveLength( 8 );

		} );

		it( 'packs 2 vec4s per entry (8 floats)', () => {

			const triangleData = makeTriangleData( [
				{ ...UNIT_TRI, materialIndex: 0 },
				{ ...UNIT_TRI, materialIndex: 0 },
			] );
			const materials = [ { emissive: { r: 1, g: 1, b: 1 }, emissiveIntensity: 1 } ];
			builder.extractEmissiveTriangles( triangleData, materials, 2 );

			expect( builder.createEmissiveRawData() ).toHaveLength( 16 );

		} );

		it( 'stores triangle index, power, cdf and the owning instance in vec4[0]', () => {

			const triangleData = makeTriangleData( [ { ...UNIT_TRI, materialIndex: 0 } ] );
			const materials = [ { emissive: { r: 1, g: 1, b: 1 }, emissiveIntensity: 1 } ];
			builder.extractEmissiveTriangles( triangleData, materials, 1, makeTable( [ { matrixWorld: null, tlasLeafIndex: 4 } ] ) );

			const data = builder.createEmissiveRawData();
			expect( data[ 0 ] ).toBe( 0 ); // triangleIndex
			expect( data[ 1 ] ).toBeGreaterThan( 0 ); // power
			expect( data[ 2 ] ).toBeCloseTo( 1.0 ); // CDF (single entry = 1.0)
			// Slot 3 was a repeat of power/total, which the shader recomputes; it now names the
			// TLAS leaf so sampling can put the triangle back into world space.
			expect( data[ 3 ] ).toBe( 4 );

		} );

		it( 'measures power and bounds after the instance transform', () => {

			const triangleData = makeTriangleData( [ { ...UNIT_TRI, materialIndex: 0 } ] );
			const materials = [ { emissive: { r: 1, g: 1, b: 1 }, emissiveIntensity: 1 } ];

			builder.extractEmissiveTriangles( triangleData, materials, 1 );
			const plainArea = builder.emissiveTriangles[ 0 ].area;

			const scaled = new ( builder.constructor )();
			// Uniform scale of 3 — area grows by 9, and the centroid moves with the translation.
			const m = [ 3, 0, 0, 0, 0, 3, 0, 0, 0, 0, 3, 0, 0, 5, 0, 1 ];
			scaled.extractEmissiveTriangles( triangleData, materials, 1, makeTable( [ { matrixWorld: m, tlasLeafIndex: 0 } ] ) );
			const t = scaled.emissiveTriangles[ 0 ];

			expect( t.area ).toBeCloseTo( plainArea * 9, 5 );
			expect( t.cy ).toBeCloseTo( builder.emissiveTriangles[ 0 ].cy * 3 + 5, 5 );

		} );

		it( 'reads the placement of its own mesh, not the row that shares its index', () => {

			// Mesh 0 is instanced four times, so mesh 1's only placement is row 4. Indexing the
			// table by mesh index put row 1's matrix and leaf on mesh 1's light.
			const triangleData = makeTriangleData( [ { ...UNIT_TRI, materialIndex: 0, meshIndex: 1 } ] );
			const materials = [ { emissive: { r: 1, g: 1, b: 1 }, emissiveIntensity: 1 } ];
			const wrong = [ 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 99, 0, 1 ];
			const right = [ 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 7, 0, 1 ];

			const table = makeTable( [
				{ matrixWorld: null, tlasLeafIndex: 10, template: 0 },
				{ matrixWorld: wrong, tlasLeafIndex: 11, template: 0 },
				{ matrixWorld: wrong, tlasLeafIndex: 12, template: 0 },
				{ matrixWorld: wrong, tlasLeafIndex: 13, template: 0 },
				{ matrixWorld: right, tlasLeafIndex: 14, template: 1 },
			] );

			const b = new ( builder.constructor )();
			b.extractEmissiveTriangles( triangleData, materials, 1, table );

			expect( b.emissiveTriangles[ 0 ].instanceLeaf ).toBe( 14 );
			expect( b.emissiveTriangles[ 0 ].cy ).toBeCloseTo( 7 + UNIT_TRI_CY, 5 );

		} );

		it( 'measures a material that starts emitting at its placement', () => {

			// Shared geometry is stored in object space: a rescan without the table lit from the origin.
			const triangleData = makeTriangleData( [ { ...UNIT_TRI, materialIndex: 0, meshIndex: 0 } ] );
			const materials = [ { emissive: { r: 1, g: 1, b: 1 }, emissiveIntensity: 0 } ];
			const table = makeTable( [ { matrixWorld: [ 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 7, 0, 1 ], tlasLeafIndex: 5 } ] );

			const b = new ( builder.constructor )();
			b.extractEmissiveTriangles( triangleData, materials, 1, table );
			expect( b.emissiveCount ).toBe( 0 );

			materials[ 0 ] = { emissive: { r: 1, g: 1, b: 1 }, emissiveIntensity: 2 };
			expect( b.updateMaterialEmissive( 0, materials[ 0 ], triangleData, materials, 1, table ) ).toBe( true );
			expect( b.emissiveTriangles[ 0 ].instanceLeaf ).toBe( 5 );
			expect( b.emissiveTriangles[ 0 ].cy ).toBeCloseTo( 7 + UNIT_TRI_CY, 5 );

		} );

		it( 're-measures an emitter at its placement after it moves', () => {

			const triangleData = makeTriangleData( [ { ...UNIT_TRI, materialIndex: 0, meshIndex: 0 } ] );
			const materials = [ { emissive: { r: 1, g: 1, b: 1 }, emissiveIntensity: 1, side: 1 } ];
			const table = makeTable( [ { matrixWorld: null, tlasLeafIndex: 3 } ] );

			const b = new ( builder.constructor )();
			b.extractEmissiveTriangles( triangleData, materials, 1, table );
			const before = { ...b.emissiveTriangles[ 0 ] };
			expect( b.emissiveMeshes.has( 0 ) ).toBe( true );

			// Moved up 4 and turned half a turn about y — the emission cone turns with it.
			table.world.set( [ - 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, - 1, 0, 0, 4, 0, 1 ] );
			b.refreshTransforms( triangleData, table );
			const t = b.emissiveTriangles[ 0 ];

			expect( t.cy ).toBeCloseTo( before.cy + 4, 5 );
			expect( t.bMinY ).toBeCloseTo( 4, 5 );
			expect( t.area ).toBeCloseTo( before.area, 5 );
			expect( t.nz ).toBeCloseTo( - before.nz, 5 );
			expect( b.totalEmissivePower ).toBeCloseTo( t.power, 5 );

		} );

		it( 'emits from the sides the triangle\'s flags give, as the shaders read them', () => {

			const tri = ( emit ) => ( { ...UNIT_TRI, materialIndex: ( emit << TRI_EMIT_SIDE_SHIFT ) >>> 0 } );
			// A surface on both faces that emits from one (pbrt's one-sided light): the material's side is not it.
			const materials = [ { emissive: { r: 1, g: 1, b: 1 }, emissiveIntensity: 1, side: 2 } ];
			const b = new ( builder.constructor )();
			b.extractEmissiveTriangles( makeTriangleData( [ tri( 0 ), tri( 1 ), tri( 2 ) ] ), materials, 3 );
			const [ front, back, both ] = b.emissiveTriangles;

			expect( [ front.twoSided, back.twoSided, both.twoSided ] ).toEqual( [ false, false, true ] );
			expect( [ front.sideSign, back.sideSign ] ).toEqual( [ 1, - 1 ] );
			expect( back.nz ).toBeCloseTo( - front.nz, 5 );

		} );

		it( 'stores pre-multiplied emission and area in vec4[1]', () => {

			const triangleData = makeTriangleData( [ { ...UNIT_TRI, materialIndex: 0 } ] );
			const materials = [ { emissive: { r: 2, g: 3, b: 4 }, emissiveIntensity: 5 } ];
			builder.extractEmissiveTriangles( triangleData, materials, 1 );

			const data = builder.createEmissiveRawData();
			expect( data[ 4 ] ).toBeCloseTo( 10 ); // 2 * 5
			expect( data[ 5 ] ).toBeCloseTo( 15 ); // 3 * 5
			expect( data[ 6 ] ).toBeCloseTo( 20 ); // 4 * 5
			expect( data[ 7 ] ).toBeCloseTo( 0.5 ); // unit tri area

		} );

	} );

	// ── createEmissiveTexture ─────────────────────────────────

	describe( 'createEmissiveTexture', () => {

		it( 'returns 1x1 dummy texture for zero emissives', () => {

			const tex = builder.createEmissiveTexture();
			expect( tex ).toBeDefined();

		} );

		it( 'creates texture for emissive data', () => {

			const triangleData = makeTriangleData( [ { ...UNIT_TRI, materialIndex: 0 } ] );
			const materials = [ { emissive: { r: 1, g: 1, b: 1 }, emissiveIntensity: 1 } ];
			builder.extractEmissiveTriangles( triangleData, materials, 1 );

			const tex = builder.createEmissiveTexture();
			expect( tex ).toBeDefined();

		} );

	} );

	// ── getStats ──────────────────────────────────────────────

	describe( 'getStats', () => {

		it( 'returns zero stats when empty', () => {

			const stats = builder.getStats();
			expect( stats.count ).toBe( 0 );
			expect( stats.totalPower ).toBe( 0 );
			expect( stats.averagePower ).toBe( 0 );
			expect( stats.minPower ).toBe( 0 );
			expect( stats.maxPower ).toBe( 0 );

		} );

		it( 'computes correct min/max/average', () => {

			const big = { posA: [ 0, 0, 0 ], posB: [ 4, 0, 0 ], posC: [ 0, 4, 0 ], materialIndex: 0 };
			const small = { ...UNIT_TRI, materialIndex: 0 };

			const triangleData = makeTriangleData( [ big, small ] );
			const materials = [ { emissive: { r: 1, g: 1, b: 1 }, emissiveIntensity: 1 } ];
			builder.extractEmissiveTriangles( triangleData, materials, 2 );

			const stats = builder.getStats();
			expect( stats.count ).toBe( 2 );
			expect( stats.minPower ).toBeLessThan( stats.maxPower );
			expect( stats.averagePower ).toBeCloseTo( stats.totalPower / 2 );

		} );

	} );

	// ── updateMaterialEmissive ────────────────────────────────

	describe( 'updateMaterialEmissive', () => {

		it( 'returns false when material was and remains non-emissive', () => {

			const triangleData = makeTriangleData( [ { ...UNIT_TRI, materialIndex: 0 } ] );
			const materials = [ { emissive: { r: 0, g: 0, b: 0 }, emissiveIntensity: 0 } ];
			builder.extractEmissiveTriangles( triangleData, materials, 1 );

			expect( builder.updateMaterialEmissive( 0, materials[ 0 ], triangleData, materials, 1 ) ).toBe( false );

		} );

		it( 'triggers full rescan when material becomes emissive', () => {

			const triangleData = makeTriangleData( [ { ...UNIT_TRI, materialIndex: 0 } ] );
			const materials = [ { emissive: { r: 0, g: 0, b: 0 }, emissiveIntensity: 0 } ];
			builder.extractEmissiveTriangles( triangleData, materials, 1 );

			materials[ 0 ] = { emissive: { r: 1, g: 1, b: 1 }, emissiveIntensity: 5 };
			expect( builder.updateMaterialEmissive( 0, materials[ 0 ], triangleData, materials, 1 ) ).toBe( true );
			expect( builder.emissiveCount ).toBe( 1 );

		} );

		it( 'triggers full rescan when material stops being emissive', () => {

			const triangleData = makeTriangleData( [ { ...UNIT_TRI, materialIndex: 0 } ] );
			const materials = [ { emissive: { r: 1, g: 1, b: 1 }, emissiveIntensity: 1 } ];
			builder.extractEmissiveTriangles( triangleData, materials, 1 );
			expect( builder.emissiveCount ).toBe( 1 );

			materials[ 0 ] = { emissive: { r: 0, g: 0, b: 0 }, emissiveIntensity: 0 };
			expect( builder.updateMaterialEmissive( 0, materials[ 0 ], triangleData, materials, 1 ) ).toBe( true );
			expect( builder.emissiveCount ).toBe( 0 );

		} );

		it( 'fast-updates power when emissive intensity changes (via the buildLightBVH that always follows)', () => {

			const triangleData = makeTriangleData( [ { ...UNIT_TRI, materialIndex: 0 } ] );
			const materials = [ { emissive: { r: 1, g: 1, b: 1 }, emissiveIntensity: 1 } ];
			builder.extractEmissiveTriangles( triangleData, materials, 1 );
			const oldPower = builder.totalEmissivePower;

			materials[ 0 ] = { emissive: { r: 1, g: 1, b: 1 }, emissiveIntensity: 10 };
			expect( builder.updateMaterialEmissive( 0, materials[ 0 ], triangleData, materials, 1 ) ).toBe( true );
			builder.buildLightBVH(); // production flow: SceneProcessor rebuilds after every change
			expect( builder.totalEmissivePower ).toBeGreaterThan( oldPower );
			expect( builder.totalEmissivePower ).toBeCloseTo( oldPower * 10 );

		} );

		it( 'fast-updates CDF and raw data after power change', () => {

			const triangleData = makeTriangleData( [
				{ ...UNIT_TRI, materialIndex: 0 },
				{ ...UNIT_TRI, materialIndex: 1 },
			] );
			const materials = [
				{ emissive: { r: 1, g: 1, b: 1 }, emissiveIntensity: 1 },
				{ emissive: { r: 1, g: 1, b: 1 }, emissiveIntensity: 1 },
			];
			builder.extractEmissiveTriangles( triangleData, materials, 2 );

			// Change mat 0 intensity → CDF + packed data rebuilt by the follow-up build
			materials[ 0 ] = { emissive: { r: 1, g: 1, b: 1 }, emissiveIntensity: 100 };
			builder.updateMaterialEmissive( 0, materials[ 0 ], triangleData, materials, 2 );
			builder.buildLightBVH();

			// Last CDF entry always 1.0; mat-0 entry dominates the distribution
			expect( builder.cdfArray[ builder.cdfArray.length - 1 ] ).toBeCloseTo( 1.0 );
			expect( builder.emissivePowerArray[ 0 ] ).toBeCloseTo( builder.emissivePowerArray[ 1 ] * 100 );
			// Pre-multiplied emission in vec4[1] reflects the new intensity
			expect( builder.emissiveTriangleData[ 4 ] ).toBeCloseTo( 100 );

		} );

	} );

	// ── setHiddenMeshes / per-mesh visibility ─────────────────

	describe( 'setHiddenMeshes', () => {

		const twoMeshSetup = () => {

			const triangleData = makeTriangleData( [
				{ ...UNIT_TRI, materialIndex: 0, meshIndex: 0 },
				{ ...UNIT_TRI, materialIndex: 1, meshIndex: 1 },
			] );
			const materials = [
				{ emissive: { r: 1, g: 1, b: 1 }, emissiveIntensity: 2 },
				{ emissive: { r: 1, g: 1, b: 1 }, emissiveIntensity: 4 },
			];
			builder.extractEmissiveTriangles( triangleData, materials, 2 );
			builder.buildLightBVH();

		};

		it( 'hiding an emissive mesh removes its triangles from the sampled set', () => {

			twoMeshSetup();
			const fullPower = builder.totalEmissivePower;

			expect( builder.setHiddenMeshes( new Set( [ 0 ] ) ) ).toBe( true );
			builder.buildLightBVH();

			expect( builder.emissiveCount ).toBe( 1 );
			expect( builder.totalEmissivePower ).toBeCloseTo( fullPower * ( 4 / 6 ) );
			expect( builder.emissiveIndicesArray[ 0 ] ).toBe( 1 );
			// Hidden triangle's bit-trail is -1 (not in the Light BVH)
			expect( builder.emissiveBitTrailMap[ 0 ] ).toBe( - 1 );
			expect( builder.emissiveBitTrailMap[ 1 ] ).not.toBe( - 1 );

		} );

		it( 'returns false when hidden meshes own no emissive triangles', () => {

			twoMeshSetup();
			expect( builder.setHiddenMeshes( new Set( [ 99 ] ) ) ).toBe( false );

		} );

		it( 'returns false when the effective hidden set is unchanged', () => {

			twoMeshSetup();
			expect( builder.setHiddenMeshes( new Set( [ 1 ] ) ) ).toBe( true );
			expect( builder.setHiddenMeshes( new Set( [ 1, 99 ] ) ) ).toBe( false );

		} );

		it( 'unhiding restores the full sampled set', () => {

			twoMeshSetup();
			const fullPower = builder.totalEmissivePower;

			builder.setHiddenMeshes( new Set( [ 0 ] ) );
			builder.buildLightBVH();
			expect( builder.setHiddenMeshes( new Set() ) ).toBe( true );
			builder.buildLightBVH();

			expect( builder.emissiveCount ).toBe( 2 );
			expect( builder.totalEmissivePower ).toBeCloseTo( fullPower );

		} );

		it( 'hiding all emitters yields the empty-set dummy Light BVH', () => {

			twoMeshSetup();
			builder.setHiddenMeshes( new Set( [ 0, 1 ] ) );
			const nodeCount = builder.buildLightBVH();

			expect( builder.emissiveCount ).toBe( 0 );
			expect( builder.totalEmissivePower ).toBe( 0 );
			expect( nodeCount ).toBe( 1 );
			expect( builder.emissiveBitTrailMap.every( v => v === - 1 ) ).toBe( true );
			expect( builder.emissiveBitTrailMap.length ).toBe( 4 );

		} );

		it( 'canonical set survives hide → material edit → unhide', () => {

			twoMeshSetup();
			builder.setHiddenMeshes( new Set( [ 0 ] ) );
			builder.buildLightBVH();

			// Edit the HIDDEN mesh's material while it's hidden
			const materials = [
				{ emissive: { r: 1, g: 1, b: 1 }, emissiveIntensity: 20 },
				{ emissive: { r: 1, g: 1, b: 1 }, emissiveIntensity: 4 },
			];
			builder.updateMaterialEmissive( 0, materials[ 0 ], null, materials, 2 );
			builder.buildLightBVH();
			expect( builder.emissiveCount ).toBe( 1 ); // still hidden

			builder.setHiddenMeshes( new Set() );
			builder.buildLightBVH();
			expect( builder.emissiveCount ).toBe( 2 );
			// The edit made while hidden is reflected once visible again (luma(1,1,1)=1, area 0.5)
			expect( builder.totalEmissivePower ).toBeCloseTo( 20 * 0.5 + 4 * 0.5 );

		} );

	} );

	// ── clear ─────────────────────────────────────────────────

	describe( 'clear', () => {

		it( 'resets all state', () => {

			const triangleData = makeTriangleData( [ { ...UNIT_TRI, materialIndex: 0 } ] );
			const materials = [ { emissive: { r: 1, g: 1, b: 1 }, emissiveIntensity: 1 } ];
			builder.extractEmissiveTriangles( triangleData, materials, 1 );

			builder.clear();

			expect( builder.emissiveTriangles ).toEqual( [] );
			expect( builder.emissiveCount ).toBe( 0 );
			expect( builder.totalEmissivePower ).toBe( 0 );
			expect( builder.emissiveIndicesArray ).toBeNull();
			expect( builder.emissivePowerArray ).toBeNull();
			expect( builder.cdfArray ).toBeNull();
			expect( builder.lightBVHNodeData ).toBeNull();
			expect( builder.lightBVHNodeCount ).toBe( 0 );

		} );

	} );

} );

describe( 'emission maps', () => {

	// 8×8 RGBA8, its first rows (texture row 0) black, the rest white.
	function halfMap( { flipY = false, colorSpace = NoColorSpace, firstRows = 4, rgb = [ 255, 255, 255 ] } = {} ) {

		const data = new Uint8Array( 8 * 8 * 4 );
		for ( let y = 0; y < 8; y ++ ) for ( let x = 0; x < 8; x ++ ) {

			const o = ( y * 8 + x ) * 4;
			if ( y >= firstRows ) data.set( rgb, o );
			data[ o + 3 ] = 255;

		}

		const texture = new Texture();
		texture.image = { data, width: 8, height: 8 };
		texture.flipY = flipY;
		texture.colorSpace = colorSpace;
		return texture;

	}

	const WHITE = [ 0.2126, 0.7152, 0.0722 ];
	// Triangles in the lower (v < 0.5) and upper halves of the unit square.
	const LOW = [ 0, 0, 1, 0, 0, 0.45 ], HIGH = [ 0, 0.55, 1, 0.55, 0, 1 ];

	it( 'reads a map\'s rows as the packed layer holds them: a flipY map turned over', () => {

		const plain = emissionMapPyramid( halfMap() );
		expect( emissionMapMean( plain, LOW, WHITE ) ).toBeCloseTo( 0 );
		expect( emissionMapMean( plain, HIGH, WHITE ) ).toBeCloseTo( 1 );
		const flipped = emissionMapPyramid( halfMap( { flipY: true } ) );
		expect( emissionMapMean( flipped, LOW, WHITE ) ).toBeCloseTo( 1 );
		expect( emissionMapMean( flipped, HIGH, WHITE ) ).toBeCloseTo( 0 );

	} );

	it( 'averages a large triangle from a coarser level, and decodes sRGB', () => {

		const tiled = halfMap();
		tiled.wrapS = tiled.wrapT = RepeatWrapping;
		const map = emissionMapPyramid( tiled );
		expect( map.levels.map( l => l.width ) ).toEqual( [ 8, 4, 2, 1 ] );
		// Four tiles a side: half its texels lit, read from the 1×1 level.
		expect( emissionMapMean( map, [ 0, 0, 4, 0, 0, 4 ], WHITE ) ).toBeCloseTo( 0.5 );
		const srgb = emissionMapPyramid( halfMap( { colorSpace: SRGBColorSpace, rgb: [ 128, 128, 128 ] } ) );
		expect( emissionMapMean( srgb, HIGH, WHITE ) ).toBeCloseTo( 0.2158, 3 );
		// Decoded before it is averaged: a 512² map, one texel in four white, kept at 256² reads a quarter, not sRGB 64's 0.05.
		const sparse = new Texture();
		const bytes = new Uint8Array( 512 * 512 * 4 );
		for ( let y = 0; y < 512; y += 2 ) for ( let x = 0; x < 512; x += 2 ) bytes.set( [ 255, 255, 255, 255 ], ( y * 512 + x ) * 4 );
		sparse.image = { data: bytes, width: 512, height: 512 };
		sparse.colorSpace = SRGBColorSpace;
		const kept = emissionMapPyramid( sparse );
		expect( kept.levels[ 0 ].width ).toBe( 256 );
		expect( emissionMapMean( kept, [ 0, 0, 1, 0, 0, 1 ], WHITE ) ).toBeCloseTo( 0.25 );

	} );

	it( 'weighs by the material\'s colour and follows the texture\'s transform and wrap', () => {

		const red = halfMap( { rgb: [ 255, 0, 0 ] } );
		const pyramid = emissionMapPyramid( red );
		// A red map under a green emitter emits nothing.
		expect( emissionMapMean( pyramid, HIGH, [ 0, 1, 0 ] ) ).toBe( 0 );
		expect( emissionMapMean( pyramid, HIGH, [ 1, 0, 0 ] ) ).toBeCloseTo( 1 );

		const shifted = halfMap();
		shifted.offset.set( 0, 0.5 );
		shifted.updateMatrix();
		shifted.wrapT = RepeatWrapping;
		expect( emissionMapMean( emissionMapPyramid( shifted ), LOW, WHITE, shifted.matrix.elements ) ).toBeCloseTo( 1 );
		shifted.wrapT = MirroredRepeatWrapping;
		expect( emissionMapMean( emissionMapPyramid( shifted ), LOW, WHITE, shifted.matrix.elements ) ).toBeCloseTo( 1 );
		const clamped = halfMap();
		clamped.wrapT = ClampToEdgeWrapping;
		expect( emissionMapMean( emissionMapPyramid( clamped ), [ 0, 1.5, 1, 1.5, 0, 2 ], WHITE ) ).toBeCloseTo( 1 );
		expect( emissionMapMean( emissionMapPyramid( clamped ), [ 0, - 2, 1, - 2, 0, - 1 ], WHITE ) ).toBeCloseTo( 0 );

	} );

	it( 'gives the light tree the map\'s weight and keeps colour alone for the totals and the CDF', async () => {

		const map = halfMap();
		// Extracted materials name their map by its index in the processor's list.
		const materials = [ { emissive: { r: 1, g: 1, b: 1 }, emissiveIntensity: 2, emissiveMap: 0 } ];
		const triangles = [ { ...UNIT_TRI, materialIndex: 0, uv: LOW }, { ...UNIT_TRI, materialIndex: 0, uv: HIGH } ];
		const data = makeTriangleData( triangles );
		const f = new Float32Array( data.buffer );
		triangles.forEach( ( t, i ) => {

			f.set( t.uv.slice( 0, 4 ), i * FLOATS_PER_TRI + 12 );
			f.set( t.uv.slice( 4 ), i * FLOATS_PER_TRI + 16 );

		} );

		const builder = new EmissiveTriangleBuilder();
		await builder.prepareEmissionMaps( materials, [ map ] );
		builder.extractEmissiveTriangles( data, materials, 2 );
		const [ dark, lit ] = builder.emissiveTriangles;
		expect( dark.flatPower ).toBeCloseTo( 1 );
		expect( dark.power ).toBeCloseTo( 1e-4, 6 );
		expect( lit.power ).toBeCloseTo( 1 );
		expect( builder.totalEmissivePower ).toBeCloseTo( 2 );
		builder.buildLightBVH();
		expect( Array.from( builder.emissivePowerArray ) ).toEqual( [ 1, 1 ] );
		// The tree's leaf reads the stored power; the CDF stays even.
		expect( builder.emissiveTriangleData[ 1 ] ).toBeCloseTo( 1e-4, 6 );
		expect( builder.emissiveTriangleData[ 9 ] ).toBeCloseTo( 1 );
		expect( builder.emissiveTriangleData[ 2 ] ).toBeCloseTo( 0.5 );

		// The material's uv transform places the map: shifted half a tile, the halves of a repeating map trade places.
		map.wrapT = RepeatWrapping;
		const moved = new EmissiveTriangleBuilder();
		const shifted = [ { ...materials[ 0 ], emissiveMapMatrices: [ 1, 0, 0, 0, 1, 0, 0, 0.5, 1 ] } ];
		await moved.prepareEmissionMaps( shifted, [ map ] );
		// Packing renumbers the material's map after it was looked up.
		shifted[ 0 ].emissiveMap = 7;
		moved.extractEmissiveTriangles( data, shifted, 2 );
		expect( moved.emissiveTriangles.map( t => t.mapScale ) ).toEqual( [ 1, 1e-4 ] );

		// A colour edit keeps the map's weight.
		materials[ 0 ].emissiveIntensity = 4;
		builder.updateMaterialEmissive( 0, materials[ 0 ], data, materials, 2 );
		expect( dark.power ).toBeCloseTo( 2e-4, 6 );
		expect( lit.power ).toBeCloseTo( 2 );

	} );

	it( 'weighs a triangle whose uvs are not numbers by colour alone', async () => {

		const materials = [ { emissive: { r: 1, g: 1, b: 1 }, emissiveIntensity: 1, emissiveMap: 0 } ];
		const data = makeTriangleData( [ { ...UNIT_TRI, materialIndex: 0 } ] );
		new Float32Array( data.buffer )[ 12 ] = NaN;
		const builder = new EmissiveTriangleBuilder();
		await builder.prepareEmissionMaps( materials, [ halfMap() ] );
		builder.extractEmissiveTriangles( data, materials, 1 );
		expect( builder.emissiveTriangles[ 0 ].power ).toBeCloseTo( 0.5 );

	} );

	it( 'weighs a let-go map by its thumbnail\'s colour under clear alpha, as the arrays pack it', async () => {

		// A canvas keeps a thumbnail premultiplied (black under alpha 0); WebGL2 reads a straight one as stored.
		class Bitmap {

			constructor( straight ) {

				Object.assign( this, { width: 8, height: 8, straight } );

			}

		}
		const gl = {
			TEXTURE_2D: 1, FRAMEBUFFER: 2, FRAMEBUFFER_COMPLETE: 3, NO_ERROR: 0,
			isContextLost: () => false, getParameter: () => 4096, createTexture: () => ( {} ), createFramebuffer: () => ( {} ),
			bindTexture() {}, bindFramebuffer() {}, framebufferTexture2D() {}, pixelStorei() {}, deleteTexture() {}, deleteFramebuffer() {},
			texImage2D( ...args ) {

				this.source = args.at( - 1 );

			},
			checkFramebufferStatus() {

				return 3;

			},
			readPixels( ...args ) {

				args.at( - 1 ).set( this.source.straight );

			},
			getError() {

				return 0;

			},
		};
		vi.stubGlobal( 'ImageBitmap', Bitmap );
		// The exact-read check's probe decodes as stored.
		vi.stubGlobal( 'createImageBitmap', async () => Object.assign( new Bitmap( new Uint8Array( [ 255, 128, 64, 0 ] ) ), { width: 1, height: 1, close() {} } ) );
		vi.stubGlobal( 'OffscreenCanvas', class {

			getContext( kind ) {

				if ( kind === 'webgl2' ) return gl;
				return {
					drawImage( image ) {

						this.image = image;

					},
					getImageData() {

						return { data: Uint8ClampedArray.from( this.image.straight, ( v, i ) => ( this.image.straight[ i - ( i % 4 ) + 3 ] === 0 ? 0 : v ) ) };

					},
				};

			}

		} );

		try {

			// White under alpha 0 everywhere: packed, it glows white.
			const straight = new Uint8Array( 8 * 8 * 4 );
			for ( let i = 0; i < 64; i ++ ) straight.set( [ 255, 255, 255, 0 ], i * 4 );
			const power = async ( thumbnail ) => {

				const map = new Texture();
				map.image = { width: 8, height: 8, data: null, thumbnail };
				map.colorSpace = NoColorSpace;
				const materials = [ { emissive: { r: 1, g: 1, b: 1 }, emissiveIntensity: 1, emissiveMap: 0 } ];
				const builder = new EmissiveTriangleBuilder();
				await builder.prepareEmissionMaps( materials, [ map ] );
				builder.extractEmissiveTriangles( makeTriangleData( [ { ...UNIT_TRI, materialIndex: 0 } ] ), materials, 1 );
				return builder.emissiveTriangles[ 0 ].power;

			};

			expect( await power( straightBitmap( new Bitmap( straight ) ) ) ).toBeCloseTo( 0.5 );
			// Made premultiplied, a thumbnail's colour there is gone: the floor.
			expect( await power( new Bitmap( straight ) ) ).toBeLessThan( 0.01 );

		} finally {

			vi.unstubAllGlobals();

		}

	} );

	it( 'weighs by colour alone where a map cannot be read', async () => {

		const unreadable = new Texture();
		unreadable.image = { width: 8, height: 8, data: null, thumbnail: null };
		const materials = [ { emissive: { r: 1, g: 1, b: 1 }, emissiveIntensity: 1, emissiveMap: 0 } ];
		const builder = new EmissiveTriangleBuilder();
		await builder.prepareEmissionMaps( materials, [ unreadable ] );
		builder.extractEmissiveTriangles( makeTriangleData( [ { ...UNIT_TRI, materialIndex: 0 } ] ), materials, 1 );
		expect( builder.emissiveTriangles[ 0 ].power ).toBeCloseTo( 0.5 );

	} );

} );
