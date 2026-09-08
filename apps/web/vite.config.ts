import { defineConfig } from 'vite';

export default defineConfig({
	server: {
		proxy: {
			'/api/v1': {
				target: 'http://localhost:8787',
				// Preserve the browser-facing Host so Worker origin checks also
				// protect same-origin requests routed through the local proxy.
				changeOrigin: false,
			},
		},
	},
});
