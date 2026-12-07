import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Track } from '$lib/types';

const track = (id: string, title: string): Track => ({ identifier: id, title, artist: 'x' }) as Track;
const result = (items: Track[]) => ({ items, total: items.length, page: 1, pageSize: 50 });

const iaSearch = vi.fn();
const fwSearch = vi.fn();
vi.mock('$lib/services/internetArchive', () => ({ smartSearch: iaSearch, getTrack: vi.fn() }));
vi.mock('$lib/services/funkwhale', () => ({
	search: fwSearch,
	getTrack: vi.fn(),
	isFunkwhaleTrack: () => false
}));

const { unifiedSearch } = await import('$lib/services/sources');

describe('FunkWhale placement', () => {
	beforeEach(() => {
		iaSearch.mockResolvedValue(result([1, 2, 3, 4].map((n) => track(`ia${n}`, 'Mono'))));
		fwSearch.mockResolvedValue(result([track('fw-other', 'Unrelated'), track('fw-mono', 'Mono')]));
	});
	const ids = async (params: Parameters<typeof unifiedSearch>[0]) =>
		(await unifiedSearch(params)).items.map((t) => t.identifier);

	it('puts only matching hits among the archive results', async () => {
		expect(await ids({ query: 'mono' })).toEqual(['ia1', 'ia2', 'ia3', 'fw-mono', 'ia4', 'fw-other']);
	});

	it('leaves browsing as it was', async () => {
		expect(await ids({ query: 'music', contentType: 'music' })).toEqual([
			'ia1', 'ia2', 'ia3', 'fw-other', 'ia4', 'fw-mono'
		]);
	});
});

describe('artists', () => {
	const by = (id: string, artist: string, title = 'x') => ({ ...track(id, title), artist });

	it('come before anything that only names them', async () => {
		iaSearch.mockResolvedValue(result([by('ia-own', 'Leonard Cohen'), by('ia-about', 'Radio', 'Leonard Cohen')]));
		fwSearch.mockResolvedValue(
			result([by('fw-about', 'Lex Fridman', 'on Leonard Cohen'), by('fw-own', 'Leonard Cohen')])
		);
		const items = (await unifiedSearch({ query: 'leonard cohen' })).items.map((t) => t.identifier);
		expect(items).toEqual(['ia-own', 'fw-own', 'ia-about', 'fw-about']);
	});

	it('have a page holding only their own recordings', async () => {
		iaSearch.mockResolvedValue(result([by('ia-own', 'Leonard Cohen')]));
		fwSearch.mockResolvedValue(result([by('fw-about', 'Lex Fridman', 'on Leonard Cohen')]));
		const found = await unifiedSearch({ query: 'Leonard Cohen', creator: 'Leonard Cohen' });
		expect(found.items.map((t) => t.identifier)).toEqual(['ia-own']);
		expect(found.total).toBe(1);
	});
});
