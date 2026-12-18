// Stands in for oidn-webgpu, which needs a GPU device to load weights.
export const loadDenoiser = async () => ( {
	denoise: async () => ( { output: { data: null }, stats: { route: 'whole', parts: 1 } } ),
	getRuntimeInfo: () => ( {} ),
	dispose() {},
} );
