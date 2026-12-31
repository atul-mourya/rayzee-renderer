import { Vector3 } from 'three';

// What an area light's width and height are multiplied by in the world. Never negative: a mirrored node decomposes to a
// negative X with its rotation already right, and that sign would turn the lit side round.
export function areaLightScale( light ) {

	const { x, y } = light.getWorldScale( new Vector3() );
	return [ Math.abs( x ), Math.abs( y ) ];

}
