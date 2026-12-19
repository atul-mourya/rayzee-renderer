import { describe, it, expect, vi } from 'vitest';
import { DataTexture, LinearFilter, MeshStandardMaterial, MeshBasicMaterial, MeshPhongMaterial, NearestFilter, SRGBColorSpace, Texture } from 'three';
import { MTLLoader } from 'three/addons/loaders/MTLLoader.js';
import { TextureCreator, withAlphaFrom, holdImages, releaseImages } from '@/core/materials/TextureCreator.js';
import { GeometryExtractor, deriveAlphaMode } from '@/core/scene/GeometryExtractor.js';
import { textureTransformSlots } from '@/core/materials/MaterialDataManager.js';
import { isNearest, withWrapCodes } from '@/core/materials/MaterialPacking.js';
import { IssueLog, ISSUE_CODES } from '@/core/EngineIssues.js';

// A texture whose texel ( x, y ), rows as stored, is texel( x, y ); stored as TextureLoader's are (flipY).
function image( width, height, texel, { flipY = true } = {} ) {

	const data = new Uint8Array( width * height * 4 );
	for ( let i = 0; i < width * height; i ++ ) data.set( texel( i % width, Math.floor( i / width ) ), i * 4 );
	const texture = new DataTexture( data, width, height );
	texture.flipY = flipY;
	return texture;

}

const colour = ( alpha = () => 255 ) => Object.assign( image( 2, 2, ( x, y ) => [ 200, 100, 50, alpha( x, y ) ] ), { colorSpace: SRGBColorSpace } );
// Green clear in the left column; red and blue say the opposite, so only green can pass.
const leftClear = () => image( 2, 2, ( x ) => ( x === 0 ? [ 255, 0, 255, 255 ] : [ 0, 255, 0, 255 ] ) );

async function pixelsOf( texture ) {

	await holdImages( [ texture ] );
	const data = Array.from( texture.image.data );
	releaseImages( [ texture ] );
	return data;

}

const alphas = ( data ) => data.filter( ( _, i ) => i % 4 === 3 );
const colorWithAlphaMap = ( material ) => withAlphaFrom( material.map, material.alphaMap, 1 );

describe( 'alpha maps', () => {

	it( 'multiply their green into the colour map\'s alpha, decoded only while packed', async () => {

		const material = new MeshStandardMaterial( { map: colour( ( x, y ) => ( x === 1 && y === 1 ? 128 : 255 ) ), alphaMap: leftClear(), transparent: true } );
		const merged = colorWithAlphaMap( material );

		expect( merged.image.data ).toBeNull();
		expect( colorWithAlphaMap( material ) ).toBe( merged );
		expect( [ merged.flipY, merged.colorSpace ] ).toEqual( [ true, SRGBColorSpace ] );

		const data = await pixelsOf( merged );
		expect( data.slice( 0, 3 ) ).toEqual( [ 200, 100, 50 ] );
		expect( alphas( data ) ).toEqual( [ 0, 255, 0, 128 ] );
		expect( merged.image.data ).toBeNull();

	} );

	it( 'reach the texture arrays through the packer', async () => {

		const material = new MeshStandardMaterial( { map: colour(), alphaMap: leftClear(), transparent: true } );
		const packed = await new TextureCreator().createTexturesToDataTexture( [ colorWithAlphaMap( material ) ], { srgbPool: true } );

		// The layer is padded to the bucket's size: clear down its left edge, solid down its right.
		const { data, width, height } = packed.image;
		const alpha = ( x, y ) => data[ ( y * width + x ) * 4 + 3 ];
		expect( [ alpha( 0, 0 ), alpha( 0, height - 1 ), alpha( width - 1, 0 ), alpha( width - 1, height - 1 ) ] ).toEqual( [ 0, 0, 255, 255 ] );

	} );

	it( 'line up with a colour map stored the other way up, at the larger size, an sRGB one decoded', async () => {

		const map = Object.assign( image( 4, 4, () => [ 9, 9, 9, 255 ] ), { flipY: false } );
		const upright = image( 2, 2, ( _, y ) => [ 0, y === 0 ? 255 : 0, 0, 255 ] );
		const merged = colorWithAlphaMap( new MeshStandardMaterial( { map, alphaMap: upright } ) );

		expect( [ merged.image.width, merged.image.height, merged.flipY ] ).toEqual( [ 4, 4, false ] );
		const rows = alphas( await pixelsOf( merged ) ).filter( ( _, i ) => i % 4 === 0 );
		expect( rows[ 0 ] ).toBe( 0 );
		expect( rows[ 3 ] ).toBe( 255 );

		const grey = Object.assign( image( 1, 1, () => [ 0, 128, 0, 255 ] ), { colorSpace: SRGBColorSpace } );
		expect( alphas( await pixelsOf( colorWithAlphaMap( new MeshStandardMaterial( { map: colour(), alphaMap: grey } ) ) ) ) ).toEqual( [ 55, 55, 55, 55 ] );

	} );

	it( 'read a decoded colour map as it is where no read can be exact (Safari): no straight copy made', async () => {

		class Bitmap {

			width = 2;
			height = 2;
			close() {}

		}

		vi.stubGlobal( 'ImageBitmap', Bitmap );
		vi.stubGlobal( 'navigator', {} );
		// A 2D canvas and no WebGL2: neither check can pass.
		vi.stubGlobal( 'OffscreenCanvas', class {

			getContext( kind ) {

				return kind === '2d' ? { drawImage() {}, getImageData: ( x, y, w, h ) => ( { data: new Uint8ClampedArray( w * h * 4 ).fill( 255 ) } ) } : null;

			}

		} );
		const copies = vi.fn();
		vi.stubGlobal( 'createImageBitmap', copies );
		try {

			const map = Object.assign( new Texture( new Bitmap() ), { colorSpace: SRGBColorSpace } );
			const data = await pixelsOf( colorWithAlphaMap( new MeshStandardMaterial( { map, alphaMap: leftClear() } ) ) );
			expect( alphas( data ) ).toEqual( [ 0, 255, 0, 255 ] );
			expect( copies ).not.toHaveBeenCalled();

		} finally {

			vi.unstubAllGlobals();

		}

	} );

	it( 'keep a nearest map sharp, its texels whole at the larger size, and the same map placed smooth apart', async () => {

		// Marked a decoded image: a DataTexture's own nearest is read linear.
		const filtered = ( texture, filter ) => Object.assign( texture, { magFilter: filter, userData: { __rayzeeImage: true } } );
		const sharp = filtered( image( 2, 2, ( x ) => ( x === 0 ? [ 0, 0, 0, 255 ] : [ 200, 200, 200, 255 ] ) ), NearestFilter );
		const smooth = filtered( sharp.clone(), LinearFilter );
		const solid = image( 4, 4, () => [ 255, 255, 255, 255 ] );
		const reds = ( data ) => data.filter( ( _, i ) => i % 4 === 0 ).slice( 0, 4 );

		const merged = withAlphaFrom( sharp, solid, 1 );
		expect( isNearest( merged ) ).toBe( true );
		expect( reds( await pixelsOf( merged ) ) ).toEqual( [ 0, 0, 200, 200 ] );

		const blended = withAlphaFrom( smooth, solid, 1 );
		expect( blended ).not.toBe( merged );
		expect( isNearest( blended ) ).toBe( false );
		expect( reds( await pixelsOf( blended ) ) ).toEqual( [ 0, 50, 150, 200 ] );

		// A nearest alpha map's texels stay whole under a smooth colour map.
		const grid = filtered( leftClear(), NearestFilter );
		const cut = withAlphaFrom( filtered( image( 4, 4, () => [ 9, 9, 9, 255 ] ), LinearFilter ), grid, 1 );
		expect( isNearest( cut ) ).toBe( false );
		expect( alphas( await pixelsOf( cut ) ).slice( 0, 4 ) ).toEqual( [ 0, 0, 255, 255 ] );

	} );

	it( 'make a white colour map placed as the alpha map where there is none', async () => {

		const alphaMap = leftClear();
		alphaMap.repeat.set( 3, 3 );
		const material = new MeshStandardMaterial( { alphaMap, transparent: true } );
		const extractor = new GeometryExtractor();
		const packed = extractor.createMaterialObject( material );
		const merged = extractor.maps[ packed.map ];

		expect( merged ).toBe( colorWithAlphaMap( material ) );
		expect( packed.alphaMode ).toBe( 2 );
		alphaMap.updateMatrix();
		expect( Array.from( packed.mapMatrix ) ).toEqual( withWrapCodes( alphaMap.matrix.elements, alphaMap ) );
		expect( packed.mapMatrix[ 0 ] ).toBe( 3 );
		expect( textureTransformSlots( material, alphaMap ) ).toEqual( [ 'map' ] );
		expect( await pixelsOf( merged ) ).toEqual( [ 255, 255, 255, 0, 255, 255, 255, 255, 255, 255, 255, 0, 255, 255, 255, 255 ] );

	} );

	it( 'take the colour map\'s slots, its emission\'s too, and follow edits of its placement', () => {

		const map = colour();
		const material = new MeshBasicMaterial( { map, alphaMap: leftClear() } );
		const extractor = new GeometryExtractor();
		const packed = extractor.createMaterialObject( material );

		expect( extractor.maps[ packed.map ] ).toBe( colorWithAlphaMap( material ) );
		expect( extractor.emissiveMaps[ packed.emissiveMap ] ).toBe( colorWithAlphaMap( material ) );
		expect( textureTransformSlots( material, map ) ).toEqual( [ 'map', 'emissiveMap' ] );
		expect( packed.alphaMode ).toBe( 0 ); // three.js shows alpha only on a transparent or cut-out material

	} );

	it( 'say once when the alpha map is placed otherwise than the colour map', () => {

		const issues = new IssueLog();
		const material = new MeshStandardMaterial( { name: 'fence', map: colour(), alphaMap: leftClear(), alphaTest: 0.5 } );
		material.alphaMap.repeat.set( 2, 2 );
		const extractor = new GeometryExtractor( { issues } );
		extractor.createMaterialObject( material );
		extractor.createMaterialObject( material );

		expect( issues.list ).toHaveLength( 1 );
		expect( issues.list[ 0 ] ).toMatchObject( { code: ISSUE_CODES.ASSET_PARAMETERS_IGNORED, severity: 'warning', detail: { entry: 'fence', approximated: { alphaMap: 1 } } } );
		expect( extractor.maps[ 0 ] ).toBe( colorWithAlphaMap( material ) );

	} );

	it( 'carry a Phong material\'s specular map, whose red is its strength', async () => {

		const specularMap = leftClear();
		const material = new MeshPhongMaterial( { map: colour(), specularMap } );
		const extractor = new GeometryExtractor();
		const packed = extractor.createMaterialObject( material );
		const strength = extractor.specularIntensityMaps[ packed.specularIntensityMap ];

		expect( strength ).toBe( withAlphaFrom( null, specularMap, 0 ) );
		expect( extractor.maps[ packed.map ] ).toBe( material.map );
		expect( alphas( await pixelsOf( strength ) ) ).toEqual( [ 255, 0, 255, 0 ] );
		expect( new GeometryExtractor().createMaterialObject( new MeshStandardMaterial( { specularMap } ) ).specularIntensityMap ).toBe( - 1 );

	} );

	it( 'cut out an OBJ material\'s map_d', async () => {

		const files = { 'leaf.png': colour(), 'leaf_alpha.png': leftClear() };
		const creator = new MTLLoader().parse( 'newmtl leaf\nKd 1 1 1\nmap_Kd leaf.png\nmap_d leaf_alpha.png\n', '' );
		creator.loadTexture = ( url ) => files[ url ];
		const material = creator.create( 'leaf' );

		expect( [ material.alphaMap, material.transparent ] ).toEqual( [ files[ 'leaf_alpha.png' ], true ] );
		expect( deriveAlphaMode( material ) ).toBe( 2 );
		const extractor = new GeometryExtractor();
		const packed = extractor.createMaterialObject( material );
		expect( alphas( await pixelsOf( extractor.maps[ packed.map ] ) ) ).toEqual( [ 0, 255, 0, 255 ] );

	} );

} );
