import { describe, it, expect, vi, beforeEach } from 'vitest';
import { searchInstance } from '$lib/services/funkwhale';
import { cache } from '$lib/utils/cache';

// open.audio answers 404 "Invalid page." beyond the last page.
describe('FunkWhale past the last page', () => {
	beforeEach(() => {
		cache.clear();
		vi.stubGlobal(
			'fetch',
			vi.fn(async (url: string) =>
				String(url).includes('page=3') || String(url).includes('page=1&')
					? new Response('{"detail":"Invalid page."}', { status: 404 })
					: new Response('{"count":0,"results":[]}')
			)
		);
	});

	it('is an empty result, not an unreachable instance', async () => {
		await expect(searchInstance('https://fw.example', 'cohen', 50, 3)).resolves.toEqual({
			tracks: [],
			total: 0
		});
	});

	it('still fails when the first page is missing', async () => {
		await expect(searchInstance('https://fw.example', 'cohen', 50, 1)).rejects.toThrow();
	});
});
