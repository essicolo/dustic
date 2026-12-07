// Names for the identifiers the profile stores.
//
// Favorites, playlists and history hold only ids, so searching them (offline
// included) needs the titles remembered locally. Files seen while browsing a
// WebDAV folder are recorded too, which is what makes them searchable. All of
// it stays on this device; losing it only costs search matches.

import { writable, get } from 'svelte/store';
import type { Track } from '$lib/types';

export interface IndexEntry {
	id: string;
	title: string;
	artist: string;
	album?: string;
}

const DB_NAME = 'dustic-search-index';
const STORE = 'entries';

export const searchIndex = writable<Map<string, IndexEntry>>(new Map());

let database: Promise<IDBDatabase | null> | null = null;
let loaded: Promise<void> | null = null;

function openDb(): Promise<IDBDatabase | null> {
	database ??= new Promise((resolve) => {
		if (typeof indexedDB === 'undefined') return resolve(null);
		const request = indexedDB.open(DB_NAME, 1);
		request.onupgradeneeded = () => request.result.createObjectStore(STORE, { keyPath: 'id' });
		request.onsuccess = () => resolve(request.result);
		request.onerror = () => resolve(null);
	});
	return database;
}

async function write(mutate: (store: IDBObjectStore) => void): Promise<void> {
	const db = await openDb();
	if (!db) return;
	await new Promise<void>((resolve) => {
		const transaction = db.transaction(STORE, 'readwrite');
		mutate(transaction.objectStore(STORE));
		transaction.oncomplete = () => resolve();
		transaction.onerror = () => resolve();
		transaction.onabort = () => resolve();
	});
}

/** Read the stored entries once; entries added since then take precedence. */
export function loadSearchIndex(): Promise<void> {
	loaded ??= (async () => {
		const db = await openDb();
		if (!db) return;
		const stored = await new Promise<IndexEntry[]>((resolve) => {
			const request = db.transaction(STORE, 'readonly').objectStore(STORE).getAll();
			request.onsuccess = () => resolve(request.result);
			request.onerror = () => resolve([]);
		});
		searchIndex.update((current) => new Map([...stored.map((e) => [e.id, e] as const), ...current]));
	})();
	return loaded;
}

export async function remember(
	tracks: Pick<Track, 'identifier' | 'title' | 'artist' | 'album'>[]
): Promise<void> {
	const known = get(searchIndex);
	const fresh: IndexEntry[] = [];
	for (const { identifier: id, title, artist, album } of tracks) {
		if (!id || !title) continue;
		const old = known.get(id);
		if (old && old.title === title && old.artist === artist && old.album === album) continue;
		fresh.push({ id, title, artist, album });
	}
	if (fresh.length === 0) return;
	searchIndex.update((current) => {
		const next = new Map(current);
		for (const entry of fresh) next.set(entry.id, entry);
		return next;
	});
	await write((store) => fresh.forEach((entry) => store.put(entry)));
}

/** Drop everything listed from a WebDAV library that has been removed. */
export async function forgetLibrary(libraryId: string): Promise<void> {
	const prefix = `wd:${libraryId}:`;
	searchIndex.update((current) => new Map([...current].filter(([id]) => !id.startsWith(prefix))));
	await write((store) => store.delete(IDBKeyRange.bound(prefix, `${prefix}￿`)));
}
