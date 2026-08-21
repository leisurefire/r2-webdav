// Apply the OS theme before external stylesheets are parsed. This file must stay
// a classic, synchronous script because the site's CSP intentionally blocks
// inline scripts and module scripts are deferred.
try {
	const dark = window.matchMedia('(prefers-color-scheme: dark)').matches;
	document.documentElement.classList.toggle('dark', dark);
	if (dark) document.documentElement.setAttribute('data-theme', 'dark');
	else document.documentElement.removeAttribute('data-theme');
} catch {
	// Keep the light theme when matchMedia is unavailable.
}
