import 'fake-indexeddb/auto';
import { describe, it, expect, vi } from 'vitest';
import { get } from 'svelte/store';
import { searchLocal, unnamedIds, type LocalSources } from '$lib/services/localSearch';
import { searchIndex, remember, forgetLibrary } from '$lib/services/searchIndex';
import { encodeIdentifier } from '$lib/services/webdavLibrary';
import { matchScore } from '$lib/utils/textMatch';
import type { WebDAVLibrary } from '$lib/types';

const nas = { id: 'nas', name: 'NAS', url: 'https://nas/dav', rootPath: '/', enabled: true } as WebDAVLibrary;
const file = encodeIdentifier('nas', '/Satie/Gymnopedie.mp3');

function sources(over: Partial<LocalSources> = {}): LocalSources {
	return {
		favorites: [],
		playlists: {},
		history: [],
		downloads: [],
		index: new Map(),
		libraries: [nas],
		...over
	};
}
const entry = (id: string, title: string, artist = 'x') => [id, { id, title, artist }] as const;

describe('matchScore', () => {
	it('ignores accents, case and punctuation, and needs every word', () => {
		expect(matchScore('gymnopedie', 'Gymnopédie')).toBe(4);
		expect(matchScore('godspeed you black', 'Godspeed You! Black Emperor')).toBe(3);
		expect(matchScore('satie gymno', 'Gymnopédie No. 1', 'Erik Satie')).toBe(1);
		expect(matchScore('satie nocturne', 'Gymnopédie', 'Erik Satie')).toBe(0);
	});
});

describe('searchLocal', () => {
	it('finds favorites and history by name, merging an item seen twice', () => {
		const hits = searchLocal(
			'mono',
			sources({
				favorites: [{ id: 'mono-live', type: 'album', addedAt: 0 }],
				history: [{ trackId: 'mono-live', playedAt: 0, completionRate: 0 }],
				index: new Map([entry('mono-live', 'Mono Live')])
			})
		);
		expect(hits).toHaveLength(1);
		expect(hits[0]).toMatchObject({ type: 'album', tags: ['favorite', 'history'] });
	});

	it('keeps a favorite album apart from its first track', () => {
		const first = { identifier: 'al#0', title: 'Overture', artist: 'x', album: 'Opera' };
		const hits = searchLocal(
			'opera',
			sources({
				downloads: [{ track: first as never, downloadedAt: 0 }],
				favorites: [{ id: 'al', type: 'album', addedAt: 0 }],
				history: [{ trackId: 'al#0', playedAt: 0, completionRate: 0 }],
				index: new Map([entry('al', 'Opera')])
			})
		);
		expect(hits.map((h) => [h.id, h.tags])).toEqual([
			['al', ['favorite']],
			['al#0', ['download', 'history']]
		]);
	});

	it('gives a downloaded track what it needs to play offline', () => {
		const track = { identifier: 'a#0', title: 'Alpha', artist: 'x', streamUrl: 'https://x/a.mp3' };
		const [hit] = searchLocal(
			'alpha',
			sources({ downloads: [{ track: track as never, downloadedAt: 0 }] })
		);
		expect(hit).toMatchObject({ type: 'track', tags: ['download'] });
		expect(hit.kind === 'audio' && hit.item.tracks?.[0].streamUrl).toBe('https://x/a.mp3');
	});

	it('finds WebDAV files, playlists and favorite folders', () => {
		const hits = searchLocal(
			'satie',
			sources({
				index: new Map([entry(file, 'Gymnopedie', 'Satie')]),
				playlists: { p: { id: 'p', name: 'Satie evenings', tracks: [], created: 0, updated: 0 } },
				favorites: [
					{ id: 'f', type: 'folder', addedAt: 0, ref: { libraryId: 'nas', path: '/Satie', name: 'Satie' } }
				]
			})
		);
		expect(hits.map((h) => h.kind).sort()).toEqual(['audio', 'folder', 'playlist']);
	});

	it('hides files of a disabled library', () => {
		const hits = searchLocal(
			'gymnopedie',
			sources({ index: new Map([entry(file, 'Gymnopedie')]), libraries: [{ ...nas, enabled: false }] })
		);
		expect(hits).toEqual([]);
	});

	it('lists the ids that still need a name', () => {
		const ids = unnamedIds(
			sources({
				favorites: [
					{ id: 'unknown', type: 'album', addedAt: 0 },
					{ id: 'known', type: 'album', addedAt: 0 }
				],
				index: new Map([entry('known', 'Known')])
			})
		);
		expect(ids).toEqual(['unknown']);
	});
});

describe('search index', () => {
	it('remembers names and forgets a removed library', async () => {
		await remember([
			{ identifier: file, title: 'Gymnopedie', artist: 'Satie' },
			{ identifier: 'ia-item', title: 'Item', artist: 'x' }
		]);
		expect(get(searchIndex).size).toBe(2);
		await forgetLibrary('nas');
		expect([...get(searchIndex).keys()]).toEqual(['ia-item']);
	});
});
