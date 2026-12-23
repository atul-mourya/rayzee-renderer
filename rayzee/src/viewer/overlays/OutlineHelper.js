import { outline } from 'three/addons/tsl/display/OutlineNode.js';
import { MeshBasicNodeMaterial, QuadMesh } from 'three/webgpu';
import { AddEquation, BufferAttribute, BufferGeometry, Color, CustomBlending, OneFactor } from 'three';
import { uniform, vec4 } from 'three/tsl';
import { posedAttributes } from '../../scene/MeshPose.js';

// three.js puts every morph target of a mesh it draws in a texture layer (2048 at most), selected or not. Past this many (a
// cloth's clip has one a frame) the mesh is drawn from a copy posed on the CPU.
const MAX_MORPH_TARGETS = 64;

/**
 * OutlineHelper — Renders selection outlines as a post-pipeline overlay.
 *
 * Uses Three.js OutlineNode internally but renders to a separate fullscreen
 * quad, composited on top of the path traced image. Drawn by OverlayManager's
 * scene layer, which runs at **view resolution** — so outlines stay a crisp
 * screen-space width regardless of the path tracer's render resolution.
 *
 * The quad is additive, but writes coverage into alpha (rather than a constant
 * 1.0) so it composites correctly onto the transparent overlay surface instead
 * of turning the whole frame opaque.
 *
 * Layer: 'scene' (rendered by OverlayManager's 3D pass, not HUD canvas).
 *
 * @example
 *   const outlineHelper = new OutlineHelper( meshScene, camera );
 *   overlayManager.register( 'outline', outlineHelper );
 *   outlineHelper.setSelectedObjects( [ mesh ] );
 */
export class OutlineHelper {

	constructor( scene, camera ) {

		this.layer = 'scene';
		this._enabled = true;
		this._scene = scene;
		this._camera = camera;
		this._posed = new Map(); // mesh → { geometry, weights }: what it is drawn from
		this._build( [] );

	}

	// OutlineNode reads the camera's type once, as it builds its depth test.
	_build( selectedObjects ) {

		this._orthographic = this._camera.isOrthographicCamera === true;

		// Outline node (handles its own multi-pass rendering via updateBefore).
		// It sizes its render targets from the drawing buffer of whatever renderer
		// draws it — the view overlay surface — so no size override is needed.
		this._outlineNode = outline( this._scene, this._camera, {
			selectedObjects,
			edgeThickness: uniform( 1.0 ),
			edgeGlow: uniform( 0.0 ),
		} );

		// Build the outline color from visible + hidden edges
		const edgeStrength = uniform( 3.0 );
		const visibleEdgeColor = uniform( new Color( 0xffffff ) );
		const hiddenEdgeColor = uniform( new Color( 0x190a05 ) );
		const { visibleEdge, hiddenEdge } = this._outlineNode;
		const outlineColorNode = visibleEdge.mul( visibleEdgeColor )
			.add( hiddenEdge.mul( hiddenEdgeColor ) )
			.mul( edgeStrength );

		const coverage = outlineColorNode.r.max( outlineColorNode.g ).max( outlineColorNode.b ).clamp( 0.0, 1.0 );

		// Fullscreen quad, premultiplied-additive: dst.rgb += src.rgb, dst.a += src.a.
		// Spelled out rather than AdditiveBlending + premultipliedAlpha, because the
		// latter also makes NodeMaterial multiply rgb by alpha — squaring a soft edge.
		this._material = new MeshBasicNodeMaterial();
		this._material.colorNode = vec4( outlineColorNode, coverage );
		this._material.transparent = true;
		this._material.blending = CustomBlending;
		this._material.blendEquation = AddEquation;
		this._material.blendSrc = OneFactor;
		this._material.blendDst = OneFactor;
		this._material.blendEquationAlpha = AddEquation;
		this._material.blendSrcAlpha = OneFactor;
		this._material.blendDstAlpha = OneFactor;
		this._material.toneMapped = false;
		this._material.depthTest = false;
		this._material.depthWrite = false;

		this._quad = new QuadMesh( this._material );

	}

	/**
	 * Sets the objects to outline.
	 * @param {Object3D[]} objects
	 */
	setSelectedObjects( objects ) {

		this._outlineNode.selectedObjects = objects;
		const known = this._posed;
		this._posed = new Map();
		if ( objects.length ) this._scene.traverse( ( mesh ) => {

			if ( ! mesh.isMesh || mesh.isSkinnedMesh || ! ( mesh.geometry.morphAttributes.position?.length > MAX_MORPH_TARGETS ) ) return;
			this._posed.set( mesh, known.get( mesh ) ?? { geometry: null, weights: null } );
			known.delete( mesh );

		} );
		for ( const { geometry } of known.values() ) geometry?.dispose();

	}

	/** `mesh`'s geometry as it is posed now, without its morph targets. @private */
	_poseOf( mesh, copy ) {

		const { geometry, morphTargetInfluences: weights } = mesh;
		if ( ! copy.geometry ) {

			copy.geometry = new BufferGeometry().setIndex( geometry.index );
			copy.geometry.groups = geometry.groups;
			copy.geometry.boundingSphere = geometry.boundingSphere;
			copy.geometry.setAttribute( 'position', new BufferAttribute( new Float32Array( geometry.attributes.position.count * 3 ), 3 ) );

		}

		if ( ! copy.weights || weights.some( ( w, i ) => w !== copy.weights[ i ] ) ) {

			const { position } = copy.geometry.attributes, from = posedAttributes( mesh, false )?.position ?? geometry.attributes.position;
			for ( let i = 0; i < position.count; i ++ ) position.setXYZ( i, from.getX( i ), from.getY( i ), from.getZ( i ) );
			position.needsUpdate = true;
			copy.weights = weights.slice();

		}

		return copy.geometry;

	}

	/**
	 * Nothing selected means nothing to draw — reported here so the overlay
	 * surface can stay parked instead of clearing every frame.
	 */
	get visible() {

		return this._enabled && this._outlineNode.selectedObjects.length > 0;

	}

	/**
	 * Renders the outline overlay onto the current backbuffer.
	 * Called by OverlayManager after Display has rendered.
	 */
	render( renderer ) {

		if ( ! this.visible ) return;

		if ( this._camera.isOrthographicCamera !== this._orthographic ) {

			// dispose() empties the list it was given.
			const selected = [ ...this._outlineNode.selectedObjects ];
			this._outlineNode.dispose();
			this._material.dispose();
			this._build( selected );

		}

		const prevAutoClear = renderer.autoClear;
		renderer.autoClear = false;
		renderer.setRenderTarget( null );
		const own = [ ...this._posed.keys() ].map( ( mesh ) => mesh.geometry );
		for ( const [ mesh, copy ] of this._posed ) mesh.geometry = this._poseOf( mesh, copy );
		try {

			this._quad.render( renderer );

		} finally {

			[ ...this._posed.keys() ].forEach( ( mesh, i ) => ( mesh.geometry = own[ i ] ) );

		}

		renderer.autoClear = prevAutoClear;

	}

	show() {

		this._enabled = true;

	}

	hide() {

		this._enabled = false;

	}

	dispose() {

		this._enabled = false;
		for ( const { geometry } of this._posed.values() ) geometry?.dispose();
		this._posed.clear();
		this._outlineNode?.dispose();
		this._material?.dispose();
		// QuadMesh extends Mesh — no dispose method on the mesh itself;
		// its material is already disposed above. Just drop the ref.
		this._quad = null;

	}

}
