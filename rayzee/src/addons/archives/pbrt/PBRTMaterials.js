/**
 * Translate pbrt-v4 materials and textures to THREE.MeshPhysicalMaterial.
 *
 * pbrt's BxDF model (diffuse / conductor / dielectric / coateddiffuse / ...) is
 * mapped onto the Disney-style parameters the engine reads off a
 * MeshPhysicalMaterial (see GeometryExtractor.createMaterialObject). The mapping
 * is intentionally lossy — spectral data, measured BRDFs, and layered BxDFs are
 * approximated to RGB. Anything unrecognized falls back to a neutral diffuse.
 */

import { MeshPhysicalMaterial, Color, DoubleSide } from 'three';
import { namedScattering } from './PBRTScattering.js';
import { dipoleReflectance, albedoForReflectance } from '../../../materials/Scattering.js';
import { conductorReflectance, edgeTintOf, setMetalEdgeTint, EDGE_COSINE } from './MetalFresnel.js';
import { rec709FromChromaticities } from '../../../color/WhiteBalance.js';
import { approximated, param, NAMED_SPECTRUM } from './PBRTParser.js';
import { uvKey } from './PBRTTextureBake.js';

// pbrt's named metals at normal incidence, ( (η−1)² + k² ) / ( (η+1)² + k² ) of their `metal-X-eta` and `metal-X-k`
// tables (pbrt-v4 src/pbrt/util/spectrum.cpp) through CIE 1931 under D65, as linear Rec.709. Gold leaves the gamut
// (red 1.022) and is scaled to 1, as Real-Time Rendering's table has it; Ag, Al, Cu and brass match that table.
const AU = [ 1, 0.7657, 0.3360 ], CU = [ 0.9553, 0.6376, 0.5382 ], AG = [ 0.9715, 0.9599, 0.9153 ], AL = [ 0.9132, 0.9215, 0.9245 ];
const METAL_ALBEDO = {
	au: AU, gold: AU, cu: CU, copper: CU, ag: AG, silver: AG, al: AL, aluminium: AL, aluminum: AL,
	cuzn: [ 0.9096, 0.7783, 0.4228 ], mgo: [ 0.0720, 0.0731, 0.0749 ], tio2: [ 0.2322, 0.2446, 0.2727 ]
};

// Their edge tints: the same integral at 82° over Schlick's reflectance there (gold's before it is scaled to 1).
const METAL_EDGE_TINT = {
	au: [ 0.9741, 0.9992, 0.9727 ], cu: [ 0.9864, 0.9523, 0.9526 ], ag: [ 0.9854, 0.9890, 0.9998 ], al: [ 0.8798, 0.9082, 0.9341 ],
	cuzn: [ 0.9520, 0.9787, 1.0208 ], mgo: [ 0.9538, 0.9534, 0.9529 ], tio2: [ 0.8195, 0.8076, 0.7814 ]
};
const METAL_NAMES = { gold: 'au', copper: 'cu', silver: 'ag', aluminium: 'al', aluminum: 'al' };
const setNamedEdge = ( mat, metal ) => {

	const tint = METAL_EDGE_TINT[ METAL_NAMES[ metal ] ?? metal ];
	if ( tint ) setMetalEdgeTint( mat, tint );

};

const DEFAULT_METAL = [ 0.92, 0.92, 0.92 ];

// pbrt's named glasses, ( λ nm, eta ) pairs: pbrt-v4 src/pbrt/util/spectrum.cpp (from refractiveindex.info, CC0).
const GLASS_ETA = {
	'glass-BK7': [
		300, 1.5527702635739, 322, 1.5458699289209, 344, 1.5404466868331, 366, 1.536090527917, 388, 1.53252773217,
		410, 1.529568767224, 432, 1.5270784291406, 454, 1.5249578457324, 476, 1.5231331738499, 498, 1.5215482528369,
		520, 1.5201596882463, 542, 1.5189334783109, 564, 1.5178426478869, 586, 1.516865556749, 608, 1.5159846691816,
		630, 1.5151856452759, 652, 1.5144566604975, 674, 1.513787889767, 696, 1.5131711117948, 718, 1.5125994024544,
		740, 1.5120668948646, 762, 1.5115685899969, 784, 1.5111002059336, 806, 1.5106580569705, 828, 1.5102389559626,
		850, 1.5098401349174, 872, 1.5094591800239, 894, 1.5090939781792, 916, 1.5087426727363
	],
	'glass-BAF10': [
		350, 1.7126880848268, 371, 1.7044510025682, 393, 1.6978539633931, 414, 1.6924597573902, 436, 1.6879747521657,
		457, 1.6841935148947, 479, 1.6809676313681, 500, 1.6781870617363, 522, 1.6757684467878, 543, 1.6736474831891,
		565, 1.6717737892968, 586, 1.6701073530462, 608, 1.6686160168249, 629, 1.6672736605352, 651, 1.6660588657981,
		672, 1.6649539185393, 694, 1.6639440538738, 715, 1.6630168772865, 737, 1.6621619159417, 758, 1.6613702672977,
		780, 1.6606343213443, 801, 1.6599475391478, 823, 1.6593042748862, 844, 1.6586996317841, 866, 1.6581293446924,
		887, 1.6575896837763, 909, 1.6570773750475
	],
	'glass-FK51A': [
		290, 1.5145777204082, 312, 1.5092112868865, 334, 1.5049961987453, 356, 1.5016153970446, 378, 1.4988558885761,
		400, 1.496569610433, 422, 1.4946506898002, 444, 1.4930216011953, 466, 1.4916244098644, 488, 1.49041505042,
		511, 1.4893594837084, 533, 1.4884310526027, 555, 1.4876086240083, 577, 1.486875258765, 599, 1.486217243501,
		621, 1.4856233753353, 643, 1.4850844262039, 665, 1.4845927367446, 687, 1.484141904927, 709, 1.483726544853,
		732, 1.4833420981287, 754, 1.4829846850495, 776, 1.482650986233, 798, 1.4823381477539, 820, 1.4820437045732,
		842, 1.4817655183243, 864, 1.481501726448, 886, 1.4812507003621, 908, 1.4810110108734
	],
	'glass-LASF9': [
		370, 1.9199725545705, 391, 1.9057858245373, 412, 1.8945401582481, 433, 1.8854121949451, 455, 1.877863643024,
		476, 1.8715257028176, 497, 1.8661362648008, 519, 1.8615034773283, 540, 1.8574834752011, 561, 1.8539661699122,
		583, 1.8508658556, 604, 1.8481148099285, 625, 1.8456588222442, 646, 1.8434539988324, 668, 1.8414644361915,
		689, 1.8396604975285, 710, 1.8380175167434, 732, 1.8365148106821, 753, 1.8351349171703, 774, 1.8338630007484,
		796, 1.8326863845545, 817, 1.8315941782006, 838, 1.8305769794709, 859, 1.8296266333424, 881, 1.8287360359155,
		902, 1.8278989738228
	],
	'glass-F5': [
		370, 1.7286549847245, 391, 1.7170151864402, 412, 1.7079037179421, 433, 1.7005724270177, 455, 1.6945472844297,
		476, 1.6895110487297, 497, 1.685242265691, 519, 1.6815810964, 540, 1.678409006027, 561, 1.6756360973958,
		583, 1.6731928929908, 604, 1.6710248234743, 625, 1.6690884260039, 646, 1.6673486579281, 668, 1.6657769585173,
		689, 1.6643498246044, 710, 1.6630477468358, 732, 1.6618544037398, 753, 1.6607560432197, 774, 1.6597410023473,
		796, 1.6587993305922, 817, 1.6579224913632, 838, 1.6571031234995, 859, 1.6563348491305, 881, 1.6556121177295,
		902, 1.654930078671
	],
	'glass-F10': [
		380, 1.7905788948419, 401, 1.7776074571692, 422, 1.7673620572474, 443, 1.7590649148507, 464, 1.7522127524444,
		486, 1.7464635698826, 507, 1.741575877046, 528, 1.7373738218659, 549, 1.7337260730259, 570, 1.7305324562829,
		592, 1.7277151818026, 613, 1.7252129043714, 634, 1.7229765939984, 655, 1.7209665988467, 676, 1.719150514229,
		698, 1.7175016091415, 719, 1.7159976462946, 740, 1.7146199848831, 761, 1.7133528897994, 782, 1.7121829937648,
		804, 1.7110988742233, 825, 1.7100907173852, 846, 1.7091500491754, 867, 1.7082695180523, 888, 1.7074427184169,
		910, 1.7066640460471
	],
	'glass-F11': [
		370, 1.8700216173234, 391, 1.8516255860581, 412, 1.8374707714715, 433, 1.8262323798466, 455, 1.8170946940119,
		476, 1.8095242343848, 497, 1.803155581666, 519, 1.7977291183308, 540, 1.7930548640505, 561, 1.7889903663666,
		583, 1.7854266026774, 604, 1.7822786683156, 625, 1.7794794394722, 646, 1.7769751487395, 668, 1.7747222267051,
		689, 1.7726850031375, 710, 1.770834004936, 732, 1.7691446766161, 753, 1.7675964052635, 774, 1.7661717683505,
		796, 1.764855947008, 817, 1.7636362637211, 838, 1.7625018146862, 859, 1.7614431749629, 881, 1.7604521601554,
		902, 1.7595216323879
	]
};

// CIE 1931 2° colour matching functions, x̄ ȳ z̄ every 5 nm from 360 to 830 nm (pbrt-v4 src/pbrt/util/spectrum.cpp).
const CIE_1931 = [
	0.0001299, 0.000003917, 0.0006061, 0.0002321, 0.000006965, 0.001086, 0.0004149, 0.00001239, 0.001946,
	0.0007416, 0.00002202, 0.003486, 0.001368, 0.000039, 0.00645, 0.002236, 0.000064, 0.01055,
	0.004243, 0.00012, 0.02005, 0.00765, 0.000217, 0.03621, 0.01431, 0.000396, 0.06785,
	0.02319, 0.00064, 0.1102, 0.04351, 0.00121, 0.2074, 0.07763, 0.00218, 0.3713,
	0.1344, 0.004, 0.6456, 0.2148, 0.0073, 1.039, 0.2839, 0.0116, 1.386,
	0.3285, 0.01684, 1.623, 0.3483, 0.023, 1.747, 0.3481, 0.0298, 1.783,
	0.3362, 0.038, 1.772, 0.3187, 0.048, 1.744, 0.2908, 0.06, 1.669,
	0.2511, 0.0739, 1.528, 0.1954, 0.09098, 1.288, 0.1421, 0.1126, 1.042,
	0.09564, 0.139, 0.813, 0.05795, 0.1693, 0.6162, 0.03201, 0.208, 0.4652,
	0.0147, 0.2586, 0.3533, 0.0049, 0.323, 0.272, 0.0024, 0.4073, 0.2123,
	0.0093, 0.503, 0.1582, 0.0291, 0.6082, 0.1117, 0.06327, 0.71, 0.07825,
	0.1096, 0.7932, 0.05725, 0.1655, 0.862, 0.04216, 0.2257, 0.9149, 0.02984,
	0.2904, 0.954, 0.0203, 0.3597, 0.9803, 0.0134, 0.4334, 0.995, 0.00875,
	0.5121, 1, 0.00575, 0.5945, 0.995, 0.0039, 0.6784, 0.9786, 0.00275,
	0.7621, 0.952, 0.0021, 0.8425, 0.9154, 0.0018, 0.9163, 0.87, 0.00165,
	0.9786, 0.8163, 0.0014, 1.026, 0.757, 0.0011, 1.057, 0.6949, 0.001,
	1.062, 0.631, 0.0008, 1.046, 0.5668, 0.0006, 1.003, 0.503, 0.00034,
	0.9384, 0.4412, 0.00024, 0.8544, 0.381, 0.00019, 0.7514, 0.321, 0.0001,
	0.6424, 0.265, 0.00005, 0.5419, 0.217, 0.00003, 0.4479, 0.175, 0.00002,
	0.3608, 0.1382, 0.00001, 0.2835, 0.107, 0, 0.2187, 0.0816, 0,
	0.1649, 0.061, 0, 0.1212, 0.04458, 0, 0.0874, 0.032, 0,
	0.0636, 0.0232, 0, 0.04677, 0.017, 0, 0.0329, 0.01192, 0,
	0.0227, 0.00821, 0, 0.01584, 0.005723, 0, 0.01136, 0.004102, 0,
	0.008111, 0.002929, 0, 0.00579, 0.002091, 0, 0.004109, 0.001484, 0,
	0.002899, 0.001047, 0, 0.002049, 0.00074, 0, 0.00144, 0.00052, 0,
	0.0009999, 0.0003611, 0, 0.0006901, 0.0002492, 0, 0.000476, 0.0001719, 0,
	0.0003323, 0.00012, 0, 0.0002348, 0.0000848, 0, 0.0001662, 0.00006, 0,
	0.0001174, 0.0000424, 0, 0.00008308, 0.00003, 0, 0.00005871, 0.0000212, 0,
	0.00004151, 0.00001499, 0, 0.00002935, 0.0000106, 0, 0.00002067, 0.000007466, 0,
	0.00001456, 0.000005258, 0, 0.00001025, 0.000003703, 0, 0.000007221, 0.000002608, 0,
	0.000005086, 0.000001837, 0, 0.000003582, 0.000001293, 0, 0.000002523, 9.109e-7, 0,
	0.000001777, 6.415e-7, 0, 0.000001251, 4.518e-7, 0
];

const XYZ_TO_REC709 = [ 3.2404542, - 1.5371385, - 0.4985314, - 0.9692660, 1.8760108, 0.0415560, 0.0556434, - 0.2040259, 1.0572252 ];

// The colour spaces pbrt-v4 knows an EXR's `chromaticities` by (RGBColorSpace::Lookup): red, green, blue and white x y.
// Whites as pbrt computes them from its illuminant tables (D65 the spectral 0.312727, 0.329023, as XYZ_TO_REC709's).
const EXR_SPACES = {
	'ACES2065-1': [ 0.7347, 0.2653, 0, 1, 0.0001, - 0.077, 0.32168, 0.33767 ],
	'DCI-P3': [ 0.68, 0.32, 0.265, 0.69, 0.15, 0.06, 0.312727, 0.329023 ],
	Rec2020: [ 0.708, 0.292, 0.17, 0.797, 0.131, 0.046, 0.312727, 0.329023 ],
	sRGB: [ 0.64, 0.33, 0.3, 0.6, 0.15, 0.06, 0.312727, 0.329023 ],
};

/**
 * The colour space an OpenEXR file's `chromaticities` names, as pbrt-v4 matches it (each value within 0.1 %): one of
 * EXR_SPACES' names, 'sRGB' where the file names none, null where it names another (pbrt reads that one as sRGB).
 * @param {Uint8Array} bytes - the file, or at least its header
 * @returns {?string}
 */
export function exrColorSpace( bytes ) {

	const view = new DataView( bytes.buffer, bytes.byteOffset, bytes.byteLength );
	if ( bytes.length < 8 || view.getUint32( 0, true ) !== 20000630 ) return 'sRGB';
	const text = ( at ) => {

		const end = bytes.indexOf( 0, at );
		return [ end < 0 ? '' : String.fromCharCode( ...bytes.subarray( at, end ) ), end + 1 ];

	};

	for ( let at = 8; at < bytes.length; ) {

		const [ name, typeAt ] = text( at );
		if ( name === '' || typeAt === 0 ) return 'sRGB';
		const [ type, sizeAt ] = text( typeAt );
		if ( sizeAt === 0 || sizeAt + 4 > bytes.length ) return 'sRGB';
		const size = view.getInt32( sizeAt, true );
		if ( size < 0 ) return 'sRGB';
		if ( name === 'chromaticities' && type === 'chromaticities' && size === 32 && sizeAt + 36 <= bytes.length ) {

			const c = Array.from( { length: 8 }, ( _, i ) => view.getFloat32( sizeAt + 4 + i * 4, true ) );
			const close = ( a, b ) => a === b || Math.abs( ( a - b ) / b ) < 1e-3;
			return Object.keys( EXR_SPACES ).find( ( key ) => EXR_SPACES[ key ].every( ( v, i ) => close( c[ i ], v ) ) ) ?? null;

		}

		at = sizeAt + 4 + size;

	}

	return 'sRGB';

}

/**
 * A colour space's linear RGB to linear Rec.709 through XYZ, rows of 3, with no chromatic adaptation: pbrt's RGB film
 * without white balance shows an ACES white as D60.
 * @param {string} name - an EXR_SPACES key
 * @returns {number[]}
 */
export function rec709From( name ) {

	return rec709FromChromaticities( EXR_SPACES[ name ], { adapt: false } ) ?? [ 1, 0, 0, 0, 1, 0, 0, 0, 1 ];

}

// pbrt-v4's D65 table (src/pbrt/util/spectrum.cpp): the first wavelength in nm, then a value every 5 nm. The white a
// reflectance is seen under.
const D65_TABLE = [ 300, 0.0341, 1.6643, 3.2945, 11.765, 20.236, 28.645, 37.054, 38.501, 39.949, 42.43, 44.912, 45.775, 46.638, 49.364, 52.089, 51.032, 49.975, 52.312, 54.648, 68.701, 82.755, 87.12, 91.486, 92.459, 93.432, 90.057, 86.682, 95.774, 104.86, 110.94, 117.01, 117.41, 117.81, 116.34, 114.86, 115.39, 115.92, 112.37, 108.81, 109.08, 109.35, 108.58, 107.8, 106.3, 104.79, 106.24, 107.69, 106.05, 104.4, 104.22, 104.05, 102.02, 100, 98.167, 96.334, 96.061, 95.788, 92.237, 88.686, 89.346, 90.006, 89.803, 89.599, 88.649, 87.699, 85.494, 83.289, 83.494, 83.699, 81.863, 80.027, 80.121, 80.215, 81.246, 82.278, 80.281, 78.284, 74.003, 69.721, 70.665, 71.609, 72.979, 74.349, 67.977, 61.604, 65.745, 69.886, 72.486, 75.087, 69.34, 63.593, 55.005, 46.418, 56.612, 66.805, 65.094, 63.383, 63.843, 64.304, 61.878, 59.452, 55.705, 51.959, 54.7, 57.441, 58.876, 60.312 ];

// pbrt-v4's other named illuminants as a light shows them (their tables through emissionRGB, at luminance 1); D65 is
// exactly white, pbrt's sRGB being built on it.
const ILLUMINANT_RGB = {
	'stdillum-D65': [ 1, 1, 1 ],
	'stdillum-A': [ 1.84527, 0.826118, 0.233466 ],
	'stdillum-D50': [ 1.086816, 0.999465, 0.749663 ],
	'illum-acesD60': [ 1.047073, 0.994546, 0.915416 ],
	'stdillum-F1': [ 0.953707, 1.019564, 0.942514 ],
	'stdillum-F2': [ 1.339282, 0.943359, 0.562031 ],
	'stdillum-F3': [ 1.575461, 0.891514, 0.380144 ],
	'stdillum-F4': [ 1.805109, 0.834737, 0.266341 ],
	'stdillum-F5': [ 0.914967, 1.036452, 0.889304 ],
	'stdillum-F6': [ 1.315431, 0.958147, 0.485769 ],
	'stdillum-F7': [ 1.000163, 1.000337, 0.996178 ],
	'stdillum-F8': [ 1.176732, 0.975815, 0.719166 ],
	'stdillum-F9': [ 1.376719, 0.931575, 0.568522 ],
	'stdillum-F10': [ 1.176478, 0.976085, 0.717241 ],
	'stdillum-F11': [ 1.410726, 0.925289, 0.530647 ],
	'stdillum-F12': [ 1.766656, 0.845767, 0.270309 ],
};

// A table as a spectrum: linear between its samples, held at its ends (pbrt's PiecewiseLinearSpectrum::FromInterleaved).
function tableSpectrum( t ) {

	const last = t.length - 2;
	return ( lambda ) => {

		const f = Math.min( Math.max( ( lambda - t[ 0 ] ) / 5, 0 ), last );
		const i = Math.min( Math.floor( f ), last - 1 );
		return t[ 1 + i ] + ( t[ 2 + i ] - t[ 1 + i ] ) * ( f - i );

	};

}

// A spectrum s( λ nm ) to linear Rec.709 through the CIE 1931 observer, summed every 1 nm (5 nm steps miss a band's
// hard edges).
function spectrumRGB( s ) {

	let x = 0, y = 0, z = 0;
	for ( let lambda = 360; lambda <= 830; lambda ++ ) {

		const v = s( lambda );
		if ( ! v ) continue;
		const i = Math.min( Math.floor( ( lambda - 360 ) / 5 ), 93 ) * 3, t = ( lambda - 360 ) / 5 - i / 3;
		x += ( CIE_1931[ i ] + ( CIE_1931[ i + 3 ] - CIE_1931[ i ] ) * t ) * v;
		y += ( CIE_1931[ i + 1 ] + ( CIE_1931[ i + 4 ] - CIE_1931[ i + 1 ] ) * t ) * v;
		z += ( CIE_1931[ i + 2 ] + ( CIE_1931[ i + 5 ] - CIE_1931[ i + 2 ] ) * t ) * v;

	}

	const m = XYZ_TO_REC709;
	return [ 0, 3, 6 ].map( r => m[ r ] * x + m[ r + 1 ] * y + m[ r + 2 ] * z );

}

const luminance = ( rgb ) => 0.2126 * rgb[ 0 ] + 0.7152 * rgb[ 1 ] + 0.0722 * rgb[ 2 ];

// An emission spectrum as pbrt's default sensor sees it: linear Rec.709 at luminance 1, negatives clipped.
function emissionRGB( s ) {

	const rgb = spectrumRGB( s );
	const lum = luminance( rgb );
	// Clipped after: pbrt's luminance counts the negative channel, and its picture shows the others at that brightness.
	return lum > 0 ? rgb.map( v => Math.max( 0, v / lum ) ) : [ 0, 0, 0 ];

}

const D65 = tableSpectrum( D65_TABLE );
const D65_LUMINANCE = /*@__PURE__*/ luminance( spectrumRGB( D65 ) );

// A reflectance spectrum as an RGB film shows it under a white (D65) light: XYZ( r · D65 ) / Y( D65 ), negatives
// clipped. `bounded` clamps each wavelength to [0, 1] first, as pbrt's materials clamp a reflectance; a coefficient
// (σa, σs, a mean free path) is weighed the same way, unclamped.
function reflectanceRGB( s, bounded = true ) {

	const r = bounded ? ( lambda ) => Math.min( 1, Math.max( 0, s( lambda ) ) ) : s;
	return spectrumRGB( ( lambda ) => r( lambda ) * D65( lambda ) ).map( ( v ) => Math.max( 0, v / D65_LUMINANCE ) );

}

// A tensor file's element types (pbrt-v4's Tensor::Type): bytes each, and how to read one.
const TENSOR_TYPES = {
	1: [ 1, ( v, o ) => v.getUint8( o ) ], 2: [ 1, ( v, o ) => v.getInt8( o ) ], 3: [ 2, ( v, o ) => v.getUint16( o, true ) ],
	4: [ 2, ( v, o ) => v.getInt16( o, true ) ], 5: [ 4, ( v, o ) => v.getUint32( o, true ) ], 6: [ 4, ( v, o ) => v.getInt32( o, true ) ],
	10: [ 4, ( v, o ) => v.getFloat32( o, true ) ], 11: [ 8, ( v, o ) => v.getFloat64( o, true ) ],
};

/**
 * The fields of a tensor file (RGL's measured BSDFs, as pbrt-v4's MeasuredBxDF reads them): name → `{ shape, data }`,
 * every value a number; null when it is not one, or is cut short.
 * @param {Uint8Array} bytes
 */
export function tensorFields( bytes ) {

	if ( bytes.byteLength < 18 || new TextDecoder().decode( bytes.subarray( 0, 12 ) ) !== 'tensor_file\0' ) return null;
	try {

		return readTensorFields( bytes );

	} catch ( error ) {

		// A header that runs past the file.
		if ( error instanceof RangeError ) return null;
		throw error;

	}

}

function readTensorFields( bytes ) {

	const view = new DataView( bytes.buffer, bytes.byteOffset, bytes.byteLength );
	const count = view.getUint32( 14, true );
	const fields = {};
	let at = 18;
	for ( let f = 0; f < count; f ++ ) {

		const length = view.getUint16( at, true );
		const name = new TextDecoder().decode( bytes.subarray( at + 2, at + 2 + length ) );
		at += 2 + length;
		const ndim = view.getUint16( at, true ), type = bytes[ at + 2 ];
		const offset = Number( view.getBigUint64( at + 3, true ) );
		at += 11;
		const shape = [];
		for ( let d = 0; d < ndim; d ++ ) shape.push( Number( view.getBigUint64( at + 8 * d, true ) ) );
		at += 8 * ndim;
		const n = shape.reduce( ( a, b ) => a * b, 1 );
		const [ size, read ] = TENSOR_TYPES[ type ] ?? [];
		if ( ! size || offset + n * size > bytes.byteLength ) continue;
		const data = new Float64Array( n );
		for ( let i = 0; i < n; i ++ ) data[ i ] = read( view, offset + i * size );
		fields[ name ] = { shape, data };

	}

	return fields;

}

/**
 * A measured BSDF (pbrt-v4's `measured`, an RGL tensor file) as the engine's one lobe can hold it: `{ rgb, alpha }`, the
 * reflectance seen head-on and a GGX α for its microfacets, or null when the file is not one. pbrt samples it by its
 * luminance and visible normals and weighs a sample spectra( u ) / pdf( u ), so the directional albedo is the spectral
 * table's mean over its unit square (bilinear: the trapezoid rule). α is the GGX of least squared log error against
 * the measured NDF up to 70°, every row (an anisotropic file's directions), weighed by solid angle: a two-scale lobe
 * (a glossy core on a wide sheen) keeps the wide one.
 */
export function measuredBSDF( bytes ) {

	const fields = tensorFields( bytes );
	const spectra = fields?.spectra, wavelengths = fields?.wavelengths?.data, ndf = fields?.ndf;
	if ( ! spectra || ! wavelengths || spectra.shape.length !== 5 || spectra.shape[ 2 ] !== wavelengths.length ) return null;
	// [ φ_i ][ θ_i ][ λ ][ y ][ x ]: the first φ and θ (head-on).
	const [ , , nl, ny, nx ] = spectra.shape;
	const weight = ( i, n ) => ( i === 0 || i === n - 1 ? 0.5 : 1 );
	const samples = [];
	for ( let l = 0; l < nl; l ++ ) {

		let sum = 0;
		const base = l * ny * nx;
		for ( let y = 0; y < ny; y ++ ) for ( let x = 0; x < nx; x ++ ) sum += weight( y, ny ) * weight( x, nx ) * spectra.data[ base + y * nx + x ];
		samples.push( wavelengths[ l ], sum / ( ( ny - 1 ) * ( nx - 1 ) ) );

	}

	const rgb = reflectanceRGB( sampledSpectrum( samples ) );
	let alpha = null;
	if ( ndf?.shape.length === 2 ) {

		// u along θ, θ = u² π / 2 (pbrt's u2theta), a row a direction of φ; a solid angle 2π² u sin θ du.
		const [ rows, n ] = ndf.shape;
		const ggx = ( a, theta ) => {

			const c = Math.cos( theta ), t = Math.tan( theta );
			return a * a / ( Math.PI * c ** 4 * ( a * a + t * t ) ** 2 );

		};

		let best = Infinity;
		for ( let k = 1; k <= 400; k ++ ) {

			const a = k / 400;
			let error = 0;
			for ( let r = 0; r < rows; r ++ ) for ( let i = 1; i < n - 1; i ++ ) {

				const u = i / ( n - 1 ), theta = u * u * Math.PI / 2, d = ndf.data[ r * n + i ];
				if ( theta > 70 * Math.PI / 180 || ! ( d > 0 ) ) continue;
				error += Math.log( d / ggx( a, theta ) ) ** 2 * u * Math.sin( theta );

			}

			if ( error < best ) {

				best = error;
				alpha = a;

			}

		}

	}

	return { rgb, alpha };

}

// Inline ( λ value ) samples as pbrt reads them: linear between, 0 outside (PiecewiseLinearSpectrum).
const sampledSpectrum = ( v ) => ( lambda ) => ( lambda < v[ 0 ] || lambda > v[ v.length - ( v.length % 2 ) - 2 ] ? 0 : spectrumAt( v, lambda ) );

/**
 * A spectrum file as pbrt-v4 reads one (`PiecewiseLinearSpectrum::Read`): ( λ nm, value ) pairs, `#` to the end of a
 * line a comment; interleaved samples, or null with the reason when a word is not a number, the count is odd or λ does
 * not increase. Commas separate as spaces do, and a last value needs no newline after it (pbrt is stricter on both).
 * @param {Uint8Array|string} file
 * @returns {{ samples: number[]|null, problem?: string }}
 */
export function spectrumFileSamples( file ) {

	const text = typeof file === 'string' ? file : new TextDecoder().decode( file );
	const samples = [];
	for ( const line of text.split( /\r?\n/ ) ) {

		for ( const word of line.replace( /#.*/, '' ).split( /[\s,]+/ ) ) {

			if ( word === '' ) continue;
			const v = Number( word );
			if ( ! Number.isFinite( v ) ) return { samples: null, problem: `"${word.slice( 0, 20 )}" is not a number` };
			samples.push( v );

		}

	}

	if ( samples.length < 2 || samples.length % 2 ) return { samples: null, problem: `${samples.length} values, not ( λ value ) pairs` };
	for ( let i = 2; i < samples.length; i += 2 ) if ( ! ( samples[ i ] > samples[ i - 2 ] ) ) return { samples: null, problem: 'wavelengths not increasing' };
	return { samples };

}

/** A pbrt light spectrum by name (`stdillum-A`, `-D50`, `-D65`, `-F1` … `-F12`, `illum-acesD60`) at luminance 1, or null. */
export function illuminantRGB( name ) {

	return ILLUMINANT_RGB[ name ]?.slice() ?? null;

}

// Planck's law, unscaled (hc / k = 1.4387769e7 nm·K); black at 0 K and below.
export const blackbodyRGB = ( kelvin ) => emissionRGB( lambda => 1 / ( ( lambda / 100 ) ** 5 * Math.expm1( 1.4387769e7 / ( lambda * kelvin ) ) ) );

// pbrt's BlackbodySpectrum (Planck's curve peaking at 1, at Wien's λ) as its film reads it: not scaled to luminance 1.
export function peakBlackbodyRGB( kelvin ) {

	if ( ! ( kelvin > 0 ) ) return [ 0, 0, 0 ];
	const planck = ( lambda ) => 1 / ( ( lambda / 100 ) ** 5 * Math.expm1( 1.4387769e7 / ( lambda * kelvin ) ) );
	const peak = planck( 2.8977721e6 / kelvin );
	return spectrumRGB( ( lambda ) => planck( lambda ) / peak ).map( ( v ) => Math.max( 0, v ) );

}

// pbrt's sampled spectrum: 0 outside its samples (spectrumAt holds the end values, as an eta wants).
export const sampledEmissionRGB = ( v ) => emissionRGB( sampledSpectrum( v ) );

// ── param accessors ────────────────────────────────────────────────

export function pFloat( params, name, dflt ) {

	const p = param( params, name );
	if ( p && p.type !== 'float' && p.type !== 'integer' ) approximated( params, name );
	return p && typeof p.value[ 0 ] === 'number' ? p.value[ 0 ] : dflt;

}

// The Fraunhofer lines glTF's dispersion is defined on, nm.
const F_LINE = 486.134, D_LINE = 587.562, C_LINE = 656.281;

// A spectrum of ( λ value ) pairs at λ nm: linear between its samples, held at its ends.
function spectrumAt( v, lambda ) {

	const n = v.length - ( v.length % 2 );
	if ( lambda <= v[ 0 ] ) return v[ 1 ];
	for ( let i = 2; i < n; i += 2 ) {

		if ( lambda <= v[ i ] ) return v[ i - 1 ] + ( v[ i + 1 ] - v[ i - 1 ] ) * ( lambda - v[ i - 2 ] ) / ( v[ i ] - v[ i - 2 ] );

	}

	return v[ n - 1 ];

}

/**
 * An index of refraction as glTF gives glass one: a float, or a spectrum (λ value pairs, or a named glass) as its value at
 * the d line and `dispersion`, 20 / its Abbe number ( n_d − 1 ) / ( n_F − n_C ). A spectrum rising from F to C gets
 * none, and counts as approximated.
 * @returns {{ ior: number, dispersion: number }}
 */
function pEta( params, name, dflt ) {

	const p = param( params, name );
	const v = p?.type === 'spectrum' && ( GLASS_ETA[ p.value[ 0 ] ] ?? p.value );
	if ( typeof v?.[ 0 ] !== 'number' ) return { ior: pFloat( params, name, dflt ), dispersion: 0 };
	if ( v.length < 2 ) {

		approximated( params, name );
		return { ior: dflt, dispersion: 0 };

	}

	const ior = spectrumAt( v, D_LINE );
	const spread = spectrumAt( v, F_LINE ) - spectrumAt( v, C_LINE );
	if ( spread > 0 && ior > 1 ) return { ior, dispersion: 20 * spread / ( ior - 1 ) };
	if ( spread !== 0 ) approximated( params, name );
	return { ior, dispersion: 0 };

}

export function pString( params, name, dflt ) {

	const p = param( params, name );
	return p && typeof p.value[ 0 ] === 'string' ? p.value[ 0 ] : dflt;

}

export function pBool( params, name, dflt ) {

	const v = param( params, name )?.value?.[ 0 ];
	return v === undefined ? dflt : v === true || v === 'true';

}

/**
 * Resolve a spectrum/color/float-valued parameter to an RGB triple and/or a
 * texture. Returns `{ rgb, texture }` — exactly one is typically non-null.
 * `bounded` false for a coefficient (σa, σs, mfp), which a sampled spectrum may give past 1.
 * @returns {Promise<{rgb:number[]|null, texture:import('three').Texture|null}>}
 */
export async function resolveSpectrum( params, name, ctx, dfltRGB = null, { bounded = true } = {} ) {

	const p = param( params, name );
	if ( ! p ) return { rgb: dfltRGB, texture: null };

	// Reference to a named texture.
	if ( p.type === 'texture' ) {

		const texName = p.value[ 0 ];
		const tex = await ctx.resolveNamedTexture( texName );
		if ( tex && tex.texture ) return { rgb: tex.constant ?? null, texture: tex.texture };
		if ( tex && tex.constant ) return { rgb: tex.constant, texture: null };
		ctx.warn( `texture "${texName}" could not be resolved` );
		approximated( params, name );
		return { rgb: dfltRGB, texture: null };

	}

	if ( p.type === 'rgb' || p.type === 'color' ) {

		return { rgb: [ p.value[ 0 ], p.value[ 1 ], p.value[ 2 ] ], texture: null };

	}

	if ( p.type === 'float' ) {

		const v = p.value[ 0 ];
		return { rgb: [ v, v, v ], texture: null };

	}

	if ( p.type === 'blackbody' ) {

		// A light's is lightRGB's; pbrt reads any other as a reflectance, the curve peaking at 1 (Wien's λ).
		const kelvin = p.value[ 0 ];
		if ( ! ( kelvin > 0 ) ) return { rgb: [ 0, 0, 0 ], texture: null };
		const planck = ( lambda ) => 1 / ( ( lambda / 100 ) ** 5 * Math.expm1( 1.4387769e7 / ( lambda * kelvin ) ) );
		const peak = planck( 2.8977721e6 / kelvin );
		return { rgb: reflectanceRGB( ( lambda ) => planck( lambda ) / peak ), texture: null };

	}

	if ( p.type === 'spectrum' ) {

		// Named spectrum (e.g. "metal-Au-eta") or sampled [lambda val ...].
		if ( typeof p.value[ 0 ] === 'string' ) {

			approximated( params, name );
			const key = namedMetalKey( p.value[ 0 ] );
			if ( key && METAL_ALBEDO[ key ] ) return { rgb: METAL_ALBEDO[ key ].slice(), texture: null };
			// Not a name: a spectrum file the loader could not read, and said so.
			if ( NAMED_SPECTRUM.test( p.value[ 0 ] ) ) ctx.warn( `named spectrum "${p.value[ 0 ]}" approximated to gray` );
			return { rgb: [ 0.5, 0.5, 0.5 ], texture: null };

		}

		// ( λ value ) samples: the colour they reflect under a white light, as pbrt's RGB film shows it.
		if ( p.value.length < 2 ) return { rgb: dfltRGB ?? [ 0.5, 0.5, 0.5 ], texture: null };
		return { rgb: reflectanceRGB( sampledSpectrum( p.value ), bounded ), texture: null };

	}

	approximated( params, name );
	return { rgb: dfltRGB, texture: null };

}

function namedMetalKey( s ) {

	const m = s.toLowerCase().match( /metal-([a-z0-9]+)/ );
	if ( m ) return m[ 1 ];
	for ( const k of Object.keys( METAL_ALBEDO ) ) if ( s.toLowerCase().includes( k ) ) return k;
	return null;

}

// A float parameter's value, or a float texture's mean (`ctx.floatTextureMean`); null when absent or unreadable.
async function floatOrMean( params, name, ctx ) {

	const p = param( params, name );
	if ( ! p ) return null;
	if ( typeof p.value[ 0 ] === 'number' ) return p.value[ 0 ];
	approximated( params, name );
	if ( p.type === 'texture' ) return ( await ctx.floatTextureMean?.( p.value[ 0 ] ) ) ?? null;
	return null;

}

/**
 * The engine's roughness for pbrt's `roughness` or anisotropic `uroughness`/`vroughness` (their α averaged), under
 * `prefix` for a layer (`conductor.`, `interface.`); a textured roughness counts as its mean. pbrt-v4 takes GGX
 * α = √roughness (`remaproughness`, the default) or α = roughness; the engine's GGX takes α = roughness². Passing
 * pbrt's number through made `remaproughness false` 0.1 an α of 0.01, a near mirror. `dflt` is the engine's.
 */
const remapsRoughness = ( params ) => {

	const remap = param( params, 'remaproughness' )?.value?.[ 0 ];
	return remap !== false && remap !== 'false';

};

async function resolveRoughness( params, dflt, ctx, prefix = '' ) {

	const remap = remapsRoughness( params );
	const alpha = ( r ) => ( remap ? Math.sqrt( Math.max( r, 0 ) ) : r );
	let a = null;
	const r = await floatOrMean( params, `${prefix}roughness`, ctx );
	if ( r !== null ) a = alpha( r );
	else {

		const u = await floatOrMean( params, `${prefix}uroughness`, ctx );
		const v = await floatOrMean( params, `${prefix}vroughness`, ctx );
		if ( u !== null ) a = v !== null ? ( alpha( u ) + alpha( v ) ) / 2 : alpha( u );

	}

	return a === null ? dflt : Math.sqrt( Math.max( a, 0 ) );

}

/**
 * Sets `target` (`roughness` or `clearcoatRoughness`) as resolveRoughness does, except that a textured roughness becomes
 * a roughness map with the remap baked in (`ctx.bakeFloatMap`), the value 1 multiplying it.
 */
async function applyRoughness( mat, target, params, dflt, ctx, prefix = '' ) {

	const single = params[ `${prefix}roughness` ];
	const keys = single ? [ `${prefix}roughness` ] : [ `${prefix}uroughness`, `${prefix}vroughness` ].filter( ( key ) => params[ key ] );
	if ( ctx.bakeFloatMap && keys.some( ( key ) => params[ key ].type === 'texture' ) ) {

		const remap = remapsRoughness( params );
		const alpha = ( r ) => ( remap ? Math.sqrt( Math.max( r, 0 ) ) : Math.max( r, 0 ) );
		const map = await ctx.bakeFloatMap( params, keys, ( values ) => Math.sqrt( values.reduce( ( sum, r ) => sum + alpha( r ), 0 ) / values.length ), remap ? 'remapped roughness' : 'roughness' );
		if ( map ) {

			mat[ `${target}Map` ] = map;
			mat[ target ] = 1;
			return;

		}

	}

	mat[ target ] = await resolveRoughness( params, dflt, ctx, prefix );

}

// A spectrum parameter as one RGB; a texture counts as its mean (`ctx.textureMeanRGB`).
async function spectrumMean( params, key, ctx, dflt ) {

	const p = param( params, key );
	if ( p?.type === 'texture' ) {

		approximated( params, key );
		return ( await ctx.textureMeanRGB?.( p.value[ 0 ] ) ) ?? dflt;

	}

	return ( await resolveSpectrum( params, key, ctx, dflt, { bounded: key === 'reflectance' } ) ).rgb ?? dflt;

}

// pbrt's default subsurface medium (materials.cpp), mm⁻¹.
const SUBSURFACE_SIGMA_A = [ 0.0011, 0.0024, 0.014 ];
const SUBSURFACE_SIGMA_S = [ 2.55, 3.21, 3.77 ];

/**
 * pbrt's `subsurface` as the engine's random walk under a dielectric boundary of `eta`: σt = σa + σs (times `scale`),
 * single-scattering albedo σs / σt, mean free path 1 / σt. The coefficients come as pbrt takes them — a named medium
 * (g 0), `sigma_a` and `sigma_s`, or a `reflectance` and `mfp` (scaled) inverted through the dipole — and default to
 * pbrt's. The base colour is the reflectance the dipole gives, for what reads it as an albedo.
 */
async function applySubsurface( mat, params, ctx ) {

	const { ior: eta, dispersion } = pEta( params, 'eta', 1.33 );
	if ( dispersion > 0 ) approximated( params, 'eta' );
	const scale = pFloat( params, 'scale', 1 );
	const scaled = ( rgb ) => rgb.map( ( v ) => Math.max( 0, v * scale ) );
	let g = pFloat( params, 'g', 0 );
	let sigmaA, sigmaS;

	const name = pString( params, 'name', '' );
	const named = name ? namedScattering( name ) : null;
	if ( name && ! named ) ctx.warn( `subsurface: no medium named "${name}" — using pbrt's default` );

	if ( named ) {

		sigmaA = scaled( named.sigmaA );
		sigmaS = scaled( named.sigmaS );
		g = 0;

	} else if ( params.sigma_a && params.sigma_s ) {

		sigmaA = scaled( await spectrumMean( params, 'sigma_a', ctx, SUBSURFACE_SIGMA_A ) );
		sigmaS = scaled( await spectrumMean( params, 'sigma_s', ctx, SUBSURFACE_SIGMA_S ) );

	} else if ( params.reflectance && ! name ) {

		const reflectance = await spectrumMean( params, 'reflectance', ctx, [ 0.5, 0.5, 0.5 ] );
		const mfp = scaled( params.mfp ? await spectrumMean( params, 'mfp', ctx, [ 1, 1, 1 ] ) : [ 1, 1, 1 ] );
		sigmaA = [];
		sigmaS = [];
		for ( let c = 0; c < 3; c ++ ) {

			const sigmaT = 1 / Math.max( mfp[ c ], 1e-9 );
			// The reduced albedo σ′s / ( σa + σ′s ), σ′s = ( 1 − g ) σs, back to σs at this σt.
			const reduced = albedoForReflectance( reflectance[ c ], eta );
			sigmaS[ c ] = reduced * sigmaT / ( 1 - g + reduced * g );
			sigmaA[ c ] = sigmaT - sigmaS[ c ];

		}

	} else {

		sigmaA = scaled( SUBSURFACE_SIGMA_A );
		sigmaS = scaled( SUBSURFACE_SIGMA_S );

	}

	const sigmaT = sigmaA.map( ( a, c ) => a + sigmaS[ c ] );
	mat.subsurface = 1;
	mat.subsurfaceColor = new Color( ...sigmaT.map( ( t, c ) => ( t > 0 ? sigmaS[ c ] / t : 0 ) ) );
	mat.subsurfaceRadius = sigmaT.map( ( t ) => ( t > 0 ? 1 / t : 1e6 ) );
	mat.subsurfaceRadiusScale = 1;
	mat.subsurfaceAnisotropy = Math.max( - 0.99, Math.min( 0.99, g ) );
	mat.ior = eta;
	mat.metalness = 0;
	mat.color.setRGB( ...sigmaT.map( ( t, c ) => {

		const reducedS = ( 1 - g ) * sigmaS[ c ];
		return t > 0 ? dipoleReflectance( reducedS / ( sigmaA[ c ] + reducedS ), eta ) : 0;

	} ) );
	await applyRoughness( mat, 'roughness', params, 0, ctx );

}

// Two maps read through one UV transform: the same repeat, offset and generated uv set; `b` null is the mesh's own uv.
const oneMapping = ( a, b ) => a === b || ( a.repeat.x === ( b?.repeat.x ?? 1 ) && a.repeat.y === ( b?.repeat.y ?? 1 )
	&& a.offset.x === ( b?.offset.x ?? 0 ) && a.offset.y === ( b?.offset.y ?? 0 )
	&& uvKey( a.userData.pbrtUV ) === uvKey( b?.userData.pbrtUV ) );

// pbrt-v4's default conductor, copper, as RGB.
const COPPER_ETA = [ 0.2, 0.92, 1.1 ], COPPER_K = [ 3.9, 2.45, 2.14 ];
const isNamedSpectrum = ( p ) => p?.type === 'spectrum' && typeof p.value[ 0 ] === 'string';
const sampled = ( p ) => p?.type === 'spectrum' && typeof p.value[ 0 ] === 'number' && p.value.length >= 2;

// A conductor's colour: `reflectance`; else the metal table for a named eta or k — exact for one metal's pair, and
// standing for that metal's eta and k alike when alone (another metal's, or a number, beside it is unused); else
// normal-incidence Fresnel of a measured eta and k, copper's for one not given (under `prefix` for a coated
// conductor). Neither given is copper. Each but a textured reflectance brings its edge tint too, the same Fresnel at 82°.
async function applyConductorColor( mat, params, ctx, prefix, applyAlbedo, setColor ) {

	const refl = await resolveSpectrum( params, 'reflectance', ctx, null );
	const etaKey = `${prefix}eta`, kKey = `${prefix}k`;
	const etaP = params[ etaKey ], kP = params[ kKey ];

	if ( refl.rgb || refl.texture ) {

		applyAlbedo( refl );
		// pbrt's index for a plain reflectance: η 1, k 2 √( r / ( 1 − r ) ). A map's texels each have their own.
		if ( refl.rgb && ! refl.texture ) setMetalEdgeTint( mat, refl.rgb.map( ( v ) => {

			const r = Math.min( 0.9999, Math.max( 0, v ) );
			return edgeTintOf( r, conductorReflectance( 1, 2 * Math.sqrt( r / ( 1 - r ) ), EDGE_COSINE ) );

		} ) );

	} else if ( isNamedSpectrum( etaP ) || isNamedSpectrum( kP ) ) {

		const [ key, other, otherKey ] = isNamedSpectrum( etaP ) ? [ etaKey, kP, kKey ] : [ kKey, etaP, etaKey ];
		const metal = namedMetalKey( param( params, key ).value[ 0 ] );
		const paired = isNamedSpectrum( other ) && namedMetalKey( other.value[ 0 ] ) === metal;
		if ( paired && METAL_ALBEDO[ metal ] ) {

			param( params, otherKey );
			setColor( METAL_ALBEDO[ metal ] );
			setNamedEdge( mat, metal );

		} else {

			setColor( ( await resolveSpectrum( params, key, ctx, DEFAULT_METAL ) ).rgb || DEFAULT_METAL );
			if ( METAL_ALBEDO[ metal ] ) setNamedEdge( mat, metal );
			if ( paired ) approximated( params, otherKey );

		}

	} else if ( sampled( etaP ) || sampled( kP ) ) {

		// pbrt's Fresnel at normal incidence at each wavelength, seen as a reflectance under white. η and k hold their end
		// values outside their samples (a measured metal's cover the visible range); the other, if plain, is constant.
		const along = async ( key, dflt ) => {

			const p = param( params, key );
			if ( sampled( p ) ) return ( lambda ) => spectrumAt( p.value, lambda );
			const rgb = p ? ( await resolveSpectrum( params, key, ctx, dflt, { bounded: false } ) ).rgb ?? dflt : dflt;
			if ( ! p || p.type === 'texture' ) approximated( params, key );
			const mean = ( rgb[ 0 ] + rgb[ 1 ] + rgb[ 2 ] ) / 3;
			return () => mean;

		};

		const eta = await along( etaKey, COPPER_ETA ), k = await along( kKey, COPPER_K );
		const seenAt = ( cos ) => reflectanceRGB( ( lambda ) => conductorReflectance( eta( lambda ), k( lambda ), cos ) );
		const f0 = seenAt( 1 ), f82 = seenAt( EDGE_COSINE );
		setColor( f0 );
		setMetalEdgeTint( mat, f0.map( ( v, i ) => edgeTintOf( v, f82[ i ] ) ) );

	} else if ( etaP || kP ) {

		// ((η-1)²+k²)/((η+1)²+k²); a texture's mean is not read here, so it takes copper's value.
		const measured = async ( key, dflt ) => {

			if ( ! params[ key ] ) return dflt;
			const { rgb, texture } = await resolveSpectrum( params, key, ctx, dflt, { bounded: false } );
			if ( texture || ! rgb ) approximated( params, key );
			return ( ! texture && rgb ) || dflt;

		};

		const eta = await measured( etaKey, COPPER_ETA ), k = await measured( kKey, COPPER_K );
		const at = ( cos ) => eta.map( ( n, i ) => conductorReflectance( n, k[ i ], cos ) );
		const f0 = at( 1 ), f82 = at( EDGE_COSINE );
		setColor( f0 );
		setMetalEdgeTint( mat, f0.map( ( v, i ) => edgeTintOf( v, f82[ i ] ) ) );

	} else {

		setColor( METAL_ALBEDO.cu );
		setNamedEdge( mat, 'cu' );

	}

	mat.metalness = 1;

}

// pbrt-v4 HairBxDF::SigmaAFromConcentration: each melanin's absorption, sRGB.
const EUMELANIN_SIGMA_A = [ 0.419, 0.697, 1.37 ];
const PHEOMELANIN_SIGMA_A = [ 0.187, 0.4, 1.05 ];

/**
 * pbrt's hair is a fibre BSDF (Chiang et al. 2016); here a surface with the colour a volume of those fibres takes and
 * the fibres' dielectric shine. The colour is the reflectance c that pbrt's SigmaAFromReflectance inverts: c =
 * exp( −√σa · f( βn ) ), σa from `sigma_a`, `reflectance` (c itself) or the melanins, as pbrt picks among them. The shine
 * is the cuticle's (`eta`), as rough as the longitudinal spread βm gives (v = ( 0.726 βm + 0.812 βm² + 3.7 βm²⁰ )²,
 * GGX α ≈ √( 2v )). The fibre's azimuthal spread, its tilt and its forward scattering are not modelled.
 */
async function applyHair( mat, params, ctx ) {

	// A float, or a float texture's mean (reported approximated); its default where neither is read.
	const scalar = async ( key, dflt ) => ( await floatOrMean( params, key, ctx ) ) ?? dflt;
	// pbrt's GetBxDF clamps both spreads to [0.01, 1].
	const spread = ( v ) => Math.min( 1, Math.max( 0.01, v ) );

	ctx.warn( 'material "hair": its fibre scattering drawn as a surface of the fibres\' colour and shine' );
	const betaM = spread( await scalar( 'beta_m', 0.3 ) ), betaN = spread( await scalar( 'beta_n', 0.3 ) );
	const reach = 5.969 - 0.215 * betaN + 2.532 * betaN ** 2 - 10.73 * betaN ** 3 + 5.574 * betaN ** 4 + 0.245 * betaN ** 5;
	const fromSigma = ( sigma ) => sigma.map( ( s ) => Math.exp( - Math.sqrt( Math.max( 0, s ) ) * reach ) );

	let color;
	// A textured spectrum counts as its mean (spectrumMean, reported approximated).
	if ( param( params, 'sigma_a' ) ) {

		const sigma = param( params, 'sigma_a' ).type === 'texture'
			? await spectrumMean( params, 'sigma_a', ctx, null )
			: ( await resolveSpectrum( params, 'sigma_a', ctx, null, { bounded: false } ) ).rgb;
		color = sigma && fromSigma( sigma );

	} else if ( param( params, 'reflectance' ) || param( params, 'color' ) ) {

		const key = param( params, 'reflectance' ) ? 'reflectance' : 'color';
		color = ( await spectrumMean( params, key, ctx, null ) )?.map( ( v ) => Math.min( 1, Math.max( 0, v ) ) );

	} else {

		const named = param( params, 'eumelanin' ) || param( params, 'pheomelanin' );
		const ce = named ? Math.max( 0, await scalar( 'eumelanin', 0 ) ) : 1.3, cp = named ? Math.max( 0, await scalar( 'pheomelanin', 0 ) ) : 0;
		color = fromSigma( EUMELANIN_SIGMA_A.map( ( e, c ) => ce * e + cp * PHEOMELANIN_SIGMA_A[ c ] ) );

	}

	// c is what a deep layer of fibres shows after many bounces; each fibre's own albedo is Kubelka–Munk's for it.
	const deep = color ?? fromSigma( EUMELANIN_SIGMA_A.map( ( e ) => 1.3 * e ) );
	mat.color.setRGB( ...deep.map( ( r ) => 2 * r / ( 1 + r * r ) ) );
	mat.metalness = 0;
	mat.ior = await scalar( 'eta', 1.55 );
	const v = ( 0.726 * betaM + 0.812 * betaM ** 2 + 3.7 * betaM ** 20 ) ** 2;
	mat.roughness = Math.min( 1, Math.sqrt( Math.sqrt( 2 * v ) ) );
	// What the colour and the shine leave out: the azimuthal spread (βn only sets the colour), the tilt.
	if ( param( params, 'alpha' ) ) approximated( params, 'alpha' );
	approximated( params, 'beta_n' );

}

const MIXED_LAYERS = [
	[ 'sheen', 'sheenColor', 'sheenRoughness', 'sheenColorMap', 'sheenRoughnessMap' ],
	[ 'iridescence', 'iridescenceIOR', 'iridescenceThicknessRange', 'iridescenceMap', 'iridescenceThicknessMap' ],
	[ 'anisotropy', 'anisotropyRotation', 'anisotropyMap' ],
	[ 'subsurface', 'subsurfaceColor', 'subsurfaceRadius', 'subsurfaceRadiusScale', 'subsurfaceAnisotropy' ],
];

/**
 * Two materials as one, `t` of the way from `matA` to `matB`, into `mat`: colours, factors and coat lerped (pbrt's
 * `mix`, a MaterialX mix of surfaces). `baked` (a bake by a texture amount: its `texture` the colours, `surface` the
 * coat, roughness, metalness and specular as R, G, B, A) replaces what it holds; maps otherwise come from the larger side.
 */
export function mixMaterials( mat, matA, matB, t, baked = null ) {

	const lerp = ( a, b ) => a * ( 1 - t ) + b * t;
	// A colour made for its map's brightest texel (diffusetransmission's pbrtFlat) mixes at that peak, so the
	// dominant side's map darkens it and never takes it past 1.
	const flatOf = ( m, key ) => ( m.userData.pbrtFlat ? new Color( ...m.userData.pbrtFlat[ key ] ) : m[ key ] );
	// An inner mix with a baked surface keeps its values in userData: its factors there are 1s under a map.
	const surface = ( m, key ) => m.userData.pbrtSurface?.[ key ] ?? m[ key ] ?? 0;
	mat.color.lerpColors( flatOf( matA, 'color' ), flatOf( matB, 'color' ), t );
	mat.roughness = lerp( surface( matA, 'roughness' ), surface( matB, 'roughness' ) );
	mat.metalness = lerp( surface( matA, 'metalness' ), surface( matB, 'metalness' ) );
	// MeshPhysicalMaterial's own default is a full specular lobe, which pbrt's diffuse does not have.
	const specular = ( m ) => m.userData.pbrtSurface?.specularIntensity ?? m.specularIntensity ?? 1;
	mat.specularIntensity = lerp( specular( matA ), specular( matB ) );
	// The edge tint of the metal in the mix, each side's by the metal it brings. A dielectric share is tinted with it:
	// its reflectance head on is 4 %, so under 1 % of the light.
	if ( matA.metalEdgeTint || matB.metalEdgeTint ) {

		const metalA = surface( matA, 'metalness' ) * ( 1 - t ), metalB = surface( matB, 'metalness' ) * t;
		const tintOf = ( m ) => ( m.metalEdgeTint ? m.specularColor : new Color( 1, 1, 1 ) );
		if ( metalA + metalB > 0 ) setMetalEdgeTint( mat, new Color().lerpColors( tintOf( matA ), tintOf( matB ), metalB / ( metalA + metalB ) ).toArray() );

	}

	mat.ior = lerp( matA.ior ?? 1.5, matB.ior ?? 1.5 );
	mat.transmission = lerp( matA.transmission ?? 0, matB.transmission ?? 0 );
	mat.thickness = lerp( matA.thickness ?? 0, matB.thickness ?? 0 );
	const coatA = surface( matA, 'clearcoat' ) * ( 1 - t ), coatB = surface( matB, 'clearcoat' ) * t;
	mat.clearcoat = coatA + coatB;
	// Weighed by the coat each side brings: a coat on one side alone keeps that side's roughness.
	const coatRoughness = ( m ) => m.clearcoatRoughness ?? 0;
	mat.clearcoatRoughness = coatA + coatB > 0 ? ( coatA * coatRoughness( matA ) + coatB * coatRoughness( matB ) ) / ( coatA + coatB ) : lerp( coatRoughness( matA ), coatRoughness( matB ) );
	mat.emissive.lerpColors( matA.emissive, matB.emissive, t );
	const dtA = matA.diffuseTransmission ?? 0, dtB = matB.diffuseTransmission ?? 0;
	if ( dtA > 0 || dtB > 0 ) {

		mat.diffuseTransmission = lerp( dtA, dtB );
		const white = new Color( 1, 1, 1 );
		mat.diffuseTransmissionColor = new Color().lerpColors( flatOf( matA, 'diffuseTransmissionColor' ) ?? white, flatOf( matB, 'diffuseTransmissionColor' ) ?? white, t );
		mat.diffuseTransmissionColorMap = ( t < 0.5 ? matA : matB ).diffuseTransmissionColorMap ?? null;

	}

	mat.emissiveIntensity = lerp( matA.emissiveIntensity ?? 0, matB.emissiveIntensity ?? 0 );
	// Each layer's weight lerped, its settings from the side bringing more of it.
	for ( const [ weight, ...keys ] of MIXED_LAYERS ) {

		const a = matA[ weight ] ?? 0, b = matB[ weight ] ?? 0;
		if ( ! ( a > 0 || b > 0 ) ) continue;
		mat[ weight ] = lerp( a, b );
		const from = a * ( 1 - t ) >= b * t ? matA : matB;
		for ( const key of keys ) if ( from[ key ] !== undefined ) mat[ key ] = from[ key ]?.isColor ? from[ key ].clone() : Array.isArray( from[ key ] ) ? [ ...from[ key ] ] : from[ key ];

	}

	// Maps can't be lerped — pick the dominant side, unless the amount's own texture baked them together.
	mat.map = ( t < 0.5 ? matA.map : matB.map ) || null;
	mat.normalMap = ( t < 0.5 ? matA.normalMap : matB.normalMap ) || null;
	if ( baked?.texture ) {

		mat.map = baked.texture;
		mat.color.setRGB( 1, 1, 1 );

	}

	if ( baked?.surface ) {

		mat.userData.pbrtSurface = { roughness: mat.roughness, metalness: mat.metalness, clearcoat: mat.clearcoat, specularIntensity: mat.specularIntensity };
		mat.roughnessMap = mat.metalnessMap = baked.surface;
		mat.roughness = mat.metalness = 1;
		// The engine reads the coat and specular maps through the base colour map's transform: only where they agree.
		const aligned = oneMapping( baked.surface, mat.map );
		if ( mat.clearcoat > 0 && aligned ) {

			mat.clearcoatMap = baked.surface;
			mat.clearcoat = 1;

		}

		if ( specular( matA ) !== specular( matB ) && aligned ) {

			mat.specularIntensityMap = baked.surface;
			mat.specularIntensity = 1;

		}

	}

	return mat;

}

/**
 * Build a MeshPhysicalMaterial from a pbrt material definition.
 * @param {{type:string, params:object}} def
 * @param {object} ctx - { resolveNamedTexture, warn }
 * @returns {Promise<MeshPhysicalMaterial>}
 */
export async function buildMaterial( def, ctx ) {

	// Built already, by the USD importer.
	if ( def?.material ) return def.material;

	const type = def?.type || 'diffuse';
	const params = def?.params || {};
	ctx.trackParams?.( params, `Material ${type}`, 'type' );
	const mat = new MeshPhysicalMaterial( { side: DoubleSide, roughness: 1, metalness: 0 } );
	// pbrt's eta is the surface's own ratio, inside over outside.
	mat.relativeIOR = true;

	const setColor = ( rgb ) => {

		if ( rgb ) mat.color.setRGB( rgb[ 0 ], rgb[ 1 ], rgb[ 2 ] );

	};

	// Apply a resolved reflectance to the base color + map. A `scale` texture
	// yields BOTH an rgb tint and a texture — keep the tint as color so three
	// multiplies map×color. A plain imagemap (no tint) neutralizes color to white.
	const applyAlbedo = ( refl ) => {

		setColor( refl.rgb );
		if ( refl.texture ) {

			mat.map = refl.texture;
			if ( ! refl.rgb ) mat.color.setRGB( 1, 1, 1 );

		}

	};

	switch ( type ) {

		case 'diffuse': {

			// Lambertian: no dielectric specular layer, which MeshPhysicalMaterial has by default.
			applyAlbedo( await resolveSpectrum( params, 'reflectance', ctx, [ 0.5, 0.5, 0.5 ] ) );
			mat.roughness = 1;
			mat.metalness = 0;
			mat.specularIntensity = 0;
			break;

		}

		case 'conductor':
		case 'metal': {

			await applyConductorColor( mat, params, ctx, '', applyAlbedo, setColor );
			// pbrt's roughness defaults to 0, a mirror.
			await applyRoughness( mat, 'roughness', params, 0, ctx );
			break;

		}

		case 'coatedconductor': {

			// A conductor under a dielectric coat; pbrt's roughnesses default to 0 for both.
			await applyConductorColor( mat, params, ctx, 'conductor.', applyAlbedo, setColor );
			await applyRoughness( mat, 'roughness', params, 0, ctx, 'conductor.' );
			mat.clearcoat = 1;
			await applyRoughness( mat, 'clearcoatRoughness', params, 0, ctx, 'interface.' );
			break;

		}

		case 'dielectric':
		case 'thindielectric': {

			mat.transmission = 1;
			mat.metalness = 0;
			mat.color.setRGB( 1, 1, 1 );
			const eta = pEta( params, 'eta', 1.5 );
			mat.ior = eta.ior;
			// A thin dielectric bends no light, so its spectrum splits no colours.
			if ( type === 'dielectric' ) mat.dispersion = eta.dispersion;
			else if ( eta.dispersion > 0 ) approximated( params, 'eta' );
			await applyRoughness( mat, 'roughness', params, 0, ctx );
			mat.thickness = type === 'thindielectric' ? 0 : pFloat( params, 'thickness', 0 );
			break;

		}

		case 'coateddiffuse': {

			applyAlbedo( await resolveSpectrum( params, 'reflectance', ctx, [ 0.5, 0.5, 0.5 ] ) );
			mat.roughness = 0.6;
			mat.metalness = 0;
			mat.clearcoat = 1;
			await applyRoughness( mat, 'clearcoatRoughness', params, 0, ctx );
			break;

		}

		case 'diffusetransmission': {

			// pbrt reflects R and transmits T, both diffusely and both × `scale`, clamped to [0, 1]; no specular layer.
			// The diffuse lobe reflects (1 − dt) · colour · map and transmits dt · its colour · its map: dt is T's peak,
			// each colour its lobe's peak over its share × its map's brightest texel, exact while max R + max T ≤ 1.
			// `userData.pbrtFlat` keeps each colour at its peak, for where its map is dropped.
			const scale = pFloat( params, 'scale', 1 );
			const unit = ( v ) => Math.min( 1, Math.max( 0, scale * v ) );
			const lobe = async ( key ) => {

				const { rgb, texture } = await resolveSpectrum( params, key, ctx, [ 0.25, 0.25, 0.25 ] );
				const name = texture ? param( params, key )?.value[ 0 ] : null;
				const most = ( name && await ctx.textureMaxRGB?.( name ) ) || [ 1, 1, 1 ];
				return { texture, most, peak: ( rgb ?? [ 1, 1, 1 ] ).map( ( v, c ) => unit( v * most[ c ] ) ) };

			};

			const R = await lobe( 'reflectance' ), T = await lobe( 'transmittance' );
			const dt = Math.min( 0.99, Math.max( ...T.peak ) );
			const flat = ( l, share ) => l.peak.map( ( v ) => ( share > 0 ? Math.min( 1, v / share ) : 1 ) );
			const mapped = ( l, share ) => flat( l, share ).map( ( v, c ) => ( l.texture && l.most[ c ] > 0 ? v / l.most[ c ] : v ) );
			// T's map is read on the reflectance map's transform (the extension maps share it): another mapping is flat.
			const shared = T.texture && oneMapping( T.texture, R.texture );
			if ( T.texture && ! shared ) {

				ctx.warn( 'diffusetransmission: a textured "transmittance" mapped unlike its reflectance — flat at its brightest' );
				approximated( params, 'transmittance' );

			}

			mat.color.setRGB( ...mapped( R, 1 - dt ) );
			mat.map = R.texture ?? null;
			mat.diffuseTransmission = dt;
			mat.diffuseTransmissionColor = new Color().setRGB( ...( shared ? mapped( T, dt ) : flat( T, dt ) ) );
			if ( shared ) mat.diffuseTransmissionColorMap = T.texture;
			if ( R.texture || shared ) mat.userData.pbrtFlat = { color: flat( R, 1 - dt ), diffuseTransmissionColor: flat( T, dt ) };
			mat.roughness = 1;
			mat.metalness = 0;
			mat.specularIntensity = 0;
			break;

		}

		case 'interface':
		case 'none':
		case '': {

			// Medium boundary with no surface scattering — render as clear passthrough.
			mat.transmission = 1;
			mat.ior = 1.0;
			mat.roughness = 0;
			mat.color.setRGB( 1, 1, 1 );
			break;

		}

		case 'mix': {

			// pbrt blends two named materials by `amount`. Without a real layered BxDF
			// we lerp the two resolved MeshPhysicalMaterials' scalar/color properties
			// — physically loose but visually faithful, and crucially silent on success
			// instead of warning per shape. Recursive: mix-in-mix terminates as the
			// chain bottoms out at a non-mix.
			const matNames = param( params, 'materials' )?.value || [];
			const t = Math.max( 0, Math.min( 1, pFloat( params, 'amount', 0.5 ) ) );
			const defA = matNames[ 0 ] ? ctx.namedMaterials?.get( matNames[ 0 ] ) : null;
			const defB = matNames[ 1 ] ? ctx.namedMaterials?.get( matNames[ 1 ] ) : null;

			if ( defA && defB ) {

				const [ matA, matB ] = await Promise.all( [ buildMaterial( defA, ctx ), buildMaterial( defB, ctx ) ] );
				// pbrt picks the second material where a texture amount says so; its colours, clear coat, roughness and
				// metalness are baked by that texture (`ctx.bakeMaterialMix`) and the rest is weighed by its mean.
				const amountP = params.amount;
				const baked = amountP?.type === 'texture' ? await ctx.bakeMaterialMix?.( matA, matB, amountP.value[ 0 ] ) : null;
				mixMaterials( mat, matA, matB, baked ? baked.mean : t, baked );
				break;

			}

			ctx.warn( `material "mix" — could not resolve inner materials [${matNames.join( ', ' )}], falling back to diffuse` );
			mat.color.set( new Color( 0.6, 0.6, 0.6 ) );
			break;

		}

		case 'subsurface': {

			await applySubsurface( mat, params, ctx );
			break;

		}

		case 'hair': {

			await applyHair( mat, params, ctx );
			break;

		}

		case 'measured': {

			// Its head-on reflectance and the wide scale of its microfacets: one lobe, so approximated.
			const filename = pString( params, 'filename', null );
			const bytes = filename && ctx.readFile ? await ctx.readFile( filename ) : null;
			const measured = bytes && measuredBSDF( bytes );
			approximated( params, 'filename' );
			if ( ! measured ) {

				ctx.warn( `measured BSDF "${filename}" could not be read — using a grey diffuse` );
				setColor( [ 0.5, 0.5, 0.5 ] );
				mat.roughness = 1;
				break;

			}

			setColor( measured.rgb );
			mat.roughness = measured.alpha === null ? 1 : Math.sqrt( measured.alpha );
			break;

		}

		default: {

			ctx.warn( `unknown material "${type}" — using neutral diffuse` );
			mat.color.set( new Color( 0.6, 0.6, 0.6 ) );
			break;

		}

	}

	const normalMap = pString( params, 'normalmap', null );
	if ( normalMap && ctx.resolveNormalMap ) mat.normalMap = await ctx.resolveNormalMap( normalMap );
	// pbrt shades a coat in the same normal-mapped frame as what it covers.
	if ( mat.clearcoat > 0 && mat.normalMap ) mat.clearcoatNormalMap = mat.normalMap;

	// pbrt-v4 bump-maps through `displacement`, a height in scene units.
	if ( param( params, 'displacement' )?.type === 'texture' && ctx.heightMap ) {

		const height = await ctx.heightMap( params, 'displacement' );
		if ( height ) {

			mat.bumpMap = height.map;
			mat.bumpDistance = height.distance;

		}

	}

	mat.roughness = Math.max( 0, Math.min( 1, mat.roughness ) );
	return mat;

}
