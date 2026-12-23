import { describe, it, expect } from 'vitest';
import { loadPBRTScene } from '@/core/addons/archives/pbrt/index.js';
import { conductorReflectance, metalReflectance } from '@/core/addons/archives/pbrt/MetalFresnel.js';

const enc = new TextEncoder();

async function materials( ...world ) {

	const { group } = await loadPBRTScene( {
		vfs: { 'scene.pbrt': enc.encode( `LookAt 0 0 5  0 0 0  0 1 0\nCamera "perspective"\nWorldBegin\n${world.map( ( m ) => `AttributeBegin\n${m}\nShape "sphere"\nAttributeEnd` ).join( '\n' )}\n` ) },
		plyParser: () => null,
		imageFromBytes: async () => null,
	} );
	const out = [];
	group.traverse( ( o ) => o.isMesh && out.push( o.material ) );
	return out;

}

const reflectance = ( mat, cos ) => mat.color.toArray().map( ( f0, c ) => metalReflectance( f0, mat.specularColor.toArray()[ c ], cos ) );

describe( 'pbrt conductors toward their edge', () => {

	it( 'follow the Fresnel of an rgb eta and k', async () => {

		const eta = [ 4.277513, 3.513154, 2.761126 ], k = [ 3.491184, 2.889358, 3.111696 ];
		const [ mat ] = await materials( `Material "conductor" "rgb eta" [ ${eta.join( ' ' )} ] "rgb k" [ ${k.join( ' ' )} ]` );
		expect( mat.metalEdgeTint ).toBe( true );
		for ( const deg of [ 0, 40, 60, 70, 82 ] ) {

			const cos = Math.cos( deg * Math.PI / 180 );
			reflectance( mat, cos ).forEach( ( v, c ) => expect( Math.abs( v - conductorReflectance( eta[ c ], k[ c ], cos ) ), `${deg}° ${'rgb'[ c ]}` ).toBeLessThan( 0.025 ) );

		}

	} );

	it( 'take a plain reflectance as pbrt does, η 1 and k from it', async () => {

		const [ mat ] = await materials( 'Material "conductor" "rgb reflectance" [ 0.2 0.5 0.8 ]' );
		const cos = 1 / 7;
		reflectance( mat, cos ).forEach( ( v, c ) => {

			const r = [ 0.2, 0.5, 0.8 ][ c ];
			expect( v ).toBeCloseTo( conductorReflectance( 1, 2 * Math.sqrt( r / ( 1 - r ) ), cos ), 6 );

		} );

	} );

	it( 'read named metals from their table and sampled spectra by the same integral', async () => {

		const flat = ( v ) => `[ 400 ${v} 700 ${v} ]`;
		const [ copper, plain, aluminium, steady ] = await materials(
			'Material "conductor"',
			'Material "conductor" "spectrum eta" "metal-Cu-eta" "spectrum k" "metal-Cu-k"',
			'Material "coatedconductor" "spectrum conductor.eta" "metal-Al-eta" "spectrum conductor.k" "metal-Al-k"',
			`Material "conductor" "spectrum eta" ${flat( 3.18 )} "spectrum k" ${flat( 3.31 )}`,
		);
		expect( copper.specularColor.toArray() ).toEqual( [ 0.9864, 0.9523, 0.9526 ] );
		expect( plain.specularColor.toArray() ).toEqual( copper.specularColor.toArray() );
		expect( aluminium.specularColor.toArray() ).toEqual( [ 0.8798, 0.9082, 0.9341 ] );
		expect( aluminium.clearcoat ).toBe( 1 );
		reflectance( steady, 1 / 7 ).forEach( ( v ) => expect( v ).toBeCloseTo( conductorReflectance( 3.18, 3.31, 1 / 7 ), 2 ) );

	} );

	it( 'keep metals of one colour and other edges apart, and a diffuse without one', async () => {

		// Both 0.5 head on: η 1 with k 2, and η 3 with the k that gives 0.5 too.
		const r = 0.5, n = 3, k = Math.sqrt( ( r * ( n + 1 ) ** 2 - ( n - 1 ) ** 2 ) / ( 1 - r ) );
		const [ a, b, diffuse ] = await materials(
			'Material "conductor" "rgb eta" [ 1 1 1 ] "rgb k" [ 2 2 2 ]',
			`Material "conductor" "rgb eta" [ ${n} ${n} ${n} ] "rgb k" [ ${k} ${k} ${k} ]`,
			'Material "diffuse" "rgb reflectance" [ 0.5 0.5 0.5 ]',
		);
		expect( a.color.r ).toBeCloseTo( b.color.r, 6 );
		expect( a ).not.toBe( b );
		expect( b.specularColor.r ).toBeLessThan( 0.8 );
		expect( diffuse.metalEdgeTint ).toBeUndefined();

	} );

	it( 'bring their edge to a mix by the metal each side has', async () => {

		const named = ( name, body ) => `MakeNamedMaterial "${name}" "string type" ${body}`;
		const steel = '"conductor" "rgb eta" [ 3.18 3.18 3.18 ] "rgb k" [ 3.31 3.31 3.31 ]';
		const [ , mixed, both ] = await materials(
			named( 'steel', steel ) + '\n' + named( 'copper', '"conductor"' ) + '\n' + named( 'paint', '"diffuse"' ) + '\nNamedMaterial "steel"',
			'Material "mix" "string materials" [ "paint" "steel" ] "float amount" 0.25',
			'Material "mix" "string materials" [ "copper" "steel" ] "float amount" 0.25',
		);
		const [ alone ] = await materials( `Material ${steel}` );
		expect( mixed.metalEdgeTint ).toBe( true );
		expect( mixed.specularColor.r ).toBeCloseTo( alone.specularColor.r, 6 );
		expect( both.specularColor.r ).toBeCloseTo( 0.9864 * 0.75 + alone.specularColor.r * 0.25, 6 );

	} );

} );
