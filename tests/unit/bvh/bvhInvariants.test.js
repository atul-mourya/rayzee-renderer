import { describe, it, expect, vi } from 'vitest';
import {
	BoxGeometry, BufferGeometry, Float32BufferAttribute, Group, IcosahedronGeometry, Matrix4, Mesh, MeshStandardMaterial, SphereGeometry, Vector3,
} from 'three';

vi.mock( '@/core/bvh/BVHWorker.js?worker&inline', async () => {

	const { inProcessWorker } = await import( './bvhInvariants.js' );
	return { default: inProcessWorker( () => import( '@/core/bvh/BVHWorker.js' ) ) };

} );

vi.mock( '@/core/bvh/BVHSubtreeWorker.js?worker&inline', async () => {

	const { inProcessWorker } = await import( './bvhInvariants.js' );
	return { default: inProcessWorker( () => import( '@/core/bvh/BVHSubtreeWorker.js' ) ) };

} );

vi.mock( '@/core/bvh/BVHRefitWorker.js?worker&inline', async () => {

	const { inProcessWorker } = await import( './bvhInvariants.js' );
	return { default: inProcessWorker( () => import( '@/core/bvh/BVHRefitWorker.js' ) ) };

} );

// Pieces of 160 triangles where the engine cuts 512k, so a test mesh splits as a 2M-triangle one does.
const SPLIT_PIECE = 160;
vi.mock( '@/core/bvh/SplitBLAS.js', async importOriginal => {

	const actual = await importOriginal();
	return { ...actual, partitionRange: ( records, start, count, piece, options ) => actual.partitionRange( records, start, count, Math.min( piece, SPLIT_PIECE ), options ) };

} );

import { inspectBVH, instanced, placed, scene } from './bvhInvariants.js';
import { BVHBuilder } from '@/core/bvh/BVHBuilder.js';
import { BVHRefitter } from '@/core/bvh/BVHRefitter.js';
import { foldLeaves } from '@/core/bvh/BVHLeafFold.js';
import { SceneProcessor } from '@/core/scene/SceneProcessor.js';
import { PathTracerStage } from '@/core/pathtracer/PathTracerStage.js';
import { RayzeeRenderer } from '@/core/RayzeeRenderer.js';
import { StorageParts } from '@/core/shaders/ThreePatches.js';
import { TRIANGLE_DATA_LAYOUT } from '@/core/scene/BufferLayout.js';
import { IssueLog, ISSUE_CODES } from '@/core/EngineIssues.js';
import { configurePlatform } from '@/core/Platform.js';
import { REBUILD_QUIET_MS } from '@/core/scene/SceneRefit.js';

const FPT = TRIANGLE_DATA_LAYOUT.FLOATS_PER_TRIANGLE;
// Meshes past these build as the engine builds one past 200k (across workers) or 2M (in pieces) triangles.
const PARALLEL_FROM = 300;
const SPLIT_FROM = 600;

let seed = 11;
const rand = () => ( seed = ( seed * 16807 ) % 2147483647 ) / 2147483647;

function triangles( count, { spread = 30, size = 1 } = {} ) {

	const data = new Uint32Array( count * FPT );
	const f = new Float32Array( data.buffer );
	for ( let i = 0; i < count; i ++ ) {

		const x = rand() * spread, y = rand() * spread, z = rand() * spread;
		f.set( [ x, y, z ], i * FPT );
		f.set( [ x + rand() * size, y, z ], i * FPT + 4 );
		f.set( [ x, y + rand() * size, z + rand() * size ], i * FPT + 8 );

	}

	return data;

}

function blas( data, { leaf = 4, depth = 30 } = {} ) {

	const builder = new BVHBuilder();
	builder.maxLeafSize = leaf;
	const nodes = builder.flattenBVH( builder.buildSync( data, depth ) );
	return { nodes, tris: builder.reorderedTriangleData };

}

async function build( root, { fold = false, split = false, parallel = false, ...options } = {} ) {

	const sp = new SceneProcessor( options );
	sp._foldLeaves = fold;
	if ( split || parallel ) sp._isLargeMesh = range => range.count > ( parallel ? PARALLEL_FROM : SPLIT_FROM );
	if ( split ) {

		const large = sp._buildLargeBLAS.bind( sp );
		sp._buildLargeBLAS = ( range, opts ) => ( range.count > SPLIT_FROM ? sp._buildSplitBLAS( range, opts ) : large( range, opts ) );

	}

	await sp._extractGeometry( root );
	await sp._buildBVH();
	return sp;

}

const inspect = sp => inspectBVH( sp.bvh, sp.triangles, { table: sp.instanceTable } );
const meshIndex = ( sp, object ) => sp.meshes.indexOf( object );

const stageOver = sp => Object.assign( Object.create( PathTracerStage.prototype ), {
	_instanceTable: sp.instanceTable, bvhStorageAttr: { array: sp.bvhData, version: 0, addUpdateRange() {} },
} );

const patchVisibility = sp => stageOver( sp )._patchVisibilityFromMeshes( sp.meshes );

/** What a caller hands a refit for template `t`: its triangles in their original order, in world space, moved. */
function movedPositions( sp, t, move ) {

	const table = sp.instanceTable;
	const p = table.tplOwner[ t ];
	const order = table.bvhToOriginalOf( p );
	const first = table.tplTriOffset[ t ], count = table.tplTriCount[ t ];
	const m = new Matrix4().fromArray( table.matrixWorldOf( p ) );
	const f = sp.triangleFloats;
	const out = new Float32Array( count * 9 );
	const v = new Vector3();
	for ( let s = 0; s < count; s ++ ) for ( let k = 0; k < 3; k ++ ) {

		const at = ( first + s ) * FPT + k * 4;
		move( v.set( f[ at ], f[ at + 1 ], f[ at + 2 ] ).applyMatrix4( m ) );
		out.set( [ v.x, v.y, v.z ], ( order ? order[ s ] : s ) * 9 + k * 3 );

	}

	return out;

}

const twist = v => v.set( v.x + 0.6 * Math.sin( v.y * 1.7 ), v.y * 1.4 + 0.3, v.z - 0.4 * Math.cos( v.x ) );

// The first lane whose bits differ, or -1: vitest takes minutes to diff two whole buffers.
function firstDifference( a, b ) {

	const x = new Uint32Array( a.buffer, a.byteOffset, a.length ), y = new Uint32Array( b.buffer, b.byteOffset, b.length );
	return x.length === y.length ? x.findIndex( ( v, i ) => v !== y[ i ] ) : Math.min( x.length, y.length );

}

const VARIANTS = {
	'plain': {},
	'folded': { fold: true },
	'split': { split: true },
	'parallel': { parallel: true },
	'clustered': { clusterCopies: true },
	'folded, split, parallel and clustered': { fold: true, split: true, parallel: true, clusterCopies: true },
};

describe( 'a BLAS from BVHBuilder', () => {

	it( 'reaches every triangle once through boxes that hold exactly what is under them, at any leaf size, folded or not', () => {

		for ( const options of [ { leaf: 1 }, { leaf: 4 }, { leaf: 8 }, { leaf: 20 }, { leaf: 4, depth: 8 } ] ) {

			const { nodes, tris } = blas( triangles( 2500 ), options );
			const plain = inspectBVH( nodes, tris );
			expect( plain.problems ).toEqual( [] );
			expect( plain.stats.unreached ).toBe( 0 );

			const folded = inspectBVH( foldLeaves( nodes ), tris, { folded: true } );
			expect( folded.problems ).toEqual( [] );
			expect( folded.stats.foldedLeaves ).toBeGreaterThan( 0 );
			if ( options.leaf > 15 || options.depth ) expect( folded.stats.leafNodes ).toBeGreaterThan( 0 );

		}

	} );

	it( 'stays sound on input no split can divide: one point, one plane, one triangle', () => {

		const flat = triangles( 300 );
		const f = new Float32Array( flat.buffer );
		for ( let i = 0; i < 300; i ++ ) for ( const v of [ 0, 4, 8 ] ) f[ i * FPT + v + 1 ] = 2;

		for ( const data of [ triangles( 300, { spread: 0, size: 0 } ), flat, triangles( 1 ) ] ) {

			const { nodes, tris } = blas( data );
			expect( inspectBVH( nodes, tris ).problems ).toEqual( [] );
			expect( inspectBVH( foldLeaves( nodes ), tris, { folded: true } ).problems ).toEqual( [] );

		}

	} );

	it( 'refits to boxes that hold the moved triangles, folded or not', () => {

		const { nodes, tris } = blas( triangles( 2000 ) );
		const f = new Float32Array( tris.buffer );
		for ( let i = 0; i < f.length; i += FPT ) for ( const v of [ 0, 4, 8 ] ) {

			f[ i + v ] = f[ i + v ] * 1.3 + Math.sin( f[ i + v + 1 ] );
			f[ i + v + 2 ] -= 5;

		}

		for ( const [ tree, folded ] of [[ nodes.slice(), false ], [ foldLeaves( nodes ), true ]] ) {

			expect( inspectBVH( tree, tris, { folded } ).problems ).not.toEqual( [] );
			new BVHRefitter().refit( tree, tris, tree.length / 16 );
			expect( inspectBVH( tree, tris, { folded } ).problems ).toEqual( [] );

		}

	} );

} );

describe( 'an empty scene', () => {

	it( 'is one empty triangle leaf, not a node that is its own child', () => {

		let nodes = null, tris = null;
		const app = {
			isInitialized: true, _releaseSceneState() {}, _dropDisplay() {}, reset() {}, dispatchEvent() {},
			stages: { pathTracer: {
				setTriangleData: t => tris = t, setBVHData: n => nodes = n, materialData: { setMaterialData() {} }, setupMaterial() {},
			} },
		};
		RayzeeRenderer.prototype.unloadScene.call( app );

		for ( const folded of [ false, true ] ) {

			const { problems, stats } = inspectBVH( nodes, tris, { folded, triangleRange: [ 0, 0 ] } );
			expect( problems ).toEqual( [] );
			expect( stats.leafNodes ).toBe( 1 );

		}

	} );

} );

describe( 'a scene from SceneProcessor', () => {

	for ( const [ name, options ] of Object.entries( VARIANTS ) ) {

		it( `${name}: one TLAS entry a placement or group copy, each over a sound BLAS or group tree`, async () => {

			const { root } = scene();
			const { problems, stats } = inspect( await build( root, options ) );
			expect( problems ).toEqual( [] );
			expect( stats.groupCopies ).toBe( 6 );
			expect( stats.identityCopies ).toBeGreaterThan( 0 );
			expect( options.clusterCopies ? stats.clusterLeaves : stats.pointerLeaves ).toBeGreaterThan( 0 );
			if ( options.fold ) expect( stats.foldedLeaves ).toBeGreaterThan( 0 );
			// A parallel build leaves each subtree's root behind once it is copied over its frontier leaf; folding drops it.
			if ( ! options.parallel || options.fold ) expect( stats.unreached ).toBe( 0 );

		} );

	}

	it( 'keeps meshes without triangles out of the TLAS, and a stray vertex out of every box, through a refit', async () => {

		for ( const options of [ {}, { clusterCopies: true } ] ) {

			const { root, parts } = scene();
			const stray = new BufferGeometry();
			stray.setAttribute( 'position', new Float32BufferAttribute( [ 0, 0, 0, 1, 0, 0, 0, 1, 0, 5, 5, 5 ], 3 ) );
			const noIndices = new BoxGeometry();
			noIndices.setIndex( [] );
			root.add( new Mesh(), new Mesh( noIndices, new MeshStandardMaterial() ), placed( new Mesh( stray, new MeshStandardMaterial() ), [ 2, 2, 2 ] ) );
			root.updateMatrixWorld( true );

			const sp = await build( root, options );
			expect( inspect( sp ).problems ).toEqual( [] );
			await sp.refitBVH( mesh => ( mesh === meshIndex( sp, parts.knot ) ? movedPositions( sp, mesh, twist ) : null ) );
			expect( inspect( sp ).problems ).toEqual( [] );

		}

	} );

	it( 'builds a large mesh in pieces, and a mid-sized one across workers', async () => {

		const { root, parts } = scene();
		const plain = await build( root );
		const large = await build( root, { split: true, parallel: true } );
		const nodes = ( sp, part ) => sp.instanceTable.tplNodeCount[ meshIndex( sp, part ) ];
		expect( nodes( large, parts.knot ) ).not.toBe( nodes( plain, parts.knot ) );
		expect( nodes( large, parts.sphereA ) ).not.toBe( nodes( plain, parts.sphereA ) );
		expect( inspect( large ).problems ).toEqual( [] );

	} );

	it( 'hides a grouped member behind BVH_EMPTY_BOX and a whole copy by its leaf, through toggles and a refit', async () => {

		for ( const options of [ {}, { clusterCopies: true }, { fold: true } ] ) {

			const { root, parts } = scene();
			const sp = await build( root, options );
			parts.leaves.visible = parts.crowd.visible = false;
			patchVisibility( sp );
			const hidden = inspect( sp );
			expect( hidden.problems ).toEqual( [] );
			expect( hidden.stats.emptySlots ).toBeGreaterThan( 0 );
			expect( hidden.stats.hiddenCopies ).toBe( 6 );

			parts.leaves.visible = true;
			patchVisibility( sp );
			expect( inspect( sp ).problems ).toEqual( [] );

			parts.trunk.visible = parts.leaves.visible = parts.fruit.visible = false;
			patchVisibility( sp );
			expect( inspect( sp ).stats.hiddenCopies ).toBe( 12 );

			await sp.refitBVH( mesh => ( mesh === meshIndex( sp, parts.trunk ) ? movedPositions( sp, mesh, twist ) : null ) );
			expect( inspect( sp ).problems ).toEqual( [] );

			const table = sp.instanceTable;
			const refitOnly = sp.bvhData.slice();
			new BVHRefitter().refit( refitOnly, sp.triangles, table.treeNodeCount, table.clusterCount ? table.recordNodeStart : - 1 );
			expect( inspectBVH( refitOnly, sp.triangles, { table, folded: sp.bvh.foldedLeaves === true } ).problems ).toEqual( [] );

		}

	} );

	it( 'keeps what is hidden from the camera for every other ray: in its leaf, or by a grouped copy\'s second tree', async () => {

		for ( const options of [ {}, { clusterCopies: true }, { fold: true } ] ) {

			const { root, parts } = scene();
			const sp = await build( root, options );
			const { visible, sourceMesh, count } = sp.instanceTable;
			const valuesOf = part => new Set( Array.from( { length: count }, ( _, p ) => p ).filter( p => sp.meshes[ sourceMesh[ p ] ] === part ).map( p => visible[ p ] ) );

			// One member of the grouped copies, an object, and all of an instanced mesh.
			for ( const part of [ parts.leaves, parts.knot, parts.crowd ] ) part.userData.visibleToCamera = false;
			patchVisibility( sp );
			expect( inspect( sp ).problems ).toEqual( [] );
			expect( inspect( sp ).stats.hiddenCopies ).toBe( 0 );
			for ( const part of [ parts.leaves, parts.knot, parts.crowd ] ) expect( valuesOf( part ) ).toEqual( new Set( [ 2 ] ) );
			expect( valuesOf( parts.trunk ) ).toEqual( new Set( [ 1 ] ) );

			// A refit keeps it, and a hidden object stays hidden.
			parts.crowd.visible = false;
			patchVisibility( sp );
			await sp.refitBVH( mesh => ( mesh === meshIndex( sp, parts.trunk ) ? movedPositions( sp, mesh, twist ) : null ) );
			expect( inspect( sp ).problems ).toEqual( [] );
			expect( valuesOf( parts.crowd ) ).toEqual( new Set( [ 0 ] ) );

			// Every member of the copies, then none, and shown one mesh at a time without losing it.
			parts.trunk.userData.visibleToCamera = parts.fruit.userData.visibleToCamera = false;
			patchVisibility( sp );
			expect( inspect( sp ).problems ).toEqual( [] );
			const stage = stageOver( sp );
			stage._meshRefs = sp.meshes;
			stage.updateMeshVisibility( meshIndex( sp, parts.crowd ), true );
			expect( valuesOf( parts.crowd ) ).toEqual( new Set( [ 2 ] ) );
			for ( const part of Object.values( parts ) ) delete part.userData.visibleToCamera;
			parts.crowd.visible = true;
			patchVisibility( sp );
			expect( inspect( sp ).problems ).toEqual( [] );
			expect( visible.every( v => v === 1 ) ).toBe( true );

		}

	} );

	it( 'hides from the camera what is inside an object hidden from it', async () => {

		const { root, parts } = scene();
		const sp = await build( root );
		root.userData.visibleToCamera = false;
		parts.knot.userData.visibleToCamera = true;
		patchVisibility( sp );
		expect( sp.instanceTable.visible.every( v => v === 2 ) ).toBe( true );
		expect( inspect( sp ).problems ).toEqual( [] );

	} );

	it( 'patches no leaf whose flag already stands, and only those that change', async () => {

		for ( const options of [ {}, { clusterCopies: true } ] ) {

			const { root, parts } = scene();
			const sp = await build( root, options );
			const table = sp.instanceTable;
			const stage = stageOver( sp );
			const leaves = () => [ ...( stage._dirtyBVHLeaves ?? [] ) ].filter( n => n < table.groupNodeStart || n >= table.groupNodeStart + table.groupNodeCount );
			const before = sp.bvhData.slice();

			stage._patchVisibilityFromMeshes( sp.meshes );
			expect( leaves() ).toEqual( [] );
			expect( firstDifference( sp.bvhData, before ) ).toBe( - 1 );

			parts.knot.visible = false;
			stage._patchVisibilityFromMeshes( sp.meshes );
			const knot = meshIndex( sp, parts.knot );
			const run = table.placementRunOf( knot );
			expect( leaves().length ).toBe( run.count );
			expect( inspect( sp ).problems ).toEqual( [] );
			for ( let p = run.start; p < run.start + run.count; p ++ ) expect( table.visible[ p ] ).toBe( 0 );

		}

	} );

	it( 'hides every placement of the mesh it is asked to, one mesh at a time', async () => {

		for ( const options of [ {}, { clusterCopies: true } ] ) {

			const { root, parts } = scene();
			const sp = await build( root, options );
			const table = sp.instanceTable;
			const stage = stageOver( sp );
			for ( const part of [ parts.crowd, parts.leaves, parts.knot ] ) stage.updateMeshVisibility( meshIndex( sp, part ), false );

			const { problems, stats } = inspect( sp );
			expect( problems ).toEqual( [] );
			expect( stats.hiddenCopies ).toBe( 7 );
			for ( let p = 0; p < table.count; p ++ ) {

				const hidden = [ parts.crowd, parts.leaves, parts.knot ].includes( sp.meshes[ table.sourceMesh[ p ] ] );
				expect( table.visible[ p ] ).toBe( hidden ? 0 : 1 );

			}

		}

	} );

	it( 'finds a grouped member hidden through a worker refit inside every copy\'s box once it is shown again', async () => {

		for ( const options of [ {}, { clusterCopies: true }, { fold: true } ] ) {

			const { root, parts } = scene();
			const sp = await build( root, options );
			parts.leaves.visible = false;
			patchVisibility( sp );
			await sp.refitBVH( mesh => ( mesh === meshIndex( sp, parts.knot ) ? movedPositions( sp, mesh, twist ) : null ) );
			parts.leaves.visible = true;
			patchVisibility( sp );
			expect( inspect( sp ).problems ).toEqual( [] );

		}

	} );

} );

describe( 'a refit', () => {

	for ( const [ name, options ] of Object.entries( VARIANTS ) ) {

		it( `${name}: through the worker in part is bit-identical to a full refit, and in full keeps every invariant`, async () => {

			const { root, parts } = scene();
			const sp = await build( root, options );
			const table = sp.instanceTable;
			const deformed = [ parts.knot, parts.trunk, parts.sphereA ].map( p => meshIndex( sp, p ) );

			await sp.refitBVH( mesh => ( deformed.includes( mesh ) ? movedPositions( sp, mesh, twist ) : null ) );
			expect( inspect( sp ).problems ).toEqual( [] );

			const full = sp.bvhData.slice();
			new BVHRefitter().refit( full, sp.triangles, table.treeNodeCount, table.clusterCount ? table.recordNodeStart : - 1 );
			expect( firstDifference( full, sp.bvhData ) ).toBe( - 1 );

			await sp.refitBVH( mesh => movedPositions( sp, mesh, v => v.multiplyScalar( 0.7 ) ) );
			expect( inspect( sp ).problems ).toEqual( [] );

		} );

	}

	it( 'of chosen meshes on the main thread (refitBLASes) keeps every invariant', async () => {

		for ( const options of [ {}, VARIANTS[ 'folded, split, parallel and clustered' ] ] ) {

			const { root, parts } = scene();
			const sp = await build( root, options );
			const meshes = [ parts.knot, parts.crowd, parts.leaves ].map( p => meshIndex( sp, p ) );
			sp.refitBLASes( meshes, mesh => movedPositions( sp, mesh, twist ) );
			expect( inspect( sp ).problems ).toEqual( [] );

		}

	} );

	// Copies first, so a placement's number is not its mesh's.
	async function sharedSpheres( options ) {

		const mat = new MeshStandardMaterial(), sphere = new SphereGeometry( 1, 16, 12 );
		const sharing = [[ - 4, 0, 0 ], [ 0, 4, 0 ], [ 4, 0, 0 ]].map( at => placed( new Mesh( sphere, mat ), at ) );
		const lone = placed( new Mesh( new IcosahedronGeometry( 1, 2 ), mat ), [ 0, - 4, 0 ] );
		const root = new Group().add( instanced( new BoxGeometry(), mat, 4, 10 ), ...sharing, lone );
		root.updateMatrixWorld( true );
		const sp = await build( root, options );
		const table = sp.instanceTable;
		const sharers = sharing.map( p => meshIndex( sp, p ) );
		expect( sharers.map( m => sp._placementOf( m ) ) ).not.toEqual( sharers );
		const owner = sharers.find( m => table.isOwner( sp._placementOf( m ) ) );
		return { sp, sharers, owner, lone: meshIndex( sp, lone ), boxes: meshIndex( sp, root.children[ 0 ] ) };

	}

	const sharedRefusals = issues => issues.list.filter( i => i.code === ISSUE_CODES.REFIT_SHARED_GEOMETRY ).map( i => i.detail );

	// The first mesh to use a geometry is refused too: every copy would move with it.
	it( 'refuses to deform any mesh whose geometry another shares, the first included, and records which', async () => {

		const issues = new IssueLog();
		const { sp, sharers, owner, lone, boxes } = await sharedSpheres( { issues } );
		const table = sp.instanceTable;
		expect( sharers.map( m => table.sharesTriangles( sp._placementOf( m ) ) ) ).toEqual( [ true, true, true ] );
		expect( [ lone, boxes ].map( m => table.sharesTriangles( sp._placementOf( m ) ) ) ).toEqual( [ false, false ] );

		const tris = sp.triangleFloats.slice(), nodes = sp.bvh.slice();
		const read = vi.fn( mesh => movedPositions( sp, mesh, twist ) );
		sp.refitBLASes( sharers, read );

		expect( read ).not.toHaveBeenCalled();
		expect( firstDifference( sp.triangleFloats, tris ) ).toBe( - 1 );
		expect( firstDifference( sp.bvh, nodes ) ).toBe( - 1 );
		expect( sharedRefusals( issues ) ).toEqual( sharers.map( m => ( { meshIndex: m, owner } ) ) );

		// Neither the instanced boxes (one mesh's own copies) nor a mesh beside the refused ones is held back.
		sp.refitBLASes( [ owner, lone, boxes ], read );
		expect( read.mock.calls.map( c => c[ 0 ] ) ).toEqual( [ lone, boxes ] );
		expect( inspect( sp ).problems ).toEqual( [] );

	} );

	// A reader may answer for still meshes too: warned once a mesh, never thrown.
	it( 'through the worker leaves shared triangles alone, warning once a mesh a reader asks for, never for an array', async () => {

		const issues = new IssueLog( { strict: true } );
		const { sp, sharers, owner, lone } = await sharedSpheres( { issues } );
		const tris = sp.triangleFloats.slice();
		const first = sp.instanceTable.triOffsetOf( sp._placementOf( owner ) ), count = sp.instanceTable.triCountOf( sp._placementOf( owner ) );
		const sphereTris = () => sp.triangleFloats.slice( first * FPT, ( first + count ) * FPT );

		await sp.refitBVH( mesh => ( mesh === owner || mesh === lone ? movedPositions( sp, mesh, twist ) : null ) );
		expect( firstDifference( sphereTris(), tris.slice( first * FPT, ( first + count ) * FPT ) ) ).toBe( - 1 );
		expect( firstDifference( sp.triangleFloats, tris ) ).not.toBe( - 1 );
		expect( inspect( sp ).problems ).toEqual( [] );
		expect( sharedRefusals( issues ) ).toEqual( [ { meshIndex: owner, owner } ] );
		expect( issues.list.map( i => i.severity ) ).toEqual( [ 'warning' ] );

		const asked = vi.fn( mesh => ( mesh === owner ? movedPositions( sp, mesh, twist ) : null ) );
		await sp.refitBVH( asked );
		expect( asked ).not.toHaveBeenCalledWith( owner, expect.anything() );
		expect( sharedRefusals( issues ) ).toHaveLength( 1 );

		// Every mesh's slice, the spheres' grown: they stay as they were, and nothing more is recorded.
		const all = new Float32Array( sp.expandedTriangleCount * 9 );
		const table = sp.instanceTable;
		for ( let t = 0; t < table.templateCount; t ++ ) {

			if ( table.tplOwner[ t ] >= 0 ) all.set( movedPositions( sp, t, v => ( sharers.includes( t ) ? v.multiplyScalar( 2 ) : v ) ), table.tplExpandedStart[ t ] * 9 );

		}

		const before = sphereTris();
		await sp.refitBVH( all );
		expect( firstDifference( sphereTris(), before ) ).toBe( - 1 );
		expect( inspect( sp ).problems ).toEqual( [] );
		expect( sharedRefusals( issues ) ).toHaveLength( 1 );

	} );

	it( 'refuses on the main thread before writing anything, so a strict host\'s throw leaves the scene as it was', async () => {

		const issues = new IssueLog( { strict: true } );
		const { sp, owner, lone } = await sharedSpheres( { issues } );
		const tris = sp.triangleFloats.slice(), nodes = sp.bvh.slice();
		const read = mesh => movedPositions( sp, mesh, twist );

		expect( () => sp.refitBLASes( new Set( [ lone, owner ] ), read ) ).toThrow( /shares its triangles/ );
		expect( firstDifference( sp.triangleFloats, tris ) ).toBe( - 1 );
		expect( firstDifference( sp.bvh, nodes ) ).toBe( - 1 );

	} );

	it( 'on the main thread is followed by a background rebuild that swaps in, folded or not', async () => {

		for ( const options of [ {}, { fold: true }, { clusterCopies: true } ] ) {

			const { root, parts } = scene();
			const sp = await build( root, options );
			const knot = meshIndex( sp, parts.knot );
			sp.refitBLASes( [ knot ], mesh => movedPositions( sp, mesh, twist ) );
			let swapped = false;
			sp.scheduleBackgroundRebuild( [ knot ], () => swapped = true );
			await vi.waitFor( () => expect( swapped ).toBe( true ), { timeout: 4000, interval: 5 } );
			expect( inspect( sp ).problems ).toEqual( [] );

		}

	} );

	it( 'waits until its mesh stops changing: refit every frame, nothing starts, and the last one lands', async () => {

		const { root, parts } = scene();
		const sp = await build( root );
		const knot = meshIndex( sp, parts.knot );
		const started = vi.spyOn( sp._pendingRebuilds, 'set' );
		let swaps = 0;

		for ( let f = 1; f <= 6; f ++ ) {

			sp.refitBLASes( [ knot ], mesh => movedPositions( sp, mesh, v => v.multiplyScalar( 1 + f / 100 ) ) );
			sp.scheduleBackgroundRebuild( [ knot ], () => swaps ++ );
			await new Promise( r => setTimeout( r, REBUILD_QUIET_MS / 5 ) );

		}

		expect( started ).not.toHaveBeenCalled();
		await vi.waitFor( () => expect( swaps ).toBe( 1 ), { timeout: 4000, interval: 5 } );
		expect( started ).toHaveBeenCalledTimes( 1 );
		expect( inspect( sp ).problems ).toEqual( [] );

	} );

	it( 'runs one rebuild a thread but one, and the rest as each ends', async () => {

		configurePlatform( { threads: 3 } );
		try {

			const { root, parts } = scene();
			const sp = await build( root );
			const meshes = [ parts.knot, parts.plane, parts.glow, parts.crowd, parts.trunk ].map( p => meshIndex( sp, p ) );
			const set = sp._pendingRebuilds.set.bind( sp._pendingRebuilds );
			let most = 0, swaps = 0;
			sp._pendingRebuilds.set = ( key, worker ) => {

				set( key, worker );
				most = Math.max( most, sp._pendingRebuilds.size );
				return sp._pendingRebuilds;

			};

			sp.scheduleBackgroundRebuild( meshes, () => swaps ++ );
			await vi.waitFor( () => expect( swaps ).toBe( 5 ), { timeout: 4000, interval: 5 } );
			expect( most ).toBe( 2 );
			expect( inspect( sp ).problems ).toEqual( [] );

		} finally {

			configurePlatform( { threads: null } );

		}

	} );

	it( 'drops a rebuild whose triangles a refit wrote while it ran, and keeps the refit\'s', async () => {

		const { root, parts } = scene();
		const sp = await build( root );
		const knot = meshIndex( sp, parts.knot );
		const set = sp._pendingRebuilds.set.bind( sp._pendingRebuilds );
		let started = false, refit = null, swapped = false;
		sp._pendingRebuilds.set = ( key, worker ) => {

			set( key, worker );
			started = true;
			sp.refitBLASes( [ knot ], mesh => movedPositions( sp, mesh, twist ) );
			refit = sp.triangleFloats.slice();
			return sp._pendingRebuilds;

		};

		sp.scheduleBackgroundRebuild( [ knot ], () => swapped = true );
		await vi.waitFor( () => expect( started && sp._pendingRebuilds.size === 0 ).toBe( true ), { timeout: 4000, interval: 5 } );
		expect( swapped ).toBe( false );
		expect( firstDifference( sp.triangleFloats, refit ) ).toBe( - 1 );
		expect( inspect( sp ).problems ).toEqual( [] );

	} );

	it( 'keeps a material edit made while a rebuild ran: the swap takes the store\'s flags, not its copy\'s', async () => {

		const { root, parts } = scene();
		const sp = await build( root );
		const knot = meshIndex( sp, parts.knot );
		const table = sp.instanceTable, p = sp._placementOf( knot );
		const first = table.triOffsetOf( p ), count = table.triCountOf( p );
		const flags = () => Array.from( { length: count }, ( _, i ) => sp.triangleData[ ( first + i ) * FPT + TRIANGLE_DATA_LAYOUT.MATERIAL_FLAGS_OFFSET ] );
		const edited = ( flags()[ 0 ] & ~ ( 3 << 24 ) | 2 << 24 ) >>> 0; // another side, as a side edit writes it
		const set = sp._pendingRebuilds.set.bind( sp._pendingRebuilds );
		sp._pendingRebuilds.set = ( key, worker ) => {

			set( key, worker );
			for ( let i = 0; i < count; i ++ ) sp.triangleData[ ( first + i ) * FPT + TRIANGLE_DATA_LAYOUT.MATERIAL_FLAGS_OFFSET ] = edited;
			return sp._pendingRebuilds;

		};

		let swapped = false;
		sp.scheduleBackgroundRebuild( [ knot ], () => swapped = true );
		await vi.waitFor( () => expect( swapped ).toBe( true ), { timeout: 4000, interval: 5 } );
		expect( new Set( flags() ) ).toEqual( new Set( [ edited ] ) );
		expect( inspect( sp ).problems ).toEqual( [] );

	} );

	it( 'starts nothing still waiting once cancelled, as a new scene does', async () => {

		const { root, parts } = scene();
		const sp = await build( root );
		const started = vi.spyOn( sp._pendingRebuilds, 'set' );
		sp.scheduleBackgroundRebuild( [ meshIndex( sp, parts.knot ) ], () => {} );
		sp.cancelBackgroundRebuilds();
		await new Promise( r => setTimeout( r, REBUILD_QUIET_MS * 1.5 ) );
		expect( started ).not.toHaveBeenCalled();
		expect( sp._rebuildTimer ).toBeNull();

	} );

	it( 'through the worker leaves what a later move or main-thread refit boxes the mesh by', async () => {

		for ( const options of [ {}, { clusterCopies: true } ] ) {

			const { root, parts } = scene();
			const sp = await build( root, options );
			const grown = [ parts.knot, parts.trunk ].map( p => meshIndex( sp, p ) );
			await sp.refitBVH( mesh => ( grown.includes( mesh ) ? movedPositions( sp, mesh, v => v.multiplyScalar( 1.8 ) ) : null ) );

			for ( const part of [ parts.knot, parts.leaves ] ) {

				part.position.x += 1;
				part.updateMatrixWorld( true );

			}

			sp.updateMeshTransforms( [ parts.knot, parts.leaves ].map( p => meshIndex( sp, p ) ) );
			expect( inspect( sp ).problems ).toEqual( [] );

			sp.refitBLASes( [ meshIndex( sp, parts.plane ) ], mesh => movedPositions( sp, mesh, twist ) );
			expect( inspect( sp ).problems ).toEqual( [] );

		}

	} );

} );

describe( 'moving objects (updateMeshTransforms)', () => {

	for ( const [ name, options ] of Object.entries( VARIANTS ) ) {

		it( `${name}: rewrites leaves and boxes as a full TLAS refit would`, async () => {

			const { root, parts } = scene();
			const sp = await build( root, options );

			parts.knot.position.set( - 30, 4, 2 );
			parts.knot.rotation.set( 1, 2, 3 );
			parts.sphereB.parent.rotation.y += 1.2;
			parts.crowd.position.set( 0, 12, - 9 );
			parts.leaves.position.set( 3, 0, 40 );
			const moved = [ parts.knot, parts.sphereB, parts.crowd, parts.leaves ];
			for ( const p of moved ) p.updateMatrixWorld( true );

			sp.updateMeshTransforms( moved.map( p => meshIndex( sp, p ) ) );
			expect( inspect( sp ).problems ).toEqual( [] );

			const partial = sp.bvhData.slice();
			sp._refitTLAS();
			expect( firstDifference( partial, sp.bvhData ) ).toBe( - 1 );

		} );

	}

} );

describe( 'buffer parts', () => {

	it( 'hold whole nodes and carry the BVH across them unchanged', async () => {

		const { root } = scene();
		const sp = await build( root, { clusterCopies: true } );
		const lanes = sp.bvh.recordCount * 16;
		const parts = new StorageParts( lanes, 16, 64 * 37 + 20, Float32Array );
		const gpu = new Map( parts.attrs.map( attr => [ attr, new Float32Array( attr.gpuByteLength / 4 ) ] ) );
		const backend = {
			createStorageAttribute() {},
			get: attr => ( { buffer: gpu.get( attr ) } ),
			device: { queue: { writeBuffer: ( buffer, byteOffset, src, srcOffset, n ) => buffer.set( src.subarray( srcOffset, srcOffset + n ), byteOffset / 4 ) } },
		};
		parts.writeRecords( backend, sp.bvh, 0, lanes );

		expect( parts.attrs.length ).toBeGreaterThan( 2 );
		for ( const part of gpu.values() ) expect( part.length % 16 ).toBe( 0 );
		const joined = new Float32Array( lanes );
		let at = 0;
		for ( const part of gpu.values() ) {

			joined.set( part, at );
			at += part.length;

		}

		expect( firstDifference( joined, sp.bvhData ) ).toBe( - 1 );

	} );

} );
