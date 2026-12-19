import { memo, useCallback, useState, useEffect, useRef } from 'react';
import Viewport3D from './Viewport3D';
import DropzoneOverlay from './DropzoneOverlay';
import LoadingOverlay from './LoadingOverlay';
import ArchiveElementDialog from './ArchiveElementDialog';
import SessionDialog from './SessionDialog';
import { useToast } from '@/hooks/use-toast';
import { Toaster } from "@/components/ui/toaster";
import { useStore, useAssetsStore, usePathTracerStore } from '@/store';
import { getApp } from '@/lib/appProxy';
import { readDrop, loadFolder } from '@/lib/folders';
import { isMaterialDrag, meshAt, highlightMesh, dropMaterialAt, isMaterialFile, dropMaterialFileAt } from '@/lib/materialDrop';

// No material drag over the view: a pick landing after this is dropped.
const idlePick = ( seq ) => ( { x: NaN, y: NaN, time: 0, mesh: null, seq, shown: seq } );

const MainViewport = ( { mode = "preview" } ) => {

	const [ isDragging, setIsDragging ] = useState( false );
	const dragCounter = useRef( 0 );
	// Where a dragged material's target was last picked: picking is a raycast, and dragover repeats while the cursor rests.
	const materialPick = useRef( idlePick( 0 ) );
	const setEnvironment = useAssetsStore( state => state.setEnvironment );
	const setLoading = useStore( state => state.setLoading );
	const environmentMode = usePathTracerStore( state => state.environmentMode );
	const handleEnvironmentModeChange = usePathTracerStore( state => state.handleEnvironmentModeChange );
	const { toast } = useToast();

	// Refs for values that change frequently — avoids tearing down/re-adding listeners
	const environmentModeRef = useRef( environmentMode );
	const handleEnvironmentModeChangeRef = useRef( handleEnvironmentModeChange );
	const toastRef = useRef( toast );
	const setEnvironmentRef = useRef( setEnvironment );
	const setLoadingRef = useRef( setLoading );

	useEffect( () => {

		environmentModeRef.current = environmentMode;

	}, [ environmentMode ] );
	useEffect( () => {

		handleEnvironmentModeChangeRef.current = handleEnvironmentModeChange;

	}, [ handleEnvironmentModeChange ] );
	useEffect( () => {

		toastRef.current = toast;

	}, [ toast ] );
	useEffect( () => {

		setEnvironmentRef.current = setEnvironment;

	}, [ setEnvironment ] );
	useEffect( () => {

		setLoadingRef.current = setLoading;

	}, [ setLoading ] );

	useEffect( () => {

		const app = getApp();
		if ( app && app.assetLoader ) {

			const handleBeforeEnvironmentLoad = () => {

				// Automatically switch to 'hdri' mode when loading an HDRI environment
				if ( environmentModeRef.current !== 'hdri' ) {

					console.log( `[MainViewport] Automatically switching environment mode from '${environmentModeRef.current}' to 'hdri'` );
					handleEnvironmentModeChangeRef.current( 'hdri' );

				}

			};

			const handleAssetLoad = ( event ) => {

				toastRef.current( {
					title: event.type === 'model' ? "Model Loaded" : "Environment Loaded",
					description: `Successfully loaded ${event.filename || ''}`,
				} );

				// If it's an environment, update the store
				if ( event.type === 'environment' && event.filename ) {

					const customEnv = {
						id: 'custom-upload',
						name: event.filename,
						preview: null,
						category: [],
						tags: [],
						redirection: '',
						url: event.url || ''
					};
					setEnvironmentRef.current( customEnv );

				}

			};

			const handleAssetError = ( event ) => {

				toastRef.current( {
					title: "Failed to load asset",
					description: event.message || "Please try another file.",
					variant: "destructive",
				} );

				setLoadingRef.current( { isLoading: false } );

			};

			app.assetLoader.addEventListener( 'beforeEnvironmentLoad', handleBeforeEnvironmentLoad );
			app.assetLoader.addEventListener( 'load', handleAssetLoad );
			app.assetLoader.addEventListener( 'error', handleAssetError );

			return () => {

				app.assetLoader.removeEventListener( 'beforeEnvironmentLoad', handleBeforeEnvironmentLoad );
				app.assetLoader.removeEventListener( 'load', handleAssetLoad );
				app.assetLoader.removeEventListener( 'error', handleAssetError );

			};

		}

	}, [] );

	// Drag event handlers — use a counter to avoid flickering when
	// the cursor moves over child elements (common issue on Windows).
	const handleDragEnter = useCallback( ( e ) => {

		e.preventDefault();
		if ( isMaterialDrag( e ) ) return;
		dragCounter.current ++;
		if ( dragCounter.current === 1 ) setIsDragging( true );

	}, [] );

	const handleDragOver = useCallback( ( e ) => {

		e.preventDefault();
		if ( ! isMaterialDrag( e ) ) return;

		// A material lands on the object under the cursor, outlined meanwhile; elsewhere it cannot be dropped.
		const last = materialPick.current;
		const now = performance.now();
		if ( Math.hypot( e.clientX - last.x, e.clientY - last.y ) > 2 || now - last.time > 250 ) {

			// The pick lands a frame later: the last mesh stands meanwhile, and an older pick never replaces a newer.
			const pick = materialPick.current = { x: e.clientX, y: e.clientY, time: now, mesh: last.mesh, seq: last.seq + 1, shown: last.shown };
			meshAt( e.clientX, e.clientY ).then( mesh => {

				const current = materialPick.current;
				if ( pick.seq <= current.shown || Number.isNaN( current.x ) ) return;
				current.mesh = mesh;
				current.shown = pick.seq;
				highlightMesh( mesh );

			} );

		}

		e.dataTransfer.dropEffect = materialPick.current.mesh ? 'copy' : 'none';

	}, [] );

	const handleDragLeave = useCallback( ( e ) => {

		e.preventDefault();
		if ( isMaterialDrag( e ) ) {

			if ( ! e.currentTarget.contains( e.relatedTarget ) ) {

				materialPick.current = idlePick( materialPick.current.seq );
				highlightMesh( null );

			}

			return;

		}

		dragCounter.current --;
		if ( dragCounter.current === 0 ) setIsDragging( false );

	}, [] );

	// Enhanced file drop handler that uses the new AssetLoader capabilities
	const handleDrop = useCallback( ( e ) => {

		e.preventDefault();

		if ( isMaterialDrag( e ) ) {

			materialPick.current = idlePick( materialPick.current.seq );
			dropMaterialAt( e.clientX, e.clientY ).catch( error => toast( { title: "Could not apply the material", description: error?.message || String( error ), variant: "destructive" } ) );
			return;

		}

		dragCounter.current = 0;
		setIsDragging( false );

		const dropped = readDrop( e.dataTransfer );
		if ( ! dropped ) return;

		const app = getApp();
		if ( ! app || ! app.assetLoader ) {

			toast( {
				title: "Application Error",
				description: "3D renderer not initialized",
				variant: "destructive",
			} );
			return;

		}

		if ( dropped.read ) {

			if ( app.isLoading ) {

				toast( { title: "Still Loading", description: "Wait for the current load to finish, then drop the folder again." } );
				return;

			}

			dropped.read()
				.then( ( { folder, handle } ) => loadFolder( folder, { handle } ) )
				.catch( error => {

					useStore.getState().resetLoading();
					toast( { title: "Could not read the folder", description: error?.message || String( error ), variant: "destructive" } );

				} );
			return;

		}

		const { file } = dropped;

		if ( file.name.toLowerCase().endsWith( '.rayzee' ) ) {

			import( '@/lib/project' )
				.then( ( { requestProjectOpen } ) => requestProjectOpen( file ) )
				.catch( error => toast( { title: "Could not open the project", description: error.message, variant: "destructive" } ) );
			return;

		}

		if ( file.name.toLowerCase().endsWith( '.json' ) ) {

			import( '@/lib/studio' )
				.then( ( { openStudio } ) => openStudio( app, file ) )
				.then( ( { skipped } ) => toast( {
					title: "Studio opened",
					description: skipped.length ? `${file.name}, except: ${skipped.map( ( s ) => s.reason ).join( '; ' )}.` : file.name,
				} ) )
				.catch( error => toast( { title: "Could not open the studio", description: error.message, variant: "destructive" } ) );
			return;

		}

		// Refuse up front rather than letting the engine reject mid-load. AssetLoader disposes
		// the outgoing model before the engine decides whether to rebuild, so a drop landing
		// during another load used to leave the path tracer rendering freed geometry.
		if ( app.isLoading ) {

			toast( {
				title: "Still Loading",
				description: "Wait for the current load to finish, then drop the file again.",
			} );
			return;

		}

		// A MaterialX file, or a zip of one and its textures, dropped on an object dresses it; elsewhere it opens.
		if ( isMaterialFile( file ) ) {

			dropMaterialFileAt( file, e.clientX, e.clientY )
				.then( ( materials ) => {

					if ( ! materials ) return loadDropped( file );
					toast( {
						title: `${materials[ 0 ].name || 'Material'} applied`,
						description: materials.length > 1 ? `${file.name} holds ${materials.length} materials; drop it on empty space to see them all.` : undefined,
					} );

				} )
				.catch( error => toast( { title: "Could not apply the material", description: error?.message || String( error ), variant: "destructive" } ) );
			return;

		}

		loadDropped( file );

		function loadDropped( file ) {

			// Check if the file format is supported
			const format = app.assetLoader.getFileFormat( file.name );
			if ( ! format ) {

				toast( {
					title: "Unsupported File Type",
					description: "Please drop a supported 3D model or environment map.",
					variant: "destructive",
				} );
				return;

			}

			// Show loading indicator
			setLoading( {
				isLoading: true,
				title: "Loading",
				status: `Processing ${format.name}...`,
				progress: 0
			} );

			// For environment maps, create and store the URL
			if ( format.type === 'environment' || format.type === 'image' ) {

				// const url = URL.createObjectURL( file );

				// Store file info on asset loader for extension detection
				app.assetLoader.uploadedFileInfo = {
					name: file.name,
					type: file.type,
					size: file.size
				};

			}

			// Set pause state before loading
			app.pauseRendering = true;

			// loadFile() routes through the same guarded seam as URL loads, so a drop gets the
			// full replace-load sequence (appended models cleared, cameras reset, authored
			// environment applied) instead of the AssetLoader's bare rebuild.
			app.loadFile( file )
				.catch( error => {

					if ( error?.code === 'LOAD_IN_PROGRESS' ) {

						toast( { title: "Still Loading", description: "Wait for the current load to finish, then drop the file again." } );

					} else if ( error?.code === 'ARCHIVE_NEEDS_ELEMENT' ) {

						useStore.getState().setArchivePrompt( {
							file, elements: error.elements, totalBytes: error.totalBytes
						} );

					} else {

						console.error( "Error in asset loading:", error );
						// Other error reporting is done through the AssetLoader event listeners.

					}

				} )
				.finally( () => {

					// The engine's `load` handler used to clear these, but it now defers to
					// loadFile() and bails while a load is in progress.
					app.pauseRendering = false;
					useStore.getState().resetLoading();

				} );

		}

	}, [ toast, setLoading ] );

	return (
		<div className="w-full h-full relative"
			onDragEnter={handleDragEnter}
			onDragOver={handleDragOver}
			onDragLeave={handleDragLeave}
			onDrop={handleDrop}
		>
			<Viewport3D viewportMode={mode} />
			<Toaster />
			<LoadingOverlay />
			<ArchiveElementDialog />
			<SessionDialog />
			<DropzoneOverlay isActive={isDragging} />
		</div>
	);

};

// Export a memoized version of the component
export default memo( MainViewport );
