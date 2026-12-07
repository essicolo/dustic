import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { get } from 'svelte/store';
import type { Track } from '$lib/types';

// Minimal in-memory Cache API, as in offlineStorage.test.ts.
const cacheStorage = new Map<string, Map<string, Response>>();
const href = (req: RequestInfo | URL) =>
	new URL(typeof req === 'string' ? req : req instanceof URL ? req.href : req.url, location.origin).href;
(globalThis as any).caches = {
	open: async (name: string) => {
		if (!cacheStorage.has(name)) cacheStorage.set(name, new Map());
		const store = cacheStorage.get(name)!;
		return {
			put: async (req: RequestInfo, res: Response) => void store.set(href(req), res),
			match: async (req: RequestInfo) => store.get(href(req))?.clone(),
			delete: async (req: RequestInfo) => store.delete(href(req)),
			keys: async () => [...store.keys()].map((url) => new Request(url))
		};
	},
	delete: async (name: string) => cacheStorage.delete(name)
};
let urlCounter = 0;
URL.createObjectURL = vi.fn(() => `blob:test/${++urlCounter}`);
URL.revokeObjectURL = vi.fn();

const { offlineStorage } = await import('$lib/services/offlineStorage');
const { offline, downloadCounts, downloadQueue, folderId } = await import('$lib/stores/offline');
const { library } = await import('$lib/stores/library');
const { settings } = await import('$lib/stores/settings');
const { notifications } = await import('$lib/stores/notifications');
const { downloadDialog, requestRemoveDownload } = await import('$lib/stores/downloadActions');
const { encodeIdentifier } = await import('$lib/services/webdavLibrary');

function track(id: string): Track {
	return {
		identifier: id,
		title: id,
		artist: 'x',
		filename: 'a.mp3',
		streamUrl: `https://archive.org/serve/${id.replace('#', '-')}/a.mp3`
	} as Track;
}

const audio = () => new Response(new Uint8Array([1, 2, 3]), { headers: { 'content-type': 'audio/mpeg' } });

/** A fetch that only settles when its signal aborts. */
const hangingFetch = (_url: unknown, init?: RequestInit) =>
	new Promise<Response>((_, reject) => {
		init?.signal?.addEventListener('abort', () => reject(init.signal!.reason));
	});

const stored = async () => (await offlineStorage.getAllTracks()).map((r) => r.track.identifier).sort();

beforeEach(async () => {
	vi.stubGlobal('fetch', vi.fn(async () => audio()));
	await offline.clearAll();
	library.loadFromProfile({ favorites: [], playlists: {} });
	settings.setConfirmRemoveDownload(true);
	notifications.clear();
	downloadDialog.set(null);
});

describe('downloads and favorites are independent', () => {
	it('downloading does not add a favorite', async () => {
		await offline.downloadTrack(track('a'));
		expect(await stored()).toEqual(['a']);
		expect(get(library).favorites).toEqual([]);
	});

	it('removing a favorite keeps its download', async () => {
		library.toggleFavorite('a');
		await offline.downloadTrack(track('a'));
		library.toggleFavorite('a');
		expect(get(library).favorites).toEqual([]);
		expect(await stored()).toEqual(['a']);
	});
});

describe('download progress', () => {
	it('does not make the list of downloads recompute', async () => {
		let notified = 0;
		const unsubscribe = downloadCounts.subscribe(() => notified++);
		vi.stubGlobal('fetch', vi.fn(hangingFetch));
		const job = offline.downloadTrack(track('a'));
		await vi.waitFor(() => expect(fetch).toHaveBeenCalled());
		offline.cancelDownload('a');
		await job;
		unsubscribe();
		expect(notified).toBe(1); // the initial value only
	});
});

describe('reloading', () => {
	it('is not repeated after a bulk download has already reloaded', async () => {
		await offline.downloadTracks([track('a'), track('b')]);
		let notified = 0;
		const unsubscribe = downloadCounts.subscribe(() => notified++);
		await new Promise((resolve) => setTimeout(resolve, 600)); // past the debounce
		unsubscribe();
		expect(notified).toBe(1); // the initial value only
	});
});

describe('removing downloads', () => {
	it('can be undone without the network', async () => {
		await offline.downloadTrack(track('a'));
		const removed = await offline.removeDownloads(['a'], { undoable: true });
		expect(await stored()).toEqual([]);

		vi.stubGlobal('fetch', vi.fn(async () => Promise.reject(new Error('offline'))));
		await offline.restoreDownloads(removed);
		expect(await stored()).toEqual(['a']);
		const playable = await offlineStorage.getOfflineTrack('a');
		expect(playable?.streamUrl.startsWith('blob:')).toBe(true);
	});

	it('counts the tracks stored per item', async () => {
		await offline.downloadTracks([track('album#0'), track('album#1')], { manual: true });
		expect(get(downloadCounts).get('album')).toBe(2);
	});

	it('does not revoke the URL the player is using', async () => {
		await offline.downloadTrack(track('a'));
		const url = (await offlineStorage.getOfflineTrack('a'))!.streamUrl;
		offlineStorage.setUrlInUseCheck((u) => u === url);
		vi.mocked(URL.revokeObjectURL).mockClear();
		await offline.removeDownloads(['a']);
		expect(URL.revokeObjectURL).not.toHaveBeenCalledWith(url);
		offlineStorage.setUrlInUseCheck(() => false);
	});

	it('asks first by default', async () => {
		await offline.downloadTrack(track('a'));
		await offline.loadOfflineTracks();
		requestRemoveDownload({ identifier: 'a', title: 'A' });
		expect(get(downloadDialog)?.records.map((r) => r.track.identifier)).toEqual(['a']);
		expect(await stored()).toEqual(['a']);
	});

	it('removes at once, with undo, when asking is turned off', async () => {
		await offline.downloadTrack(track('a'));
		await offline.loadOfflineTracks();
		settings.setConfirmRemoveDownload(false);
		requestRemoveDownload({ identifier: 'a', title: 'A' });
		await vi.waitFor(async () => expect(get(notifications)).toHaveLength(1));
		expect(get(downloadDialog)).toBeNull();
		expect(await stored()).toEqual([]);

		get(notifications)[0].action!.run();
		await vi.waitFor(async () => expect(await stored()).toEqual(['a']));
	});
});

describe('cancelling', () => {
	it('stops running and queued downloads and stores nothing', async () => {
		vi.stubGlobal('fetch', vi.fn(hangingFetch));
		// Three tracks against two download slots: one is still queued.
		const job = offline.downloadTracks([track('al#0'), track('al#1'), track('al#2')]);
		await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
		offline.cancelDownload('al', true);

		expect(await job).toEqual({ ok: 0, failed: 0, skipped: 3 });
		expect(fetch).toHaveBeenCalledTimes(2); // no proxy retry, nothing dequeued
		expect(get(downloadQueue).size).toBe(0);
		expect(await stored()).toEqual([]);

		// The slots were freed.
		vi.stubGlobal('fetch', vi.fn(async () => audio()));
		await offline.downloadTracks([track('b'), track('c'), track('d')]);
		expect(await stored()).toEqual(['b', 'c', 'd']);
	});

	it('keeps the earlier copy when a re-download is cancelled', async () => {
		await offline.downloadTrack(track('a'));
		vi.stubGlobal('fetch', vi.fn(hangingFetch));
		const again = offline.downloadTrack(track('a'));
		await vi.waitFor(() => expect(fetch).toHaveBeenCalled());
		offline.cancelDownload('a');
		await again;
		expect(await stored()).toEqual(['a']);
	});
});

describe('removing an offline folder', () => {
	it('keeps files that were also downloaded one by one', async () => {
		const bySync = encodeIdentifier('lib', '/Rock/sync.mp3');
		const byHand = encodeIdentifier('lib', '/Rock/hand.mp3');
		await offline.downloadTracks([track(bySync)]);
		await offline.downloadTrack(track(byHand));
		// Pin the folder without running a real sync.
		get(offline).folders.push({
			id: folderId('lib', '/Rock'),
			libraryId: 'lib',
			path: '/Rock',
			name: 'Rock',
			addedAt: 0
		});
		await offline.removeFolder(folderId('lib', '/Rock'));
		expect(await stored()).toEqual([byHand]);
	});
});
