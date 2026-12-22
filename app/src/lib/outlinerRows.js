// The Outliner's rows are a fixed 28 px (h-7); it mounts only those in view.
export const ROW_HEIGHT = 28;

/** The icon an Outliner mesh row shows, from its node's `geometry`. */
export function meshShape( item ) {

	const geometry = item.geometry || '';
	if ( geometry === 'BoxGeometry' ) return 'box';
	if ( geometry === 'SphereGeometry' ) return 'sphere';
	if ( geometry === 'CylinderGeometry' ) return 'cylinder';
	if ( geometry === 'ConeGeometry' ) return 'cone';
	return 'mesh';

}

/** A three.js object as an Outliner node. `geometry` is three's type name ('BoxGeometry'), which minifying keeps. */
export function layerItem( object ) {

	return {
		name: object.userData?.__rayzeeName || object.name || `${object.type} ${object.id}`,
		type: object.type,
		uuid: object.uuid,
		geometry: object.geometry?.type ?? '',
		visible: object.visible ?? true,
		toCamera: object.userData?.visibleToCamera !== false,
		// Top-level loaded models are tagged and can be removed from the scene.
		removable: !! object.userData?.__rayzeeSceneObject,
		children: object.children.map( layerItem ),
	};

}

/**
 * The open tree as one list: a row a node, its children after it while it is open. `changes` holds, by uuid, the
 * `visible` and `toCamera` changed since the nodes were made.
 */
export function flattenRows( nodes, collapsed, changes, depth = 0, parentHidden = false, out = [] ) {

	for ( const item of nodes ) {

		const { visible, toCamera } = { visible: item.visible, toCamera: item.toCamera, ...changes.get( item.uuid ) };
		const open = ! collapsed.has( item.uuid );
		out.push( { item, depth, parentHidden, visible, toCamera, open } );
		if ( open && item.children.length > 0 ) flattenRows( item.children, collapsed, changes, depth + 1, parentHidden || ! visible, out );

	}

	return out;

}

/** The scroll position that brings row `index` into a view `height` px tall now at `top`: the nearest edge, or none. */
export function scrollToShow( index, top, height, rowHeight = ROW_HEIGHT ) {

	const start = index * rowHeight, end = start + rowHeight;
	if ( start < top ) return start;
	if ( end > top + height ) return end - height;
	return top;

}

/** The uuids above `uuid` in `nodes`, root first; null when it is not there. */
export function ancestorsOf( nodes, uuid, trail = [] ) {

	for ( const node of nodes ) {

		if ( node.uuid === uuid ) return trail;
		const found = ancestorsOf( node.children, uuid, [ ...trail, node.uuid ] );
		if ( found ) return found;

	}

	return null;

}
