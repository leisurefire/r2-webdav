import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const sourceRoot = join(dirname(fileURLToPath(import.meta.url)), '..', 'src');
const componentSources = new Set(['ui/markup.ts', 'ui/elements.ts']);

function productionTypescriptFiles(directory: string): string[] {
	return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
		const path = join(directory, entry.name);
		if (entry.isDirectory()) return productionTypescriptFiles(path);
		return entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts') ? [path] : [];
	});
}

describe('Light DOM component boundary', () => {
	it('routes every native interactive control through the shared component layer', () => {
		const violations = productionTypescriptFiles(sourceRoot).flatMap((path) => {
			const name = relative(sourceRoot, path).replaceAll('\\', '/');
			if (componentSources.has(name)) return [];
			const source = readFileSync(path, 'utf8');
			const matches = [
				...source.matchAll(/<(button|input|select|textarea|option)\b/gi),
				...source.matchAll(/createElement\(\s*['"](button|input|select|textarea|option)['"]\s*\)/gi),
			];
			return matches.map((match) => `${name}:${source.slice(0, match.index).split('\n').length} (${match[1]})`);
		});

		expect(violations, `Bypassed Light DOM components:\n${violations.join('\n')}`).toEqual([]);
	});
});
