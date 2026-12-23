import { describe, it, expect } from 'vitest';
import { MeshPhysicalMaterial } from 'three';
import {
	conductorReflectance, edgeTintOf, metalReflectance, artisticIndex, artisticEdgeTint, setMetalEdgeTint, EDGE_COSINE,
} from '@/core/addons/archives/pbrt/MetalFresnel.js';

// n and k of measured metals near 550 nm, and one channel of a pbrt rgb conductor.
const METALS = { pbrt: [ 4.2775, 3.4912 ], chrome: [ 3.18, 3.31 ], iron: [ 2.95, 2.93 ], tungsten: [ 3.5, 2.7 ], titanium: [ 1.9, 2.6 ], aluminium: [ 0.96, 6.69 ], gold: [ 0.43, 2.45 ], silver: [ 0.06, 3.6 ] };
const worst = ( f, g ) => Math.max( ...Array.from( { length: 200 }, ( _, i ) => Math.abs( f( ( i + 0.5 ) / 200 ) - g( ( i + 0.5 ) / 200 ) ) ) );

describe( 'metal Fresnel', () => {

	it( 'is ((n − 1)² + k²) / ((n + 1)² + k²) head on and 1 at grazing', () => {

		for ( const [ n, k ] of Object.values( METALS ) ) {

			expect( conductorReflectance( n, k, 1 ) ).toBeCloseTo( ( ( n - 1 ) ** 2 + k * k ) / ( ( n + 1 ) ** 2 + k * k ), 12 );
			expect( conductorReflectance( n, k, 0 ) ).toBeCloseTo( 1, 12 );

		}

		expect( conductorReflectance( 0, 0, 1 ) ).toBe( 1 ); // the terms are 0 / 0 there

	} );

	it( 'is a dielectric\'s without absorption', () => {

		// n 1.5 at 60°: Rs 0.17727, Rp 0.00176.
		expect( conductorReflectance( 1.5, 0, 0.5 ) ).toBeCloseTo( 0.0892, 4 );

	} );

	it( 'follows the measured curve far closer than Schlick', () => {

		for ( const [ name, [ n, k ]] of Object.entries( METALS ) ) {

			const exact = ( c ) => conductorReflectance( n, k, c ), f0 = exact( 1 ), tint = edgeTintOf( f0, exact( EDGE_COSINE ) );
			expect( metalReflectance( f0, tint, 1 ), name ).toBeCloseTo( f0, 12 );
			expect( metalReflectance( f0, tint, EDGE_COSINE ), name ).toBeCloseTo( exact( EDGE_COSINE ), 12 );
			const tinted = worst( ( c ) => metalReflectance( f0, tint, c ), exact ), plain = worst( ( c ) => metalReflectance( f0, 1, c ), exact );
			expect( tinted, name ).toBeLessThan( 0.05 );
			expect( tinted, name ).toBeLessThan( plain * 0.7 );

		}

	} );

	it( 'an artistic index reflects its reflectivity head on, its edge colour dimming the edge', () => {

		for ( const r of [ 0.1, 0.5, 0.9 ] ) for ( const edge of [ 0, 0.5, 1 ] ) {

			const [ n, k ] = artisticIndex( r, edge );
			expect( conductorReflectance( n, k, 1 ) ).toBeCloseTo( r, 10 );

		}

		expect( artisticEdgeTint( 0.8, 0 ) ).toBeLessThan( artisticEdgeTint( 0.8, 1 ) );
		expect( Number.isFinite( artisticEdgeTint( 1, 1 ) ) ).toBe( true );
		expect( Number.isFinite( artisticEdgeTint( 0, 0 ) ) ).toBe( true );

	} );

	it( 'leaves a material alone under a white tint', () => {

		const material = new MeshPhysicalMaterial();
		setMetalEdgeTint( material, [ 1, 0.999, 1.001 ] );
		expect( material.metalEdgeTint ).toBeUndefined();
		expect( material.specularColor.toArray() ).toEqual( [ 1, 1, 1 ] );
		setMetalEdgeTint( material, [ 0.9, 1, 1 ] );
		expect( material.metalEdgeTint ).toBe( true );
		expect( material.specularColor.toArray() ).toEqual( [ 0.9, 1, 1 ] );

	} );

} );
