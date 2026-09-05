import { defineConfig } from 'vite';

export default defineConfig({
	server: {
		proxy: {
			'/api/v1': {
				target: 'http://localhost:8787',
				changeOrigin: true,
			},
		},
	},
});
