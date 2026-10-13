import { defineConfig } from 'vite';
import { readFileSync } from 'node:fs';

export default defineConfig(({ mode }) => {
	const desktop = mode === 'desktop';
	const endpoints = desktop
		? JSON.parse(readFileSync(new URL('../desktop/desktop.config.json', import.meta.url), 'utf8'))
		: null;
	return {
		clearScreen: !desktop,
		...(desktop
			? {
					define: {
						'import.meta.env.VITE_API_BASE': JSON.stringify(endpoints.workerOrigin),
						'import.meta.env.VITE_NOTES_API_BASE': JSON.stringify(endpoints.pagesOrigin),
					},
					build: {
						outDir: 'dist-desktop',
						rollupOptions: { input: { main: 'index.html', popup: 'popup.html' } },
					},
				}
			: {}),
		server: {
			...(desktop ? { port: 1420, strictPort: true, host: 'localhost' } : {}),
			proxy: {
				'/api/v1': {
					target: 'http://localhost:8787',
					// Preserve the browser-facing Host so Worker origin checks also
					// protect same-origin requests routed through the local proxy.
					changeOrigin: false,
				},
			},
		},
	};
});
