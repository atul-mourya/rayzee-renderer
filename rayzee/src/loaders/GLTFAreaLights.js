import { Color, LinearSRGBColorSpace, RectAreaLight } from 'three';

export const AREA_LIGHTS_EXTENSION = 'EXT_lights_area';

// Luminous efficacy glTF, three.js and Blender's exporter all assume (PBR_WATTS_TO_LUMENS).
export const LUMENS_PER_WATT = 683;

const TYPES = [ 'rect', 'disk' ];

/**
 * A GLTFLoader plugin for EXT_lights_area (a draft: KhronosGroup/glTF#2525), which three.js does not read: `rect` and
 * `disk` lights in nits. The nits become the radiance AssetLoader converts to power through the light's world area,
 * and `areaLightIntensityScale` does not apply.
 * @param {Function} [onSkipped] - called with ( message, detail ) for a light the file asks for that cannot be made
 */
export function areaLightsPlugin( parser, onSkipped = () => {} ) {

	const made = [];

	return {

		name: AREA_LIGHTS_EXTENSION,

		createNodeAttachment( nodeIndex ) {

			const node = parser.json.nodes[ nodeIndex ];
			const reference = node.extensions?.[ AREA_LIGHTS_EXTENSION ];
			if ( ! reference ) return null;

			const index = reference.light;
			const definition = parser.json.extensions?.[ AREA_LIGHTS_EXTENSION ]?.lights?.[ index ];
			const { name, color = [ 1, 1, 1 ], intensity = 1000, type = 'rect', size = 1, rect } = definition ?? {};
			if ( ! definition || ! TYPES.includes( type ) ) {

				const why = definition ? `its type '${type}' is neither rect nor disk` : `the file has no light ${index}`;
				onSkipped( `${AREA_LIGHTS_EXTENSION}: no light was made for node "${node.name ?? nodeIndex}" — ${why}`, { node: node.name ?? nodeIndex, light: index, type: definition?.type } );
				return null;

			}

			const light = new RectAreaLight( new Color().setRGB( ...color, LinearSRGBColorSpace ), intensity / LUMENS_PER_WATT, type === 'rect' ? size * ( rect?.aspect ?? 1 ) : size, size );
			light.name = parser.createUniqueName( name || `area_light_${index}` );
			light.userData.__gltfAreaLight = true;
			made.push( { light, type, extras: { ...definition.extras, ...node.extras } } );
			return Promise.resolve( light );

		},

		// What the extension has no field for, from the extras of the light or, over them, of the node. Here, as three.js
		// copies all of a node's extras onto a light alone on it.
		afterRoot() {

			for ( const { light, type, extras } of made ) {

				light.userData.shape = extras.shape === 'ellipse' ? 'ellipse' : type === 'disk' ? 'disk' : 'rectangle';
				if ( Number.isFinite( extras.spread ) ) light.userData.spread = extras.spread;

			}

		},

	};

}
