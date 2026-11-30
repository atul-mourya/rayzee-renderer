import { describe, it, expect, vi, beforeEach } from 'vitest';
import { MeshStandardMaterial, Texture } from 'three';

globalThis.window = globalThis.window || {};
const _ls = new Map();
globalThis.localStorage = globalThis.localStorage || {
	getItem: k => _ls.get( k ) ?? null,
	setItem: ( k, v ) => _ls.set( k, String( v ) ),
	removeItem: k => _ls.delete( k ),
	clear: () => _ls.clear(),
};
globalThis.window.localStorage = globalThis.localStorage;
globalThis.matchMedia = globalThis.matchMedia
	|| ( () => ( { matches: false, addEventListener() {}, removeEventListener() {} } ) );

vi.mock( '@/lib/appProxy.js', () => {

	let _app = null;
	return {
		getApp: () => _app,
		setApp: a => {

			_app = a;

		},
		subscribeApp: vi.fn( () => () => {} ),
		__setMockApp: a => {

			_app = a;

		},
	};

} );

// The shader's getTransformedUV over the 8 floats the engine keeps.
const shaderUV = ( e, [ u, v ] ) => [ e[ 0 ] * u + e[ 3 ] * v + e[ 6 ], e[ 1 ] * u + e[ 4 ] * v + e[ 7 ] ].map( ( x ) => Number( x.toFixed( 6 ) ) );

let store, setTextureTransform, material;

beforeEach( async () => {

	store = await import( '@/store' );
	setTextureTransform = vi.fn();
	const proxy = await import( '@/lib/appProxy.js' );
	proxy.__setMockApp( { setTextureTransform, setMaterialProperty: vi.fn(), reset: vi.fn() } );
	const shared = new Texture();
	material = new MeshStandardMaterial( { map: new Texture(), roughnessMap: shared, metalnessMap: shared } );
	store.useStore.setState( { selectedObject: { isMesh: true, material, userData: { materialIndex: 2 } } } );

} );

const sent = ( slot ) => setTextureTransform.mock.calls.filter( ( c ) => c[ 1 ] === slot ).at( - 1 );

describe( 'the material panel\'s map transform', () => {

	it( 'moves the map by its offset, as three\'s own matrix does', () => {

		store.useMaterialStore.getState().handleTextureOffsetChange( 'map', { x: 0.25, y: 0.5 } );
		const [ index, , elements ] = sent( 'map' );
		expect( index ).toBe( 2 );
		expect( shaderUV( elements, [ 0, 0 ] ) ).toEqual( [ 0.25, 0.5 ] );
		expect( Array.from( elements ) ).toEqual( material.map.matrix.elements );

	} );

	it( 'scales and turns it as three does, about three\'s centre', () => {

		material.map.center.set( 0.5, 0.5 );
		store.useMaterialStore.getState().handleTextureRepeatChange( 'map', { x: 2, y: 3 } );
		store.useMaterialStore.getState().handleTextureRotationChange( 'map', 90 );
		const expected = new Texture();
		expected.center.set( 0.5, 0.5 );
		expected.repeat.set( 2, 3 );
		expected.rotation = Math.PI / 2;
		expected.updateMatrix();
		expect( shaderUV( sent( 'map' )[ 2 ], [ 0.3, 0.8 ] ) ).toEqual( shaderUV( expected.matrix.elements, [ 0.3, 0.8 ] ) );

	} );

	it( 'moves every slot showing the map: the emission where it is the same picture', () => {

		material.emissiveMap = material.map;
		store.useMaterialStore.getState().handleTextureOffsetChange( 'map', { x: 0.1, y: 0 } );
		expect( shaderUV( sent( 'emissiveMap' )[ 2 ], [ 0, 0 ] ) ).toEqual( [ 0.1, 0 ] );

	} );

	it( 'keeps glTF\'s order for a map glTF rotated, and moves both maps of a metallic-roughness texture', () => {

		const t = material.roughnessMap;
		t.rotation = 1;
		t.matrixAutoUpdate = false;
		store.useMaterialStore.getState().handleTextureRepeatChange( 'roughnessMap', { x: 3, y: 1 } );
		const r = 1, [ sx, sy ] = [ 3, 1 ], [ u, v ] = [ 0.3, 0.8 ];
		const gltf = [ Math.cos( r ) * sx * u + Math.sin( r ) * sy * v, - Math.sin( r ) * sx * u + Math.cos( r ) * sy * v ].map( ( x ) => Number( x.toFixed( 6 ) ) );
		expect( shaderUV( sent( 'roughnessMap' )[ 2 ], [ u, v ] ) ).toEqual( gltf );
		expect( shaderUV( sent( 'metalnessMap' )[ 2 ], [ u, v ] ) ).toEqual( gltf );

	} );

} );
