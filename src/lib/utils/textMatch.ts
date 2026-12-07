// Accent- and punctuation-insensitive matching of a query against names.

export function words(text: string): string[] {
	return text
		.normalize('NFD')
		.replace(/\p{M}/gu, '')
		.toLowerCase()
		.split(/[^\p{L}\p{N}]+/u)
		.filter(Boolean);
}

/**
 * 0 when some query word appears nowhere; otherwise higher for a closer match
 * on the title: 4 exact, 3 starts with it, 2 contains every word, 1 needs the
 * other fields.
 */
export function matchScore(query: string, title: string, other = ''): number {
	const wanted = words(query);
	if (wanted.length === 0) return 0;
	const name = words(title).join(' ');
	const everything = `${name} ${words(other).join(' ')}`;
	if (!wanted.every((w) => everything.includes(w))) return 0;
	const phrase = wanted.join(' ');
	if (name === phrase) return 4;
	if (name.startsWith(phrase)) return 3;
	return wanted.every((w) => name.includes(w)) ? 2 : 1;
}
