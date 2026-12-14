import { describe, it, expect, vi, afterEach } from 'vitest';
import { DataTexture } from 'three';
vi.mock( '@/lib/appProxy', () => ( { getApp: () => null } ) );
import { PolyHavenMaterialLoader } from '@/services/PolyHavenMaterialLoader';
import { GeometryExtractor } from '@/core/scene/GeometryExtractor.js';
import { holdImages, releaseImages } from '@/core/materials/TextureCreator.js';

// What loadTexture hands back, downloads aside: flipY off.
const texture = ( texels ) => Object.assign( new DataTexture( Uint8Array.from( texels.flat() ), texels.length, 1 ), { flipY: false } );

describe( 'PolyHaven opacity maps', () => {

	afterEach( () => vi.restoreAllMocks() );

	it( 'cut the surface out as three.js shows it', async () => {

		const maps = {
			map: texture( [[ 90, 120, 30, 255 ], [ 90, 120, 30, 255 ]] ),
			alphaMap: texture( [[ 0, 0, 0, 255 ], [ 255, 255, 255, 255 ]] ),
		};
		vi.spyOn( console, 'log' ).mockImplementation( () => {} );
		vi.spyOn( PolyHavenMaterialLoader, 'loadTexture' ).mockImplementation( async ( url ) => maps[ url ] );

		const material = await PolyHavenMaterialLoader.createThreeJSMaterial( {
			name: 'Leaves', assetId: 'leaves', transparent: true,
			textureFiles: { map: { url: 'map', resolution: '1k' }, alphaMap: { url: 'alphaMap', resolution: '1k' } },
		} );
		const extractor = new GeometryExtractor();
		const packed = extractor.createMaterialObject( material );
		const merged = extractor.maps[ packed.map ];

		expect( packed.alphaMode ).toBe( 2 );
		await holdImages( [ merged ] );
		expect( Array.from( merged.image.data ) ).toEqual( [ 90, 120, 30, 0, 90, 120, 30, 255 ] );
		releaseImages( [ merged ] );

	} );

} );
