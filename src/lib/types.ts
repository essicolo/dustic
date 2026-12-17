// Core types for Dustic

export type TrackSource = 'internetarchive' | 'funkwhale' | 'webdav';

export type FavoriteType = 'track' | 'album' | 'folder';

/** What a 'folder' favorite points at (a WebDAV folder; path is server-absolute). */
export interface FolderRef {
	libraryId: string;
	path: string;
	name: string;
}

export interface FavoriteEntry {
	id: string; // Track identifier or album identifier
	type: FavoriteType;
	addedAt: number; // timestamp
	/** Set for type 'folder'. */
	ref?: FolderRef;
}

export interface Track {
	identifier: string; // IA identifier or fw:<instance>:<id>
	filename: string; // Audio file
	title: string;
	artist: string;
	album?: string;
	date?: string;
	duration?: number; // seconds
	collection: string[];
	genre?: string[]; // from subject tags
	format: string; // mp3, ogg, etc.
	streamUrl: string;
	thumbnailUrl?: string;
	source?: TrackSource; // defaults to 'internetarchive' for backwards compat
	metadata: Record<string, any>; // raw metadata
}

export interface FunkwhaleInstance {
	url: string; // base URL, e.g. https://open.audio
	name: string; // display name
	enabled: boolean;
}

export interface ArchiveItem {
	identifier: string;
	title: string;
	creator?: string;
	[key: string]: any;
	tracks?: Track[];
}

export interface Playlist {
	id: string; // uuid
	name: string;
	description?: string;
	tracks: string[]; // Track identifiers
	created: number; // timestamp
	updated: number;
	thumbnail?: string; // First track's art
}

export interface HistoryEntry {
	trackId: string;
	playedAt: number; // timestamp
	completionRate: number; // 0-1 (did they finish it?)
}

export interface AutoplayRule {
	id: string;
	name: string;
	enabled: boolean;
	weight: number; // 0-100, relative probability
}

export type AudioQuality = 'lowest' | 'medium' | 'best';

export interface WebDAVConfig {
	url: string;
	username: string;
	password: string;
	enabled: boolean;
	autoSyncMinutes: number; // 0 = disabled
	lastSync?: number; // timestamp
}

// A personal music library exposed over WebDAV (Koofr, Nextcloud, pCloud, …).
// Distinct from `WebDAVConfig` which is used for profile sync.
export interface WebDAVLibrary {
	id: string; // uuid
	name: string; // display name
	url: string; // base URL, with or without trailing slash
	username: string;
	password: string; // encrypted via crypto.ts
	rootPath: string; // subfolder inside the WebDAV root, e.g. "/Music"
	enabled: boolean;
}

export interface UserProfile {
	schemaVersion: number; // Storage schema version (only changes on breaking data structure changes)
	exported: number; // Timestamp
	favorites: FavoriteEntry[];
	playlists: Record<string, Playlist>;
	history: HistoryEntry[]; // Last 100
	autoplayRules: AutoplayRule[]; // Custom rule configuration
	settings: {
		volume: number;
		repeat: 'off' | 'one' | 'all';
		audioQuality: AudioQuality; // Audio quality preference for streaming and downloads
		defaultCollection?: string;
		funkwhaleInstances?: FunkwhaleInstance[];
		webdav?: WebDAVConfig;
		webdavLibraries?: WebDAVLibrary[];
		theme?: string; // ThemeId — sync'd via WebDAV profile
		iaEnabled?: boolean; // Internet Archive on/off (defaults true)
		confirmRemoveDownload?: boolean; // Ask before removing a download (defaults true)
	};
	// Player state persistence
	lastPlayedTrack?: Track; // Last track that was playing when app closed
	lastPlayedPosition?: number; // Position in seconds when app closed
}

/** Reuse conditions a search result must meet, per its declared licence. */
export interface RightsFilter {
	/** Any licence that can be read (Creative Commons, public domain…). */
	open?: boolean;
	/** Excludes NonCommercial licences. */
	commercial?: boolean;
	/** Excludes NoDerivatives licences. */
	modify?: boolean;
}

export interface SearchParams {
	/** A search the user typed: order by where the words appear (see ia/ranked.ts). */
	ranked?: boolean;
	query: string;
	collection?: string[];
	/** IA collections to exclude; used where a whitelist would be too narrow. */
	excludeCollection?: string[];
	format?: string[];
	sort?: 'relevance' | 'date' | 'downloads';
	page?: number;
	pageSize?: number;
	contentType?: string; // 'music' | 'podcasts' | 'audiobooks' | 'radio'
	tag?: string; // genre/style tag chosen in the UI
	rights?: RightsFilter;
	subject?: string; // resolved from `tag`: filters IA's subject field
	creator?: string; // Filter by creator/artist name (used for "search by artist")
	sources?: {
		ia?: boolean;
		fw?: boolean;
	};
}

export interface SearchResult {
	items: Track[];
	total: number;
	page: number;
	pageSize: number;
	error?: string; // Specific error (e.g., item is dark/private)
	/**
	 * True number of result pages. For multi-source results this differs
	 * from ceil(total / pageSize): each page drains up to pageSize from
	 * EVERY source, so the page count is governed by the largest source,
	 * not the combined total.
	 */
	pageCount?: number;
}

export interface IASearchResponse {
	response: {
		docs: IADocument[];
		numFound: number;
		start: number;
	};
}

export interface IADocument {
	identifier: string;
	title?: string;
	creator?: string | string[];
	date?: string;
	subject?: string | string[];
	description?: string;
	format?: string | string[];
	collection?: string | string[];
	downloads?: number;
	[key: string]: any;
}

export interface IAMetadataResponse {
	metadata: {
		identifier: string;
		title?: string;
		creator?: string | string[];
		date?: string;
		subject?: string | string[];
		description?: string;
		[key: string]: any;
	};
	files: IAFile[];
}

export interface IAFile {
	name: string;
	format: string;
	size?: string;
	length?: string;
	[key: string]: any;
}
