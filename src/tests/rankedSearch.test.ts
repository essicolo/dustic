import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { search } from '$lib/services/ia/search';
import { BLOCK, bandOf, rankablePhrase } from '$lib/services/ia/ranked';
import { cache } from '$lib/utils/cache';
import { cleanSearchInput, looksLikeIdentifier } from '$lib/services/ia/query';

// A fake archive with `strong` strong matches ("s-n") and `mentions` others.
function archive(strong: number, mentions: number) {
	return vi.fn(async (url: string) => {
		const params = new URL(url).searchParams;
		const other = params.get('q')!.includes('AND NOT');
		const size = other ? mentions : strong;
		const rows = Number(params.get('rows'));
		const from = (Number(params.get('page')) - 1) * rows;
		const docs = Array.from({ length: Math.max(0, Math.min(rows, size - from)) }, (_, n) => ({
			identifier: `${other ? 'm' : 's'}-${from + n}`,
			title: 'x'
		}));
		return new Response(JSON.stringify({ response: { numFound: size, start: from, docs } }));
	});
}

const ids = (prefix: string, count: number) =>
	Array.from({ length: count }, (_, n) => `${prefix}-${n}`);

const run = (page: number, onProgress?: (items: unknown[]) => void) =>
	search({ query: 'leonard cohen', ranked: true, page, pageSize: 50 }, undefined, onProgress);

describe('ranked search', () => {
	beforeEach(() => cache.clear());
	afterEach(() => vi.unstubAllGlobals());

	it('pages through every match once, strong ones first', async () => {
		const strong = BLOCK + 30; // more than one block
		vi.stubGlobal('fetch', archive(strong, 75));

		const seen: string[] = [];
		const pages = Math.ceil((strong + 75) / 50);
		for (let page = 1; page <= pages; page++) {
			const result = await run(page);
			expect(result.total).toBe(strong + 75);
			seen.push(...result.items.map((t) => t.identifier));
		}
		expect(seen).toEqual([...ids('s', strong), ...ids('m', 75)]);
	});

	it('makes two requests for a first page', async () => {
		const fetchMock = archive(400, 1000);
		vi.stubGlobal('fetch', fetchMock);
		await run(1);
		expect(fetchMock).toHaveBeenCalledTimes(2);
	});

	it('shows the strong matches without waiting for the rest', async () => {
		const answer = archive(3, 5);
		let release!: () => void;
		const held = new Promise<void>((resolve) => (release = resolve));
		vi.stubGlobal('fetch', async (url: string) => {
			if (new URL(url).searchParams.get('q')!.includes('AND NOT')) await held;
			return answer(url);
		});

		const shown: number[] = [];
		const done = run(1, (items) => shown.push(items.length));
		await vi.waitFor(() => expect(shown).toEqual([3]));
		release();
		expect((await done).items).toHaveLength(8);
	});

	it('is not emptied by a record with a repeated date', async () => {
		vi.stubGlobal('fetch', async () =>
			Response.json({
				response: {
					numFound: 1,
					start: 0,
					docs: [{ identifier: 'two-dates', title: 'x', date: ['1901', '1950'] }]
				}
			})
		);
		const result = await run(1);
		expect(result.items[0]).toMatchObject({ identifier: 'two-dates', date: '1901' });
	});

	it('orders by where the words are', () => {
		const band = (doc: Record<string, unknown>) => bandOf(doc, 'Leonard Cohen');
		expect(band({ creator: 'Cohen, Leonard, 1934-' })).toBe(0);
		expect(band({ creator: ['Léonard Cohen', 'A.J.M. Smith'] })).toBe(0);
		expect(band({ creator: ['A.J.M. Smith', 'Leonard Cohen'] })).toBe(1);
		expect(band({ creator: 'all rights belong to Leonard Cohen' })).toBe(1);
		expect(band({ title: 'Hallelujah (Leonard Cohen cover)' })).toBe(2);
		expect(band({ title: 'So Long, Marianne', subject: 'folk;Leonard Cohen' })).toBe(3);
		// A record by one Leonard and one Cohen.
		expect(band({ title: 'Comedy', creator: ['Jack Leonard', 'Myron Cohen'] })).toBe(4);
		expect(band({ title: 'On Leonard Cohen', collection: ['podcasts_mirror'] })).toBe(5);
		expect(band({ title: 'On Leonard Cohen', subject: ['Podcast'] })).toBe(5);
		expect(bandOf({ creator: 'Simon and Garfunkel' }, 'simon & garfunkel')).toBe(0);
	});

	it('does not send the archive words it fails on', () => {
		expect(cleanSearchInput("guns n' roses")).toBe('guns n roses');
		expect(cleanSearchInput("rock 'n' roll")).toBe('rock n roll');
		expect(cleanSearchInput('AC/DC')).toBe('AC DC');
		expect(cleanSearchInput("Sinead O'Connor")).toBe("Sinead O'Connor");
		expect(looksLikeIdentifier('e.s.t.')).toBe(false);
		expect(looksLikeIdentifier('gd1977-05-08.sbd')).toBe(true);
	});

	it('ranks names containing "!" and leaves search syntax alone', () => {
		expect(rankablePhrase('godspeed you\\! black emperor')).toBe('godspeed you black emperor');
		expect(rankablePhrase('creator:"x"')).toBe('');
	});

	it('is only for typed searches', async () => {
		const fetchMock = archive(0, 0);
		vi.stubGlobal('fetch', fetchMock);
		await search({ query: 'music' });
		// The broad query and the exact title/creator pass, as before.
		expect(fetchMock.mock.calls.every(([url]) => !String(url).includes('AND+NOT'))).toBe(true);
	});
});
