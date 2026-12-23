// Player store with audio controls

import { writable, derived, get } from 'svelte/store';
import type { Track } from '$lib/types';
import { queue } from './queue';
import { history } from './history';
import { getNextTrack as getAutoplayTrack } from '$lib/services/autoplay';
import { unifiedGetTrack as getTrack } from '$lib/services/sources';
import { offlineStorage } from '$lib/services/offlineStorage';
import { remember } from '$lib/services/searchIndex';
import { settings } from './settings';
import { notifications } from './notifications';
import { decodeIdentifier, fetchTrackBlob, findLibrary } from '$lib/services/webdavLibrary';
import { loadFromStorageSync, getCachedProfile, scheduleAutoSave } from '$lib/services/persistence';
import { alternateStreamUrls } from '$lib/services/streamFallback';
import { startSilentAudio, stopSilentAudio } from '$lib/services/silentAudio';
import { devLog } from '$lib/utils/logger';

export interface PlayerState {
	currentTrack: Track | null;
	isPlaying: boolean;
	volume: number; // 0-1
	currentTime: number; // seconds
	duration: number; // seconds
	repeat: 'off' | 'one' | 'all';
	shuffle: boolean;
	isLoading: boolean;
}

export interface PlayOptions {
	/**
	 * Keep the current track audible until the new one is ready instead of
	 * stopping it immediately. Used by the lock-screen media session
	 * handlers: with the screen off, a silent gap during resolution makes
	 * Chrome drop the media foreground service and kill the incoming track.
	 * Default (false): stop the current track immediately.
	 */
	keepCurrentPlaying?: boolean;
}

// Load last played track from storage
const storedProfile = loadFromStorageSync();
const initialState: PlayerState = {
	currentTrack: storedProfile?.lastPlayedTrack || null,
	isPlaying: false,
	volume: storedProfile?.settings?.volume ?? 0.7,
	currentTime: storedProfile?.lastPlayedPosition || 0,
	duration: 0,
	repeat: storedProfile?.settings?.repeat || 'off',
	shuffle: false,
	isLoading: false
};

// Create the store
function createPlayerStore() {
	const { subscribe, set, update } = writable<PlayerState>(initialState);

	// Audio element reference (will be set from component)
	let audioElement: HTMLAudioElement | null = null;
	let iosAudioUnlocked = false;
	let currentBlobUrl: string | null = null;
	let consecutiveErrors = 0;
	const MAX_CONSECUTIVE_ERRORS = 3;
	// Position restore only applies to the FIRST track loaded after app
	// open (the one we restore from lastPlayedPosition). Every subsequent
	// user-initiated play() starts from 0.
	let allowPositionRestore = true;
	// Track the last track that actually played successfully, so autoplay
	// can use it as basis instead of a failed track
	let lastSuccessfulTrack: Track | null = null;
	// Monotonic token for play() invocations; see play().
	let latestPlayToken = 0;
	// Removing the download of the playing track must not cut it off.
	offlineStorage.setUrlInUseCheck((url) => audioElement?.src === url);
	// Detached element used to warm the HTTP cache for the upcoming track.
	let preloadElement: HTMLAudioElement | null = null;
	// Pre-resolved next track, so the 'ended' transition can switch src and
	// call play() synchronously. On Android with the screen off, Chrome
	// drops the media foreground service during any silent gap between
	// tracks and freezes the page — which killed background playback at
	// track boundaries (the next track played only its buffered beginning).
	// Resolving the next track's playable URL ahead of time (near the end
	// of the current one) lets the transition happen in a single task.
	// A minute, not a few seconds: the backstop also has to leave time to
	// download the track (see downloadPreparedNext).
	const PREPARE_AHEAD_SECONDS = 60;
	// Larger files (hour-long WAV/FLAC sets) are streamed rather than held.
	const MAX_PREFETCH_BYTES = 150 * 1024 * 1024;
	// Delay before reopening a stream that ran dry with the screen off;
	// doubles on each consecutive attempt.
	const STALL_RECOVERY_MS = 8000;
	let stallTimer: ReturnType<typeof setTimeout> | null = null;
	let stallAttempts = 0;
	// A stream that failed for lack of network, waiting to be reopened.
	let held: { src: string; position: number } | null = null;
	let holdTimer: ReturnType<typeof setTimeout> | null = null;
	let holdAttempts = 0;
	const HOLD_RETRY_MS = 2000;
	const MAX_HOLD_ATTEMPTS = 8; // ~8 minutes with the doubling delay
	// Other encodings of the current track still to try; null = not looked up.
	let alternates: string[] | null = null;
	let preparedNext: {
		track: Track;
		playUrl: string;
		blobUrl: string | null;
		viaAutoplay: boolean;
		downloading?: boolean;
	} | null = null;
	let preparedForCurrent: string | null = null;
	let prepareAttemptedFor: string | null = null;
	let preparingToken = 0;
	let prepareInFlight = false;
	let preparePromise: Promise<void> | null = null;
	// Retry a failed preparation at most this often: a transient network
	// failure (common with the screen off) must not disable preparation
	// for the whole track, but retrying on every timeupdate would hammer
	// a dead network.
	const PREPARE_RETRY_MS = 5000;
	let lastPrepareAttempt = 0;
	let prepareAbort: AbortController | null = null;

	// TEMP-DIAG: always-on diagnostics for on-device debugging of the
	// Android background-playback stop at track boundaries. Visible in the
	// eruda console (?debug=1) and chrome://inspect. Remove before merging
	// the real fix.
	const diag = (...args: unknown[]) =>
		console.warn('[DIAG]', new Date().toISOString().slice(11, 23), ...args);
	const diagSrc = (u: string | null | undefined) => (u ? u.slice(-50) : u);
	let appPauseRequested = false;
	let lifecycleHooked = false;
	const hookLifecycle = () => {
		if (lifecycleHooked || typeof document === 'undefined') return;
		lifecycleHooked = true;
		document.addEventListener('visibilitychange', () => {
			diag('visibilitychange', document.visibilityState);
			if (document.hidden) {
				if (audioElement && !audioElement.paused) keepSessionAlive();
				return;
			}
			stopSilentAudio();
			// Network access is back with the screen: catch up.
			holdAttempts = 0;
			void retryHeld();
			if (preparedNext) void downloadPreparedNext(preparedNext, prepareAbort?.signal);
		});
		document.addEventListener('freeze', () => diag('PAGE FREEZE'));
		document.addEventListener('resume', () => diag('page resume'));
	};

	/**
	 * Warm the browser cache for the next track in the queue. Uses a hidden
	 * audio element with preload="auto"; the browser fetches metadata + the
	 * start of the file, which usually removes the whole load stall when the
	 * track actually starts. Best-effort: any failure is ignored.
	 */
	function preloadNextTrack(): void {
		const next = queue.getNextTrack();
		if (!next?.streamUrl || next.streamUrl.startsWith('blob:')) return;
		try {
			if (!preloadElement) {
				preloadElement = new Audio();
				preloadElement.preload = 'auto';
			}
			if (preloadElement.src !== next.streamUrl) {
				preloadElement.src = next.streamUrl;
			}
		} catch {
			// preloading is an optimisation, never a reason to fail playback
		}
	}

	/** Signal the actual playback state to the OS media session (lock screen). */
	function setPlaybackState(playbackState: MediaSessionPlaybackState): void {
		if ('mediaSession' in navigator) {
			navigator.mediaSession.playbackState = playbackState;
		}
	}

	/**
	 * What would play when the current track ends, mirroring the decision
	 * made by the 'ended' handler and next(): the next queue track, the
	 * repeat-'all' wrap to the top, or autoplay when the queue is done.
	 */
	function peekUpcoming(): { track: Track | null; kind: 'queue' | 'wrap' | 'autoplay' } {
		const state = get({ subscribe });
		const nextInQueue = queue.getNextTrack();
		if (nextInQueue) return { track: nextInQueue, kind: 'queue' };
		if (state.repeat === 'all') {
			const first = get(queue).tracks[0] ?? null;
			if (first) return { track: first, kind: 'wrap' };
		}
		return { track: null, kind: 'autoplay' };
	}

	function clearPreparedNext(): void {
		if (preparedNext?.blobUrl) URL.revokeObjectURL(preparedNext.blobUrl);
		preparedNext = null;
		preparedForCurrent = null;
	}

	interface ResolvedPlay {
		track: Track;
		playUrl: string;
		blobUrl: string | null;
	}

	/**
	 * Resolve the playable URL for a track without touching the audio
	 * element or the player state: offline blob first, then the track's
	 * own streamUrl, then a network resolution, then the WebDAV
	 * authenticated fetch. Shared by play() and by the next-track
	 * preparation. Returns null when the track cannot be played or when
	 * isStale() reports the caller was superseded.
	 */
	async function resolvePlayUrl(
		track: Track,
		isStale: () => boolean,
		signal?: AbortSignal
	): Promise<ResolvedPlay | null> {
		// Downloaded tracks play from local storage, and are checked first so
		// they play without network even when the card carries no URL.
		// Only the *playback* URL is the session blob: URL: the returned
		// track keeps its original streamUrl, because it is persisted
		// (lastPlayedTrack) and reused by the download button, and a blob:
		// URL is dead after a reload.
		let offlineUrl: string | null = null;
		try {
			const playable = await offlineStorage.getOfflineTrack(track.identifier);
			if (isStale()) return null;
			if (playable?.streamUrl.startsWith('blob:')) {
				devLog('[Player] Using offline version:', track.title);
				offlineUrl = playable.streamUrl;
				if (!track.streamUrl || track.streamUrl.startsWith('blob:')) {
					const record = await offlineStorage.getTrack(track.identifier);
					if (isStale()) return null;
					if (record) track = record.track;
				}
			}
		} catch {
			// Offline storage not available, continue with original URL
		}
		// A track restored from an older session may still carry a dead
		// blob: URL; treat it as having no URL so it gets resolved again.
		if (!offlineUrl && track.streamUrl?.startsWith('blob:')) {
			track = { ...track, streamUrl: '' };
		}

		// Some screens build cards from listing data, which carries display
		// metadata but no playable URL (a batched advancedsearch response,
		// for instance, describes the item and not its files). Resolve the
		// real track before touching the audio element: assigning src=''
		// fires an immediate media error, which the error handler reads as
		// "this track is broken" and skips past.
		if (!track.streamUrl && !offlineUrl) {
			// One retry on failure: transient network errors (timeout, 503)
			// are common enough that a single retry fixes most "sometimes
			// doesn't play" cases that aren't actually dead items. The
			// unplayable-item errors rethrown by getTrack are not retried —
			// retrying a dark item can never help.
			let resolved = null;
			try {
				resolved = await getTrack(track.identifier);
			} catch (firstErr) {
				console.warn('[Player] Track resolution failed, retrying once:', firstErr);
				if (isStale()) return null;
				await new Promise((r) => setTimeout(r, 800));
				if (isStale()) return null;
				try {
					resolved = await getTrack(track.identifier);
				} catch (retryErr) {
					// Don't throw out of play(): most callers fire-and-forget,
					// and an unhandled rejection would be worse than the toast
					// the fall-through path produces.
					console.warn('[Player] Retry also failed:', retryErr);
				}
			}
			if (isStale()) return null;
			if (!resolved?.streamUrl) {
				console.warn('[Player] No playable URL for', track.identifier);
				return null;
			}
			track = resolved;
		}

		// WebDAV tracks must be fetched through the auth proxy (POST with
		// credentials in body) and converted to a blob URL before the audio
		// element can play them.
		let playUrl = offlineUrl || track.streamUrl;
		let blobUrl: string | null = null;
		if (track.source === 'webdav' && !playUrl.startsWith('blob:')) {
			const decoded = decodeIdentifier(track.identifier);
			const library = decoded
				? findLibrary(settings.getWebDAVLibraries(), decoded.libraryId)
				: undefined;
			if (decoded && library) {
				try {
					const blob = await fetchTrackBlob(library, decoded.path, undefined, signal);
					if (isStale()) return null;
					blobUrl = URL.createObjectURL(blob);
					playUrl = blobUrl;
				} catch (err) {
					// Superseded or aborted fetches stay quiet.
					if (isStale()) return null;
					console.error('[Player] WebDAV fetch failed:', err);
					return null;
				}
			} else {
				console.error('[Player] No WebDAV library for', track.identifier);
				return null;
			}
		}
		return { track, playUrl, blobUrl };
	}

	/** Set the lock-screen metadata for the track that is starting. */
	function updateMediaSessionMetadata(track: Track): void {
		if (!('mediaSession' in navigator)) return;
		navigator.mediaSession.metadata = new MediaMetadata({
			title: track.title,
			artist: track.artist,
			album: track.date || 'Internet Archive',
			artwork: track.thumbnailUrl
				? [
						{
							src: track.thumbnailUrl,
							sizes: '512x512',
							type: 'image/jpeg'
						}
					]
				: []
		});
	}

	/**
	 * Commit a resolved track to the player state and start playing it.
	 * The src switch and the play() call happen in the same task, so no
	 * silent gap opens between the previous track and this one — critical
	 * for background playback on Android (see preparedNext).
	 */
	function commitAndPlay(track: Track, playUrl: string, blobUrl: string | null): void {
		const el = audioElement;
		if (!el) return;
		diag('commitAndPlay', { title: track.title, url: diagSrc(playUrl), hidden: document.hidden });
		allowPositionRestore = false;
		clearRecovery();
		alternates = null;
		// Any preparation started for the previous track is now stale.
		preparingToken++;
		prepareAbort?.abort();
		prepareAbort = null;
		prepareAttemptedFor = null;

		// Revoke previous blob URL to prevent memory leaks; adopt the new one.
		if (currentBlobUrl) {
			URL.revokeObjectURL(currentBlobUrl);
			currentBlobUrl = null;
		}
		if (blobUrl) currentBlobUrl = blobUrl;

		devLog('[Player] Playing:', track.title, track.source || 'ia');

		update((state) => {
			const newState = {
				...state,
				currentTrack: track,
				currentTime: 0, // Reset position when switching tracks
				isLoading: true
			};
			// Save the new track to profile
			savePlayerState(newState);
			return newState;
		});

		// Add to history when starting to play
		history.addTrack(track.identifier, 0);
		void remember([track]); // so the history can be searched by name

		updateMediaSessionMetadata(track);

		el.src = playUrl;
		el.currentTime = 0; // Ensure playback starts from beginning
		el.load();
		const playPromise = el.play();
		if (playPromise !== undefined) {
			playPromise.then(
				() => diag('play() promise resolved'),
				(error) => diag('play() promise REJECTED', error?.name, error?.message)
			);
			playPromise.catch((error) => {
				console.error('[Player] Play error:', error.message, error.name);
				// Browsers block play() outside a user gesture (NotAllowedError)
				// or when the element has no user-activation yet. The 'play'
				// event never fires, so isPlaying would stay true-less while
				// the spinner keeps spinning. Surface a clear message instead.
				if (error.name === 'NotAllowedError') {
					notifications.error('errors.playBlocked');
				}
				update((state) => ({ ...state, isLoading: false, isPlaying: false }));
			});
		}

		// Start resolving and downloading the next track now, not near the
		// end: it must be complete when this track ends (see
		// earlyPrepareNext and downloadPreparedNext).
		earlyPrepareNext();
	}

	/**
	 * Resolve the playable URL of the track that would play next, ahead of
	 * the current track's end, so the 'ended' transition can apply it
	 * synchronously (gapless). Best-effort: any failure just leaves the
	 * async fallback path in charge.
	 */
	async function prepareNextTrack(token: number, signal?: AbortSignal): Promise<void> {
		const state = get({ subscribe });
		const current = state.currentTrack;
		if (!current) return;
		diag('prepare: start', { for: current.title, hidden: document.hidden });
		const isStale = () => token !== preparingToken;

		const upcoming = peekUpcoming();
		let candidate: Track | null = upcoming.track;
		const viaAutoplay = upcoming.kind === 'autoplay';
		if (viaAutoplay) {
			// Queue is done: autoplay will pick the next track at 'ended'.
			// Pre-run the same lookup so the transition can stay gapless.
			const basis = lastSuccessfulTrack || current;
			try {
				const meta = await getAutoplayTrack(basis);
				if (isStale()) return;
				if (meta) {
					const t = await getTrack(meta.identifier);
					if (isStale()) return;
					if (t?.streamUrl) candidate = t;
				}
			} catch {
				// Autoplay unavailable; the 'ended' fallback will retry.
			}
			if (isStale()) return;
		}
		if (!candidate) return;

		const resolved = await resolvePlayUrl(candidate, isStale, signal);
		diag('prepare: resolution done', { ok: !!resolved, stale: isStale() });
		if (isStale()) {
			if (resolved?.blobUrl) URL.revokeObjectURL(resolved.blobUrl);
			return;
		}
		if (!resolved) return; // unplayable; the 'ended' fallback will skip it

		clearPreparedNext();
		diag('prepare: OK', { next: resolved.track.title });
		preparedNext = {
			track: resolved.track,
			playUrl: resolved.playUrl,
			blobUrl: resolved.blobUrl,
			viaAutoplay
		};
		preparedForCurrent = current.identifier;
		// Not awaited: the stream URL is usable right away, and 'ended' must
		// never wait for a whole file.
		void downloadPreparedNext(preparedNext, signal);
	}

	/**
	 * Download the prepared track in full and swap its stream URL for a
	 * local blob. With the screen off, Chrome on Android plays what a remote
	 * stream has buffered (~2.5 minutes) and then does not fetch the rest
	 * until the page is visible again, so a track started in the background
	 * went silent partway. A blob needs no network at all once playing.
	 * Best-effort: on failure the stream URL stays in place.
	 */
	async function downloadPreparedNext(
		prepared: NonNullable<typeof preparedNext>,
		signal?: AbortSignal
	): Promise<void> {
		if (prepared.playUrl.startsWith('blob:') || prepared.downloading) return;
		prepared.downloading = true;
		try {
			// Low priority: must not starve the track being listened to.
			const response = await fetch(prepared.playUrl, { signal, priority: 'low' });
			const type = response.headers.get('content-type') ?? '';
			const size = Number(response.headers.get('content-length') ?? 0);
			if (!response.ok || type.startsWith('text/') || size > MAX_PREFETCH_BYTES) {
				void response.body?.cancel().catch(() => {});
				throw new Error(`not prefetchable (${response.status}, ${type}, ${size} bytes)`);
			}
			const blob = await response.blob();
			// Consumed or superseded while downloading.
			if (signal?.aborted || preparedNext !== prepared) return;
			prepared.blobUrl = URL.createObjectURL(blob);
			prepared.playUrl = prepared.blobUrl;
			diag('prefetch: complete', { next: prepared.track.title, bytes: blob.size, hidden: document.hidden });
		} catch (err) {
			if (signal?.aborted || preparedNext !== prepared) return;
			diag('prefetch: FAILED, will stream', String(err));
			// At least warm the start of the file.
			preloadNextTrack();
		} finally {
			prepared.downloading = false;
		}
	}

	/** Keep the OS media session active across track changes; see silentAudio. */
	function keepSessionAlive(): void {
		startSilentAudio().then(
			() => diag('silent audio: on'),
			(err) => diag('silent audio: FAILED', err?.name)
		);
	}

	function clearRecovery(): void {
		if (stallTimer) clearTimeout(stallTimer);
		if (holdTimer) clearTimeout(holdTimer);
		stallTimer = holdTimer = null;
		held = null;
		stallAttempts = holdAttempts = 0;
	}

	/** Whether the server answers at all, whatever it answers. */
	async function streamReachable(url: string): Promise<boolean> {
		try {
			const response = await fetch(url, {
				mode: 'no-cors',
				cache: 'no-store',
				signal: AbortSignal.timeout(10_000)
			});
			void response.body?.cancel().catch(() => {});
			// Our service worker reports a dead network as 408 or 503.
			return response.status !== 408 && response.status !== 503;
		} catch {
			return false;
		}
	}

	function reopenStream(src: string, position: number): void {
		const el = audioElement;
		if (!el) return;
		diag('reopening stream', { t: position.toFixed(1), hidden: document.hidden });
		el.src = src;
		el.load();
		el.currentTime = position;
		el.play()?.catch((err) => diag('reopening: play() rejected', err?.name));
	}

	/**
	 * Safety net for tracks that do play from a remote stream: when one runs
	 * dry with the screen off and stays dry, reopen it at the same position
	 * instead of staying silent until the user wakes the phone.
	 */
	function scheduleStallRecovery(): void {
		const el = audioElement;
		if (!el || stallTimer || !document.hidden || el.paused) return;
		const src = el.getAttribute('src');
		if (!src || src.startsWith('blob:')) return;
		const position = el.currentTime;
		const stillDry = () =>
			document.hidden &&
			!el.paused &&
			!el.error &&
			el.getAttribute('src') === src &&
			el.currentTime === position &&
			el.readyState < 3;
		stallTimer = setTimeout(async () => {
			stallTimer = null;
			if (!stillDry()) return;
			stallAttempts++;
			// Without network, reopening would only turn the stall into an error.
			const reachable = await streamReachable(src);
			if (!stillDry()) return;
			diag('stall recovery', { attempt: stallAttempts, reachable });
			if (reachable) reopenStream(src, position);
			scheduleStallRecovery();
		}, STALL_RECOVERY_MS * 2 ** Math.min(stallAttempts, 4));
	}

	/** Wait for the network, then resume the failed stream where it was. */
	function holdForNetwork(src: string): void {
		held = { src, position: get({ subscribe }).currentTime };
		diag('no network: holding track', { t: held.position.toFixed(1) });
		scheduleHeldRetry();
	}

	function scheduleHeldRetry(): void {
		if (holdTimer) clearTimeout(holdTimer);
		holdTimer = setTimeout(() => void retryHeld(), HOLD_RETRY_MS * 2 ** holdAttempts);
	}

	async function retryHeld(): Promise<void> {
		const current = held;
		if (!current) return;
		if (holdTimer) clearTimeout(holdTimer);
		holdTimer = null;
		const reachable = await streamReachable(current.src);
		if (held !== current || audioElement?.getAttribute('src') !== current.src) return;
		if (reachable) {
			held = null;
			reopenStream(current.src, current.position);
		} else if (++holdAttempts < MAX_HOLD_ATTEMPTS) {
			scheduleHeldRetry();
		} else {
			// Give up for now; waking the screen tries again.
			diag('no network: giving up until the page is visible');
			stopSilentAudio();
			setPlaybackState('paused');
			if (!document.hidden) notifications.error('errors.trackWillNotPlay');
		}
	}

	/**
	 * Tell the OS where we are in the track. Chrome cannot work it out by
	 * itself while the silent player is running too.
	 */
	function updatePositionState(): void {
		const el = audioElement;
		if (!el || !('mediaSession' in navigator) || !navigator.mediaSession.setPositionState) return;
		if (!isFinite(el.duration) || el.duration <= 0) return;
		navigator.mediaSession.setPositionState({
			duration: el.duration,
			position: Math.min(el.currentTime, el.duration),
			playbackRate: el.playbackRate || 1
		});
	}

	/**
	 * Start preparing the next track (see prepareNextTrack). Shared by the
	 * early kick-off at track start and the timeupdate backstop. Any
	 * in-flight fetch of a previous preparation is aborted: its result
	 * would be discarded anyway, and WebDAV blobs are whole files.
	 */
	function startPrepare(): void {
		const state = get({ subscribe });
		if (!state.currentTrack) return;
		prepareAbort?.abort();
		prepareAbort = new AbortController();
		prepareInFlight = true;
		prepareAttemptedFor = state.currentTrack.identifier;
		lastPrepareAttempt = Date.now();
		const token = ++preparingToken;
		const signal = prepareAbort.signal;
		const p = prepareNextTrack(token, signal).finally(() => {
			prepareInFlight = false;
			if (preparePromise === p) preparePromise = null;
		});
		preparePromise = p;
	}

	/**
	 * Kick off next-track preparation as soon as a track starts playing
	 * (called from commitAndPlay). WebDAV tracks are downloaded as a whole
	 * blob before they can play — a multi-second fetch. Waiting until the
	 * end of the current track leaves a silent gap long enough for Chrome
	 * to drop the media foreground service with the screen off, which is
	 * what killed background playback. Starting at track start means the
	 * blob is ready long before 'ended'. Autoplay candidates need a network
	 * search and are left to the timeupdate backstop.
	 */
	function earlyPrepareNext(): void {
		const state = get({ subscribe });
		if (state.repeat === 'one' || !state.currentTrack) return;
		const upcoming = peekUpcoming();
		if (upcoming.kind === 'autoplay' || !upcoming.track) return;
		if (prepareInFlight || preparedNext) return;
		startPrepare();
	}

	/**
	 * Backstop: kick off or retry preparation when the current track
	 * approaches its end. Called from 'timeupdate'.
	 */
	function maybePrepareNext(): void {
		const el = audioElement;
		if (!el || !isFinite(el.duration) || el.duration <= 0) return;
		const remaining = el.duration - el.currentTime;
		if (remaining <= 0 || remaining > PREPARE_AHEAD_SECONDS) return;
		const state = get({ subscribe });
		if (!state.isPlaying || state.repeat === 'one' || !state.currentTrack) return;
		if (prepareInFlight) return;
		if (preparedNext && !preparedMatches(preparedNext)) {
			// The queue changed since: prepare the track that will really play.
			clearPreparedNext();
			prepareAttemptedFor = null;
		}
		if (preparedNext && preparedForCurrent === state.currentTrack.identifier) return;
		if (
			prepareAttemptedFor === state.currentTrack.identifier &&
			Date.now() - lastPrepareAttempt < PREPARE_RETRY_MS
		) {
			return;
		}
		startPrepare();
	}

	/** Whether the prepared track is still the one that would play next. */
	function preparedMatches(prepared: NonNullable<typeof preparedNext>): boolean {
		const upcoming = peekUpcoming();
		return prepared.viaAutoplay
			? upcoming.kind === 'autoplay'
			: upcoming.track?.identifier === prepared.track.identifier;
	}

	/**
	 * Apply the pre-resolved next track, if it still matches what would
	 * play now (the queue may have changed since the preparation).
	 * Returns true when the transition was applied synchronously.
	 */
	function tryApplyPreparedNext(): boolean {
		const prepared = preparedNext;
		if (!prepared || !audioElement) return false;
		const upcoming = peekUpcoming();
		const matches = preparedMatches(prepared);
		diag('tryApplyPreparedNext', {
			downloaded: prepared.playUrl.startsWith('blob:'),
			prepared: prepared.track.title,
			upcomingKind: upcoming.kind,
			upcoming: upcoming.track?.title ?? null,
			matches
		});
		if (!matches) {
			clearPreparedNext();
			return false;
		}
		// Consume the preparation; blobUrl ownership moves to currentBlobUrl.
		preparedNext = null;
		preparedForCurrent = null;
		// Advance the queue exactly like next()/autoplayNext() would.
		if (prepared.viaAutoplay) {
			queue.addToEnd(prepared.track);
			queue.next();
		} else if (upcoming.kind === 'queue') {
			queue.next();
		} else {
			queue.playAt(0);
		}
		commitAndPlay(prepared.track, prepared.playUrl, prepared.blobUrl);
		diag('prepared track applied synchronously');
		return true;
	}

	/**
	 * Point the audio element at a track restored from a previous session,
	 * without playing it. Downloaded tracks use their local copy (so the
	 * restored track works offline); others use their remote URL. WebDAV
	 * tracks that aren't downloaded need an authenticated fetch, which is
	 * deferred until the user presses play (see resume()).
	 */
	async function loadRestoredTrack(element: HTMLAudioElement, track: Track): Promise<void> {
		const token = latestPlayToken;
		let src = '';
		try {
			const playable = await offlineStorage.getOfflineTrack(track.identifier);
			if (playable?.streamUrl.startsWith('blob:')) src = playable.streamUrl;
		} catch {
			// offline storage unavailable
		}
		if (!src && track.source !== 'webdav' && track.streamUrl && !track.streamUrl.startsWith('blob:')) {
			src = track.streamUrl;
		}
		// A play() started while we looked things up wins.
		if (!src || token !== latestPlayToken || element.getAttribute('src')) return;
		devLog('[Player] Restoring track on audio element mount:', track.title);
		element.src = src;
		element.load();
	}

	// Helper to save player state (last track and position)
	function savePlayerState(state: PlayerState) {
		const profile = getCachedProfile() || loadFromStorageSync();
		if (!profile) return;

		// Only save if track has changed or position has advanced significantly
		const positionChanged = Math.abs((profile.lastPlayedPosition || 0) - state.currentTime) > 30;
		const trackChanged = profile.lastPlayedTrack?.identifier !== state.currentTrack?.identifier;

		if (trackChanged || positionChanged) {
			profile.lastPlayedTrack = state.currentTrack || undefined;
			profile.lastPlayedPosition = state.currentTime;
			scheduleAutoSave(profile);
		}
	}

	return {
		subscribe,

		// iOS audio unlock - must be called synchronously in a user gesture.
		// Used by AudioCard where an `await` separates the gesture from the
		// actual playTrack call. PlayerBar doesn't need this because
		// togglePlay → resume → play() is already synchronous in the gesture.
		unlockIOSAudio(): void {
			if (iosAudioUnlocked || !audioElement) {
				return;
			}

			iosAudioUnlocked = true;

			const el = audioElement;
			// Calling play() in a user gesture registers the gesture with the browser,
			// unlocking future play() calls even outside gesture context.
			// Pause immediately to prevent any audible playback of a restored track.
			el.play().catch(() => {});
			appPauseRequested = true;
			el.pause();
		},

		// Set the audio element reference
		setAudioElement(element: HTMLAudioElement) {
			audioElement = element;

			// Set up event listeners
			element.addEventListener('loadstart', () => {
				update((state) => ({ ...state, isLoading: true }));
			});

			element.addEventListener('canplay', () => {
				update((state) => ({ ...state, isLoading: false }));
			});

			element.addEventListener('play', () => {
				setPlaybackState('playing');
				appPauseRequested = false;
				diag('event: play', { t: element.currentTime.toFixed(1), src: diagSrc(element.currentSrc) });
				// Re-assert the volume from the store: Chrome on Windows can
				// lose the element's volume setting when it recreates the audio
				// output stream after a long idle pause, which makes resume
				// blast at full volume for a split second (issue #149).
				// Re-applying it here restores the setting as playback restarts.
				element.volume = get({ subscribe }).volume;
				update((state) => ({ ...state, isPlaying: true }));
				if (document.hidden) keepSessionAlive();
			});

			element.addEventListener('seeked', updatePositionState);

			element.addEventListener('playing', () => {
				diag('event: playing', { t: element.currentTime.toFixed(1) });
				clearRecovery();
				updatePositionState();
				// Same re-assert as 'play', timed for when audio actually
				// starts rendering — the output stream is recreated around
				// this moment after an idle suspend.
				element.volume = get({ subscribe }).volume;
			});

			element.addEventListener('pause', () => {
				diag('event: pause', {
					t: element.currentTime.toFixed(1),
					appInitiated: appPauseRequested,
					hidden: document.hidden,
					mediaSessionState: 'mediaSession' in navigator ? navigator.mediaSession.playbackState : 'n/a',
					src: diagSrc(element.currentSrc)
				});
				update((state) => ({ ...state, isPlaying: false }));
				// Reaching the end also fires 'pause', but the next track is
				// about to start: the media session must not go idle.
				if (element.ended) return;
				setPlaybackState('paused');
				stopSilentAudio();
			});

			element.addEventListener('timeupdate', () => {
				update((state) => {
					const newState = {
						...state,
						currentTime: element.currentTime,
						duration: element.duration || 0
					};
					// Save player state periodically (debounced in savePlayerState)
					savePlayerState(newState);
					return newState;
				});
				// Near the end of the track, resolve the next one ahead of
				// time so the 'ended' transition can be gapless.
				maybePrepareNext();
			});

			element.addEventListener('ended', async () => {
				diag('event: ended', {
					prepared: !!preparedNext,
					prepareInFlight: !!preparePromise,
					queueNext: !!queue.getNextTrack(),
					repeat: get({ subscribe }).repeat
				});
				if (get({ subscribe }).repeat === 'one') {
					element.currentTime = 0;
					element.play();
					return;
				}
				// Gapless path: a next track pre-resolved near the end of
				// this one is applied synchronously — no silent gap for
				// Android Chrome to drop the media foreground service during.
				if (tryApplyPreparedNext()) return;
				// A preparation may still be in flight (e.g. a slow WebDAV
				// fetch): wait for it rather than resolving the same track
				// twice. Bail out if a user action superseded us meanwhile.
				const inFlight = preparePromise;
				if (inFlight) {
					const token = preparingToken;
					const playToken = latestPlayToken;
					await inFlight;
					if (token !== preparingToken || playToken !== latestPlayToken) return;
					if (tryApplyPreparedNext()) return;
				}
				const state = get({ subscribe });
				if (state.repeat === 'all' || queue.getNextTrack()) {
					// Auto-play next track from queue
					this.next();
				} else {
					// Queue is empty - use autoplay
					await this.autoplayNext();
				}
			});

			// The track itself cannot be played: move on, but stop after
			// MAX_CONSECUTIVE_ERRORS.
			const skipUnplayable = () => {
				consecutiveErrors++;
				if (consecutiveErrors <= MAX_CONSECUTIVE_ERRORS) {
					devLog(`[Player] Skipping unplayable track (${consecutiveErrors}/${MAX_CONSECUTIVE_ERRORS})...`);
					// Otherwise the track simply does not play and something
					// unrelated starts, with no way to tell why.
					notifications.error('errors.trackWillNotPlay');
					const playToken = latestPlayToken;
					setTimeout(() => {
						if (playToken !== latestPlayToken) return; // the user picked something
						// autoplayNext uses the last successful track as basis, NOT
						// the failed one (which would search for the wrong artist).
						if (queue.getNextTrack()) void this.next();
						else void this.autoplayNext();
					}, 500);
				} else {
					console.warn('[Player] Too many consecutive errors, stopping playback');
					notifications.error('errors.playbackStopped');
					consecutiveErrors = 0;
					stopSilentAudio();
					setPlaybackState('paused');
				}
			};

			element.addEventListener('error', async () => {
				const code = element.error?.code;
				console.error('[Player] Audio error:', code, element.error?.message);
				update((state) => ({ ...state, isLoading: false, isPlaying: false }));

				// Not every media error means the track is broken. MEDIA_ERR_ABORTED
				// (1) is raised whenever load() is interrupted — which
				// commitAndPlay itself does when switching tracks — and must never
				// count toward the skip logic, or a fast double-click on two cards
				// would skip the second track unplayed.
				if (code !== 2 && code !== 4) return;
				// A track merely restored at startup must not start anything.
				if (allowPositionRestore) return;

				const src = element.getAttribute('src') ?? '';
				const track = get({ subscribe }).currentTrack;
				const superseded = () => element.getAttribute('src') !== src || !element.error;

				// Chrome reports a refused connection as a format error too. With
				// the screen off that is the likely cause, and the track is fine:
				// keep it and its position rather than trying other files.
				if (document.hidden && src && !src.startsWith('blob:')) {
					const reachable = await streamReachable(src);
					if (superseded()) return;
					if (!reachable) {
						holdForNetwork(src);
						return;
					}
				}

				// MEDIA_ERR_SRC_NOT_SUPPORTED (4): the chosen file's format is not
				// decodable (or the URL 404s). IA items usually ship the same track
				// in several formats; try each of them once before declaring the
				// track dead.
				if (code === 4) {
					if (!alternates) {
						// A prefetched track plays from a blob: look for alternates
						// of the remote file it was downloaded from.
						const failedFile = src === currentBlobUrl ? track?.streamUrl || src : src;
						const found = await alternateStreamUrls(track, failedFile);
						if (superseded()) return;
						alternates = found;
					}
					const next = alternates.shift();
					if (next) {
						devLog('[Player] Trying alternate format for', track?.identifier);
						element.src = next;
						element.load();
						element.play()?.catch(() => {});
						return;
					}
				}
				skipUnplayable();
			});

			element.addEventListener('loadeddata', () => {
				consecutiveErrors = 0; // Reset on successful load
				// Remember this track as last successful for autoplay fallback
				const state = get({ subscribe });
				if (state.currentTrack) {
					lastSuccessfulTrack = state.currentTrack;
				}
			});

			element.addEventListener('loadedmetadata', () => {
				// Restore the saved position only on the very first track loaded
				// after app open (the lastPlayedTrack from a previous session).
				// All later track switches start at 0.
				const state = get({ subscribe });
				if (
					allowPositionRestore &&
					state.currentTime > 0 &&
					element.currentTime === 0
				) {
					element.currentTime = state.currentTime;
					devLog('[Player] Restored position:', state.currentTime);
				}
				allowPositionRestore = false;
			});

			element.addEventListener('waiting', () => {
				diag('event: waiting (buffer underrun)', { t: element.currentTime.toFixed(1) });
				scheduleStallRecovery();
			});
			element.addEventListener('stalled', () => {
				diag('event: stalled', { t: element.currentTime.toFixed(1) });
				scheduleStallRecovery();
			});
			hookLifecycle();

			// Lock-screen / notification controls. Registered once per element
			// rather than per track: the handlers read the current state when
			// invoked. (Metadata is set per track in commitAndPlay.) Skip
			// requests keep the current track audible until the new one is
			// ready: with the screen off, a silent gap during resolution would
			// make Chrome drop the media foreground service (see PlayOptions).
			if ('mediaSession' in navigator) {
				navigator.mediaSession.setActionHandler('play', () => this.resume());
				navigator.mediaSession.setActionHandler('pause', () => this.pause());
				navigator.mediaSession.setActionHandler('previoustrack', () =>
					this.previous({ keepCurrentPlaying: true })
				);
				navigator.mediaSession.setActionHandler('nexttrack', () =>
					this.next({ keepCurrentPlaying: true })
				);
				navigator.mediaSession.setActionHandler('seekbackward', () => {
					const state = get({ subscribe });
					this.seek(Math.max(0, state.currentTime - 10));
				});
				navigator.mediaSession.setActionHandler('seekforward', () => {
					const state = get({ subscribe });
					this.seek(Math.min(state.duration, state.currentTime + 10));
				});
			}

			// Apply the current store volume, not the startup snapshot: the
			// store may have changed since module load (slider, profile
			// switch), and a remount must not reset the element to a stale
			// volume.
			element.volume = get({ subscribe }).volume;

			// If there's a current track from restored state, load it into audio element.
			const currentState = get({ subscribe });
			if (currentState.currentTrack) {
				void loadRestoredTrack(element, currentState.currentTrack);
			}
		},

		// Play a track
		async play(track: Track, options?: PlayOptions) {
			diag('play() called', {
				title: track.title,
				keepCurrentPlaying: !!options?.keepCurrentPlaying,
				hidden: document.hidden
			});
			if (!audioElement) {
				console.error('[Player] Audio element not set');
				return;
			}
			// User-initiated play always starts at 0.
			allowPositionRestore = false;

			// Every play() call supersedes the previous one. Remember which
			// track this invocation is for: after each await (offline lookup,
			// WebDAV blob fetch) a newer click may already have started, and
			// applying this stale invocation's src afterwards would clobber the
			// newer track — the click "does not play" because its src was
			// replaced a moment later.
			const playToken = ++latestPlayToken;
			// ...and any pre-resolved or in-flight next-track preparation.
			preparingToken++;
			prepareAbort?.abort();
			prepareAbort = null;
			clearPreparedNext();
			prepareAttemptedFor = null;
			clearRecovery();

			// Stop the previous track immediately: picking a track means
			// hearing that track now, like any mainstream player. The one
			// exception is keepCurrentPlaying, used by the lock-screen media
			// session handlers — with the screen off, a silent gap while the
			// new track resolves would make Chrome drop the media foreground
			// service and kill the incoming track (the background-playback
			// bug). Automatic track-end transitions don't need it: they go
			// through the pre-resolved synchronous path (tryApplyPreparedNext).
			//
			// Pausing first also keeps the timeupdate listener from firing on
			// the old audio during a long resolution (WebDAV blob fetch) and
			// overwriting state.currentTime with the old track's position.
			if (!options?.keepCurrentPlaying) {
				try {
					appPauseRequested = true;
					audioElement.pause();
					audioElement.removeAttribute('src');
					audioElement.load();
				} catch {
					// element might not have a src yet — that's fine.
				}
			}

			const isStale = () => playToken !== latestPlayToken;
			const resolved = await resolvePlayUrl(track, isStale);
			if (isStale()) {
				// A newer click won while we resolved; don't leak its blob.
				if (resolved?.blobUrl) URL.revokeObjectURL(resolved.blobUrl);
				return;
			}
			if (!resolved) {
				// Unplayable track: leave the previous one playing if any.
				// The playable URL is resolved BEFORE updating currentTrack, so
				// a failed fetch (e.g. 401) doesn't leave the player pinned to a
				// phantom track that subsequent actions (download, share,
				// favorite) act on.
				update((state) => ({ ...state, isLoading: false }));
				if (audioElement.paused) stopSilentAudio();
				return;
			}
			commitAndPlay(resolved.track, resolved.playUrl, resolved.blobUrl);
		},

		// Resume playback
		resume() {
			diag('resume() called', { hidden: document.hidden });
			if (!audioElement) return;

			// A restored track whose source could not be set up front (WebDAV
			// needing an authenticated fetch, or a remote URL that failed while
			// offline) has nothing to resume: start it properly instead.
			const state = get({ subscribe });
			const src = audioElement.getAttribute('src');
			if (state.currentTrack && (!src || audioElement.error)) {
				this.play(state.currentTrack);
				return;
			}

			audioElement.play().catch((error) => {
				console.error('Resume error:', error);
			});
		},

		// Pause playback
		pause() {
			if (!audioElement) return;
			appPauseRequested = true;
			diag('pause() called by app');
			clearRecovery();
			stopSilentAudio();
			setPlaybackState('paused');
			audioElement.pause();
		},

		// Toggle play/pause
		togglePlay() {
			const state = get({ subscribe });
			if (state.isPlaying) {
				this.pause();
			} else {
				this.resume();
			}
		},

		// Seek to position (in seconds)
		seek(time: number) {
			if (!audioElement) return;
			audioElement.currentTime = time;
		},

		// Set volume (0-1)
		setVolume(volume: number) {
			const clampedVolume = Math.max(0, Math.min(1, volume));
			if (audioElement) {
				audioElement.volume = clampedVolume;
			}
			update((state) => ({ ...state, volume: clampedVolume }));
		},

		// Toggle repeat mode
		toggleRepeat() {
			update((state) => ({
				...state,
				repeat:
					state.repeat === 'off' ? 'all' : state.repeat === 'all' ? 'one' : 'off'
			}));
		},

		// Toggle shuffle
		toggleShuffle() {
			queue.toggleShuffle();
			update((state) => ({ ...state, shuffle: !state.shuffle }));
		},

		// Skip to next track
		async next(options?: PlayOptions) {
			const nextTrack = queue.next();
			if (nextTrack) {
				this.play(nextTrack, options);
				return;
			}

			// End of the queue. Under repeat 'all' that means wrap to the
			// top, which nothing else does: queue.next() stops at the last
			// index, so without this the mode fell through to autoplay and
			// played something the user never queued.
			const state = get({ subscribe });
			if (state.repeat === 'all') {
				const first = queue.playAt(0);
				if (first) {
					this.play(first, options);
					return;
				}
			}

			// Queue empty, try autoplay
			await this.autoplayNext(options);
		},

		// Get next track via autoplay
		async autoplayNext(options?: PlayOptions) {
			const state = get({ subscribe });
			// Use the last successfully played track as basis for autoplay,
			// NOT the current (possibly failed) track. This prevents autoplay
			// from searching for the wrong artist after a playback failure.
			const basisTrack = lastSuccessfulTrack || state.currentTrack;

			update((s) => ({ ...s, isLoading: true }));

			try {
				const nextTrackMeta = await getAutoplayTrack(basisTrack);
				if (nextTrackMeta) {
					const track = await getTrack(nextTrackMeta.identifier);
					if (track && track.streamUrl) {
						queue.addToEnd(track);
						const addedTrack = queue.next();
						if (addedTrack) {
							this.play(addedTrack, options);
							return;
						}
					}
				}
			} catch (e) {
				console.warn('[Autoplay] Failed:', e);
			}

			update((s) => ({ ...s, isLoading: false, isPlaying: false }));
			setPlaybackState('paused');
			stopSilentAudio();
		},

		// Skip to previous track
		previous(options?: PlayOptions) {
			const state = get({ subscribe });

			// If we're more than 3 seconds in, restart current track
			if (state.currentTime > 3) {
				this.seek(0);
				return;
			}

			// Otherwise go to previous track
			const prevTrack = queue.previous();
			if (prevTrack) {
				this.play(prevTrack, options);
			}
		},

		// Play a track and add to queue if not already there
		playNow(track: Track, addToQueue: boolean = true) {
			if (addToQueue) {
				const currentTrack = queue.getCurrentTrack();
				if (!currentTrack || currentTrack.identifier !== track.identifier) {
					queue.addNext(track);
					const nextTrack = queue.getNextTrack();
					if (nextTrack && nextTrack.identifier === track.identifier) {
						queue.next();
					}
				}
			}
			this.play(track);
		},

		// Restore last played track and position (for app startup)
		restoreLastTrack(track: Track, position: number = 0) {
			update((state) => ({
				...state,
				currentTrack: track,
				currentTime: position,
				isPlaying: false
			}));

			// If audio element is available, set the source; the saved
			// position is applied on loadedmetadata.
			if (audioElement) {
				allowPositionRestore = true;
				try {
					appPauseRequested = true;
					audioElement.pause();
					audioElement.removeAttribute('src');
				} catch {
					// no previous source
				}
				void loadRestoredTrack(audioElement, track);
			}
		}
	};
}

export const player = createPlayerStore();

// Derived stores for convenience
export const currentTrack = derived(player, ($player) => $player.currentTrack);
export const isPlaying = derived(player, ($player) => $player.isPlaying);
export const progress = derived(
	player,
	($player) => ($player.duration > 0 ? $player.currentTime / $player.duration : 0)
);
