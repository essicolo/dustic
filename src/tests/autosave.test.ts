import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach, vi } from 'vitest';

// The shared test setup's localStorage stores nothing.
const memory = new Map<string, string>();
vi.stubGlobal('localStorage', {
	getItem: (key: string) => memory.get(key) ?? null,
	setItem: (key: string, value: string) => void memory.set(key, value),
	removeItem: (key: string) => void memory.delete(key)
});

const { library } = await import('$lib/stores/library');
const { settings } = await import('$lib/stores/settings');
const { clearStorage, saveToStorage } = await import('$lib/services/persistence');
const { createDefaultProfile } = await import('$lib/services/storage');

const saved = () => JSON.parse(localStorage.getItem('dustic-profile') || 'null');

describe('debounced profile saving', () => {
	beforeEach(async () => {
		vi.useRealTimers();
		await clearStorage();
		library.loadFromProfile({ favorites: [], playlists: {} });
		await saveToStorage(createDefaultProfile());
		// Only the debounce timer: IndexedDB needs the rest of the event loop.
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
	});

	it('keeps a favorite when a setting changes right after it', async () => {
		library.toggleFavorite('a');
		settings.setIaEnabled(false);
		await vi.advanceTimersByTimeAsync(6000);
		expect(saved().favorites.map((f: { id: string }) => f.id)).toEqual(['a']);
		expect(saved().settings.iaEnabled).toBe(false);
	});

	it('writes a pending change when the page is closed', () => {
		settings.setIaEnabled(false);
		window.dispatchEvent(new Event('pagehide'));
		expect(saved().settings.iaEnabled).toBe(false);
	});

	it('does not let a pending change overwrite an explicit save', async () => {
		library.toggleFavorite('old');
		await saveToStorage(createDefaultProfile()); // e.g. a profile import
		window.dispatchEvent(new Event('pagehide'));
		await vi.advanceTimersByTimeAsync(6000);
		expect(saved().favorites).toEqual([]);
	});
});
