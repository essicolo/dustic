import { describe, it, expect, vi, beforeEach } from 'vitest';
import { smartSearch } from '$lib/services/ia/search';
import { withCache, cache } from '$lib/utils/cache';

const empty = () => new Response(JSON.stringify({ response: { numFound: 0, start: 0, docs: [] } }));

describe('superseded searches', () => {
	beforeEach(() => cache.clear());

	it('aborts the request and tries no further strategy', async () => {
		const fetchMock = vi.fn(
			(_url: string, init?: RequestInit) =>
				new Promise<Response>((_, reject) => {
					init?.signal?.addEventListener('abort', () => reject(init.signal!.reason));
				})
		);
		vi.stubGlobal('fetch', fetchMock);

		const controller = new AbortController();
		const search = smartSearch({ query: 'some band' }, controller.signal);
		await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled());
		const started = fetchMock.mock.calls.length;
		controller.abort();

		await expect(search).rejects.toMatchObject({ name: 'AbortError' });
		expect(fetchMock.mock.calls.length).toBe(started);
		expect(fetchMock.mock.calls.every(([, init]) => init?.signal?.aborted)).toBe(true);
	});

	it('shares one request between identical concurrent calls', async () => {
		const load = vi.fn(async () => empty().json());
		await Promise.all([withCache('same', load), withCache('same', load)]);
		expect(load).toHaveBeenCalledOnce();
	});

	it('does not hand one caller’s cancellation to another', async () => {
		const controller = new AbortController();
		let calls = 0;
		const load = () =>
			new Promise<string>((resolve, reject) => {
				if (++calls > 1) return resolve('answer');
				controller.signal.addEventListener('abort', () => reject(controller.signal.reason));
			});
		const first = withCache('shared', load);
		const second = withCache('shared', load);
		controller.abort();

		await expect(first).rejects.toMatchObject({ name: 'AbortError' });
		await expect(second).resolves.toBe('answer');
	});
});

describe('identifier-looking queries', () => {
	beforeEach(() => cache.clear());

	it('starts the text search without waiting for the lookup', async () => {
		const urls: string[] = [];
		// The metadata lookup never answers.
		vi.stubGlobal(
			'fetch',
			vi.fn((url: string) => {
				urls.push(url);
				return url.includes('/metadata/') ? new Promise<Response>(() => {}) : Promise.resolve(empty());
			})
		);
		void smartSearch({ query: '65daysofstatic' }).catch(() => {});
		await vi.waitFor(() => expect(urls.some((u) => u.includes('advancedsearch'))).toBe(true));
		expect(urls.some((u) => u.includes('/metadata/'))).toBe(true);
	});
});
