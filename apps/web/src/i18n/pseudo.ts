// Exercise text expansion in the dedicated layout test mode. Interpolate actual
// filenames, links and numbers afterwards so user data is never transformed.
export function pseudoLocalize(pattern: string): string {
	if (!pattern || pattern === 'TrueSpace') return pattern;
	const padded = pattern
		.split(/(\{\w+\})/g)
		.map((part, index) => {
			if (index % 2) return part;
			if (pattern.length <= 5) return part.replace(/[a-z]/gi, (letter) => letter.repeat(2));
			return part.replace(/([a-z])([a-z])/gi, '$1$1$2');
		})
		.join('');
	return '⟦' + padded + '⟧';
}
