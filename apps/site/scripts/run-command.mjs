import { spawnSync } from 'node:child_process';

function run(command, args) {
	const result = spawnSync(command, args, {
		stdio: 'inherit',
		env: process.env,
		shell: false,
	});
	if (result.error) throw result.error;
	if (result.status !== 0) process.exit(result.status ?? 1);
}

export function runNpm(args) {
	const npmCli = process.env.npm_execpath;
	if (npmCli) {
		run(process.execPath, [npmCli, ...args]);
		return;
	}
	if (process.platform === 'win32') throw new Error('Run this build through an npm script on Windows');
	run('npm', args);
}

export function runNode(args) {
	run(process.execPath, args);
}
