// Search over what the user already has: downloads, favorites, playlists,
// history and WebDAV files. No network, so it is instant and works offline.

import type { FavoriteEntry, FolderRef, HistoryEntry, Playlist, Track, WebDAVLibrary } from '$lib/types';
import { identifierVariants, type OfflineTrack } from './offlineStorage';
import type { IndexEntry } from './searchIndex';
import { buildTrack, decodeIdentifier } from './webdavLibrary';
import { matchScore } from '$lib/utils/textMatch';

/** In order of how much a hit from there is likely to be wanted. */
const TAGS = ['download', 'favorite', 'playlist', 'history', 'webdav'] as const;
export type LocalTag = (typeof TAGS)[number];

export interface LocalSources {
	favorites: FavoriteEntry[];
	playlists: Record<string, Playlist>;
	history: HistoryEntry[];
	downloads: OfflineTrack[];
	index: Map<string, IndexEntry>;
	libraries: WebDAVLibrary[];
}

export type LocalHit = { id: string; score: number; tags: LocalTag[] } & (
	| {
			kind: 'audio';
			type: 'track' | 'album';
			item: { identifier: string; title: string; artist: string; album?: string; tracks?: Track[] };
	  }
	| { kind: 'playlist'; playlistId: string; title: string; count: number }
	| { kind: 'folder'; folder: FolderRef; title: string }
);

interface Candidate {
	tags: Set<LocalTag>;
	download?: Track;
	favoriteType?: FavoriteEntry['type'];
}

function collect(sources: LocalSources): Map<string, Candidate> {
	const candidates = new Map<string, Candidate>();
	function add(id: string, tag: LocalTag): Candidate {
		// "foo" and "foo#0" are one track, but a favorite album "foo" is not
		// its first track.
		const key =
			identifierVariants(id).find((v) => {
				const other = candidates.get(v);
				return other && (v === id || other.favoriteType !== 'album');
			}) ?? id;
		let candidate = candidates.get(key);
		if (!candidate) candidates.set(key, (candidate = { tags: new Set() }));
		candidate.tags.add(tag);
		return candidate;
	}
	for (const { track } of sources.downloads) add(track.identifier, 'download').download = track;
	for (const favorite of sources.favorites) {
		if (favorite.type === 'folder') continue;
		if (favorite.type === 'album') {
			const own = candidates.get(favorite.id) ?? { tags: new Set<LocalTag>() };
			own.tags.add('favorite');
			own.favoriteType = 'album';
			candidates.set(favorite.id, own);
		} else {
			add(favorite.id, 'favorite').favoriteType = favorite.type;
		}
	}
	for (const playlist of Object.values(sources.playlists)) {
		for (const id of playlist.tracks) add(id, 'playlist');
	}
	for (const entry of sources.history) add(entry.trackId, 'history');
	for (const id of sources.index.keys()) {
		if (id.startsWith('wd:')) add(id, 'webdav');
	}
	return candidates;
}

function describe(id: string, candidate: Candidate, sources: LocalSources) {
	const decoded = decodeIdentifier(id);
	const library = decoded && sources.libraries.find((l) => l.id === decoded.libraryId);
	// Files of a removed or disabled library only matter if downloaded.
	if (decoded && !library?.enabled && !candidate.download) return null;
	if (candidate.download) return candidate.download;

	const spellings = candidate.favoriteType === 'album' ? [id] : identifierVariants(id);
	const known =
		spellings.map((v) => sources.index.get(v)).find(Boolean) ?? sources.index.get(id.split('#')[0]);
	if (known) return known;
	if (!decoded || !library) return null;
	const name = decoded.path.split('/').filter(Boolean).pop() || decoded.path;
	return buildTrack(library, { type: 'file', name, path: decoded.path });
}

export function searchLocal(query: string, sources: LocalSources): LocalHit[] {
	const hits: LocalHit[] = [];

	for (const [id, candidate] of collect(sources)) {
		const found = describe(id, candidate, sources);
		if (!found) continue;
		const { title, artist, album } = found;
		const score = matchScore(query, title, `${artist} ${album ?? ''}`);
		if (!score) continue;
		const isItem = !id.includes('#') && !id.startsWith('fw:') && !id.startsWith('wd:');
		hits.push({
			id,
			score,
			tags: TAGS.filter((t) => candidate.tags.has(t)),
			kind: 'audio',
			type: candidate.download || !isItem || candidate.favoriteType === 'track' ? 'track' : 'album',
			item: {
				identifier: id,
				title,
				artist,
				album,
				// Seeded so a downloaded track plays without the network.
				tracks: candidate.download ? [candidate.download] : undefined,
				...(candidate.download ?? {})
			}
		});
	}

	for (const playlist of Object.values(sources.playlists)) {
		const score = matchScore(query, playlist.name);
		if (!score) continue;
		hits.push({
			id: `playlist:${playlist.id}`,
			score,
			tags: ['playlist'],
			kind: 'playlist',
			playlistId: playlist.id,
			title: playlist.name,
			count: playlist.tracks.length
		});
	}

	for (const favorite of sources.favorites) {
		if (favorite.type !== 'folder' || !favorite.ref) continue;
		const score = matchScore(query, favorite.ref.name);
		if (!score) continue;
		hits.push({
			id: `folder:${favorite.id}`,
			score,
			tags: ['favorite'],
			kind: 'folder',
			folder: favorite.ref,
			title: favorite.ref.name
		});
	}

	const rank = (hit: LocalHit) => TAGS.indexOf(hit.tags[0]);
	return hits.sort((a, b) => b.score - a.score || rank(a) - rank(b));
}

/** Favorites, playlist entries and history we have no name for yet. */
export function unnamedIds(sources: LocalSources): string[] {
	const ids: string[] = [];
	for (const [id, candidate] of collect(sources)) {
		if (id.startsWith('wd:') || candidate.download) continue;
		if (!describe(id, candidate, sources)) ids.push(id);
	}
	return ids;
}
