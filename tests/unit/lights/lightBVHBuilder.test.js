import { describe, it, expect, beforeEach } from 'vitest';
import { LightBVHBuilder } from '@/core/lights/LightBVHBuilder.js';
import { EmissiveTriangleBuilder } from '@/core/lights/EmissiveTriangleBuilder.js';
import { PathTracerStage } from '@/core/pathtracer/PathTracerStage.js';

function makeEmissiveTri( index, cx, cy, cz, power = 1.0 ) {

	return {
		triangleIndex: index, power, area: 1.0,
		emissive: { r: 1, g: 1, b: 1 }, emissiveIntensity: 1,
		cx, cy, cz,
		bMinX: cx - 0.5, bMinY: cy - 0.5, bMinZ: cz - 0.5,
		bMaxX: cx + 0.5, bMaxY: cy + 0.5, bMaxZ: cz + 0.5,
	};

}

describe( 'LightBVHBuilder', () => {

	let builder;

	beforeEach( () => {

		builder = new LightBVHBuilder();

	} );

	describe( 'empty input', () => {

		it( 'returns a single dummy leaf node', () => {

			const result = builder.build( [] );

			expect( result.nodeCount ).toBe( 1 );
			expect( result.nodeData ).toBeInstanceOf( Float32Array );
			expect( result.nodeData.length ).toBe( 16 );

		} );

		it( 'marks the dummy node as a leaf', () => {

			const { nodeData } = builder.build( [] );

			// isLeaf is at offset 7
			expect( nodeData[ 7 ] ).toBe( 1.0 );

		} );

		it( 'returns an empty sortedPerm', () => {

			const { sortedPerm } = builder.build( [] );

			expect( sortedPerm ).toBeInstanceOf( Int32Array );
			expect( sortedPerm.length ).toBe( 0 );

		} );

	} );

	describe( 'single triangle', () => {

		it( 'creates one leaf node', () => {

			const tris = [ makeEmissiveTri( 0, 1, 2, 3, 5.0 ) ];
			const { nodeCount, nodeData } = builder.build( tris );

			expect( nodeCount ).toBe( 1 );
			expect( nodeData.length ).toBe( 16 );

			// isLeaf
			expect( nodeData[ 7 ] ).toBe( 1.0 );

			// emissiveStart=0, emissiveCount=1
			expect( nodeData[ 8 ] ).toBe( 0 );
			expect( nodeData[ 9 ] ).toBe( 1 );

		} );

		it( 'stores correct AABB and totalPower', () => {

			const tris = [ makeEmissiveTri( 0, 1, 2, 3, 5.0 ) ];
			const { nodeData } = builder.build( tris );

			// vec4[0]: [minX, minY, minZ, totalPower]
			expect( nodeData[ 0 ] ).toBeCloseTo( 0.5 );
			expect( nodeData[ 1 ] ).toBeCloseTo( 1.5 );
			expect( nodeData[ 2 ] ).toBeCloseTo( 2.5 );
			expect( nodeData[ 3 ] ).toBeCloseTo( 5.0 );

			// vec4[1]: [maxX, maxY, maxZ, isLeaf]
			expect( nodeData[ 4 ] ).toBeCloseTo( 1.5 );
			expect( nodeData[ 5 ] ).toBeCloseTo( 2.5 );
			expect( nodeData[ 6 ] ).toBeCloseTo( 3.5 );

		} );

		it( 'returns sortedPerm with single element', () => {

			const tris = [ makeEmissiveTri( 0, 1, 2, 3 ) ];
			const { sortedPerm } = builder.build( tris );

			expect( sortedPerm.length ).toBe( 1 );
			expect( sortedPerm[ 0 ] ).toBe( 0 );

		} );

	} );

	describe( 'count <= maxLeafSize', () => {

		it( 'creates a single leaf for 4 triangles', () => {

			const tris = [
				makeEmissiveTri( 0, 0, 0, 0 ),
				makeEmissiveTri( 1, 1, 0, 0 ),
				makeEmissiveTri( 2, 2, 0, 0 ),
				makeEmissiveTri( 3, 3, 0, 0 ),
			];

			const { nodeCount, nodeData } = builder.build( tris );

			expect( nodeCount ).toBe( 1 );
			expect( nodeData[ 7 ] ).toBe( 1.0 ); // isLeaf
			expect( nodeData[ 8 ] ).toBe( 0 ); // emissiveStart
			expect( nodeData[ 9 ] ).toBe( 4 ); // emissiveCount

		} );

		it( 'creates a single leaf for exactly maxLeafSize triangles', () => {

			const tris = [];
			for ( let i = 0; i < 8; i ++ ) {

				tris.push( makeEmissiveTri( i, i, 0, 0 ) );

			}

			const { nodeCount, nodeData } = builder.build( tris );

			expect( nodeCount ).toBe( 1 );
			expect( nodeData[ 7 ] ).toBe( 1.0 );
			expect( nodeData[ 9 ] ).toBe( 8 );

		} );

	} );

	describe( 'count > maxLeafSize', () => {

		it( 'creates inner and leaf nodes for 20 triangles spread along X', () => {

			const tris = [];
			for ( let i = 0; i < 20; i ++ ) {

				tris.push( makeEmissiveTri( i, i * 10, 0, 0 ) );

			}

			const { nodeCount, nodeData } = builder.build( tris );

			// Must have more than one node (inner + leaves)
			expect( nodeCount ).toBeGreaterThan( 1 );

			// Root node at offset 0 should be an inner node
			expect( nodeData[ 7 ] ).toBe( 0.0 ); // isLeaf = false

			// All nodes must be 16 floats each
			expect( nodeData.length ).toBe( nodeCount * 16 );

		} );

		it( 'all leaf nodes have emissiveCount <= maxLeafSize', () => {

			const tris = [];
			for ( let i = 0; i < 20; i ++ ) {

				tris.push( makeEmissiveTri( i, i * 10, 0, 0 ) );

			}

			const { nodeCount, nodeData } = builder.build( tris );

			for ( let n = 0; n < nodeCount; n ++ ) {

				const offset = n * 16;
				const isLeaf = nodeData[ offset + 7 ];

				if ( isLeaf === 1.0 ) {

					const emissiveCount = nodeData[ offset + 9 ];
					expect( emissiveCount ).toBeLessThanOrEqual( 8 );
					expect( emissiveCount ).toBeGreaterThan( 0 );

				}

			}

		} );

	} );

	describe( 'AABB correctness', () => {

		it( 'root AABB encompasses all triangles', () => {

			const tris = [
				makeEmissiveTri( 0, - 10, 5, 20 ),
				makeEmissiveTri( 1, 30, - 15, 0 ),
				makeEmissiveTri( 2, 0, 100, - 50 ),
				makeEmissiveTri( 3, 50, 0, 10 ),
			];

			const { nodeData } = builder.build( tris );

			const rootMinX = nodeData[ 0 ];
			const rootMinY = nodeData[ 1 ];
			const rootMinZ = nodeData[ 2 ];
			const rootMaxX = nodeData[ 4 ];
			const rootMaxY = nodeData[ 5 ];
			const rootMaxZ = nodeData[ 6 ];

			for ( const tri of tris ) {

				expect( rootMinX ).toBeLessThanOrEqual( tri.bMinX );
				expect( rootMinY ).toBeLessThanOrEqual( tri.bMinY );
				expect( rootMinZ ).toBeLessThanOrEqual( tri.bMinZ );
				expect( rootMaxX ).toBeGreaterThanOrEqual( tri.bMaxX );
				expect( rootMaxY ).toBeGreaterThanOrEqual( tri.bMaxY );
				expect( rootMaxZ ).toBeGreaterThanOrEqual( tri.bMaxZ );

			}

		} );

		it( 'root AABB encompasses all triangles for large input', () => {

			const tris = [];
			for ( let i = 0; i < 30; i ++ ) {

				tris.push( makeEmissiveTri( i, i * 5 - 50, Math.sin( i ) * 20, i * 3 ) );

			}

			const { nodeData } = builder.build( tris );

			const rootMinX = nodeData[ 0 ];
			const rootMinY = nodeData[ 1 ];
			const rootMinZ = nodeData[ 2 ];
			const rootMaxX = nodeData[ 4 ];
			const rootMaxY = nodeData[ 5 ];
			const rootMaxZ = nodeData[ 6 ];

			for ( const tri of tris ) {

				expect( rootMinX ).toBeLessThanOrEqual( tri.bMinX + 1e-6 );
				expect( rootMinY ).toBeLessThanOrEqual( tri.bMinY + 1e-6 );
				expect( rootMinZ ).toBeLessThanOrEqual( tri.bMinZ + 1e-6 );
				expect( rootMaxX ).toBeGreaterThanOrEqual( tri.bMaxX - 1e-6 );
				expect( rootMaxY ).toBeGreaterThanOrEqual( tri.bMaxY - 1e-6 );
				expect( rootMaxZ ).toBeGreaterThanOrEqual( tri.bMaxZ - 1e-6 );

			}

		} );

	} );

	describe( 'totalPower', () => {

		it( 'root totalPower equals sum of all triangle powers', () => {

			const powers = [ 2.5, 3.0, 1.0, 0.5, 7.0, 4.0 ];
			const tris = powers.map( ( p, i ) => makeEmissiveTri( i, i, 0, 0, p ) );

			const { nodeData } = builder.build( tris );

			const expectedPower = powers.reduce( ( sum, p ) => sum + p, 0 );
			expect( nodeData[ 3 ] ).toBeCloseTo( expectedPower );

		} );

		it( 'root totalPower is correct for large tree with splitting', () => {

			const tris = [];
			let expectedPower = 0;

			for ( let i = 0; i < 20; i ++ ) {

				const power = ( i + 1 ) * 0.5;
				expectedPower += power;
				tris.push( makeEmissiveTri( i, i * 10, 0, 0, power ) );

			}

			const { nodeData } = builder.build( tris );

			expect( nodeData[ 3 ] ).toBeCloseTo( expectedPower );

		} );

	} );

	describe( 'sortedPerm is valid permutation', () => {

		it( 'has the same length as input', () => {

			const tris = [];
			for ( let i = 0; i < 15; i ++ ) {

				tris.push( makeEmissiveTri( i, i * 3, 0, 0 ) );

			}

			const { sortedPerm } = builder.build( tris );

			expect( sortedPerm.length ).toBe( tris.length );

		} );

		it( 'contains every index exactly once', () => {

			const tris = [];
			for ( let i = 0; i < 20; i ++ ) {

				tris.push( makeEmissiveTri( i, i * 10 - 100, Math.random() * 50, Math.random() * 50 ) );

			}

			const { sortedPerm } = builder.build( tris );

			const seen = new Set();
			for ( let i = 0; i < sortedPerm.length; i ++ ) {

				seen.add( sortedPerm[ i ] );

			}

			expect( seen.size ).toBe( tris.length );

			for ( let i = 0; i < tris.length; i ++ ) {

				expect( seen.has( i ) ).toBe( true );

			}

		} );

	} );

	describe( '_nthElement', () => {

		it( 'partitions correctly around median', () => {

			const tris = [
				makeEmissiveTri( 0, 50, 0, 0 ),
				makeEmissiveTri( 1, 10, 0, 0 ),
				makeEmissiveTri( 2, 30, 0, 0 ),
				makeEmissiveTri( 3, 40, 0, 0 ),
				makeEmissiveTri( 4, 20, 0, 0 ),
			];

			const indices = new Int32Array( [ 0, 1, 2, 3, 4 ] );
			const k = 2; // median position

			builder._nthElement( indices, tris, 0, 5, k, 'cx' );

			// The element at position k should be the median value (30)
			const medianCx = tris[ indices[ k ] ].cx;
			expect( medianCx ).toBe( 30 );

			// All elements before k should have cx <= medianCx
			for ( let i = 0; i < k; i ++ ) {

				expect( tris[ indices[ i ] ].cx ).toBeLessThanOrEqual( medianCx );

			}

			// All elements after k should have cx >= medianCx
			for ( let i = k + 1; i < 5; i ++ ) {

				expect( tris[ indices[ i ] ].cx ).toBeGreaterThanOrEqual( medianCx );

			}

		} );

		it( 'handles already sorted input', () => {

			const tris = [
				makeEmissiveTri( 0, 1, 0, 0 ),
				makeEmissiveTri( 1, 2, 0, 0 ),
				makeEmissiveTri( 2, 3, 0, 0 ),
				makeEmissiveTri( 3, 4, 0, 0 ),
				makeEmissiveTri( 4, 5, 0, 0 ),
			];

			const indices = new Int32Array( [ 0, 1, 2, 3, 4 ] );
			const k = 2;

			builder._nthElement( indices, tris, 0, 5, k, 'cx' );

			expect( tris[ indices[ k ] ].cx ).toBe( 3 );

		} );

		it( 'works with a subrange', () => {

			const tris = [
				makeEmissiveTri( 0, 100, 0, 0 ),
				makeEmissiveTri( 1, 30, 0, 0 ),
				makeEmissiveTri( 2, 10, 0, 0 ),
				makeEmissiveTri( 3, 50, 0, 0 ),
				makeEmissiveTri( 4, 20, 0, 0 ),
				makeEmissiveTri( 5, 200, 0, 0 ),
			];

			const indices = new Int32Array( [ 0, 1, 2, 3, 4, 5 ] );

			// Partition only indices [1..5) around k=2
			builder._nthElement( indices, tris, 1, 5, 2, 'cx' );

			// Index 0 and 5 should be untouched
			expect( indices[ 0 ] ).toBe( 0 );
			expect( indices[ 5 ] ).toBe( 5 );

			// The element at k=2 within the subrange [1..5) should be median of {30,10,50,20} = 20 or 30
			const valAtK = tris[ indices[ 2 ] ].cx;
			const subValues = [ 30, 10, 50, 20 ].sort( ( a, b ) => a - b );
			expect( valAtK ).toBe( subValues[ 1 ] ); // 20

		} );

		// Keys read through a counter: a quadratic selection shows as reads growing with n.
		const counted = ( values ) => {

			const reads = { n: 0 };
			return { reads, tris: values.map( v => ( { get cx() {

				reads.n ++;
				return v;

			} } ) ) };

		};

		it( 'reads each key once when every key is equal', () => {

			const n = 20000, { tris, reads } = counted( new Array( n ).fill( 3 ) );
			const indices = Int32Array.from( { length: n }, ( _, i ) => i );
			builder._nthElement( indices, tris, 0, n, n >> 1, 'cx' );
			expect( reads.n ).toBeLessThanOrEqual( 2 * n );

		} );

		it( 'stays near n log n halving one key down to leaves, as the tree does along a long axis', () => {

			let seed = 7;
			const n = 80000, { tris, reads } = counted( Array.from( { length: n }, () => ( seed = ( seed * 1103515245 + 12345 ) >>> 0 ) / 2 ** 32 ) );
			const indices = Int32Array.from( { length: n }, ( _, i ) => i );
			const split = ( start, end ) => {

				if ( end - start <= 8 ) return;
				const mid = ( start + end ) >> 1;
				builder._nthElement( indices, tris, start, end, mid, 'cx' );
				for ( let i = start; i < end; i ++ ) expect( Math.sign( tris[ indices[ i ] ].cx - tris[ indices[ mid ] ].cx ) !== ( i < mid ? 1 : - 1 ) ).toBe( true );
				split( start, mid );
				split( mid, end );

			};

			split( 0, n );
			reads.n -= 2 * n * Math.log2( n / 8 ); // the checks' own reads, about
			expect( reads.n / ( n * Math.log2( n ) ) ).toBeLessThan( 3 );

		} );

		// Keys rising to the middle and falling again: a ring of emitters split across, or an organ pipe.
		it( 'stays near-linear on keys that peak in the middle of the range', () => {

			const n = 40000;
			for ( const key of [ i => Math.cos( 2 * Math.PI * i / n ), i => Math.min( i, n - i ) ] ) {

				const { tris, reads } = counted( Array.from( { length: n }, ( _, i ) => key( i ) ) );
				builder._nthElement( Int32Array.from( { length: n }, ( _, i ) => i ), tris, 0, n, n >> 1, 'cx' );
				expect( reads.n ).toBeLessThan( 8 * n );

			}

		} );

	} );

	describe( 'what sampling reads', () => {

		// Each node's range of sorted positions; leaves hold [start, start + count), inner nodes their children's.
		function ranges( nodeData, node = 0, out = new Map() ) {

			const o = node * 16;
			const range = nodeData[ o + 7 ] === 1
				? [ nodeData[ o + 8 ], nodeData[ o + 8 ] + nodeData[ o + 9 ] ]
				: [ ranges( nodeData, nodeData[ o + 8 ], out )[ 0 ], ranges( nodeData, nodeData[ o + 9 ], out )[ 1 ] ];
			out.set( node, range );
			return range;

		}

		let seed = 1;
		const random = () => ( seed = ( seed * 1103515245 + 12345 ) >>> 0 ) / 2 ** 32;
		beforeEach( () => {

			seed = 1;

		} );

		// Unit normals within `cap` radians of +Z (π: anywhere), scattered along `spread`.
		function scene( count, { cap = Math.PI, spread = [ 100, 10, 1 ], twoSided = () => false } = {} ) {

			return Array.from( { length: count }, ( _, i ) => {

				const cos = 1 - random() * ( 1 - Math.cos( cap ) ), sin = Math.sqrt( 1 - cos * cos ), phi = random() * 2 * Math.PI;
				const tri = makeEmissiveTri( i, random() * spread[ 0 ], random() * spread[ 1 ], random() * spread[ 2 ], 0.5 + random() );
				return { ...tri, nx: sin * Math.cos( phi ), ny: sin * Math.sin( phi ), nz: cos, twoSided: twoSided( i ) };

			} );

		}

		it( 'gives every triangle the root-to-leaf trail of the leaf that holds it', () => {

			for ( const spread of [[ 100, 10, 1 ], [ 1, 100, 10 ], [ 10, 1, 100 ]] ) {

				const tris = scene( 300, { spread } );
				const { nodeData, bitTrails } = builder.build( tris );
				let deepest = 0;
				for ( let i = 0; i < tris.length; i ++ ) {

					let node = 0, depth = 0;
					while ( nodeData[ node * 16 + 7 ] !== 1 ) node = nodeData[ node * 16 + 8 + ( ( bitTrails[ i ] >> depth ++ ) & 1 ) ];
					const start = nodeData[ node * 16 + 8 ];
					expect( i >= start && i < start + nodeData[ node * 16 + 9 ] ).toBe( true );
					deepest = Math.max( deepest, depth );

				}

				expect( deepest ).toBeGreaterThan( 4 );

			}

		} );

		it( 'splits along the centroids\' longest axis', () => {

			for ( const [ axis, spread ] of [[ 'cx', [ 100, 10, 1 ]], [ 'cy', [ 1, 100, 10 ]], [ 'cz', [ 10, 1, 100 ]]] ) {

				const tris = scene( 40, { spread } );
				const { nodeData, sortedPerm } = builder.build( tris );
				const [ , mid ] = ranges( nodeData, nodeData[ 8 ] );
				const left = Math.max( ...Array.from( sortedPerm.subarray( 0, mid ), i => tris[ i ][ axis ] ) );
				const right = Math.min( ...Array.from( sortedPerm.subarray( mid ), i => tris[ i ][ axis ] ) );
				expect( left ).toBeLessThanOrEqual( right );

			}

		} );

		// Every direction a triangle under a node emits into lies inside the node's cone; a two-sided one's is the sphere.
		function expectConesHold( tris, { nodeData, nodeCount, sortedPerm } ) {

			const range = new Map();
			ranges( nodeData, 0, range );
			for ( let node = 0; node < nodeCount; node ++ ) {

				const o = node * 16, cosO = nodeData[ o + 15 ];
				const [ ax, ay, az ] = [ nodeData[ o + 12 ], nodeData[ o + 13 ], nodeData[ o + 14 ] ];
				expect( Math.hypot( ax, ay, az ) ).toBeCloseTo( 1, 5 );
				const [ start, end ] = range.get( node );
				for ( let i = start; i < end; i ++ ) {

					const t = tris[ sortedPerm[ i ] ];
					if ( t.twoSided ) expect( cosO ).toBe( - 1 );
					else expect( ax * t.nx + ay * t.ny + az * t.nz ).toBeGreaterThanOrEqual( cosO - 1e-5 );

				}

			}

		}

		// Unions taken two at a time widen up the tree; a cone about a node's own mean normal does not (it has no exact
		// bound against the spread: 1.15× holds for this seed).
		it( 'bounds the directions every triangle below a node faces, about as tightly as they spread', () => {

			for ( const cap of [ 0.05, 0.35, 1.2 ] ) {

				const tris = scene( 200, { cap } );
				const tree = builder.build( tris );
				expectConesHold( tris, tree );
				expect( Math.acos( tree.nodeData[ 15 ] ) ).toBeLessThanOrEqual( 1.15 * cap );

			}

			// Two directions 60° apart: the cone between them, 30° wide.
			const two = [ 0, Math.PI / 3 ].map( ( a, i ) => ( { ...makeEmissiveTri( i, i, 0, 0 ), nx: Math.sin( a ), ny: 0, nz: Math.cos( a ), twoSided: false } ) );
			const { nodeData } = builder.build( two );
			expect( nodeData[ 15 ] ).toBeCloseTo( Math.cos( Math.PI / 6 ), 6 );
			[ Math.sin( Math.PI / 6 ), 0, Math.cos( Math.PI / 6 ) ].forEach( ( v, k ) => expect( nodeData[ 12 + k ] ).toBeCloseTo( v, 6 ) );

			const anywhere = scene( 200 );
			expectConesHold( anywhere, builder.build( anywhere ) );

		} );

		// Cones a hair apart read as parallel to rounding, and their union was the whole sphere.
		it( 'keeps a gently curved panel\'s cones as narrow as its bend', () => {

			const tris = [];
			for ( let i = 0; i < 64; i ++ ) for ( let j = 0; j < 16; j ++ ) {

				const a = 0.5 * ( ( i + 0.5 ) / 64 - 0.5 );
				tris.push( { ...makeEmissiveTri( tris.length, 10 * Math.sin( a ), j * 0.1, 10 * Math.cos( a ) ), nx: Math.sin( a ), ny: 0, nz: Math.cos( a ), twoSided: false } );

			}

			const tree = builder.build( tris );
			expectConesHold( tris, tree );
			for ( let node = 0; node < tree.nodeCount; node ++ ) expect( Math.acos( tree.nodeData[ node * 16 + 15 ] ) ).toBeLessThan( 0.26 );

		} );

		// Seven faces up and one 0.6 rad off: the mean leans to the seven (a 0.53 rad cone), the union splits the gap.
		it( 'keeps the union where it is the tighter cone', () => {

			const tris = Array.from( { length: 8 }, ( _, i ) => ( { ...makeEmissiveTri( i, i, 0, 0 ), nx: i ? 0 : Math.sin( 0.6 ), ny: 0, nz: i ? 1 : Math.cos( 0.6 ), twoSided: false } ) );
			const tree = builder.build( tris );
			expectConesHold( tris, tree );
			expect( tree.nodeData[ 15 ] ).toBeCloseTo( Math.cos( 0.3 ), 6 );

		} );

		it( 'covers the sphere for two-sided triangles and for opposite faces', () => {

			const tris = scene( 120, { cap: 0.3, twoSided: i => i % 37 === 0 } );
			expectConesHold( tris, builder.build( tris ) );

			const pair = [ 1, - 1 ].map( ( z, i ) => ( { ...makeEmissiveTri( i, i, 0, 0 ), nx: 0, ny: 0, nz: z, twoSided: false } ) );
			const tree = builder.build( pair );
			expectConesHold( pair, tree );
			expect( tree.nodeData[ 15 ] ).toBeLessThanOrEqual( 0 );

		} );

	} );

} );

// ── A tree refit after emission alone changed (EmissiveTriangleBuilder.refitLightPowers) ──

describe( 'light tree refit', () => {

	// 300 random triangles over three emitting materials, as packed records (20 lanes, material at 18, mesh at 19).
	const records = ( () => {

		let seed = 11;
		const r = () => ( seed = ( seed * 16807 ) % 2147483647 ) / 2147483647;
		const data = new Uint32Array( 300 * 20 ), f = new Float32Array( data.buffer );
		for ( let i = 0; i < 300; i ++ ) {

			const [ x, y, z ] = [ r() * 10, r() * 10, r() * 10 ];
			for ( const [ k, [ dx, dy, dz ]] of [[ 0, [ 0, 0, 0 ]], [ 4, [ r(), 0, r() ]], [ 8, [ 0, r(), r() ]]] ) {

				f[ i * 20 + k ] = x + dx; f[ i * 20 + k + 1 ] = y + dy; f[ i * 20 + k + 2 ] = z + dz;

			}

			data[ i * 20 + 18 ] = i % 3;
			data[ i * 20 + 19 ] = i % 5;

		}

		return data;

	} )();
	const materials = ( intensity ) => [
		{ emissive: { r: 1, g: 0.5, b: 0.25 }, emissiveIntensity: 2 },
		{ emissive: { r: 0.2, g: 0.9, b: 0.3 }, emissiveIntensity: intensity },
		{ emissive: { r: 1, g: 1, b: 1 }, emissiveIntensity: 0.5 },
	];
	// Material 1 as if under an emission map averaging ½: its triangles weigh half in the tree (`power`), not the CDF.
	const mapped = ( builder ) => {

		for ( const tri of builder.emissiveTriangles ) if ( tri.materialIndex === 1 ) {

			tri.mapScale = 0.5;
			tri.power = tri.flatPower * 0.5;

		}

	};

	const built = ( intensity ) => {

		const builder = new EmissiveTriangleBuilder();
		builder.extractEmissiveTriangles( records, materials( intensity ), 300 );
		mapped( builder );
		builder.createEmissiveRawData();
		builder.buildLightBVH();
		return builder;

	};

	it( 'keeps the tree and brings its powers to what a fresh build gives', () => {

		const builder = built( 3 );
		const trails = builder.emissiveBitTrailMap.slice();
		const edited = materials( 7 );
		builder.updateMaterialEmissive( 1, edited[ 1 ], records, edited, 300 );
		expect( builder.refitLightPowers() ).toBe( true );
		const fresh = built( 7 );

		const a = builder.lightBVHNodeData, b = fresh.lightBVHNodeData;
		expect( builder.lightBVHNodeCount ).toBe( fresh.lightBVHNodeCount );
		let worst = 0;
		for ( let node = 0; node < fresh.lightBVHNodeCount; node ++ ) {

			for ( let k = 0; k < 16; k ++ ) {

				const i = node * 16 + k;
				// The shape, boxes and cones exactly; a leaf's power summed in the build's order, exactly.
				if ( k !== 3 || b[ node * 16 + 7 ] === 1 ) expect( a[ i ] ).toBe( b[ i ] );
				else worst = Math.max( worst, Math.abs( a[ i ] / b[ i ] - 1 ) );

			}

		}

		expect( worst ).toBeLessThan( 1e-6 );
		expect( Array.from( builder.emissiveTriangleData ) ).toEqual( Array.from( fresh.emissiveTriangleData ) );
		expect( Array.from( builder.cdfArray ) ).toEqual( Array.from( fresh.cdfArray ) );
		expect( builder.totalEmissivePower ).toBe( fresh.totalEmissivePower );
		// The bit-trail map is the shape's alone: not rebuilt, the one in the light buffer stays right.
		expect( builder.emissiveBitTrailMap ).toBeNull();
		expect( Array.from( fresh.emissiveBitTrailMap ) ).toEqual( Array.from( trails ) );

	} );

	it( 'leaves the bit-trail map in the light buffer, unsent, when nothing before it changed size, and carries it on a regrow', () => {

		// A stage with only what the light buffer's rebuild reads: 8 material floats, 4 node and 8 emitter floats.
		const stage = {
			_materialFloats: 8, _pendingMaterials: new Float32Array( 8 ).fill( 1 ), lightStorageAttr: null, lightStorageNode: {},
			lightVec4Offset: {}, emissiveVec4Offset: {}, reverseMapVec4Offset: {}, lightBVHNodeCount: { value: 1 },
			_lbvhDataCache: new Float32Array( 4 ).fill( 2 ), _emissiveDataCache: new Float32Array( 8 ).fill( 3 ),
			_bitTrailMapCache: Float32Array.from( [ 5, 6, 7 ] ), _bitTrailOffset: 0, _bitTrailLength: 0,
		};
		const rebuild = () => PathTracerStage.prototype._rebuildLightBuffer.call( stage );
		rebuild();
		const first = stage.lightStorageAttr;
		expect( Array.from( first.array.slice( 20, 23 ) ) ).toEqual( [ 5, 6, 7 ] );

		// A refit: new powers, no new map.
		stage._lbvhDataCache = new Float32Array( 4 ).fill( 9 );
		first.clearUpdateRanges();
		rebuild();
		expect( stage.lightStorageAttr ).toBe( first );
		expect( Array.from( first.array.slice( 20, 23 ) ) ).toEqual( [ 5, 6, 7 ] );
		expect( first.updateRanges.at( - 1 ) ).toEqual( { start: 8, count: 12 } );
		expect( stage._bitTrailLength ).toBe( 3 );

		// The material block grows: a new buffer, the map carried over behind the new offsets.
		stage._materialFloats = 16;
		stage._pendingMaterials = new Float32Array( 16 ).fill( 1 );
		rebuild();
		expect( stage.lightStorageAttr ).not.toBe( first );
		expect( Array.from( stage.lightStorageAttr.array.slice( 28, 31 ) ) ).toEqual( [ 5, 6, 7 ] );

	} );

	it( 'refits nothing once the emitters, their places or the hidden set changed since the build', () => {

		const rescanned = built( 3 );
		rescanned.extractEmissiveTriangles( records, materials( 3 ), 300 );
		expect( rescanned.refitLightPowers() ).toBe( false );

		const hidden = built( 3 );
		hidden.setHiddenMeshes( new Set( [ 2 ] ) );
		expect( hidden.refitLightPowers() ).toBe( false );

		const moved = built( 3 );
		moved.refreshTransforms( records, { placementRunOf: () => null } );
		expect( moved.refitLightPowers() ).toBe( false );

		// An emitter gained: the update rescans, and nothing is refitted.
		const gained = built( 3 );
		const dark = materials( 3 );
		dark[ 2 ].emissiveIntensity = 0;
		gained.extractEmissiveTriangles( records, dark, 300 );
		gained.buildLightBVH();
		gained.updateMaterialEmissive( 2, materials( 3 )[ 2 ], records, materials( 3 ), 300 );
		expect( gained.refitLightPowers() ).toBe( false );

	} );

} );
