import { Vector3 } from 'three';

// What an area light's width and height are multiplied by in the world. Never negative: a mirrored node decomposes to a
// negative X with its rotation already right, and that sign would turn the lit side round. An EXT_lights_area light
// (`__gltfAreaLight`) grows evenly, by the largest of the three, as the extension defines it.
export function areaLightScale( light ) {

	const [ x, y, z ] = light.getWorldScale( new Vector3() ).toArray().map( Math.abs );
	return light.userData.__gltfAreaLight ? new Array( 2 ).fill( Math.max( x, y, z ) ) : [ x, y ];

}
