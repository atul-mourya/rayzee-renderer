/**
 * UsdSkel: what a skeleton or blend shapes bend, as three.js skinned and morphed meshes. A joint's place is the
 * animation's (translate, rotate, scale: each blended on its own, as three.js's tracks do), else the skeleton's rest one.
 */

import {
	Bone, Box3, BufferAttribute, BufferGeometry, Group, Matrix4, Mesh, NumberKeyframeTrack, Quaternion, QuaternionKeyframeTrack,
	Skeleton, SkinnedMesh, Sphere, VectorKeyframeTrack,
} from 'three';
import { placeBy } from '../pbrt/PBRTSceneBuilder.js';
import { mix, timesOf } from './USDMotion.js';

// Bindings a prim takes from those above it, up to the SkelRoot.
const BINDINGS = [ 'skel:skeleton', 'skel:animationSource', 'skel:joints', 'skel:blendShapes', 'skel:blendShapeTargets' ];
const SKINNING = [ 'primvars:skel:jointIndices', 'primvars:skel:jointWeights', 'primvars:skel:geomBindTransform', 'primvars:skel:skinningMethod' ];
const MAX_JOINTS = 4; // a point follows, as three.js

/** `above` with what `prim` itself binds: each binding's name to the prim that has it. */
export function skelBindings( prim, above ) {

	const own = [ ...BINDINGS.filter( ( name ) => prim.aims( name ) || prim.property( name ) ), ...SKINNING.filter( ( name ) => prim.property( name ) ) ];
	return own.length ? { ...above, ...Object.fromEntries( own.map( ( name ) => [ name, prim ] ) ) } : above ?? {};

}

/** Whether something bends a prim bound so. */
export const isBound = ( bindings ) => !! ( bindings && boundTo( bindings, 'skel:skeleton' ) && ( bindings[ 'primvars:skel:jointIndices' ] || bindings[ 'skel:blendShapes' ] ) );

const boundTo = ( bindings, name ) => bindings[ name ]?.targets( name )[ 0 ];
const bound = ( bindings, name ) => bindings[ name ]?.value( name );
const matrices = ( values ) => Array.from( { length: ( values?.length ?? 0 ) / 16 }, ( _, i ) => new Matrix4().fromArray( values, i * 16 ) );

/** A list of rotations between two, each along its arc. */
function turns( a, b, f ) {

	const out = new Float32Array( a.length ), p = new Quaternion(), q = new Quaternion();
	for ( let i = 0; i < a.length; i += 4 ) p.fromArray( a, i ).normalize().slerp( q.fromArray( b, i ).normalize(), f ).toArray( out, i );
	return out;

}

/** An array attribute over the clip: `at( time )`, and `times` inside it (none where it stands still, or without a clock). */
export function over( prim, name, clock, blend = mix ) {

	const timeline = prim.timeline( name );
	const at = timeline ? ( t ) => timeline.at( t, ( a, b, f ) => ( a.length === b.length ? blend( a, b, f ) : a ) ) : () => prim.value( name );
	const { start, end } = clock ?? {};
	const times = clock && timeline?.varies( start, end ) ? [ ...new Set( timesOf( [ timeline ] ).map( ( t ) => Math.min( Math.max( t, start ), end ) ) ) ] : [];
	return { at, times };

}

export class Skeletons {

	/** @param {Object} reader - the USDSceneReader whose scene they stand in */
	constructor( reader ) {

		this.reader = reader;
		this._rigs = new Map(); // by path
		this._animations = new Map();
		this._skins = new Map(); // what copies of one mesh share: its influences, its shapes
		this._keys = new Map(); // the keys of its shapes' weights, by those shapes or the times of a frame each

	}

	/** Reads once: `read( path )`'s promise, kept. @private */
	once( cache, path, read ) {

		if ( ! cache.has( path ) ) cache.set( path, read.call( this, path ) );
		return cache.get( path );

	}

	/**
	 * What bends a mesh of `count` points; null for nothing.
	 * @returns {Promise<?{ skeleton: ?Skeleton, joints: ?Uint16Array, weights: ?Float32Array, bind: Matrix4, shapes: Object[], key: string }>}
	 *   `key`: the same for meshes bent by the same influences and shapes
	 */
	async of( prim, bindings, count ) {

		const path = boundTo( bindings, 'skel:skeleton' );
		const rig = path && await this.once( this._rigs, path, this._rig );
		if ( ! rig ) return null;
		const from = ( names ) => names.map( ( name ) => bindings[ name ] && this.reader.original( bindings[ name ].path ) ).join( '|' );
		const shared = async ( key, make ) => {

			if ( ! this._skins.has( key ) ) this._skins.set( key, { id: this._skins.size, made: await make() } );
			return this._skins.get( key );

		};

		const shapes = rig.animation?.weights ? await shared( `shapes|${count}|${rig.animation.path}|${from( [ 'skel:blendShapes', 'skel:blendShapeTargets' ] )}`, () => this._shapes( bindings, rig.animation, count ) ) : null;
		const influences = rig.skeleton && await shared( `skin|${count}|${this.reader.original( path )}|${from( [ 'skel:joints', ...SKINNING ] )}`, () => this._influences( bindings, rig, count ) );
		if ( ! influences?.made && ! shapes?.made.length ) return null;
		const [ bind = new Matrix4() ] = matrices( bound( bindings, 'primvars:skel:geomBindTransform' ) );
		return { ...influences?.made, skeleton: rig.skeleton, bind, shapes: shapes?.made ?? [], key: `${influences?.id}|${shapes?.id}` };

	}

	/** The skeleton at `path`, its bones in the scene where the file has it. @private */
	async _rig( path ) {

		const { reader } = this;
		let place = { matrix: reader.top, motion: null }, bindings = null, prim;
		for ( let end = path.indexOf( '/', 1 ); ; end = path.indexOf( '/', end + 1 ) ) {

			prim = await reader.stage.primAt( end < 0 ? path : path.slice( 0, end ) );
			if ( ! prim || prim.meta( 'active' ) === false ) return null;
			place = reader.below( place, prim, reader.top );
			bindings = skelBindings( prim, bindings );
			if ( end < 0 ) break;

		}

		const source = boundTo( bindings, 'skel:animationSource' );
		const animation = source ? await this.once( this._animations, reader.original( source ), () => this._animation( source ) ) : null;
		const names = prim.value( 'joints' ) ?? [];
		const bind = matrices( prim.value( 'bindTransforms' ) );
		if ( names.length === 0 || bind.length !== names.length ) {

			if ( names.length ) reader.warnOnce( `skel:${path}`, `USD skeleton "${path}": ${names.length} joints, ${bind.length} bind transforms — its meshes stand as modelled` );
			return { animation, skeleton: null };

		}

		const index = new Map( names.map( ( name, i ) => [ name, i ] ) );
		const parents = names.map( ( name ) => {

			for ( let end = name.lastIndexOf( '/' ); end > 0; end = name.lastIndexOf( '/', end - 1 ) ) if ( index.has( name.slice( 0, end ) ) ) return index.get( name.slice( 0, end ) );
			return - 1;

		} );
		const authored = matrices( prim.value( 'restTransforms' ) );
		const rest = authored.length === names.length ? authored : bind.map( ( m, i ) => ( parents[ i ] < 0 ? m : bind[ parents[ i ] ].clone().invert().multiply( m ) ) );
		const root = Object.assign( new Group(), { name: prim.name } );
		const bones = names.map( ( name, i ) => placeBy( Object.assign( new Bone(), { name: name.slice( name.lastIndexOf( '/' ) + 1 ) } ), rest[ i ] ) );
		bones.forEach( ( bone, i ) => ( parents[ i ] < 0 ? root : bones[ parents[ i ] ] ).add( bone ) );
		reader.motions.hang( root, place );

		const posed = ( animation?.joints ?? [] ).map( ( { name, first, tracks } ) => ( { bone: bones[ index.get( name ) ], first, tracks } ) ).filter( ( { bone } ) => bone );
		for ( const { bone, first } of posed ) {

			bone.position.fromArray( first[ 0 ] );
			bone.quaternion.fromArray( first[ 1 ] ).normalize();
			bone.scale.fromArray( first[ 2 ] );

		}

		const moving = posed.filter( ( { tracks } ) => tracks.length );
		if ( moving.length ) reader.mover( root, () => moving.flatMap( ( { bone, tracks } ) => tracks.map( ( make ) => () => make( bone.uuid ) ) ) );
		return { animation, skeleton: new Skeleton( bones, bind.map( ( m ) => m.clone().invert() ) ), index, names };

	}

	/** A SkelAnimation's joints, each as it starts and with its tracks, and its blend shapes' weights. @private */
	async _animation( path ) {

		const { reader } = this;
		const prim = await reader.stage.primAt( path );
		if ( prim?.typeName !== 'SkelAnimation' || prim.meta( 'active' ) === false ) return null;
		const { clock } = reader;
		const names = prim.value( 'joints' ) ?? [];
		const channels = [[ 'translations', 3, VectorKeyframeTrack, 'position', mix ], [ 'rotations', 4, QuaternionKeyframeTrack, 'quaternion', turns ], [ 'scales', 3, VectorKeyframeTrack, 'scale', mix ]].map( ( [ name, size, Track, property, blend ] ) => {

			const { at, times } = over( prim, name, clock, blend );
			return { size, Track, property, first: at( clock.start ), times, values: times.map( at ) };

		} );
		const whole = channels.every( ( { size, first, values } ) => [ first, ...values ].every( ( list ) => list?.length === names.length * size ) );
		if ( names.length && ! whole ) reader.warnOnce( `skel:${path}`, `USD animation "${path}" lacks a translation, rotation or scale for some joints — its skeletons stand at rest` );

		for ( const channel of channels ) channel.keyed = whole && channel.times.length ? reader.motions.add( { times: channel.times } ) : null;
		const joints = whole ? names.map( ( name, j ) => ( {
			name,
			first: channels.map( ( { size, first } ) => first.slice( j * size, ( j + 1 ) * size ) ),
			tracks: channels.flatMap( ( { size, Track, property, keyed, values } ) => {

				// Skeletons playing one animation share its keys.
				const own = keyed && Float32Array.from( { length: values.length * size }, ( _, i ) => values[ ( i / size ) | 0 ][ j * size + i % size ] );
				return own?.some( ( v, i ) => v !== own[ i % size ] ) ? [ ( uuid ) => new Track( `${uuid}.${property}`, keyed.times, own ) ] : [];

			} ),
		} ) ) : [];

		const shapes = prim.value( 'blendShapes' ) ?? [];
		return { path: reader.original( path ), joints, shapes, weights: shapes.length ? over( prim, 'blendShapeWeights', clock ) : null };

	}

	/** Which joints each point follows, and how much. @private */
	_influences( bindings, { index, names }, count ) {

		const size = ( name ) => bindings[ name ]?.propertyMeta( name, 'elementSize' ) ?? 1;
		const flat = ( name ) => {

			const values = bound( bindings, name ), indices = bindings[ name ]?.value( `${name}:indices` ), each = size( name );
			return indices?.length ? Array.from( indices ).flatMap( ( i ) => Array.from( values.slice( i * each, ( i + 1 ) * each ) ) ) : values;

		};

		const of = flat( 'primvars:skel:jointIndices' ), shares = flat( 'primvars:skel:jointWeights' );
		if ( ! of?.length || of.length !== shares?.length ) return null;
		// One set for the whole prim: it follows its joints rigidly.
		const rigid = ( bindings[ 'primvars:skel:jointIndices' ].propertyMeta( 'primvars:skel:jointIndices', 'interpolation' ) ?? 'constant' ) === 'constant';
		const each = rigid ? of.length : of.length / count;
		const order = bound( bindings, 'skel:joints' )?.map( ( name ) => index.get( name ) );
		const known = ( order ?? names ).length;
		if ( ! Number.isInteger( each ) || ( rigid && each !== size( 'primvars:skel:jointIndices' ) ) || of.some( ( j ) => ! ( j >= 0 && j < known ) ) ) {

			this.reader.warnOnce( 'skel:influences', 'a USD mesh\'s joint influences do not match its points or its joints — it stands as modelled' );
			return null;

		}

		if ( bound( bindings, 'primvars:skel:skinningMethod' ) === 'dualQuaternion' ) this.reader.warnOnce( 'skel:dual', 'USD dual-quaternion skinning is played as linear skinning' );
		const joints = new Uint16Array( count * MAX_JOINTS ), weights = new Float32Array( count * MAX_JOINTS );
		for ( let p = 0; p < count; p ++ ) {

			const base = rigid ? 0 : p * each;
			let all = [];
			for ( let k = base; k < base + each; k ++ ) {

				const joint = order ? order[ of[ k ] ] : of[ k ];
				if ( shares[ k ] > 0 && joint !== undefined ) all.push( [ joint, shares[ k ] ] );

			}

			if ( all.length > MAX_JOINTS ) {

				all = all.sort( ( a, b ) => b[ 1 ] - a[ 1 ] ).slice( 0, MAX_JOINTS );
				this.reader.warnOnce( 'skel:many', `USD points that follow more than ${MAX_JOINTS} joints keep the ${MAX_JOINTS} strongest` );

			}

			// Shares add up to 1, as three.js's glTF loader has it; a point that follows nothing goes with the first joint.
			const total = all.reduce( ( sum, [ , w ] ) => sum + w, 0 );
			if ( total === 0 ) weights[ p * MAX_JOINTS ] = 1;
			all.forEach( ( [ joint, w ], k ) => {

				joints[ p * MAX_JOINTS + k ] = joint;
				weights[ p * MAX_JOINTS + k ] = w / total;

			} );

		}

		return { joints, weights };

	}

	/**
	 * The blend shapes something weighs, each `{ knots, at, times }`: `at( time )` its weight, `knots` its shapes from the
	 * lowest weight up, in-betweens and the unbent mesh (no offsets) among them. @private
	 */
	async _shapes( bindings, animation, count ) {

		const { reader } = this;
		const names = bound( bindings, 'skel:blendShapes' ) ?? [], targets = bindings[ 'skel:blendShapeTargets' ]?.targets( 'skel:blendShapeTargets' ) ?? [];
		const out = [];
		for ( let i = 0; i < names.length; i ++ ) {

			const slot = animation.shapes.indexOf( names[ i ] ), { times } = animation.weights;
			const at = ( t ) => animation.weights.at( t )?.[ slot ] ?? 0;
			if ( slot < 0 || ! targets[ i ] || [ reader.clock.start, ...times ].every( ( t ) => at( t ) === 0 ) ) continue;
			const shape = await reader.stage.primAt( targets[ i ] );
			const listed = shape?.value( 'pointIndices' ), points = listed?.length ? listed : null;
			// Null for none; undefined where they do not fit.
			const spread = ( name ) => {

				const offsets = shape?.value( name );
				if ( ! offsets?.length ) return null;
				if ( points ? offsets.length !== points.length * 3 || points.some( ( p ) => ! ( p >= 0 && p < count ) ) : offsets.length > count * 3 ) {

					reader.warnOnce( 'skel:shape', 'a USD blend shape does not match its mesh\'s points — skipped' );
					return undefined;

				}

				if ( ! points && offsets.length === count * 3 ) return Float32Array.from( offsets );
				const all = new Float32Array( count * 3 );
				for ( let k = 0; k < offsets.length; k ++ ) all[ points ? points[ ( k / 3 ) | 0 ] * 3 + k % 3 : k ] = offsets[ k ];
				return all;

			};

			const knots = [ { weight: 0 }, { weight: 1, offsets: spread( 'offsets' ), normals: spread( 'normalOffsets' ) } ];
			for ( const name of shape?.propertyNames() ?? [] ) {

				const weight = /^inbetweens:[^:]+$/.test( name ) && shape.propertyMeta( name, 'weight' );
				if ( typeof weight === 'number' && weight !== 0 && weight !== 1 ) knots.push( { weight, offsets: spread( name ), normals: spread( `${name}:normalOffsets` ) } );

			}

			const sound = knots.filter( ( { weight, offsets } ) => weight === 0 || offsets !== undefined ).sort( ( a, b ) => a.weight - b.weight );
			if ( sound.some( ( { offsets } ) => offsets ) && sound.some( ( { weight } ) => weight === 1 ) ) out.push( { knots: sound, at, times } );

		}

		return out;

	}

	/**
	 * The mesh `skin` bends, its geometry still to come: `dress( geometry )` adds what bends it. `from` names the point
	 * each vertex is (null: vertices are points); `smooth`, that the geometry's normals are its own surface's, or what
	 * gives each point's turn under a shape where it is part of a larger one; `keys`, what meshes with the same keys share.
	 */
	mesh( skin, { from = null, smooth, keys: id = skin.shapes } ) {

		const mesh = skin.joints ? new SkinnedMesh() : new Mesh();
		if ( skin.joints ) mesh.bind( skin.skeleton, skin.bind );
		const { shapes } = skin;
		const targets = shapes.flatMap( ( { knots } ) => knots.filter( ( { offsets } ) => offsets ) );
		// Between two knots, the shapes either side share the weight; past the ends the last two run on.
		const weightsAt = ( t ) => shapes.flatMap( ( { knots, at } ) => {

			const w = at( t );
			let k = 1;
			while ( k < knots.length - 1 && w > knots[ k ].weight ) k ++;
			const f = ( w - knots[ k - 1 ].weight ) / ( knots[ k ].weight - knots[ k - 1 ].weight );
			return knots.flatMap( ( { offsets }, i ) => ( offsets ? [ i === k ? f : i === k - 1 ? 1 - f : 0 ] : [] ) );

		} );

		const dress = ( geometry ) => {

			const n = geometry.attributes.position.count;
			const vertices = ( values, size ) => {

				if ( ! from ) return new BufferAttribute( values, size );
				const own = new values.constructor( n * size );
				for ( let v = 0; v < n; v ++ ) for ( let c = 0; c < size; c ++ ) own[ v * size + c ] = values[ from[ v ] * size + c ];
				return new BufferAttribute( own, size );

			};

			if ( skin.joints && ! geometry.attributes.skinIndex ) {

				geometry.setAttribute( 'skinIndex', vertices( skin.joints, MAX_JOINTS ) );
				geometry.setAttribute( 'skinWeight', vertices( skin.weights, MAX_JOINTS ) );

			}

			if ( targets.length && ! geometry.morphAttributes.position ) {

				geometry.morphTargetsRelative = true;
				geometry.morphAttributes.position = targets.map( ( { offsets } ) => vertices( offsets, 3 ) );
				const normals = targets.map( ( { offsets, normals: own }, i ) => {

					if ( own || typeof smooth === 'function' ) return vertices( own ?? smooth( offsets ), 3 );
					return smooth ? bentNormals( geometry, i ) : null;

				} );
				if ( normals.some( Boolean ) ) geometry.morphAttributes.normal = normals.map( ( own ) => own ?? new BufferAttribute( new Float32Array( n * 3 ), 3 ) );
				geometry.boundingBox = reach( geometry, shapes.map( ( { knots } ) => knots.filter( ( { offsets } ) => offsets ).length ) );
				geometry.boundingSphere = geometry.boundingBox.getBoundingSphere( new Sphere() );

			}

			if ( targets.length ) mesh.morphTargetInfluences = weightsAt( this.reader.clock.start );

		};

		const { times = [] } = shapes.find( ( shape ) => shape.times.length ) ?? {};
		if ( times.length ) {

			// Where a weight passes a knot, its shapes' weights turn a corner.
			const corners = shapes.flatMap( ( { knots, at } ) => times.slice( 1 ).flatMap( ( t, i ) => {

				const [ a, b ] = [ at( times[ i ] ), at( t ) ];
				return knots.filter( ( { weight } ) => ( weight - a ) * ( weight - b ) < 0 ).map( ( { weight } ) => times[ i ] + ( t - times[ i ] ) * ( weight - a ) / ( b - a ) );

			} ) );
			// Shared, as they hold a weight for every shape at every time.
			const keys = this._keys.get( id ) ?? this.reader.keys( [ { times }, { times: corners } ], weightsAt );
			this._keys.set( id, keys );
			this.reader.mover( mesh, () => [ () => new NumberKeyframeTrack( `${mesh.uuid}.morphTargetInfluences`, ...keys() ) ] );

		}

		return { mesh, dress };

	}

}

/** The box a mesh's shapes can fill, `counts` targets each, one at a time. three.js adds every target's reach up: a cloth of 300 frames was 230 m tall. */
function reach( geometry, counts ) {

	const { array } = geometry.attributes.position, low = Float32Array.from( array ), high = Float32Array.from( array );
	let target = 0;
	for ( const count of counts ) {

		const down = new Float32Array( array.length ), up = new Float32Array( array.length );
		for ( const end = target + count; target < end; target ++ ) {

			const offsets = geometry.morphAttributes.position[ target ].array;
			for ( let i = 0; i < offsets.length; i ++ ) if ( offsets[ i ] < down[ i ] ) down[ i ] = offsets[ i ]; else if ( offsets[ i ] > up[ i ] ) up[ i ] = offsets[ i ];

		}

		for ( let i = 0; i < array.length; i ++ ) {

			low[ i ] += down[ i ];
			high[ i ] += up[ i ];

		}

	}

	return new Box3().setFromArray( low ).union( new Box3().setFromArray( high ) );

}

/** How a morph target turns a smooth surface's normals, from the surface it bends it to. */
function bentNormals( geometry, i ) {

	const { position, normal } = geometry.attributes, offsets = geometry.morphAttributes.position[ i ].array;
	const bent = new BufferGeometry().setIndex( geometry.index );
	bent.setAttribute( 'position', new BufferAttribute( Float32Array.from( position.array, ( v, k ) => v + offsets[ k ] ), 3 ) );
	bent.computeVertexNormals();
	return new BufferAttribute( bent.attributes.normal.array.map( ( v, k ) => v - normal.array[ k ] ), 3 );

}
