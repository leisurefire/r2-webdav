import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-pool-workers';
import { defineConfig } from 'vitest/config';

const migrationsPath = decodeURIComponent(new URL('./migrations', import.meta.url).pathname).replace(
	/^\/(?=[A-Za-z]:\/)/,
	'',
);
const testMigrations = await readD1Migrations(migrationsPath);

export default defineConfig({
	plugins: [
		cloudflareTest({
			wrangler: { configPath: '../../wrangler.toml' },
			miniflare: {
				bindings: {
					USERNAME: 'test-user',
					PASSWORD: 'test-password',
					CORS_ORIGIN: 'https://app.example.com',
					MCP_ENABLED: 'false',
					TEST_MIGRATIONS: testMigrations,
				},
			},
		}),
	],
});
