import { Color, LinearSRGBColorSpace, RectAreaLight } from 'three';

export const AREA_LIGHTS_EXTENSION = 'EXT_lights_area';

// Luminous efficacy glTF, three.js and Blender's exporter all assume (PBR_WATTS_TO_LUMENS).
export const LUMENS_PER_WATT = 683;

/**
 * A GLTFLoader plugin for EXT_lights_area (a draft: KhronosGroup/glTF#2525), which three.js does not read: glTF's
 * RectLight and DiskLight. Its nits become the radiance AssetLoader converts to power through the light's world area,
 * and `areaLightIntensityScale` does not apply. A node's extras land on the light, so `spread`, or an ellipse as
 * `shape`, can come with it.
 */
export function areaLightsPlugin( parser ) {

	return {

		name: AREA_LIGHTS_EXTENSION,

		createNodeAttachment( nodeIndex ) {

			const index = parser.json.nodes[ nodeIndex ].extensions?.[ AREA_LIGHTS_EXTENSION ]?.light;
			const definition = parser.json.extensions?.[ AREA_LIGHTS_EXTENSION ]?.lights?.[ index ];
			if ( ! definition ) return null;

			const { name, color = [ 1, 1, 1 ], intensity = 1000, type = 'rect', size = 1, rect } = definition;
			const disk = type === 'disk';
			const light = new RectAreaLight( new Color().setRGB( ...color, LinearSRGBColorSpace ), intensity / LUMENS_PER_WATT, disk ? size : size * ( rect?.aspect ?? 1 ), size );
			light.name = parser.createUniqueName( name || `area_light_${index}` );
			if ( disk ) light.userData.shape = 'disk';
			return Promise.resolve( light );

		},

	};

}
