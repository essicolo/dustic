// Dustic against the reference cases in docs/internet-archive/cases.json,
// using the live archive. Run with `npm run test:archive`.
import { describe, it, expect } from 'vitest';
import cases from '../../docs/internet-archive/cases.json';
import { smartSearch } from '$lib/services/ia/search';
import { getAllTracks } from '$lib/services/ia/tracks';
import { getStreamUrl } from '$lib/services/ia/query';
import { isUnplayableItemError, isRestrictedItemError } from '$lib/stores/unavailable';
import { words } from '$lib/utils/textMatch';

/** A known gap is expected to fail; passing means the mark should go. */
function check(entry: { name: string; knownGap?: { dustic?: string } }, run: () => Promise<void>) {
	if (entry.knownGap?.dustic) it.fails(entry.name, { retry: 0 }, run);
	else it(entry.name, run);
}

/** Every word of the name, in any order: catalogues credit "Cohen, Leonard". */
const credits = (artist: string, name: string) => {
	const found = new Set(words(artist));
	return words(name).every((w) => found.has(w));
};

type SearchExpectation = {
	minTotal: number;
	top10ByCreator?: { creator: string; min: number };
	secondPage?: boolean;
	someFromCollection?: string;
};

describe('searches', () => {
	for (const entry of cases.searches) {
		check(entry, async () => {
			const expected = entry.expect as SearchExpectation;
			const ask = (page: number) =>
				smartSearch({ query: entry.query, ranked: true, sort: 'relevance', page, pageSize: 50 });
			const first = await ask(1);
			expect(first.error).toBeUndefined();
			expect(first.total).toBeGreaterThanOrEqual(expected.minTotal);

			if (expected.top10ByCreator) {
				const { creator, min } = expected.top10ByCreator;
				const theirs = first.items.slice(0, 10).filter((t) => credits(t.artist, creator));
				expect(theirs.length).toBeGreaterThanOrEqual(min);
			}
			if (expected.secondPage) {
				const second = await ask(2);
				expect(second.items.length).toBeGreaterThan(0);
				const seen = new Set(first.items.map((t) => t.identifier));
				expect(second.items.filter((t) => seen.has(t.identifier))).toEqual([]);
			}
			if (expected.someFromCollection) {
				const wanted = expected.someFromCollection;
				expect(first.items.some((t) => t.collection?.includes(wanted))).toBe(true);
			}
		});
	}
});

type ItemExpectation = {
	state: 'missing' | 'restricted' | 'playable';
	tracks?: number;
	firstTitle?: string;
};

describe('items', () => {
	for (const entry of cases.items) {
		check(entry, async () => {
			const expected = entry.expect as ItemExpectation;
			if (expected.state !== 'playable') {
				const error = await getAllTracks(entry.identifier).then(
					() => null,
					(e: unknown) => e
				);
				expect(isUnplayableItemError(error)).toBe(true);
				expect(isRestrictedItemError(error)).toBe(expected.state === 'restricted');
				return;
			}
			const tracks = await getAllTracks(entry.identifier);
			expect(tracks.length).toBeGreaterThan(0);
			if (expected.tracks) expect(tracks).toHaveLength(expected.tracks);
			if (expected.firstTitle) {
				// Dustic may number a title: "01. Vaka".
				expect(tracks[0].title.replace(/^\d+\.\s*/, '')).toBe(expected.firstTitle);
			}
		});
	}
});

describe('files', () => {
	for (const entry of cases.files) {
		check(entry, async () => {
			const response = await fetch(getStreamUrl(entry.identifier, entry.filename), {
				headers: { Range: 'bytes=0-99' }
			});
			await response.arrayBuffer();
			expect(response.status).toBe(206);
		});
	}
});
