import { describe, it, expect, afterEach, vi } from 'vitest';
import { Texture, TextureLoader, DataTexture, SRGBColorSpace, RepeatWrapping, NoColorSpace, Group, Mesh, BufferGeometry, MeshStandardMaterial, MeshPhysicalMaterial, DoubleSide } from 'three';
import { resolveObjectURL } from 'node:buffer';
import { gzipSync, zipSync } from 'three/addons/libs/fflate.module.js';
import { ArchiveImporter } from '@/core/addons/archives/ArchiveImporter.js';
import { openStorage } from '@/core/addons/storage/OpenStorage.js';
import { createFakeOPFS } from '../../../__mocks__/opfs.js';
import { makeTar, text } from './tarFixture.js';
import { ISSUE_CODES, EngineIssueError } from '@/core/EngineIssues.js';

const FILES = {
	'scenes/main.pbrt': 'WorldBegin\n',
	'scenes/island/isA.pbrt': 'Shape "sphere"\n'.repeat( 4 ),
	'scenes/island/geo.ply': 'ply'.repeat( 100 ),
	'scenes/beach/b.pbrt': 'Shape "disk"\n',
	'scenes/textures/sand.png': 'png',
	'readme.txt': 'read me',
};
const bytesOf = Object.fromEntries( Object.entries( FILES ).map( ( [ path, body ] ) => [ path, text( body ) ] ) );
const total = Object.values( bytesOf ).reduce( ( n, b ) => n + b.length, 0 );
const tar = () => makeTar( Object.entries( bytesOf ).map( ( [ path, body ] ) => ( { path, body } ) ) );

describe( 'inspectArchive', () => {

	const importer = new ArchiveImporter( {} );

	it( 'lists a zip, a tar and a tar.gz alike: the scene root, its parts, entries and bytes', async () => {

		for ( const [ kind, bytes ] of [[ 'zip', zipSync( bytesOf ) ], [ 'tar', tar() ], [ 'gzip', gzipSync( tar() ) ]] ) {

			const report = await importer.inspectArchive( new File( [ bytes ], `scene.${kind}` ) );
			expect( report.kind ).toBe( kind );
			expect( report.root ).toBe( 'scenes' );
			expect( report.entryCount ).toBe( 6 );
			expect( report.totalBytes ).toBe( total );
			// Folders holding a .pbrt of their own, smallest first; textures/ holds none.
			expect( report.elements.map( e => [ e.prefix, e.files, e.bytes ] ) ).toEqual( [
				[ 'scenes/beach', 1, bytesOf[ 'scenes/beach/b.pbrt' ].length ],
				[ 'scenes/island', 2, bytesOf[ 'scenes/island/isA.pbrt' ].length + bytesOf[ 'scenes/island/geo.ply' ].length ],
			] );

		}

	} );

	describe( 'with storage', () => {

		let storage = null, uninstall = null;
		afterEach( () => {

			storage?.dispose();
			uninstall?.();
			storage = uninstall = null;

		} );

		it( 'lists a tar.gz from its unpacked copy, the same', async () => {

			const fake = createFakeOPFS();
			uninstall = fake.install();
			( { storage } = await openStorage( { namespace: 'rayzee', root: await fake.root.getDirectoryHandle( 'rayzee', { create: true } ), transport: 'inline' } ) );
			const report = await new ArchiveImporter( { storage } ).inspectArchive( new File( [ gzipSync( tar() ) ], 'scene.tar.gz', { lastModified: 3 } ) );
			expect( [ report.kind, report.root, report.entryCount, report.totalBytes, report.elements.length ] ).toEqual( [ 'gzip', 'scenes', 6, total, 2 ] );

		} );

	} );

	it( 'reports no root for an archive without a scene file', async () => {

		const report = await importer.inspectArchive( new File( [ zipSync( { 'a/model.glb': text( 'glTF' ) } ) ], 'm.zip' ) );
		expect( report ).toEqual( { kind: 'zip', root: null, elements: [], entryCount: 1, totalBytes: 4 } );

	} );

} );

// The OBJ + MTL pair's texture lookup (loadOBJMTLPairFromZip): which entry a texture reference lands on.
describe( 'resolveTextureInZip', () => {

	const importer = new ArchiveImporter( {} );
	// Decoys first: the loose fallback takes the first entry by that name, so a folder rule that is skipped lands on one.
	const ZIP = Object.fromEntries( [
		'decoy/oak.png', 'decoy/brass.png', 'decoy/cloth.png', 'decoy/rug.png', 'decoy/glass.png', 'maps/fuzz.jpg2',
		'models/chair.obj', 'models/chair.mtl', 'mtl/lib.mtl', 'models/oak.png', 'mtl/brass.png', 'textures/cloth.png',
		'texture/rug.png', 'materials/glass.png', 'deep/a/b/leaf.png', 'maps/darkwalnut_diffuse.jpg', 'maps/x.png',
	].map( path => [ path, text( path ) ] ) );

	const lands = ( url, { mtl = 'models/chair.mtl', zip = ZIP } = {} ) => {

		const created = [];
		const out = importer.resolveTextureInZip( url, 'models', mtl.split( '/' ).slice( 0, - 1 ).join( '/' ), { path: mtl }, zip, created );
		if ( out === url ) return { url: out, created };
		expect( created ).toEqual( [ out ] );
		const blob = resolveObjectURL( out );
		return blob.arrayBuffer().then( b => new TextDecoder().decode( b ) );

	};

	it( 'tries the path as written, then beside the OBJ, the MTL and the usual texture folders', async () => {

		expect( await lands( 'models/oak.png' ) ).toBe( 'models/oak.png' );
		expect( await lands( 'oak.png', { mtl: 'mtl/lib.mtl' } ) ).toBe( 'models/oak.png' );
		expect( await lands( './brass.png', { mtl: 'mtl/lib.mtl' } ) ).toBe( 'mtl/brass.png' );
		expect( await lands( '/cloth.png' ) ).toBe( 'textures/cloth.png' );
		expect( await lands( 'rug.png?v=2#top' ) ).toBe( 'texture/rug.png' );
		expect( await lands( 'glass.png' ) ).toBe( 'materials/glass.png' );

	} );

	it( 'drops a leading MTL file name some exporters write into the path', async () => {

		expect( await lands( 'chair.mtl/oak.png' ) ).toBe( 'models/oak.png' );
		expect( await lands( 'chair.mtl.oak.png' ) ).toBe( 'models/oak.png' );

	} );

	it( 'falls back to the whole file name anywhere, never to part of one', async () => {

		expect( await lands( 'C:/work/leaf.png' ) ).toBe( 'deep/a/b/leaf.png' );
		expect( await lands( 'C:\\work\\leaf.png' ) ).toBe( 'deep/a/b/leaf.png' );
		expect( await lands( 'elsewhere/x.png' ) ).toBe( 'maps/x.png' );
		for ( const missing of [ 'k.png', 'max.png', 'walnut_diffuse.jpg', 'darkwalnut_diffuse', 'z.jpg', 'nowhere/missing-texture.png' ] ) {

			expect( lands( missing ) ).toEqual( { url: missing, created: [] } );

		}

	} );

} );

// Both ways an OBJ in an archive gets its MTL: paired by name, or named by its `mtllib` line.
describe( 'OBJ + MTL textures in an archive', () => {

	const ZIP = {
		'decoy/oak.png': text( 'decoy' ),
		'models/chair.obj': text( 'mtllib chair.mtl\nusemtl wood\nv 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n' ),
		'models/chair.mtl': text( 'newmtl wood\nmap_Kd oak.png\nmap_Bump textures/oak_n.png\nmap_Ks ..\\shared\\spec.png\nmap_d k.png\nnorm max.png\n' ),
		'models/oak.png': text( 'oak' ),
		'models/textures/oak_n.png': text( 'oak_n' ),
		'shared/spec.png': text( 'spec' ),
		'maps/x.png': text( 'x' ),
	};

	// Every texture three asks for, as the archive answers it: an entry's text, or the reference itself when none.
	const requested = () => {

		const asked = [];
		vi.spyOn( TextureLoader.prototype, 'load' ).mockImplementation( function ( url, onLoad ) {

			const resolved = this.manager.resolveURL( url );
			asked.push( resolved.startsWith( 'blob:' ) ? resolveObjectURL( resolved ).text() : resolved );
			const texture = new Texture();
			queueMicrotask( () => onLoad( texture ) );
			return texture;

		} );
		return async () => ( await Promise.all( asked ) ).sort();

	};

	afterEach( () => vi.restoreAllMocks() );

	const EXPECTED = [ 'k.png', 'max.png', 'oak', 'oak_n', 'spec' ];

	it( 'finds each beside its MTL, and none for a missing one', async () => {

		const asked = requested();
		const loaded = [];
		const importer = new ArchiveImporter( { _issues: null, releaseTargetModel() {}, onModelLoad: async m => loaded.push( m ), dispatchEvent() {} } );
		await importer.processObjMtlPairsInZip( ZIP, 'chair.zip' );

		expect( loaded ).toHaveLength( 1 );
		expect( await asked() ).toEqual( EXPECTED );

	} );

	it( 'finds each beside the MTL an OBJ names', async () => {

		const asked = requested();
		await new ArchiveImporter( { _issues: null } )._parseObjFromZip( ZIP[ 'models/chair.obj' ], 'models/chair.obj', ZIP );
		expect( await asked() ).toEqual( EXPECTED );

	} );

} );

describe( 'prepareFixedMtlContent', () => {

	it( 'removes the MTL file name before a texture and parts a statement from a path run into it', async () => {

		const importer = new ArchiveImporter( {} );
		const mtl = 'newmtl wood\nmap_Kd chair.mtl  oak.png\nmap_Bump textures/oak_n.png\nmap_Ks/maps\\spec.png\n';
		const fixed = await importer.prepareFixedMtlContent( { path: 'models/chair.mtl', content: text( mtl ) } );
		expect( fixed ).toBe( 'newmtl wood\nmap_Kd  oak.png\nmap_Bump textures/oak_n.png\nmap_Ks /maps\\spec.png\n' );

	} );

} );

describe( 'a numbered run as one model', () => {

	it( 'loads a run of frames in order, named for its archive or, loose, for the run', async () => {

		const loadModelSequence = vi.fn( async ( format, frames, name ) => ( { name, frames: await Promise.all( frames.map( f => f() ) ) } ) );
		const importer = new ArchiveImporter( {
			getFileFormat: ( p ) => ( /\.vdb$/i.test( p ) ? { type: 'model', label: 'OpenVDB', parseSequence: () => {} } : /\.glb$/.test( p ) ? { type: 'model' } : null ),
			loadModelSequence,
		} );
		const paths = [ 'Fire_01/README.txt', 'Fire_01/Fire_01/fire_a_10.vdb', 'Fire_01/Fire_01/fire_a_2.vdb', 'Fire_01/Fire_01/fire_a_1.vdb' ];
		const named = async ( filename ) => ( await importer._loadSequence( paths, async ( p ) => p.split( '_' ).pop(), filename ) ).name;
		expect( ( await importer._loadSequence( paths, async ( p ) => p.split( 'a_' ).pop(), 'Fire_01.zip' ) ).frames ).toEqual( [ '1.vdb', '2.vdb', '10.vdb' ] );
		expect( [ await named( 'Fire_01.zip' ), await named( 'Fire_01.tar.gz' ), await named( 'Fire_01' ), await named( 'fire_a_1.vdb' ) ] ).toEqual( [ 'Fire_01', 'Fire_01', 'Fire_01', 'fire_a' ] );
		// Another model beside the run: not a sequence.
		expect( await importer._loadSequence( [ ...paths, 'Fire_01/stand.glb' ], async () => null, 'Fire_01.zip' ) ).toBeNull();

	} );

} );

// MTLLoader hands back textures whose pixels land a tick later: the model waits for them, but not forever.
describe( 'MTL maps are waited for', () => {

	const creator = ( urls, deliver ) => ( {
		loadTexture( url, mapping, onLoad, onProgress, onError ) {

			const texture = new Texture();
			deliver( url, texture, onLoad, onError );
			return texture;

		},
		// As MTLLoader's createMaterial_ asks for a map: the URL alone.
		preload() {

			for ( const url of urls ) this.loadTexture( url );

		},
	} );

	afterEach( () => vi.useRealTimers() );

	it( 'resolves only once every map has landed or failed', async () => {

		const order = [];
		const record = vi.fn();
		const importer = new ArchiveImporter( { _issues: { record } } );
		const materials = creator( [ 'a.png', 'b.png' ], ( url, texture, onLoad, onError ) => setTimeout( () => {

			order.push( url );
			if ( url === 'a.png' ) onLoad( texture );
			else onError( new Error( 'broken' ) );

		}, url === 'a.png' ? 5 : 10 ) );
		vi.useFakeTimers();
		const result = importer.preloadMtlTextures( materials ).then( ( m ) => ( order.push( 'resolved' ), m ) );
		await vi.advanceTimersByTimeAsync( 10 );
		expect( await result ).toBe( materials );
		expect( order ).toEqual( [ 'a.png', 'b.png', 'resolved' ] );
		// The 30 s limit is cleared, not left to fire.
		expect( vi.getTimerCount() ).toBe( 0 );
		expect( record ).not.toHaveBeenCalled();

	} );

	it( 'passes a caller\'s own callbacks on', async () => {

		const importer = new ArchiveImporter( {} );
		const materials = creator( [], ( url, texture, onLoad, onError ) => ( url === 'a.png' ? onLoad( texture ) : onError( new Error( 'broken' ) ) ) );
		await importer.preloadMtlTextures( materials );
		const onLoad = vi.fn(), onError = vi.fn();
		const texture = materials.loadTexture( 'a.png', undefined, onLoad, undefined, onError );
		materials.loadTexture( 'b.png', undefined, onLoad, undefined, onError );
		expect( onLoad.mock.calls ).toEqual( [[ texture ]] );
		expect( onError.mock.calls[ 0 ][ 0 ].message ).toBe( 'broken' );

	} );

	it( 'gives up after 30 s and reports the maps as untextured', async () => {

		vi.useFakeTimers();
		const record = vi.fn();
		const importer = new ArchiveImporter( { _issues: { record } } );
		const materials = creator( [ 'lost.png', 'gone.png' ], () => {} );
		let done = false;
		const result = importer.preloadMtlTextures( materials ).then( ( m ) => ( done = true, m ) );
		await vi.advanceTimersByTimeAsync( 29999 );
		expect( done ).toBe( false );
		await vi.advanceTimersByTimeAsync( 1 );
		expect( await result ).toBe( materials );
		expect( record ).toHaveBeenCalledOnce();
		expect( record.mock.calls[ 0 ][ 0 ] ).toBe( ISSUE_CODES.TEXTURE_BUILD_FAILED );
		expect( record.mock.calls[ 0 ][ 2 ] ).toEqual( { pending: 2 } );

	} );

	it( 'returns at once, with no timer left, when no material has a map', async () => {

		vi.useFakeTimers();
		const importer = new ArchiveImporter( {} );
		const materials = creator( [], () => {} );
		expect( await importer.preloadMtlTextures( materials ) ).toBe( materials );
		expect( vi.getTimerCount() ).toBe( 0 );

	} );

} );

// A kit's opacity map goes into its colour map's alpha: red of the opacity map, resampled to the colour map's size.
describe( 'colour and opacity maps joined', () => {

	const rgba = ( ...pixels ) => new Uint8Array( pixels.flat() );
	const tex = ( data, width, height, flipY = false ) => {

		const t = new DataTexture( data, width, height );
		t.flipY = flipY;
		return t;

	};

	const importer = ( textures, loader = {} ) => {

		const out = new ArchiveImporter( loader );
		out._pbrtTextureFromBytes = vi.fn( async ( bytes, path ) => {

			const t = textures[ path ];
			if ( t instanceof Error ) throw t;
			return t;

		} );
		out._archiveImage = vi.fn( ( entry, path ) => `image of ${path}` );
		return out;

	};

	const ZIP = { 'c.png': text( 'c' ), 'a.png': text( 'a' ) };
	const RED = [ 255, 0, 0, 255 ], GREEN = [ 0, 255, 0, 255 ];

	it( 'reads each map in its own row order and scales the opacity to the colour', async () => {

		// Colour 2×2 bottom up (red below, green above); opacity 1×2 top down (10 above, 200 below).
		const colour = tex( rgba( RED, RED, GREEN, GREEN ), 2, 2 );
		const opacity = tex( rgba( [ 10, 0, 0, 255 ], [ 200, 0, 0, 255 ] ), 1, 2, true );
		const out = await importer( { 'c.png': colour, 'a.png': opacity } )._withOpacity( 'c.png', 'a.png', ZIP );
		expect( [ out.image.width, out.image.height, out.flipY, out.colorSpace, out.wrapS, out.wrapT ] ).toEqual( [ 2, 2, true, SRGBColorSpace, RepeatWrapping, RepeatWrapping ] );
		expect( [ ...out.image.data ] ).toEqual( [ 0, 255, 0, 10, 0, 255, 0, 10, 255, 0, 0, 200, 255, 0, 0, 200 ] );

		// A 4×4 opacity over a 2×2 colour: each pixel takes the opacity texel at its corner, (2x, 2y).
		const fine = tex( rgba( ...Array.from( { length: 16 }, ( _, i ) => [ i * 10, 0, 0, 255 ] ) ), 4, 4, true );
		const halved = await importer( { 'c.png': tex( rgba( RED, RED, RED, RED ), 2, 2, true ), 'a.png': fine } )._withOpacity( 'c.png', 'a.png', ZIP );
		expect( [ 3, 7, 11, 15 ].map( ( i ) => halved.image.data[ i ] ) ).toEqual( [ 0, 20, 80, 100 ] );

	} );

	it( 'is white under the opacity when there is no colour map, at the opacity map\'s size', async () => {

		const opacity = tex( rgba( [ 7, 1, 1, 1 ], [ 9, 1, 1, 1 ], [ 11, 1, 1, 1 ] ), 3, 1 );
		const out = await importer( { 'a.png': opacity } )._withOpacity( null, 'a.png', ZIP );
		expect( [ out.image.width, out.image.height ] ).toEqual( [ 3, 1 ] );
		expect( [ ...out.image.data ] ).toEqual( [ 255, 255, 255, 7, 255, 255, 255, 9, 255, 255, 255, 11 ] );

	} );

	it( 'falls back to the colour map alone where either cannot be read as bytes', async () => {

		const colour = tex( rgba( RED ), 1, 1 );
		const float = tex( new Float32Array( 4 ), 1, 1 );
		expect( await importer( { 'c.png': colour, 'a.png': float } )._withOpacity( 'c.png', 'a.png', ZIP ) ).toBe( 'image of c.png' );
		expect( await importer( { 'c.png': float, 'a.png': colour } )._withOpacity( 'c.png', 'a.png', ZIP ) ).toBe( 'image of c.png' );
		// No pixels this runtime can read: an image with only a size.
		const unread = new Texture( { width: 1, height: 1 } );
		expect( await importer( { 'c.png': unread, 'a.png': colour } )._withOpacity( 'c.png', 'a.png', ZIP ) ).toBe( 'image of c.png' );
		expect( await importer( { 'a.png': float } )._withOpacity( null, 'a.png', ZIP ) ).toBeNull();

	} );

	it( 'reports a map that fails to decode, and still throws a strict host\'s error', async () => {

		const _reportImageFailure = vi.fn();
		const broken = importer( { 'c.png': tex( rgba( RED ), 1, 1 ), 'a.png': new Error( 'bad png' ) }, { _reportImageFailure } );
		broken._imageFailures = [];
		expect( await broken._withOpacity( 'c.png', 'a.png', ZIP ) ).toBe( 'image of c.png' );
		expect( _reportImageFailure ).toHaveBeenCalledWith( 'a.png', expect.objectContaining( { message: 'bad png' } ) );
		expect( broken._imageFailures ).toEqual( [ { where: 'a.png', message: 'bad png' } ] );

		const strict = importer( { 'c.png': tex( rgba( RED ), 1, 1 ), 'a.png': new EngineIssueError( { code: ISSUE_CODES.TEXTURE_BUILD_FAILED, message: 'strict' } ) }, { _reportImageFailure } );
		await expect( strict._withOpacity( 'c.png', 'a.png', ZIP ) ).rejects.toBeInstanceOf( EngineIssueError );
		expect( _reportImageFailure ).toHaveBeenCalledOnce();

	} );

} );

describe( 'small archive steps', () => {

	afterEach( () => vi.restoreAllMocks() );

	it( 'frees the object URL an image was decoded through, whether it decoded or not', async () => {

		const create = vi.spyOn( URL, 'createObjectURL' ).mockImplementation( () => 'blob:one' );
		const revoke = vi.spyOn( URL, 'revokeObjectURL' ).mockImplementation( () => {} );
		const importer = new ArchiveImporter( {} );
		const decoded = new Texture();
		const loader = { loadAsync: vi.fn( async () => decoded ) };
		expect( await importer._loadViaObjectURL( loader, text( 'tga' ) ) ).toBe( decoded );
		expect( loader.loadAsync ).toHaveBeenCalledWith( 'blob:one' );
		expect( await create.mock.calls[ 0 ][ 0 ].text() ).toBe( 'tga' );
		expect( revoke ).toHaveBeenCalledWith( 'blob:one' );

		const failing = { loadAsync: vi.fn( async () => {

			throw new Error( 'not a tga' );

		} ) };
		await expect( importer._loadViaObjectURL( failing, text( 'x' ) ) ).rejects.toThrow( 'not a tga' );
		expect( revoke ).toHaveBeenCalledTimes( 2 );

	} );

	it( 'hands an OBJ from an archive to the engine after letting go of the model before', async () => {

		const order = [];
		// Like AssetLoader's: drops the current target model.
		const loader = {
			targetModel: { name: 'before' },
			releaseTargetModel() {

				order.push( [ 'release', this.targetModel?.name ] );
				this.targetModel = null;

			},
			onModelLoad: vi.fn( async ( model ) => order.push( [ 'load', model === loader.targetModel ] ) ),
		};
		const importer = new ArchiveImporter( loader );
		const obj = 'v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n';
		const model = await importer.handleObjFromZip( text( obj ), 'models/tri.obj', {} );
		expect( order ).toEqual( [[ 'release', 'before' ], [ 'load', true ]] );
		expect( loader.targetModel ).toBe( model );
		expect( model.name ).toBe( 'models/tri.obj' );
		let triangles = 0;
		model.traverse( ( o ) => o.isMesh && ( triangles += o.geometry.attributes.position.count / 3 ) );
		expect( triangles ).toBe( 1 );

	} );

	it( 'parses other model formats through the loader\'s registry, and refuses anything else', async () => {

		const parse = vi.fn( async () => ( { model: 'parsed' } ) );
		const loader = {
			loaderCache: {},
			getFileFormat: ( path ) => ( /\.fbx$/.test( path ) ? { type: 'model', parse } : /\.hdr$/.test( path ) ? { type: 'environment' } : null ),
			formatError: ( path ) => new Error( `unsupported ${path}` ),
		};
		const archives = new ArchiveImporter( loader );
		const zip = { 'a/b.fbx': text( 'fbx' ), 'sky.hdr': text( 'hdr' ) };
		expect( await archives._parseZipModel( 'a/b.fbx', zip ) ).toBe( 'parsed' );
		const [ file, options ] = parse.mock.calls[ 0 ];
		expect( [ file.name, await file.text(), options.filename ] ).toEqual( [ 'a/b.fbx', 'fbx', 'a/b.fbx' ] );
		expect( options.cache ).toBe( loader.loaderCache );
		await expect( archives._parseZipModel( 'sky.hdr', zip ) ).rejects.toThrow( 'unsupported sky.hdr' );
		await expect( archives._parseZipModel( 'x.abc', zip ) ).rejects.toThrow( 'unsupported x.abc' );

	} );

} );

// An asset kit's untextured materials take the texture set beside the model.
describe( 'a kit folder\'s texture set', () => {

	const importer = ( loader = {} ) => {

		const out = new ArchiveImporter( loader );
		out._archiveImage = vi.fn( async ( entry, path ) => {

			const t = new Texture();
			t.colorSpace = SRGBColorSpace;
			t.userData.path = path;
			return t;

		} );
		return out;

	};

	it( 'swaps each untextured material once, keeps textured ones, and shares maps between sides', async () => {

		const files = [
			'k/rock/rock_LOD0.glb', 'k/rock/rock_2K_NormalDX.png', 'k/rock/rock_Metalness.png',
			'k/rock/rock_1K_Roughness.png', 'k/rock/rock_4K_Roughness.png', 'k/rock/moss_16K_Roughness.png', 'k/other/rock_Albedo.png',
		];
		const plain = new MeshStandardMaterial( { color: 0x336699, name: 'stone' } );
		const textured = new MeshStandardMaterial( { map: Object.assign( new Texture(), { image: {} } ) } );
		const twoSided = new MeshStandardMaterial( { side: DoubleSide } );
		const geometry = new BufferGeometry();
		const model = new Group().add( new Mesh( geometry, plain ), new Mesh( geometry, plain ), new Mesh( geometry, [ textured, twoSided ] ) );
		const archives = importer();
		await archives._textureFromFolder( model, 'k/rock/rock_LOD0.glb', files, {}, { textures: new Map(), materials: new Map() } );

		const [ a, b, c ] = model.children.map( ( m ) => m.material );
		expect( b ).toBe( a );
		expect( a ).toBeInstanceOf( MeshPhysicalMaterial );
		expect( [ a.name, a.color.getHex(), a.map, a.metalness ] ).toEqual( [ 'stone', 0x336699, null, 1 ] );
		expect( [ a.normalMap.userData.path, a.roughnessMap.userData.path, a.metalnessMap.userData.path ] )
			.toEqual( [ 'k/rock/rock_2K_NormalDX.png', 'k/rock/rock_4K_Roughness.png', 'k/rock/rock_Metalness.png' ] );
		// DirectX normals point green down.
		expect( a.normalScale.toArray() ).toEqual( [ 1, - 1 ] );
		expect( [ a.normalMap.colorSpace, a.roughnessMap.colorSpace ] ).toEqual( [ NoColorSpace, NoColorSpace ] );

		expect( c[ 0 ] ).toBe( textured );
		expect( c[ 1 ] ).not.toBe( a );
		expect( c[ 1 ].side ).toBe( DoubleSide );
		expect( c[ 1 ].normalMap ).toBe( a.normalMap );
		expect( archives._archiveImage ).toHaveBeenCalledTimes( 3 );

	} );

	it( 'prefers OpenGL normals to DirectX ones, and leaves a folder without textures alone', async () => {

		const model = new Group().add( new Mesh( new BufferGeometry(), new MeshStandardMaterial() ) );
		const archives = importer();
		const cache = { textures: new Map(), materials: new Map() };
		await archives._textureFromFolder( model, 'k/rock.glb', [ 'k/rock.glb', 'k/rock_NormalDX.png', 'k/rock_Normal.png' ], {}, cache );
		const material = model.children[ 0 ].material;
		expect( [ material.normalMap.userData.path, material.normalScale.toArray() ] ).toEqual( [ 'k/rock_Normal.png', [ 1, 1 ]] );

		const bare = new MeshStandardMaterial();
		const alone = new Group().add( new Mesh( new BufferGeometry(), bare ) );
		await archives._textureFromFolder( alone, 'k/tree.glb', [ 'k/tree.glb', 'k/notes.txt' ], {}, cache );
		expect( alone.children[ 0 ].material ).toBe( bare );

	} );

} );
