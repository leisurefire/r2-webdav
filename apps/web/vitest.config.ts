import { defineConfig } from 'vitest/config';

export default defineConfig({
	test: {
		// DOM suites load the editor and calendar independently. Bound parallel
		// runtimes to avoid memory/CPU contention during the workspace gate.
		maxWorkers: process.env.CI ? 2 : 4,
	},
});
