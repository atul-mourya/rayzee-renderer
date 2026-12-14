import { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import { Box3, Vector3, Color } from 'three';
import { Slider } from "@/components/ui/slider";
import { Row } from "@/components/ui/row";
import { ColorInput } from "@/components/ui/colorinput";
import { NumberInput } from "@/components/ui/number-input";
import { Select, SelectTrigger, SelectContent, SelectValue, SelectItem } from "@/components/ui/select";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useStore, useMaterialStore } from '@/store';
import { getApp } from '@/lib/appProxy';
import { scaleToTranslucency } from '@/Constants';
import { Switch } from '@/components/ui/switch';
import { Button } from '@/components/ui/button';
import { Separator } from '@/components/ui/separator';
import { TexturePreview } from '@/components/ui/texture-preview';
import TextureColorSpaceSelect, { COLOR_MAP_SLOTS } from './TextureColorSpaceSelect';
import VolumeControls from './VolumeControls';
import { LinkableVector2 } from '@/components/ui/linkable-vector2';
import { RefreshCw, Trash2, Plus } from 'lucide-react';

// Shown in both the Transmission and Subsurface groups — one object so the flatten below
// cannot pick a different default depending on group order.
const IOR_CONFIG = { type: 'slider', default: 1.5, min: 1, max: 2.5, step: 0.01, label: 'IOR', tip: 'How much the material bends what you see through it, and how strongly it reflects. Water is 1.33, glass 1.5, diamond 2.4.' };

// Configuration for all material properties - pregrouped by section
const MATERIAL_PROPERTIES = {
	basic: [
		[ 'color', { type: 'color', default: '#ffffff', label: 'Color', tip: 'The base colour of the surface.' } ],
		[ 'roughness', { type: 'slider', default: 0.5, min: 0, max: 1, step: 0.01, label: 'Roughness', tip: 'How rough the surface is. 0 is a sharp, mirror-like shine; 1 is soft and matte.' } ],
		[ 'metalness', { type: 'slider', default: 0.5, min: 0, max: 1, step: 0.01, label: 'Metalness', tip: 'How metal-like the surface is. 1 is metal; 0 is wood, plastic, stone and the like.' } ],
	],
	// The diffuse lobe's roughness (EON), kept apart from Roughness, which is the shine's.
	matte: [
		[ 'diffuseRoughness', { type: 'slider', default: 0, min: 0, max: 1, step: 0.01, label: 'Diffuse Roughness', tip: 'How flat and powdery the colour looks, as on plaster, clay or unglazed pottery. 0 is ordinary matte paint. Roughness sets the shine; this sets the colour under it.' } ],
	],
	clearcoat: [
		[ 'clearcoat', { type: 'slider', default: 0, min: 0, max: 1, step: 0.01, label: 'Clearcoat', tip: 'How strong the clear, glossy top layer is, like car paint or varnish.' } ],
		[ 'clearcoatRoughness', { type: 'slider', default: 0, min: 0, max: 1, step: 0.01, label: 'Clearcoat Roughness', tip: 'How rough the shine of the clear top layer is.' } ],
	],
	specular: [
		[ 'specularIntensity', { type: 'slider', default: 1, min: 0, max: 1, step: 0.01, label: 'Specular Intensity', tip: 'How strong the reflections on the surface are. 0 removes them.' } ],
		[ 'specularColor', { type: 'color', default: '#ffffff', label: 'Specular Color', tip: 'Tints the reflections on the surface.' } ],
	],
	sheen: [
		[ 'sheen', { type: 'slider', default: 0, min: 0, max: 1, step: 0.01, label: 'Sheen', tip: 'A soft shine along the edges, as on velvet and other cloth.' } ],
		[ 'sheenRoughness', { type: 'slider', default: 1, min: 0, max: 1, step: 0.01, label: 'Sheen Roughness', tip: 'How widely the sheen spreads. Higher is softer.' } ],
		[ 'sheenColor', { type: 'color', default: '#000000', label: 'Sheen Color', tip: 'The colour of the sheen.' } ],
	],
	anisotropy: [
		[ 'anisotropy', { type: 'slider', default: 0, min: 0, max: 1, step: 0.01, label: 'Anisotropy', tip: 'Stretches the shine in one direction, as on brushed metal.' } ],
		[ 'anisotropyRotation', { type: 'slider', default: 0, min: 0, max: 360, step: 1, label: 'Rotation (°)', tip: 'Turns the direction the shine is stretched in.' } ],
	],
	emissive: [
		[ 'emissive', { type: 'color', default: '#000000', label: 'Emissive', tip: 'The colour the surface glows with. Black is no glow.' } ],
		[ 'emissiveIntensity', { type: 'slider', default: 1, min: 0, max: 10, step: 0.1, label: 'Emissive Intensity', tip: 'How brightly the surface glows.' } ],
	],
	iridescence: [
		[ 'iridescence', { type: 'slider', default: 0, min: 0, max: 1, step: 0.01, label: 'Iridescence', tip: 'A rainbow film on the surface, like a soap bubble or an oil slick.' } ],
		[ 'iridescenceIOR', { type: 'slider', default: 1.5, min: 1, max: 2.5, step: 0.01, label: 'Iridescence IOR', tip: 'Changes the colours of the rainbow film.' } ],
	],
	volumetric: [
		[ 'ior', IOR_CONFIG ],
		[ 'transmission', { type: 'slider', default: 0, min: 0, max: 1, step: 0.01, label: 'Transmission', tip: 'How much light passes through, as through glass. 1 is fully clear.' } ],
		[ 'attenuationColor', { type: 'color', default: '#ffffff', label: 'Attenuation Color', tip: 'The tint light picks up as it goes through, like coloured glass.' } ],
		// min/max/step are replaced per-object with a world-scale range (resolvePropertyConfig).
		[ 'attenuationDistance', { type: 'number', default: 0, min: 0, max: 1000, step: 1, label: 'Attenuation Distance (0 = off)', tip: 'How far light goes inside before the tint is full. Shorter gives a stronger tint, darker in thick parts. 0 turns it off.', scaleWithObject: true } ],
	],
	// Simple (artist-facing) subsurface controls — always visible.
	subsurface: [
		[ 'subsurface', { type: 'slider', default: 0, min: 0, max: 1, step: 0.01, label: 'Amount', tip: 'How much light enters the surface and scatters inside it, as in skin, wax or marble.' } ],
		[ 'subsurfaceColor', { type: 'color', default: '#ffffff', label: 'Scatter Color', tip: 'The colour light takes on as it scatters inside.' } ],
		[ 'subsurfaceTranslucency', { type: 'slider', default: 0.5, min: 0, max: 1, step: 0.01, label: 'Translucency', tip: 'How far light travels inside. Higher looks softer and more see-through.' } ],
	],
	// Advanced subsurface physics — shown in the Subsurface row's ⋮ menu.
	subsurfaceAdvanced: [
		[ 'subsurfaceRadius', { type: 'vector3', default: { x: 1, y: 0.2, z: 0.1 }, min: 0, max: 100000, step: 0.01, label: 'Scatter Radius (world units)', tip: 'How far red, green and blue light each travel inside. In skin, red travels furthest.' } ],
		[ 'subsurfaceAnisotropy', { type: 'slider', default: 0, min: - 1, max: 1, step: 0.01, label: 'Anisotropy (g)', tip: 'Which way light scatters inside: below 0 back toward the light, above 0 onward.' } ],
		[ 'ior', IOR_CONFIG ],
	],
	// Diffuse transmission (KHR_materials_diffuse_transmission): light passes through a thin surface, scattered.
	translucency: [
		[ 'diffuseTransmission', { type: 'slider', default: 0, min: 0, max: 1, step: 0.01, label: 'Amount', tip: 'How much soft light passes through the thin surface, as through a leaf, paper or a lampshade.' } ],
		[ 'diffuseTransmissionColor', { type: 'color', default: '#ffffff', label: 'Color', tip: 'The colour light takes on as it passes through.' } ],
	],
	transparency: [
		[ 'transparent', { type: 'switch', default: false, label: 'Transparent', tip: 'Turns see-through on; Opacity then sets how much.' } ],
		[ 'opacity', { type: 'slider', default: 1, min: 0, max: 1, step: 0.01, label: 'Opacity', tip: 'How solid the surface is. 0 is fully see-through.' } ],
		[ 'alphaTest', { type: 'slider', default: 0, min: 0, max: 1, step: 0.01, label: 'Alpha Test', tip: 'Cuts away parts of the image more see-through than this, as for leaves drawn on a flat card.' } ],
	],
	dispersion: [
		[ 'dispersion', { type: 'slider', default: 0, min: 0, max: 10, step: 0.01, label: 'Dispersion', tip: 'Splits light into rainbow colours as it passes through, as in a prism or a diamond.' } ],
	],
	other: [
		[ 'side', { type: 'select', default: 0, options: [ { value: 0, label: 'Front' }, { value: 1, label: 'Back' }, { value: 2, label: 'Double' } ], label: 'Side', tip: 'Which side of the surface is visible: the front, the back, or both.' } ],
	]
};

// Flattened properties for initialization
const ALL_MATERIAL_PROPERTIES = Object.values( MATERIAL_PROPERTIES ).flat().reduce( ( acc, [ key, config ] ) => {

	acc[ key ] = config;
	return acc;

}, {} );


// Texture properties configuration
const TEXTURE_PROPERTIES = {
	offset: { type: 'linkable-vector2', default: { x: 0, y: 0 }, label: 'Offset', tip: 'Slides the image across the surface.' },
	repeat: { type: 'linkable-vector2', default: { x: 1, y: 1 }, label: 'Repeat', tip: 'How many times the image repeats across the surface.' },
	normalScale: { type: 'number', default: 1, min: 0, max: 5, step: 0.1, label: 'Normal Scale', tip: 'How strong the bumps from the normal map look.', textureTypes: [ 'normalMap' ] },
	bumpScale: { type: 'number', default: 1, min: 0, max: 5, step: 0.1, label: 'Bump Scale', tip: 'How strong the bumps from the bump map look.', textureTypes: [ 'bumpMap' ] },
	displacementScale: { type: 'number', default: 1, min: 0, max: 10, step: 0.005, precision: 3, label: 'Displacement Scale', tip: 'How tall the relief is from its darkest to its lightest part, in scene units (metres for most models).', textureTypes: [ 'displacementMap' ] },
	rotation: { type: 'slider', default: 0, min: 0, max: 360, step: 1, label: 'Rotation (°)', tip: 'Turns the image on the surface.' },
};

// Common texture names that might be available on materials
const COMMON_TEXTURE_NAMES = [
	'map', 'normalMap', 'roughnessMap', 'metalnessMap', 'aoMap',
	'emissiveMap', 'bumpMap', 'displacementMap', 'alphaMap',
	'specularMap', 'envMap', 'lightMap', 'clearcoatMap',
	'clearcoatNormalMap', 'clearcoatRoughnessMap',
	// KHR_materials_* extension maps now honored by the path tracer
	'sheenColorMap', 'sheenRoughnessMap', 'transmissionMap',
	'specularIntensityMap', 'specularColorMap',
	'iridescenceMap', 'iridescenceThicknessMap', 'anisotropyMap',
	'diffuseTransmissionMap', 'diffuseTransmissionColorMap', 'diffuseRoughnessMap'
];

const TEXTURE_TIPS = {
	map: 'The colour image painted on the surface.',
	normalMap: 'Makes the surface look bumpy, using a special bluish image. The shape itself does not change.',
	roughnessMap: 'Where the surface is rough and where it is shiny.',
	metalnessMap: 'Where the surface is metal.',
	aoMap: 'Shadows painted into creases, for other apps. This app does not use it.',
	emissiveMap: 'Where the surface glows, and in what colour.',
	bumpMap: 'Adds small bumps from a black-and-white image. The shape itself does not change.',
	displacementMap: 'Adds deeper relief from a black-and-white image: light parts look raised, dark parts sunken. The shape itself does not change.',
	alphaMap: 'Where the surface is see-through: dark parts are clear. Shown while the material is transparent or cut out.',
	specularMap: 'Where a shiny Phong surface (from OBJ or FBX files) reflects: light parts reflect more. Other materials ignore it.',
	envMap: 'A picture of the surroundings to reflect, for other apps. This app does not use it.',
	lightMap: 'Lighting painted onto the surface, for other apps. This app does not use it.',
	clearcoatMap: 'Where the clear, glossy top layer is.',
	clearcoatNormalMap: 'Bumps in the clear top layer only, like orange peel on car paint. The layer below keeps its own.',
	clearcoatRoughnessMap: 'Where the clear top layer is rough and where it is shiny.',
	sheenColorMap: 'The colour of the sheen across the surface.',
	sheenRoughnessMap: 'How widely the sheen spreads across the surface.',
	transmissionMap: 'Where light passes through the surface.',
	specularIntensityMap: 'Where the surface reflects strongly and where weakly.',
	specularColorMap: 'The tint of the reflections across the surface.',
	iridescenceMap: 'Where the rainbow film is.',
	iridescenceThicknessMap: 'Changes the colours of the rainbow film across the surface.',
	anisotropyMap: 'The direction and strength of the stretched shine across the surface.',
	diffuseTransmissionMap: 'Where soft light passes through the thin surface.',
	diffuseTransmissionColorMap: 'The colour of the light that passes through, across the surface.',
	diffuseRoughnessMap: 'Where the matte surface looks flat and powdery, like clay or felt.',
};

// Texture slots that users can add via the UI (subset that the path tracer supports)
const ADDABLE_TEXTURE_SLOTS = [
	{ name: 'map', label: 'Albedo (Color)' },
	{ name: 'normalMap', label: 'Normal' },
	{ name: 'roughnessMap', label: 'Roughness' },
	{ name: 'metalnessMap', label: 'Metalness' },
	{ name: 'emissiveMap', label: 'Emissive' },
	{ name: 'bumpMap', label: 'Bump' },
	{ name: 'displacementMap', label: 'Displacement' },
];

// Helper to determine if a feature is enabled based on material state values
const isFeatureEnabled = ( materialState, featureName ) => {

	if ( ! materialState ) return false;

	const checks = {
		clearcoat: () => materialState.clearcoat > 0,
		volumetric: () => materialState.transmission > 0,
		subsurface: () => materialState.subsurface > 0,
		translucency: () => materialState.diffuseTransmission > 0,
		transparency: () => materialState.transparent || materialState.opacity < 1 || materialState.alphaTest > 0,
		iridescence: () => materialState.iridescence > 0,
		sheen: () => materialState.sheen > 0,
		anisotropy: () => materialState.anisotropy > 0,
		dispersion: () => materialState.dispersion > 0
	};

	return checks[ featureName ]?.() ?? false;

};

// The first volume in an object's tree, or null.
function findVolume( object ) {

	let volume = null;
	object.traverse?.( o => {

		if ( ! volume && o.isVolume ) volume = o;

	} );
	return volume;

}

// A setting's slider: its track over the document's soft range, else its hard one, else 0–1 for a value in it, else up
// to the power of ten past twice the value; typed values limited only by the hard range.
function settingSlider( { min, max, softMin, softMax, value, type } ) {

	const v = Number( value ) || 0;
	const top = Math.abs( v ) <= 1 ? 1 : 10 ** Math.ceil( Math.log10( Math.abs( v ) * 2 ) );
	const lo = softMin ?? min ?? ( v < 0 ? - top : 0 );
	let hi = softMax ?? max ?? Math.max( top, lo + 1 );
	if ( ! ( hi > lo ) ) hi = lo + Math.max( 1, Math.abs( lo ) );
	const step = type === 'integer' ? 1 : 10 ** Math.floor( Math.log10( ( hi - lo ) / 100 ) );
	return { min: min ?? - 1e9, max: max ?? 1e9, sliderMin: lo, sliderMax: hi, step, precision: Math.max( 0, - Math.round( Math.log10( step ) ) ) };

}

// A vector's drag step and precision: a tenth of its largest part's power of ten (16 tiles step by 1, 0.5 by 0.01).
function settingStep( value ) {

	const step = 10 ** ( Math.floor( Math.log10( Math.max( 0.1, ...value.map( Math.abs ) ) ) ) - 1 );
	return { step, precision: Math.max( 2, - Math.round( Math.log10( step ) ) ) };

}

// Linear colours as the picker's sRGB hex, scaled into 0–1 by their brightest channel (an emission past 1 keeps it).
const peakOf = ( rgb ) => Math.max( 1, rgb[ 0 ], rgb[ 1 ], rgb[ 2 ] );
const linearHex = ( rgb ) => {

	const p = peakOf( rgb );
	return `#${new Color().setRGB( rgb[ 0 ] / p, rgb[ 1 ] / p, rgb[ 2 ] / p ).getHexString()}`;

};

/**
 * A MaterialX material's own settings — its document's inputs, or its named constants (engine: materialXSettings).
 * Every change goes to the engine as it happens (setMaterialXSetting), which reads the material again and bakes it,
 * skipping a value a newer one replaced while it worked: a drag's steps as drafts (half size), then the value let go
 * in full; a colour or a number in full once it rests.
 */
function MaterialXSettings( { material } ) {

	const [ settings, setSettings ] = useState( () => getApp()?.materialXSettings?.( material ) ?? null );
	// Tracks and steps fixed when first shown: worked out from the value as it moved, a track rescaled under the pointer.
	const [ scales ] = useState( () => new Map( ( settings ?? [] ).map( ( s ) => [ s.key,
		s.type === 'float' || s.type === 'integer' ? settingSlider( s ) : /^vector/.test( s.type ) ? settingStep( s.value ) : null ] ) ) );
	const [ busy, setBusy ] = useState( false );
	const inFlight = useRef( 0 );
	const sent = useRef( new Map() );

	// Changes resting before their full bake, by setting: { value, timer }.
	const resting = useRef( new Map() );

	const send = useCallback( ( key, value, draft = false ) => {

		const app = getApp();
		if ( ! app?.setMaterialXSetting ) return;
		// A slider's let-go comes twice (pointer up, capture lost).
		const text = `${draft}|${JSON.stringify( value )}`;
		if ( sent.current.get( key ) === text ) return;
		sent.current.set( key, text );
		setSettings( ( list ) => list.map( ( s ) => ( s.key === key ? { ...s, value } : s ) ) );
		inFlight.current ++;
		setBusy( true );
		app.setMaterialXSetting( material, key, value, { draft } ).then( ( changed ) => {

			if ( changed ) window.dispatchEvent( new CustomEvent( 'MaterialUpdate', { detail: { material, source: 'materialx' } } ) );

		} ).catch( ( error ) => {

			sent.current.delete( key );
			console.warn( 'MaterialX setting:', error );

		} ).finally( () => {

			if ( -- inFlight.current ) return;
			setBusy( false );
			// The engine's values once all are applied (a whole number rounded, a failed read put back).
			setSettings( app.materialXSettings( material ) );

		} );

	}, [ material ] );

	const settle = useCallback( ( key, value ) => {

		send( key, value, true );
		clearTimeout( resting.current.get( key )?.timer );
		resting.current.set( key, { value, timer: setTimeout( () => {

			resting.current.delete( key );
			send( key, value );

		}, 250 ) } );

	}, [ send ] );

	// Leaving the section (another object chosen) bakes in full what was still resting.
	useEffect( () => () => {

		for ( const [ key, { value, timer } ] of resting.current ) {

			clearTimeout( timer );
			getApp()?.setMaterialXSetting?.( material, key, value ).catch( ( error ) => console.warn( 'MaterialX setting:', error ) );

		}

		resting.current.clear();

	}, [ material ] );

	if ( ! settings?.length ) return null;
	const groups = [];
	for ( const s of settings ) {

		const group = groups.find( ( g ) => g.name === s.group );
		if ( group ) group.list.push( s );
		else groups.push( { name: s.group, list: [ s ] } );

	}

	const control = ( s ) => {

		if ( s.type === 'float' || s.type === 'integer' ) {

			return <Slider label={s.label} {...scales.get( s.key )} value={[ s.value ]} onValueChange={( [ v ] ) => send( s.key, v, true )} onFinishChange={( v ) => send( s.key, v )} />;

		}

		if ( s.type === 'boolean' ) return <Switch label={s.label} checked={!! s.value} onCheckedChange={( v ) => send( s.key, v )} />;
		if ( s.type === 'color3' || s.type === 'color4' ) {

			const onChange = ( hex ) => {

				// Only a whole colour: a hex half typed is not white.
				if ( ! /^#[0-9a-f]{6}$/i.test( hex ) ) return;
				const peak = peakOf( s.value );
				const rgb = new Color( hex ).toArray().map( ( c ) => c * peak );
				settle( s.key, s.type === 'color4' ? [ ...rgb, s.value[ 3 ] ?? 1 ] : rgb );

			};

			return <ColorInput label={s.label} value={linearHex( s.value )} onChange={onChange} />;

		}

		const { step, precision } = scales.get( s.key );
		return (
			<Row className="w-full">
				<div className="control-label truncate">{s.label}</div>
				<div className="flex gap-1">
					{s.value.map( ( v, k ) => (
						<NumberInput key={k} value={v} step={step} precision={precision} onValueChange={( x ) => settle( s.key, s.value.map( ( old, i ) => ( i === k ? x : old ) ) )} />
					) )}
				</div>
			</Row>
		);

	};

	return (
		<>
			<div className="control-label" title="This material's own settings, from its MaterialX document. Changing one bakes its textures again.">
				MaterialX{busy ? ' · updating…' : ''}
			</div>
			{groups.map( ( g ) => (
				<div key={g.name ?? ''} className="space-y-3">
					{g.name && <div className="control-hint">{g.name}</div>}
					{g.list.map( ( s ) => <Row key={s.key}>{control( s )}</Row> )}
				</div>
			) )}
			<Separator />
		</>
	);

}

const MaterialTab = () => {

	const selectedObject = useStore( state => state.selectedObject );
	const name = selectedObject?.name ?? "Unknown";
	const materialStore = useMaterialStore();

	// Tab state
	const [ activeTab, setActiveTab ] = useState( 'properties' );

	// Single state object for all material properties
	const [ materialState, setMaterialState ] = useState( () => {

		const initialState = {};
		Object.entries( ALL_MATERIAL_PROPERTIES ).forEach( ( [ key, config ] ) => {

			initialState[ key ] = config.default;

		} );
		return initialState;

	} );

	// Texture state for available textures
	const [ availableTextures, setAvailableTextures ] = useState( [] );
	const [ textureStates, setTextureStates ] = useState( {} );

	// Global repeat: when on, any repeat change syncs to all textures
	const [ globalRepeatEnabled, setGlobalRepeatEnabled ] = useState( false );

	// File input ref for texture picker
	const fileInputRef = useRef( null );
	const pendingTextureSlotRef = useRef( null );

	// Loading state for texture changes
	const [ loadingTexture, setLoadingTexture ] = useState( null );

	// Track which texture sections are expanded (collapsed by default)
	const [ expandedTextures, setExpandedTextures ] = useState( {} );

	const toggleTextureExpanded = useCallback( ( textureName ) => {

		setExpandedTextures( prev => ( { ...prev, [ textureName ]: ! prev[ textureName ] } ) );

	}, [] );

	// Beer-Lambert absorption is measured in world units, so a fixed 0..1000 range is meaningless
	// across scenes (this app loads assets authored in metres and in millimetres alike). Scale the
	// range off the object's own diagonal, which is the order of a path length through its volume.
	const objectDiagonal = useMemo( () => {

		if ( ! selectedObject?.isMesh ) return 0;
		selectedObject.updateWorldMatrix( true, false );
		const size = new Box3().setFromObject( selectedObject ).getSize( new Vector3() );
		return Number.isFinite( size.length() ) ? size.length() : 0;

	}, [ selectedObject ] );

	const resolvePropertyConfig = useCallback( ( config ) => {

		if ( ! config.scaleWithObject || objectDiagonal <= 0 ) return config;

		// Round step to a power of ten near 1/100th of the range, so the field reads in whole
		// units on a millimetre-scale asset and in fractions on a metre-scale one.
		const rawMax = objectDiagonal * 4;
		const step = 10 ** Math.max( Math.floor( Math.log10( rawMax / 100 ) ), - 3 );
		return {
			...config,
			max: Math.ceil( rawMax / step ) * step,
			step,
			precision: step >= 1 ? 0 : 3,
		};

	}, [ objectDiagonal ] );

	// Helper function to safely get hex string
	const getHexString = useCallback( ( colorObj ) => {

		return colorObj && typeof colorObj.getHexString === 'function'
			? `#${colorObj.getHexString()}`
			: '#ffffff';

	}, [] );

	// Update material states from selected object
	const updateMaterialStates = useCallback( () => {

		if ( ! selectedObject?.isMesh || ! selectedObject.material ) return;

		try {

			const newState = {};
			Object.entries( ALL_MATERIAL_PROPERTIES ).forEach( ( [ key, config ] ) => {

				if ( config.type === 'color' ) {

					newState[ key ] = getHexString( selectedObject.material[ key ] );

				} else if ( config.type === 'vector3' ) {

					const r = selectedObject.material[ key ];
					newState[ key ] = Array.isArray( r ) ? { x: r[ 0 ], y: r[ 1 ], z: r[ 2 ] } : config.default;

				} else if ( key === 'subsurfaceTranslucency' ) {

					// Derived view of the radius-scale multiplier (single source of truth = radius).
					newState[ key ] = scaleToTranslucency( selectedObject.material.subsurfaceRadiusScale ?? 1 );

				} else if ( key === 'anisotropyRotation' ) {

					// Material stores radians; the slider is in degrees.
					newState[ key ] = ( selectedObject.material.anisotropyRotation ?? 0 ) * 180 / Math.PI;

				} else if ( key === 'attenuationDistance' ) {

					// glTF/three.js spell "off" as Infinity; the control spells it 0.
					const d = selectedObject.material.attenuationDistance;
					newState[ key ] = Number.isFinite( d ) && d > 0 ? d : 0;

				} else {

					// The engine resolves defaults the three.js material never carries (IOR on a
					// MeshStandardMaterial, say), so read what the shader uses before falling back.
					newState[ key ] = selectedObject.material[ key ]
						?? getApp()?.getMaterialProperty( selectedObject.userData?.materialIndex ?? 0, key )
						?? config.default;

				}

			} );
			setMaterialState( newState );

		} catch ( error ) {

			console.error( "Error updating material states:", error );

		}

	}, [ selectedObject, getHexString ] );

	// Update available textures when selected object changes
	const updateAvailableTextures = useCallback( () => {

		if ( ! selectedObject?.isMesh || ! selectedObject.material ) {

			setAvailableTextures( [] );
			setTextureStates( {} );
			return;

		}

		const material = selectedObject.material;
		const textures = [];
		const newTextureStates = {};

		COMMON_TEXTURE_NAMES.forEach( textureName => {

			const texture = material[ textureName ];
			if ( texture?.isTexture ) {

				textures.push( {
					name: textureName,
					displayName: textureName.replace( /([A-Z])/g, ' $1' ).replace( /^./, str => str.toUpperCase() ),
					texture: texture
				} );

				// Initialize texture state
				newTextureStates[ textureName ] = {
					offset: { x: texture.offset?.x ?? 0, y: texture.offset?.y ?? 0 },
					repeat: { x: texture.repeat?.x ?? 1, y: texture.repeat?.y ?? 1 },
					// The slider is in degrees, three's rotation in radians.
					rotation: ( ( ( texture.rotation ?? 0 ) * 180 / Math.PI ) % 360 + 360 ) % 360,
					normalScale: textureName === 'normalMap' ? (
						typeof material.normalScale === 'number' ? material.normalScale :
							material.normalScale?.x ?? 1
					) : undefined,
					bumpScale: textureName === 'bumpMap' ? (
						typeof material.bumpScale === 'number' ? material.bumpScale :
							material.bumpScale?.x ?? 1
					) : undefined,
					displacementScale: textureName === 'displacementMap' ? (
						typeof material.displacementScale === 'number' ? material.displacementScale :
							material.displacementScale?.x ?? 1
					) : undefined,
				};

			}

		} );

		setAvailableTextures( textures );
		setTextureStates( newTextureStates );

	}, [ selectedObject ] );

	// Reset expanded textures when selected object changes
	useEffect( () => {

		setExpandedTextures( {} );

	}, [ selectedObject ] );

	// Setup event listeners
	useEffect( () => {

		updateMaterialStates();
		updateAvailableTextures();

		const handleUpdate = () => {

			updateMaterialStates();
			updateAvailableTextures();

		};

		window.addEventListener( 'MaterialUpdate', handleUpdate );
		return () => window.removeEventListener( 'MaterialUpdate', handleUpdate );

	}, [ updateMaterialStates, updateAvailableTextures ] );

	// Generic handler for all property changes
	const handlePropertyChange = useCallback( ( property, value ) => {

		setMaterialState( prev => ( { ...prev, [ property ]: value } ) );

		const handlerName = `handle${property.charAt( 0 ).toUpperCase() + property.slice( 1 )}Change`;
		const handler = materialStore[ handlerName ];

		if ( handler && typeof handler === 'function' ) {

			handler( value );

		} else {

			console.warn( `No handler found for property: ${property}` );

		}

	}, [ materialStore ] );

	// Handle texture property changes
	const handleTexturePropertyChange = useCallback( ( textureName, property, value ) => {

		// When global repeat is on, sync repeat to all textures
		if ( property === 'repeat' && globalRepeatEnabled ) {

			setTextureStates( prev => {

				const next = { ...prev };
				for ( const key in next ) {

					next[ key ] = { ...next[ key ], repeat: { ...value } };

				}

				return next;

			} );

			availableTextures.forEach( ( { name } ) => {

				materialStore.handleTextureRepeatChange( name, value );

			} );

			return;

		}

		setTextureStates( prev => ( {
			...prev,
			[ textureName ]: {
				...prev[ textureName ],
				[ property ]: value
			}
		} ) );

		// Consolidated switch with fallback
		const handlers = {
			offset: () => materialStore.handleTextureOffsetChange( textureName, value ),
			repeat: () => materialStore.handleTextureRepeatChange( textureName, value ),
			rotation: () => materialStore.handleTextureRotationChange( textureName, value ),
			normalScale: () => materialStore.handleNormalScaleChange( value ),
			bumpScale: () => materialStore.handleBumpScaleChange( value ),
			displacementScale: () => materialStore.handleDisplacementScaleChange( value )
		};

		handlers[ property ]?.();

	}, [ materialStore, globalRepeatEnabled, availableTextures ] );

	// Handle texture file selection
	const handleTextureFileSelect = useCallback( async ( event ) => {

		const file = event.target.files?.[ 0 ];
		const textureName = pendingTextureSlotRef.current;
		if ( ! file || ! textureName ) return;

		// Reset input so same file can be re-selected
		event.target.value = '';

		setLoadingTexture( textureName );
		await materialStore.handleTextureChange( textureName, file );
		setLoadingTexture( null );
		pendingTextureSlotRef.current = null;

	}, [ materialStore ] );

	// Open file picker for a specific texture slot
	const openTexturePicker = useCallback( ( textureName ) => {

		pendingTextureSlotRef.current = textureName;
		fileInputRef.current?.click();

	}, [] );

	// Remove texture from a slot
	const handleRemoveTexture = useCallback( async ( textureName ) => {

		setLoadingTexture( textureName );
		await materialStore.handleTextureRemove( textureName );
		setLoadingTexture( null );

	}, [ materialStore ] );

	// Optimized render function with memoized components
	const renderPropertyComponent = useCallback( ( property, rawConfig ) => {

		const config = resolvePropertyConfig( rawConfig );
		const value = materialState[ property ];
		const onChange = ( newValue ) => handlePropertyChange( property, newValue );

		const components = {
			color: () => <ColorInput label={config.label} tip={config.tip} value={value} onChange={onChange} />,
			slider: () => <Slider label={config.label} tip={config.tip} min={config.min} max={config.max} step={config.step} value={[ value ]} onValueChange={onChange} />,
			number: () => <NumberInput label={config.label} tip={config.tip} min={config.min} max={config.max} step={config.step} precision={config.precision} value={value} onValueChange={onChange} />,
			vector3: () => {

				const v3 = Array.isArray( value ) ? { x: value[ 0 ], y: value[ 1 ], z: value[ 2 ] } : ( value ?? { x: 0, y: 0, z: 0 } );
				return (
					<Row className="w-full">
						<div className="control-label truncate" title={config.tip}>{config.label}</div>
						<div className="flex gap-1">
							<NumberInput value={v3.x} min={config.min} max={config.max} step={config.step} onValueChange={v => onChange( { ...v3, x: v } )} />
							<NumberInput value={v3.y} min={config.min} max={config.max} step={config.step} onValueChange={v => onChange( { ...v3, y: v } )} />
							<NumberInput value={v3.z} min={config.min} max={config.max} step={config.step} onValueChange={v => onChange( { ...v3, z: v } )} />
						</div>
					</Row>
				);

			},
			switch: () => <Switch label={config.label} tip={config.tip} checked={value} onCheckedChange={onChange} />,
			select: () => (
				<Row className="w-full">
					<div className="control-label truncate" title={config.tip}>{config.label}</div>
					<Select value={value} onValueChange={onChange}>
						<SelectTrigger size="sm" className="max-w-25">
							<SelectValue placeholder="Select" />
						</SelectTrigger>
						<SelectContent>
							{config.options.map( option => (
								<SelectItem key={option.value} value={option.value}>
									{option.label}
								</SelectItem>
							) )}
						</SelectContent>
					</Select>
				</Row>
			)
		};

		const component = components[ config.type ]?.();
		return component ? (
			<Row key={property}>
				{component}
			</Row>
		) : null;

	}, [ materialState, handlePropertyChange, resolvePropertyConfig ] );

	// Simplified texture property renderer
	const renderTexturePropertyComponent = useCallback( ( textureName, property, config ) => {

		const textureState = textureStates[ textureName ];
		if ( ! textureState ||
			( config.textureTypes && ! config.textureTypes.includes( textureName ) ) ||
			textureState[ property ] === undefined ) {

			return null;

		}

		const value = textureState[ property ];
		const onChange = ( newValue ) => handleTexturePropertyChange( textureName, property, newValue );

		switch ( config.type ) {

			case 'vector2':
				return (
					<>
						<div className="control-label" title={config.tip}>{config.label}</div>
						<div className="grid grid-cols-[20px_1fr] gap-y-1 items-center">
							<NumberInput
								label="X"
								value={value.x}
								step={0.1}
								onValueChange={( x ) => onChange( { ...value, x } )}
							/>
							<NumberInput
								label="Y"
								value={value.y}
								step={0.1}
								onValueChange={( y ) => onChange( { ...value, y } )}
							/>
						</div>
					</>
				);
			case 'linkable-vector2':
				return (
					<LinkableVector2
						label={config.label}
						tip={config.tip}
						value={value}
						onChange={onChange}
						step={0.1}
						min={config.min}
						max={config.max}
					/>
				);
			case 'slider':
				return <Slider className="h-4" label={config.label} tip={config.tip} min={config.min} max={config.max} step={config.step} value={[ value ]} onValueChange={( val ) => onChange( val[ 0 ] )} />;
			case 'number':
			{

				const numericValue = typeof value === 'number' ? value : ( value?.x ?? 1 );
				return <NumberInput label={config.label} tip={config.tip} min={config.min} max={config.max} step={config.step} precision={config.precision} value={numericValue} onValueChange={onChange} />;

			}

			default:
				return null;

		}

	}, [ textureStates, handleTexturePropertyChange ] );

	// Render section helper
	const renderSection = useCallback( ( properties ) => (
		properties?.length > 0 && (
			<>
				{properties.map( ( [ property, config ] ) => renderPropertyComponent( property, config ) )}
				<Separator />
			</>
		)
	), [ renderPropertyComponent ] );

	// Early returns for invalid states
	if ( ! selectedObject ) {

		return <div><Separator className="bg-primary" /><p className="pt-4 text-sm text-center text-muted-foreground">Please select an object to customize its material properties</p></div>;

	}

	// Smoke, a cloud or fire: its own controls (a .vdb file loads as a group holding one).
	const volume = findVolume( selectedObject );
	if ( volume ) {

		return (
			<div className="flex flex-col h-full">
				<Separator className="bg-primary" />
				<div className="py-1 text-xs text-center px-2 font-medium truncate" title={name}>{name}</div>
				<VolumeControls key={volume.uuid} volume={volume} />
			</div>
		);

	}

	if ( ! selectedObject.isMesh ) {

		return <div><Separator className="bg-primary" /><p className="pt-4 text-sm text-center text-muted-foreground">Selected object is not a mesh. Please select a mesh object</p></div>;

	}

	return (
		<div className="flex flex-col h-full">
			<Separator className="bg-primary" />
			<div className="py-1 flex-shrink-0">
				<div className="text-xs text-center px-2 font-medium truncate" title={name}>
					{name}
				</div>
			</div>

			<Tabs value={activeTab} onValueChange={setActiveTab} className="flex flex-col h-full flex-1 min-h-0">
				<TabsList variant="pills" className="grid-cols-2 flex-shrink-0">
					<TabsTrigger value="properties">
						Properties
					</TabsTrigger>
					<TabsTrigger value="textures">
						Textures
					</TabsTrigger>
				</TabsList>

				{/* Properties Tab */}
				<TabsContent value="properties" className="flex-1 min-h-0 overflow-y-auto mx-2 py-2 space-y-3">
					<MaterialXSettings key={selectedObject.material.uuid} material={selectedObject.material} />
					{/* Basic Properties (always visible) */}
					{MATERIAL_PROPERTIES.basic.map( ( [ property, config ] ) => renderPropertyComponent( property, config ) )}
					<Separator />

					{renderSection( MATERIAL_PROPERTIES.matte )}

					{/* Specular (always visible) */}
					{renderSection( MATERIAL_PROPERTIES.specular )}

					{/* Emissive (always visible) */}
					{renderSection( MATERIAL_PROPERTIES.emissive )}

					{/* Clearcoat Feature Group */}
					<Row className="w-full">
						<Switch label="Enable Clearcoat" tip="Adds a clear, glossy top layer, like car paint or varnish." checked={isFeatureEnabled( materialState, 'clearcoat' )} onCheckedChange={( enabled ) => materialStore.handleToggleFeature( 'clearcoat', enabled )} />
					</Row>
					{isFeatureEnabled( materialState, 'clearcoat' ) && (
						<>
							{MATERIAL_PROPERTIES.clearcoat?.map( ( [ property, config ] ) => renderPropertyComponent( property, config ) )}
						</>
					)}
					<Separator />

					{/* Transmission Feature Group (formerly "Volumetric" — it handles glass/transmission) */}
					<Row className="w-full">
						<Switch label="Enable Transmission" tip="Lets light pass through the material, as through glass or water." checked={isFeatureEnabled( materialState, 'volumetric' )} onCheckedChange={( enabled ) => materialStore.handleToggleFeature( 'volumetric', enabled )} />
					</Row>
					{isFeatureEnabled( materialState, 'volumetric' ) && (
						<>
							{MATERIAL_PROPERTIES.volumetric?.map( ( [ property, config ] ) => renderPropertyComponent( property, config ) )}
						</>
					)}
					<Separator />

					{/* Subsurface Feature Group — advanced physics tucked into the ⋮ menu */}
					<Row className="w-full" more={isFeatureEnabled( materialState, 'subsurface' ) ? (
						<>
							{MATERIAL_PROPERTIES.subsurfaceAdvanced?.map( ( [ property, config ] ) => renderPropertyComponent( property, config ) )}
						</>
					) : null}>
						<Switch label="Enable Subsurface" tip="Lets light enter the surface and scatter inside, as in skin, wax or marble. It starts as candle wax; Assets → Materials has more, such as jade, milk and skin. More settings are under ⋮." checked={isFeatureEnabled( materialState, 'subsurface' )} onCheckedChange={( enabled ) => materialStore.handleToggleFeature( 'subsurface', enabled )} />
					</Row>
					{isFeatureEnabled( materialState, 'subsurface' ) && MATERIAL_PROPERTIES.subsurface?.map( ( [ property, config ] ) => renderPropertyComponent( property, config ) )}
					<Separator />

					{/* Translucency: diffuse transmission through a thin surface (leaves, paper, lampshades) */}
					<Row className="w-full">
						<Switch label="Enable Translucency" tip="Lets soft light pass through a thin surface, as through leaves, paper or a lampshade." checked={isFeatureEnabled( materialState, 'translucency' )} onCheckedChange={( enabled ) => materialStore.handleToggleFeature( 'translucency', enabled )} />
					</Row>
					{isFeatureEnabled( materialState, 'translucency' ) && (
						<>
							{MATERIAL_PROPERTIES.translucency?.map( ( [ property, config ] ) => renderPropertyComponent( property, config ) )}
						</>
					)}
					<Separator />

					{/* Transparency Feature Group */}
					<Row className="w-full">
						<Switch label="Enable Transparency" tip="Makes parts of the surface see-through, without bending light the way glass does." checked={isFeatureEnabled( materialState, 'transparency' )} onCheckedChange={( enabled ) => materialStore.handleToggleFeature( 'transparency', enabled )} />
					</Row>
					{isFeatureEnabled( materialState, 'transparency' ) && (
						<>
							{MATERIAL_PROPERTIES.transparency?.map( ( [ property, config ] ) => renderPropertyComponent( property, config ) )}
						</>
					)}
					<Separator />

					{/* Iridescence Feature Group */}
					<Row className="w-full">
						<Switch label="Enable Iridescence" tip="Adds a rainbow film, like a soap bubble or an oil slick." checked={isFeatureEnabled( materialState, 'iridescence' )} onCheckedChange={( enabled ) => materialStore.handleToggleFeature( 'iridescence', enabled )} />
					</Row>
					{isFeatureEnabled( materialState, 'iridescence' ) && (
						<>
							{MATERIAL_PROPERTIES.iridescence?.map( ( [ property, config ] ) => renderPropertyComponent( property, config ) )}
						</>
					)}
					<Separator />

					{/* Sheen Feature Group */}
					<Row className="w-full">
						<Switch label="Enable Sheen" tip="Adds a soft shine along the edges, as on velvet and other cloth." checked={isFeatureEnabled( materialState, 'sheen' )} onCheckedChange={( enabled ) => materialStore.handleToggleFeature( 'sheen', enabled )} />
					</Row>
					{isFeatureEnabled( materialState, 'sheen' ) && (
						<>
							{MATERIAL_PROPERTIES.sheen?.map( ( [ property, config ] ) => renderPropertyComponent( property, config ) )}
						</>
					)}
					<Separator />

					{/* Anisotropy Feature Group */}
					<Row className="w-full">
						<Switch label="Enable Anisotropy" tip="Stretches the shine in one direction, as on brushed metal." checked={isFeatureEnabled( materialState, 'anisotropy' )} onCheckedChange={( enabled ) => materialStore.handleToggleFeature( 'anisotropy', enabled )} />
					</Row>
					{isFeatureEnabled( materialState, 'anisotropy' ) && (
						<>
							{MATERIAL_PROPERTIES.anisotropy?.map( ( [ property, config ] ) => renderPropertyComponent( property, config ) )}
						</>
					)}
					<Separator />

					{/* Dispersion Feature Group */}
					<Row className="w-full">
						<Switch label="Enable Dispersion" tip="Splits light into rainbow colours as it passes through. Needs Transmission on." checked={isFeatureEnabled( materialState, 'dispersion' )} onCheckedChange={( enabled ) => materialStore.handleToggleFeature( 'dispersion', enabled )} disabled={! isFeatureEnabled( materialState, 'volumetric' )} />
					</Row>
					{isFeatureEnabled( materialState, 'dispersion' ) && (
						<>
							{MATERIAL_PROPERTIES.dispersion?.map( ( [ property, config ] ) => renderPropertyComponent( property, config ) )}
						</>
					)}

					<Separator />
					{/* Other Properties */}
					{MATERIAL_PROPERTIES.other?.map( ( [ property, config ] ) => renderPropertyComponent( property, config ) )}
				</TabsContent>

				{/* Textures Tab */}
				<TabsContent value="textures" className="flex-1 min-h-0 overflow-y-auto mx-2 py-2 space-y-3">
					{/* Hidden file input for texture picker */}
					<input
						ref={fileInputRef}
						type="file"
						accept="image/*"
						className="hidden"
						onChange={handleTextureFileSelect}
					/>

					{availableTextures.length > 0 && (
						<div className="space-y-1">
							{availableTextures.map( ( { name, displayName, texture } ) => (
								<div key={name}>
									<TexturePreview
										texture={texture}
										label={displayName}
										tip={TEXTURE_TIPS[ name ]}
										expanded={expandedTextures[ name ]}
										onToggle={() => toggleTextureExpanded( name )}
										actions={
											<>
												<Button
													variant="quiet" size="icon-xs"
													onClick={() => openTexturePicker( name )}
													disabled={loadingTexture === name}
													title="Change texture"
												>
													<RefreshCw size={12} className={loadingTexture === name ? 'animate-spin' : ''} />
												</Button>
												<Button
													variant="quiet-destructive" size="icon-xs"
													onClick={() => handleRemoveTexture( name )}
													disabled={loadingTexture === name}
													title="Remove texture"
												>
													<Trash2 size={12} />
												</Button>
											</>
										}
									/>
									{COLOR_MAP_SLOTS.has( name ) && <TextureColorSpaceSelect texture={texture} />}
									{expandedTextures[ name ] && (
										<div className="mt-1 mb-2 space-y-1">
											{Object.entries( TEXTURE_PROPERTIES ).map( ( [ property, config ] ) => {

												const component = renderTexturePropertyComponent( name, property, config );
												return component ? (
													<Row key={`${name}-${property}`}>
														{component}
													</Row>
												) : null;

											} )}
										</div>
									)}
									<Separator className="my-1.5" />
								</div>
							) )}
							<Row>
								<Switch label="Sync Repeat" tip="Changing Repeat on one image changes it on every image of this material." checked={globalRepeatEnabled} onCheckedChange={setGlobalRepeatEnabled} />
							</Row>
						</div>
					)}

					{/* Add Texture Section */}
					{( () => {

						const usedSlots = new Set( availableTextures.map( t => t.name ) );
						const emptySlots = ADDABLE_TEXTURE_SLOTS.filter( s => ! usedSlots.has( s.name ) );
						if ( emptySlots.length === 0 ) return null;

						return (
							<div className="space-y-2">
								<div className="text-center control-hint" title="Adds an image to an empty slot of this material.">Add Texture</div>
								<div className="flex flex-wrap gap-1 justify-center">
									{emptySlots.map( ( { name, label } ) => (
										<Button
											key={name}
											variant="outline" size="pill"
											onClick={() => openTexturePicker( name )}
											disabled={loadingTexture === name}
										>
											<Plus size={10} />{loadingTexture === name ? '...' : label}
										</Button>
									) )}
								</div>
							</div>
						);

					} )()}

					{availableTextures.length === 0 && ! selectedObject?.material && (
						<div className="text-center text-muted-foreground text-sm py-8">
							No textures available on this material
						</div>
					)}
				</TabsContent>
			</Tabs>
		</div>
	);

};

export default MaterialTab;


