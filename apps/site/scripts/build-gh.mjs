/**
 * GitHub Pages（项目站）构建入口。
 * 默认 SITE_BASE=/r2-webdav
 * 覆盖：SITE_BASE=/other-repo node scripts/build-gh.mjs
 *
 * 与 npm run build（根路径）分离，避免相对路径 / 前缀混用。
 */
import { getSiteBase, getDocsBase } from './site-base.mjs';
import { runNode, runNpm } from './run-command.mjs';

if (!process.env.SITE_BASE) {
	process.env.SITE_BASE = '/r2-webdav';
}

const siteBase = getSiteBase();
const docsBase = getDocsBase();
console.log(`[build-gh] SITE_BASE=${siteBase || '(root)'}  docs base=${docsBase}`);

runNpm(['run', 'docs:build']);
runNode(['scripts/assemble.mjs']);
console.log('[build-gh] 完成。部署目录：apps/site（Project Pages 子路径）');
