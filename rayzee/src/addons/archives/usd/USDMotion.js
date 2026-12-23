/**
 * USD time samples as the scene builder's motion (see PBRTAnimation.js): `{ times, matrices, visible }`, a key wherever
 * something above the object has a sample. Times are the stage's time codes until `finishMotions` makes them seconds.
 */

import { Group, Matrix4, Quaternion, Vector3 } from 'three';
import { placeBy, splitSkew } from '../pbrt/PBRTSceneBuilder.js';

// Samples this close (s) are taken as they are, and keys added between others never come closer than the second.
const FRAME = 1 / 24 + 1e-6, FINEST_STEP = 1 / 100;
// How far a pose blended between two keys may be from USD's, over the size of the motion.
const TOLERANCE = 1e-4;
// Where in a gap the blend is checked: a whole number of turns looks like none at a round fraction.
const PROBES = [ ( Math.sqrt( 5 ) - 1 ) / 4, 0.5 ];
// The key a change of visibility gets just before it, in frames: the builder switches halfway between keys.
const BLINK = 0.02;
const MAX_MOTION_FLOATS = 2 ** 26;

const isList = v => Array.isArray( v ) || ArrayBuffer.isView( v );
const same = ( a, b ) => a === b || ( isList( a ) && isList( b ) && a.length === b.length && Array.prototype.every.call( a, ( v, i ) => v === b[ i ] ) );

/** An attribute's time samples, their times mapped by `[ offset, scale ]`; each value read when asked for. */
export class Timeline {

	constructor( samples, [ offset, scale ] = [ 0, 1 ] ) {

		this.samples = samples;
		this.keys = [ ...samples.keys() ];
		this.times = Float64Array.from( this.keys, t => offset + scale * t );

	}

	/** Sample `i`'s value; undefined where it is blocked, the attribute then as if unauthored. */
	value( i ) {

		return this.samples.get( this.keys[ i ] ) ?? undefined;

	}

	/** Whether it changes between two time codes. */
	varies( start = - Infinity, end = Infinity ) {

		const first = this.at( start ), last = this.at( end );
		return ! same( first, last ) || this.keys.some( ( _, i ) => this.times[ i ] > start && this.times[ i ] < end && ! same( first, this.value( i ) ) );

	}

	/** The last sample at or before `time`, else the first. */
	index( time ) {

		let lo = 0, hi = this.times.length - 1;
		while ( lo < hi ) {

			const mid = ( lo + hi + 1 ) >> 1;
			if ( this.times[ mid ] <= time ) lo = mid;
			else hi = mid - 1;

		}

		return lo;

	}

	held( time ) {

		return this.value( this.index( time ) );

	}

	/** `blend( a, b, f )` between the samples either side; the end samples hold beyond them. */
	at( time, blend = mix ) {

		const i = this.index( time ), { times } = this;
		const from = this.value( i );
		if ( time <= times[ i ] || i === times.length - 1 || from === undefined ) return from;
		const to = this.value( i + 1 );
		return to === undefined ? from : blend( from, to, ( time - times[ i ] ) / ( times[ i + 1 ] - times[ i ] ) );

	}

}

/** Between two numbers, or two lists number by number; the first where they do not match. */
export function mix( a, b, f ) {

	if ( typeof a === 'number' && typeof b === 'number' ) return a + ( b - a ) * f;
	return isList( a ) && isList( b ) && a.length === b.length ? a.map( ( v, i ) => v + ( b[ i ] - v ) * f ) : a;

}

const slerp = ( a, b, f ) => new Quaternion().fromArray( a ).normalize().slerp( new Quaternion().fromArray( b ).normalize(), f ).toArray();

const T0 = { position: new Vector3(), quaternion: new Quaternion(), scale: new Vector3() };
const T1 = { position: new Vector3(), quaternion: new Quaternion(), scale: new Vector3() };

/** Between two matrices as the player blends its keys; null past a third of a turn, where it may go the other way round. */
function mixTransforms( a, b, f, target ) {

	placeBy( T0, a );
	placeBy( T1, b );
	if ( Math.abs( T0.quaternion.dot( T1.quaternion ) ) < 0.5 ) return null;
	return target.compose( T0.position.lerp( T1.position, f ), T0.quaternion.slerp( T1.quaternion, f ), T0.scale.lerp( T1.scale, f ) );

}

/** How an xformOp's samples blend, by its kind (`xformOp:<kind>[:suffix]`): a matrix by its elements, as USD does. */
export const opBlend = kind => ( kind === 'orient' ? slerp : mix );

const NUMBERS = /^(half|float|double|point|vector|normal|color|texCoord|matrix|quat|frame)/;
/** How a value of a USD type blends between samples; null for the types that hold (tokens, integers, names). */
export const typeBlend = type => ( ! NUMBERS.test( type ?? '' ) || /string/.test( type ) ? null : type.startsWith( 'quat' ) && ! type.endsWith( ']' ) ? slerp : mix );

/** Every time any of `timelines` has a sample, sorted. */
export const timesOf = timelines => [ ...new Set( timelines.flatMap( t => Array.from( t.times ) ) ) ].sort( ( a, b ) => a - b );

/**
 * A prim whose transform or visibility changes over time, below the one above it that does.
 * `above` is `{ pose, rel }`: that prim's pose and the still transform from it to this prim's parent.
 */
export class Pose {

	/**
	 * @param {Object} prim
	 * @param {string} prim.name
	 * @param {?{ pose: Pose, rel: Matrix4 }} prim.above
	 * @param {?Matrix4} prim.base - in place of the pose above: the world transform the prim's own goes on top of
	 * @param {function(number): Matrix4} prim.local - the prim's own transform at a time code
	 * @param {Timeline[]} prim.timelines - of its transform
	 * @param {?Timeline} prim.visibility
	 */
	constructor( clock, { name, above, base, local, timelines, visibility } ) {

		Object.assign( this, { clock, name, above, base, local, timelines, visibility } );
		this.instances = null; // placements below it, by template
		this._node = null; // what its children hang on
		this.mover = null; // what the player moves: the node, or one above it
		this.unskew = null;
		this.still = null; // the transform above the mover, where the mover's own can take it in

	}

	/** Its mover's transform at a time code. */
	own( time ) {

		const m = this.local( time );
		if ( this.unskew ) m.multiply( this.unskew );
		return this.still ? m.premultiply( this.still ) : m;

	}

	world( time ) {

		const m = this.base ? this.base.clone() : this.above.pose.world( time ).multiply( this.above.rel );
		return m.multiply( this.local( time ) );

	}

	/** A node hides with its parents; one that left them (a reset) has to be told. @private */
	get follows() {

		return ! ( this.base && this.above );

	}

	/** Whether it shows at a time code; `alone`, whether its own node does. */
	visible( time, alone = false ) {

		return ( ! this.visibility || this.visibility.held( time ) !== 'invisible' ) && ( ( alone && this.follows ) || ( this.above?.pose.visible( time ) ?? true ) );

	}

	/** The time codes it changes at inside the stage's: with every pose above it, or its node alone; null for none. */
	keys( alone ) {

		const { start, end } = this.clock;
		const timelines = [], shown = [];
		let moves = true;
		for ( let pose = this; pose; pose = pose.above?.pose ) {

			if ( moves ) timelines.push( ...pose.timelines );
			if ( pose.visibility ) shown.push( pose.visibility );
			if ( pose.base ) moves = false;
			if ( alone && this.follows ) break;

		}

		const all = new Set( timesOf( timelines ) );
		for ( const line of shown ) line.times.forEach( ( t, i ) => i > 0 && line.value( i ) !== line.value( i - 1 ) && all.add( t - BLINK ).add( t ) );
		if ( all.size === 0 ) return null;
		const inside = [ ...all ].filter( t => t > start && t < end );
		if ( [ ...all ].some( t => t <= start ) || inside.length === 0 ) inside.push( Number.isFinite( start ) ? start : Math.min( ...all ) );
		if ( [ ...all ].some( t => t >= end ) ) inside.push( end );
		return { times: [ ...new Set( inside ) ].sort( ( a, b ) => a - b ), moves: timelines.length > 0, blinks: shown.length > 0 };

	}

	/**
	 * `{ times, matrices, visible, slants }` of its node, or of something at the still transform `rel` below it in the
	 * world; null where nothing changes. `slants`: a skew the player cannot hold changes with it.
	 */
	motion( rel = null ) {

		const keys = this.keys( ! rel );
		if ( ! keys ) return null;
		const { times: own, moves, blinks } = keys;
		const exact = rel ? time => this.world( time ).multiply( rel ) : time => this.own( time );
		const slants = moves && own.some( ( t, k ) => isSkewed( exact( t ) ) || ( k > 0 && isSkewed( exact( own[ k - 1 ] + ( t - own[ k - 1 ] ) * PROBES[ 0 ] ) ) ) );
		const at = slants ? time => unskewed( exact( time ) ) : exact;
		const times = moves ? refine( own, at, this.clock.rate, slants ? 1e-2 : TOLERANCE ) : own;
		const matrices = new Float32Array( times.length * 16 );
		times.forEach( ( t, k ) => at( t ).toArray( matrices, k * 16 ) );
		return { times: Float64Array.from( times ), matrices, visible: blinks ? Uint8Array.from( times, t => ( this.visible( t, ! rel ) ? 1 : 0 ) ) : null, slants };

	}

}

const X = new Vector3(), Y = new Vector3(), Z = new Vector3();

/** Whether a transform's axes are not square to one another. */
function isSkewed( matrix ) {

	const axes = [ X, Y, Z ].map( ( axis, i ) => axis.setFromMatrixColumn( matrix, i ) );
	return axes.some( ( a, i ) => Math.abs( a.dot( axes[ ( i + 1 ) % 3 ] ) ) > 1e-3 * a.length() * axes[ ( i + 1 ) % 3 ].length() );

}

/** `matrix` as the player holds it: moved, turned and scaled only. */
const unskewed = matrix => ( placeBy( T0, matrix ), matrix.compose( T0.position, T0.quaternion, T0.scale ) );

/** Whether a transform only moves, turns and scales evenly: the player's blend is then the same above it as below. */
function keepsShape( matrix ) {

	const axes = [ 0, 4, 8 ].map( o => new Vector3().fromArray( matrix.elements, o ) ), size = axes[ 0 ].lengthSq();
	return matrix.determinantAffine() > 0 && axes.every( ( a, i ) => Math.abs( a.lengthSq() - size ) < 1e-6 * size && Math.abs( a.dot( axes[ ( i + 1 ) % 3 ] ) ) < 1e-6 * size );

}

/** `node` inside nodes holding the still transform `matrix`. */
function placed( node, matrix ) {

	for ( const part of ( splitSkew( matrix ) ?? [ matrix ] ).slice().reverse() ) {

		node = placeBy( new Group().add( node ), part );

	}

	return node;

}

/** `times` with others added between, on whole time codes where they fit, wherever `off( a, b )` says a gap needs them. */
function subdivide( times, rate, off ) {

	const out = [ times[ 0 ] ];
	const split = ( a, b ) => {

		if ( ( b - a ) / rate < 2 * FINEST_STEP || ! off( a, b ) ) return void out.push( b );
		const whole = Math.round( ( a + b ) / 2 );
		const mid = whole > a && whole < b ? whole : ( a + b ) / 2;
		split( a, mid );
		split( mid, b );

	};

	for ( let k = 1; k < times.length; k ++ ) {

		if ( ( times[ k ] - times[ k - 1 ] ) / rate <= FRAME ) out.push( times[ k ] );
		else split( times[ k - 1 ], times[ k ] );

	}

	return out;

}

/** Keys enough that numbers blended evenly between them follow `at( time )`. */
export function refineValues( times, at, rate ) {

	return subdivide( times, rate, ( a, b ) => {

		const [ x, y ] = [ at( a ), at( b ) ];
		const size = Math.max( ...x.map( Math.abs ), ...y.map( Math.abs ) );
		return PROBES.some( f => at( a + ( b - a ) * f ).some( ( v, i ) => Math.abs( v - x[ i ] - ( y[ i ] - x[ i ] ) * f ) > TOLERANCE * size ) );

	} );

}

/** Keys enough that the player's blend between them follows the transform `at( time )`. */
function refine( times, at, rate, tolerance ) {

	if ( ! times.some( ( t, k ) => k > 0 && ( t - times[ k - 1 ] ) / rate > FRAME ) ) return times;
	const poses = new Map();
	const key = t => poses.get( t ) ?? poses.set( t, at( t ) ).get( t );
	times.forEach( key );
	const first = poses.get( times[ 0 ] ).elements;
	let turn = 0, reach = 0;
	for ( const { elements: e } of poses.values() ) for ( let c = 0; c < 4; c ++ ) for ( let r = 0; r < 3; r ++ ) {

		if ( c < 3 ) turn = Math.max( turn, Math.abs( e[ c * 4 + r ] ) );
		else reach = Math.max( reach, Math.abs( e[ 12 + r ] - first[ 12 + r ] ) );

	}

	const blended = new Matrix4();
	return subdivide( times, rate, ( a, b ) => PROBES.some( f => {

		const y = mixTransforms( key( a ), key( b ), f, blended )?.elements;
		return ! y || at( a + ( b - a ) * f ).elements.some( ( v, i ) => Math.abs( v - y[ i ] ) > tolerance * ( i < 12 ? turn : turn + reach ) );

	} ) );

}

/** The motions of a load, how much they hold together, and the nodes that carry them. */
export class Motions {

	constructor( clock ) {

		this.clock = clock;
		this.all = new Set();
		this.floats = 0;
		this.left = 0;
		this.slants = false;
		this.nodes = []; // the top ones
		this.poses = []; // those with a node

	}

	/** The motion of something in the world, or of a pose's node; null for none, and once they hold too much. */
	of( { pose, rel } ) {

		if ( this.floats > MAX_MOTION_FLOATS ) {

			this.left ++;
			return null;

		}

		const motion = pose.motion( rel );
		if ( ! motion ) return null;
		this.floats += motion.matrices.length;
		this.slants ||= motion.slants && ! rel;
		return this.add( motion );

	}

	/** The scene node that moves as `pose` does, under those above it; made when something first hangs on it. */
	node( pose ) {

		if ( pose._node ) return pose._node;
		const node = pose._node = new Group();
		// A skew that turns with it goes below what moves, as a still turn.
		const skew = splitSkew( pose.local( this.clock.start ) );
		if ( skew ) pose.unskew = skew[ 1 ].clone().transpose();
		const mover = pose.mover = skew ? new Group().add( placeBy( node, skew[ 1 ] ) ) : node;
		mover.name = pose.name;
		const still = pose.base ?? pose.above.rel;
		if ( keepsShape( still ) ) pose.still = still;
		placeBy( mover, pose.own( this.clock.start ) );
		const top = pose.still ? mover : placed( mover, still );
		if ( pose.base ) this.nodes.push( top );
		else this.node( pose.above.pose ).add( top );
		this.poses.push( pose );
		return node;

	}

	/** Puts `node` in the scene at `matrix`, or below the pose that moves it. */
	hang( node, { matrix, motion } ) {

		const top = placed( node, motion ? motion.rel : matrix );
		if ( motion ) this.node( motion.pose ).add( top );
		else this.nodes.push( top );

	}

	/** Anything keyed in time codes, `times` its own to be made seconds. */
	add( keyed ) {

		this.all.add( keyed );
		return keyed;

	}

	/** Times as seconds from the clip's start, which the stage says or the earliest key is. Null when nothing moves. */
	finish( name ) {

		if ( this.all.size === 0 ) return null;
		let { start, end, rate } = this.clock;
		let first = Infinity, last = - Infinity;
		for ( const { times } of this.all ) {

			first = Math.min( first, times[ 0 ] );
			last = Math.max( last, times[ times.length - 1 ] );

		}

		if ( ! Number.isFinite( start ) ) start = first;
		if ( ! Number.isFinite( end ) ) end = last;
		for ( const keyed of this.all ) keyed.times = Float32Array.from( keyed.times, t => ( t - start ) / rate );
		return { name, duration: ( end - start ) / rate, frames: Math.round( end - start ) + 1 };

	}

}
