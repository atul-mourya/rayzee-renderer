import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { BufferGeometry, Float32BufferAttribute, Vector3 } from 'three';
import { readNanoVDB } from '@/core/loaders/NanoVDB.js';
import { loadPBRTScene } from '@/core/addons/archives/pbrt/index.js';
import { peakBlackbodyRGB } from '@/core/addons/archives/pbrt/PBRTMaterials.js';
import { noise, cloudDensity } from '@/core/addons/archives/pbrt/PBRTMath.js';
import { encodeSceneGraph, SceneGraphUnsupported } from '@/core/addons/archives/SceneGraphCodec.js';

// Written by nanovdb itself (tests/unit/loaders/fixtures/nanovdb/make-pbrt.cpp): a fog sphere and a temperature box, Zip.
const FILE = new Uint8Array( readFileSync( new URL( '../../../loaders/fixtures/nanovdb/fog-zip.nvdb', import.meta.url ) ) );
const enc = new TextEncoder();

const scene = ( media, shapes ) => enc.encode( `LookAt 0 0 30  0 0 0  0 1 0\nCamera "perspective" "float fov" 40\nWorldBegin\n${media}\n${shapes}\n` +
	'Material "diffuse"\nShape "trianglemesh" "point3 P" [ -50 -20 -50 50 -20 -50 0 -20 50 ] "integer indices" [ 0 1 2 ]\n' );

const volumesOf = ( group ) => {

	const out = [];
	group.traverse( ( o ) => o.isVolume && out.push( o ) );
	return out;

};

const meshesOf = ( group ) => {

	const out = [];
	group.traverse( ( o ) => o.isMesh && out.push( o ) );
	return out;

};

const SMOKE = 'MakeNamedMedium "smoke" "string type" "nanovdb" "string filename" "fog.nvdb" "rgb sigma_a" [ 1 1 1 ] ' +
	'"rgb sigma_s" [ 3 3 3 ] "float g" 0.4 "float Lescale" 2 "float temperaturecutoff" 1 "float temperaturescale" 500';
const inSphere = ( radius ) => `AttributeBegin\nMediumInterface "smoke" ""\nMaterial "interface"\nShape "sphere" "float radius" ${radius}\nAttributeEnd`;
const load = ( text, files = {} ) => loadPBRTScene( { vfs: { 'scene.pbrt': text, 'fog.nvdb': FILE, ...files }, plyParser: () => null, imageFromBytes: async () => null } );

describe( 'pbrt\'s blackbody as its film reads it', () => {

	// Independent of the engine's tables: Planck's curve over its peak, Wyman, Sloan and Shirley's fit of the CIE 1931
	// functions (JCGT 2013), then XYZ → linear Rec.709. pbrt's film integrates x̄ȳz̄ × L without dividing by ∫ȳ
	// (film.h, PixelSensor::ToSensorRGB): a blackbody at peak 1 reads ~100, which scenes' Lescale is set against.
	const lobe = ( l, mu, s1, s2 ) => Math.exp( - 0.5 * ( ( l - mu ) / ( l < mu ? s1 : s2 ) ) ** 2 );
	const cie = ( l ) => [
		1.056 * lobe( l, 599.8, 37.9, 31.0 ) + 0.362 * lobe( l, 442.0, 16.0, 26.7 ) - 0.065 * lobe( l, 501.1, 20.4, 26.2 ),
		0.821 * lobe( l, 568.8, 46.9, 40.5 ) + 0.286 * lobe( l, 530.9, 16.3, 31.1 ),
		1.217 * lobe( l, 437.0, 11.8, 36.0 ) + 0.681 * lobe( l, 459.0, 26.0, 13.8 ),
	];
	const reference = ( kelvin ) => {

		const planck = ( l ) => 1 / ( l ** 5 * Math.expm1( 1.4387769e7 / ( l * kelvin ) ) );
		const peak = planck( 2.8977721e6 / kelvin );
		const xyz = [ 0, 0, 0 ];
		for ( let l = 360; l <= 830; l ++ ) cie( l ).forEach( ( w, k ) => ( xyz[ k ] += w * planck( l ) / peak ) );
		const [ X, Y, Z ] = xyz;
		return [ 3.2404542 * X - 1.5371385 * Y - 0.4985314 * Z, - 0.9692660 * X + 1.8760108 * Y + 0.0415560 * Z, 0.0556434 * X - 0.2040259 * Y + 1.0572252 * Z ];

	};

	it.each( [ 1500, 3000, 6500, 12000 ] )( 'at %i K', ( kelvin ) => {

		const ours = peakBlackbodyRGB( kelvin ), theirs = reference( kelvin );
		const luminance = ( c ) => 0.2126 * c[ 0 ] + 0.7152 * c[ 1 ] + 0.0722 * c[ 2 ];
		expect( luminance( ours ) / luminance( theirs ) ).toBeCloseTo( 1, 1 );
		// The fit is good to a few per cent; negative (out of gamut) channels are clipped.
		for ( let c = 0; c < 3; c ++ ) expect( Math.abs( ours[ c ] - Math.max( 0, theirs[ c ] ) ) ).toBeLessThan( 0.05 * Math.max( ...theirs ) );

	} );

} );

describe( 'pbrt grid media as volumes', () => {

	it( 'reads a nanovdb medium as pbrt shades it, and builds no surface for its interface', async () => {

		const { group, parameters, warnings } = await load( scene( SMOKE, inSphere( 100 ) ) );
		const [ volume ] = volumesOf( group );
		expect( volumesOf( group ) ).toHaveLength( 1 );
		expect( meshesOf( group ) ).toHaveLength( 1 ); // the floor; the sphere bounds the medium and is not drawn
		expect( volume.density ).toBeCloseTo( 4, 6 );
		expect( volume.color.toArray().map( ( c ) => Number( c.toFixed( 6 ) ) ) ).toEqual( [ 0.75, 0.75, 0.75 ] );
		expect( volume.anisotropy ).toBe( 0.4 );
		expect( volume.emissionFromAbsorption ).toBe( true );
		// Le = Lescale × the blackbody peaking at 1, at ( value − cutoff ) × scale; none at 100 K and below.
		expect( volume.emissionRamp( 1.2 ) ).toEqual( [ 0, 0, 0 ] );
		expect( volume.emissionRamp( 9 ) ).toEqual( peakBlackbodyRGB( 4000 ).map( ( c ) => c * 2 ) );
		expect( volume.emissionGrid.width ).toBe( volume.grid.width );
		// The sphere holds the whole grid: nothing is cleared, and every parameter was read.
		const sum = ( data ) => data.reduce( ( s, v ) => s + v, 0 );
		const density = readNanoVDB( FILE ).grids[ 0 ].read();
		expect( sum( volume.grid.data ) ).toBeCloseTo( sum( density.data ), 2 );
		expect( parameters.unused ).toEqual( {} );
		expect( warnings.join( '\n' ) ).not.toMatch( /smoke/ );
		// A stored graph would drop it: such a scene is not stored.
		expect( () => encodeSceneGraph( group ) ).toThrow( SceneGraphUnsupported );

	} );

	it( 'clears the voxels outside the shape the medium is inside of', async () => {

		const { group } = await load( scene( SMOKE, inSphere( 6 ) ) );
		const { grid } = volumesOf( group )[ 0 ];
		const p = new Vector3();
		let kept = 0;
		for ( let z = 0; z < grid.depth; z ++ ) for ( let y = 0; y < grid.height; y ++ ) for ( let x = 0; x < grid.width; x ++ ) {

			const value = grid.data[ x + grid.width * ( y + grid.height * z ) ];
			const r = p.set( x, y, z ).applyMatrix4( grid.transform ).length();
			if ( r > 6.01 ) expect( value ).toBe( 0 );
			else if ( value > 0 ) kept ++;

		}

		expect( kept ).toBeGreaterThan( 1000 );
		expect( grid.max ).toBe( 1 );

	} );

	it( 'leaves the grid whole where its shape is not closed', async () => {

		const disk = 'AttributeBegin\nMediumInterface "smoke" ""\nMaterial "interface"\nShape "disk" "float radius" 50\nAttributeEnd';
		const { group, warnings } = await load( scene( SMOKE, disk ) );
		const density = readNanoVDB( FILE ).grids[ 0 ].read();
		expect( volumesOf( group )[ 0 ].grid.data.filter( ( v ) => v > 0 ).length ).toBe( density.data.filter( ( v ) => v > 0 ).length );
		expect( warnings.join( '\n' ) ).toMatch( /medium "smoke": its shapes are not closed/ );

	} );

	it( 'leaves a medium in glass to the glass, drawn clear: volumes are traced outside glass only', async () => {

		const glass = 'AttributeBegin\nMediumInterface "smoke" ""\nMaterial "dielectric"\nShape "sphere" "float radius" 100\nAttributeEnd';
		const { group, warnings } = await load( scene( SMOKE, glass ) );
		expect( volumesOf( group ) ).toHaveLength( 0 );
		expect( meshesOf( group ) ).toHaveLength( 2 );
		expect( warnings.join( '\n' ) ).toMatch( /medium "smoke" \(nanovdb\) is not supported — "smoke" glass left clear/ );

	} );

	it( 'carves the holes a shape with the medium outside it makes', async () => {

		const hole = 'AttributeBegin\nMediumInterface "" "smoke"\nMaterial "interface"\nShape "sphere" "float radius" 4\nAttributeEnd';
		const { group } = await load( scene( SMOKE, inSphere( 100 ) + '\n' + hole ) );
		const { grid } = volumesOf( group )[ 0 ];
		expect( meshesOf( group ) ).toHaveLength( 1 );
		const p = new Vector3();
		let between = 0;
		for ( let z = 0; z < grid.depth; z ++ ) for ( let y = 0; y < grid.height; y ++ ) for ( let x = 0; x < grid.width; x ++ ) {

			const value = grid.data[ x + grid.width * ( y + grid.height * z ) ];
			const r = p.set( x, y, z ).applyMatrix4( grid.transform ).length();
			if ( r < 3.9 ) expect( value ).toBe( 0 );
			else if ( r > 4.1 && value > 0 ) between ++;

		}

		expect( between ).toBeGreaterThan( 1000 );

	} );

	it( 'counts a .ply that only bounds a medium as used, so its last merge frees it', async () => {

		const triangle = new BufferGeometry();
		triangle.setAttribute( 'position', new Float32BufferAttribute( [ 0, 0, 0, 1, 0, 0, 0, 1, 0 ], 3 ) );
		const bound = 'AttributeBegin\nMediumInterface "smoke" ""\nMaterial "interface"\nShape "plymesh" "string filename" "shared.ply"\nAttributeEnd';
		const copies = Array.from( { length: 4 }, ( _, i ) => `AttributeBegin Translate ${i} 0 0 Shape "plymesh" "string filename" "shared.ply" AttributeEnd` ).join( '\n' );
		const { group } = await loadPBRTScene( {
			vfs: { 'scene.pbrt': scene( SMOKE, `${bound}\n${copies}` ), 'fog.nvdb': FILE, 'shared.ply': enc.encode( 'ply' ) },
			plyParser: () => triangle, imageFromBytes: async () => null, mergeShapesAbove: 2,
		} );
		expect( volumesOf( group ) ).toHaveLength( 1 );
		expect( triangle.getAttribute( 'position' ).array.byteLength ).toBe( 0 );

	} );

	it( 'keeps a medium outside its only shape everywhere but in it', async () => {

		const { group } = await load( scene( SMOKE, 'AttributeBegin\nMediumInterface "" "smoke"\nMaterial "interface"\nShape "sphere" "float radius" 4\nAttributeEnd' ) );
		const { grid } = volumesOf( group )[ 0 ];
		const raw = readNanoVDB( FILE ).grids[ 0 ].read().data;
		expect( grid.data.length ).toBe( raw.length );
		const p = new Vector3();
		let kept = 0;
		for ( let z = 0; z < grid.depth; z ++ ) for ( let y = 0; y < grid.height; y ++ ) for ( let x = 0; x < grid.width; x ++ ) {

			const at = x + grid.width * ( y + grid.height * z );
			const r = p.set( x, y, z ).applyMatrix4( grid.transform ).length();
			if ( r < 3.9 ) expect( grid.data[ at ] ).toBe( 0 );
			else if ( r > 4.1 ) {

				expect( grid.data[ at ] ).toBe( raw[ at ] );
				if ( raw[ at ] > 0 ) kept ++;

			}

		}

		expect( kept ).toBeGreaterThan( 1000 );

	} );

	it.each( [ false, true ] )( 'clips a turned, stretched medium to its shape where the shape is (handedness converted: %s)', async ( convertHandedness ) => {

		const media = `AttributeBegin\nRotate 90 1 0 0\nScale 1 1 1.6\n${SMOKE}\nAttributeEnd`;
		const sphere = 'AttributeBegin\nMediumInterface "smoke" ""\nMaterial "interface"\nTranslate 2 1 3\nShape "sphere" "float radius" 6\nAttributeEnd';
		const { group } = await loadPBRTScene( { vfs: { 'scene.pbrt': scene( media, sphere ), 'fog.nvdb': FILE }, plyParser: () => null, imageFromBytes: async () => null, convertHandedness } );
		const { grid } = volumesOf( group )[ 0 ];
		const centre = new Vector3( 2, 1, convertHandedness ? - 3 : 3 );
		const raw = readNanoVDB( FILE ).grids[ 0 ].read().data;
		const p = new Vector3();
		let kept = 0;
		for ( let z = 0; z < grid.depth; z ++ ) for ( let y = 0; y < grid.height; y ++ ) for ( let x = 0; x < grid.width; x ++ ) {

			const value = grid.data[ x + grid.width * ( y + grid.height * z ) ];
			const r = p.set( x, y, z ).applyMatrix4( grid.transform ).distanceTo( centre );
			if ( r > 6.01 ) expect( value ).toBe( 0 );
			else if ( r < 5.9 ) {

				// Inside the sphere's triangles (they sit up to a hair within its radius), every voxel as read.
				expect( value ).toBe( raw[ x + grid.width * ( y + grid.height * z ) ] );
				if ( value > 0 ) kept ++;

			}

		}

		expect( kept ).toBeGreaterThan( 500 );

	} );

	it( 'clips the few columns a stray triangle leaves undecided as their neighbours', async () => {

		const cube = 'Shape "trianglemesh" "point3 P" [ -6 -6 -6  6 -6 -6  6 6 -6  -6 6 -6  -6 -6 6  6 -6 6  6 6 6  -6 6 6 ] ' +
			'"integer indices" [ 0 2 1 0 3 2  4 5 6 4 6 7  0 1 5 0 5 4  2 3 7 2 7 6  1 2 6 1 6 5  0 4 7 0 7 3 ]\n' +
			'Shape "trianglemesh" "point3 P" [ 0.1 0.1 0  1.3 0.1 0  0.1 1.3 1 ] "integer indices" [ 0 1 2 ]';
		const shapes = `AttributeBegin\nMediumInterface "smoke" ""\nMaterial "interface"\n${cube}\nAttributeEnd`;
		const { group, warnings } = await load( scene( SMOKE, shapes ) );
		const { grid } = volumesOf( group )[ 0 ];
		const p = new Vector3();
		let outside = 0;
		for ( let z = 0; z < grid.depth; z ++ ) for ( let y = 0; y < grid.height; y ++ ) for ( let x = 0; x < grid.width; x ++ ) {

			p.set( x, y, z ).applyMatrix4( grid.transform );
			if ( grid.data[ x + grid.width * ( y + grid.height * z ) ] > 0 && Math.max( Math.abs( p.x ), Math.abs( p.y ), Math.abs( p.z ) ) > 6.01 ) outside ++;

		}

		expect( outside ).toBe( 0 );
		expect( warnings.join( '\n' ) ).toMatch( /medium "smoke": [1-9]\d* of \d+ columns cross its shapes an odd number of times; each is clipped as a neighbour is/ );

	} );

	it( 'clips nothing, and says so, where a shape bounding the medium builds no surface', async () => {

		const shapes = inSphere( 6 ) + '\nAttributeBegin\nMediumInterface "smoke" ""\nMaterial "interface"\nShape "plymesh" "string filename" "gone.ply"\nAttributeEnd';
		const { group, warnings } = await load( scene( SMOKE, shapes ) );
		const density = readNanoVDB( FILE ).grids[ 0 ].read();
		expect( volumesOf( group )[ 0 ].grid.data.filter( ( v ) => v > 0 ).length ).toBe( density.data.filter( ( v ) => v > 0 ).length );
		expect( warnings.join( '\n' ) ).toMatch( /medium "smoke": a shape bounding it builds no surface/ );

	} );

	it( 'reports a g past the engine\'s ±0.95, and refuses a level set as pbrt does', async () => {

		const { parameters } = await load( scene( SMOKE.replace( '"float g" 0.4', '"float g" 0.99' ), inSphere( 100 ) ) );
		expect( parameters.approximated ).toEqual( { 'MakeNamedMedium nanovdb: g': 1 } );
		const levelSet = FILE.slice();
		new DataView( levelSet.buffer ).setUint32( 16 + 36, 1, true );
		const { group, warnings } = await load( scene( SMOKE, inSphere( 100 ) ), { 'fog.nvdb': levelSet } );
		expect( volumesOf( group ) ).toHaveLength( 0 );
		expect( warnings.join( '\n' ) ).toMatch( /"density" is a level set grid, not a fog volume/ );

	} );

	it( 'stops on uniformgrid arrays of another size than the density, as pbrt does', async () => {

		const media = 'MakeNamedMedium "smoke" "string type" "uniformgrid" "integer nx" 2 "float density" [ 0.5 1 ] "float Lescale" [ 1 2 3 ] "rgb Le" [ 1 1 1 ]';
		const { group, warnings } = await load( scene( media, inSphere( 40 ) ) );
		expect( volumesOf( group ) ).toHaveLength( 0 );
		expect( warnings.join( '\n' ) ).toMatch( /medium "smoke" \(uniformgrid\): 3 Lescale values for 2 density values/ );

	} );

	it( 'reports a missing file or grid and builds no volume', async () => {

		const missing = await load( scene( SMOKE.replace( 'fog.nvdb', 'none.nvdb' ), inSphere( 100 ) ) );
		expect( volumesOf( missing.group ) ).toHaveLength( 0 );
		expect( missing.warnings.join( '\n' ) ).toMatch( /nanovdb file "none.nvdb" not found/ );
		const unnamed = await load( scene( SMOKE.replace( '"float g"', '"string gridname" "smoke" "float g"' ), inSphere( 100 ) ) );
		expect( volumesOf( unnamed.group ) ).toHaveLength( 0 );
		expect( unnamed.warnings.join( '\n' ) ).toMatch( /has no "smoke" grid \(its grids: density, temperature\)/ );

	} );

	it( 'reads a uniformgrid on its box, Lescale\'s default a tent as pbrt reads its 1³ grid', async () => {

		const media = 'Translate 1 0 0\nMakeNamedMedium "smoke" "string type" "uniformgrid" "integer nx" 2 "integer ny" 1 "integer nz" 1 ' +
			'"float density" [ 0.5 1 ] "point3 p0" [ 0 0 0 ] "point3 p1" [ 2 1 1 ] "rgb Le" [ 1 0.5 0.25 ] "rgb sigma_a" [ 2 2 2 ] "rgb sigma_s" [ 0 0 0 ]\nIdentity';
		const box = 'AttributeBegin\nMediumInterface "smoke" ""\nMaterial "interface"\nShape "sphere" "float radius" 40\nAttributeEnd';
		const { group, parameters } = await load( scene( media, box ) );
		const [ volume ] = volumesOf( group );
		expect( Array.from( volume.grid.data ) ).toEqual( [ 0.5, 1 ] );
		// Voxel i's centre at p0 + ( i + ½ ) / n × ( p1 − p0 ), moved by the transform where it was made.
		const centre = ( i ) => new Vector3( i, 0, 0 ).applyMatrix4( volume.grid.transform ).toArray().map( ( v ) => Number( v.toFixed( 9 ) ) );
		expect( centre( 0 ) ).toEqual( [ 1.5, 0.5, 0.5 ] );
		expect( centre( 1 ) ).toEqual( [ 2.5, 0.5, 0.5 ] );
		expect( Array.from( volume.emissionGrid.data ) ).toEqual( [ 0.75, 0.75 ] );
		expect( volume.emissionRamp( 0.5 ) ).toEqual( [ 0.5, 0.25, 0.125 ] );
		expect( volume.color.r ).toBe( 0 );
		expect( parameters.unused ).toEqual( {} );

	} );

} );

// pbrt-v4's own util/noise.cpp and CloudMedium::Density, compiled in float: x y z, Noise( nx, ny, nz ), nx ny nz, the
// density at ( x, y, z ) with the defaults (1, 1, 5) and with density 2.5, wispiness 0, frequency 3.
const PBRT_NOISE = [
	[ 0.0958999991, 0.143299997, 0.511700034, 0.456188411, - 7.42293024, 8.31023026, - 21.3378925, 0.713400006, 0.713400006 ],
	[ 0.575900078, 0.00330147147, 0.751699448, - 0.287340224, 10.4810724, 5.0762639, - 31.3458672, 0.993397057, 0.993397057 ],
	[ 0.0558996201, - 0.13669768, 0.991699219, 0.486376226, - 8.91494465, 1.84228349, - 41.3538589, 1, 1 ],
	[ 0.535900116, 1.02330506, 0.231697083, - 0.0559130646, 8.98907375, 28.6383476, - 9.66176891, 0, 0 ],
	[ 0.0158996582, 0.883307815, 0.471702576, - 0.384848475, - 10.4069424, 25.4044113, - 19.6699982, 0, 0.0176312812 ],
	[ 0.4958992, 0.743302941, 0.711700439, - 0.477330476, 7.49703979, 22.1702976, - 29.6779079, 0.201681435, 0.091948241 ],
	[ 0.975898743, 0.603305697, 0.951705933, 0.221101314, 25.401022, 18.9363613, - 39.6861382, 0, 0 ],
	[ 0.455898285, 0.463308424, 0.191696167, 0.358036369, 6.00500584, 15.702425, - 7.99373055, 0.506055951, 0.0733831525 ],
	[ 0.935901642, 0.32331118, 0.43170166, - 0.144237027, 23.9091301, 12.4684887, - 18.0019588, 0.822312474, 1 ],
	[ 0.415901184, 0.183306307, 0.671691895, - 0.138764217, 4.51311398, 9.23437595, - 28.009552, 1, 0.633387387 ]
];

describe( 'pbrt cloud medium', () => {

	it( 'evaluates pbrt\'s noise and cloud density as pbrt\'s own code does', () => {

		for ( const [ x, y, z, n, nx, ny, nz, d, d2 ] of PBRT_NOISE ) {

			expect( noise( nx, ny, nz ) ).toBeCloseTo( n, 5 );
			// pbrt takes the wisps' gradient by float differences of 0.01: 2e-4 apart at most over 4,000 points.
			expect( Math.abs( cloudDensity( x, y, z ) - d ) ).toBeLessThan( 3e-4 );
			expect( cloudDensity( x, y, z, { density: 2.5, wispiness: 0, frequency: 3 } ) ).toBeCloseTo( d2, 5 );

		}

	} );

	it( 'bakes a cloud medium into a volume on its box, sampled at voxel centres', async () => {

		const media = 'Translate 1 0 0\nMakeNamedMedium "smoke" "string type" "cloud" "float frequency" 1 "float wispiness" 0 "float density" 2 ' +
			'"point3 p0" [ 0 0 0 ] "point3 p1" [ 2 1 1 ] "rgb sigma_a" [ 1 1 1 ] "rgb sigma_s" [ 3 3 3 ] "float g" 0.4\nIdentity';
		const { group, parameters } = await load( scene( media, inSphere( 40 ) ) );
		const [ volume ] = volumesOf( group );
		// 24 voxels a unit of the base frequency: 48 × 24 × 24.
		expect( [ volume.grid.width, volume.grid.height, volume.grid.depth ] ).toEqual( [ 48, 24, 24 ] );
		const centre = ( i, j, k ) => new Vector3( i, j, k ).applyMatrix4( volume.grid.transform );
		expect( centre( 0, 0, 0 ).toArray().map( ( v ) => Number( v.toFixed( 9 ) ) ) ).toEqual( [ 1 + 1 / 48, 1 / 48, 1 / 48 ].map( ( v ) => Number( v.toFixed( 9 ) ) ) );
		for ( const [ i, j, k ] of [[ 0, 0, 0 ], [ 17, 5, 9 ], [ 47, 23, 23 ], [ 30, 20, 2 ]] ) {

			// The grid holds the density at the voxel's centre in the medium's own space (before the Translate).
			const p = centre( i, j, k ).sub( new Vector3( 1, 0, 0 ) );
			expect( volume.grid.data[ i + 48 * ( j + 24 * k ) ] ).toBeCloseTo( cloudDensity( p.x, p.y, p.z, { density: 2, wispiness: 0, frequency: 1 } ), 6 );

		}

		expect( volume.density ).toBeCloseTo( 4, 6 );
		expect( volume.color.r ).toBeCloseTo( 0.75, 6 );
		expect( volume.anisotropy ).toBeCloseTo( 0.4, 6 );
		expect( parameters.unused ).toEqual( {} );

	} );

	it( 'caps a fine cloud at 128 voxels an axis, every axis shrunk alike, and says so; reads no scale or temperature', async () => {

		const media = 'MakeNamedMedium "smoke" "string type" "cloud" "float frequency" 20 "point3 p1" [ 4 1 1 ] "float scale" 3 "float temperaturescale" 2';
		const { group, parameters } = await load( scene( media, inSphere( 40 ) ) );
		const [ volume ] = volumesOf( group );
		expect( [ volume.grid.width, volume.grid.height, volume.grid.depth ] ).toEqual( [ 128, 32, 32 ] );
		expect( parameters.approximated[ 'MakeNamedMedium cloud: frequency' ] ).toBe( 1 );
		expect( Object.keys( parameters.unused ) ).toEqual( expect.arrayContaining( [ 'MakeNamedMedium cloud: scale', 'MakeNamedMedium cloud: temperaturescale' ] ) );
		expect( volume.density ).toBeCloseTo( 2, 6 );

	} );

} );
