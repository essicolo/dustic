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

// Load last played track from storage
const storedProfile = loadFromStorageSync();
const initialState: PlayerState = {
	currentTrack: storedProfile?.lastPlayedTrack || null,
	isPlaying: false,
	volume: storedProfile?.settings?.volume || 0.7,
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
				update((state) => ({ ...state, isPlaying: true }));
			});

			element.addEventListener('pause', () => {
				update((state) => ({ ...state, isPlaying: false }));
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
			});

			element.addEventListener('ended', async () => {
				const state = get({ subscribe });
				if (state.repeat === 'one') {
					element.currentTime = 0;
					element.play();
				} else if (state.repeat === 'all' || queue.getNextTrack()) {
					// Auto-play next track from queue
					this.next();
				} else {
					// Queue is empty - use autoplay
					await this.autoplayNext();
				}
			});

			element.addEventListener('error', (e) => {
				const error = element.error;
				console.error('[Player] Audio error:', error?.code, error?.message);
				update((state) => ({ ...state, isLoading: false, isPlaying: false }));

				// Not every media error means the track is broken. MEDIA_ERR_ABORTED
				// (1) is raised whenever load() is interrupted — which play()
				// itself does at its start when switching tracks — and must never
				// count toward the skip logic, or a fast double-click on two cards
				// would skip the second track unplayed.
				if (error?.code === 1) return;

				// MEDIA_ERR_SRC_NOT_SUPPORTED (4): the chosen file's format is not
				// decodable (or the URL 404s). IA items usually ship the same track
				// in several formats; try the next candidate before declaring the
				// track dead. No alternative left → fall through to the skip logic.
				if (error?.code === 4) {
					const state = get({ subscribe });
					const failedSrc = element.currentSrc || '';
					// The fallback list is small and the metadata fetch is cached,
					// so fire-and-forget is fine; the handler itself stays sync.
					alternateStreamUrls(state.currentTrack, failedSrc).then((alts) => {
						if (alts.length === 0) return;
						// The error may belong to a src that has since been replaced.
						if (element.currentSrc && element.currentSrc !== failedSrc) return;
						devLog(`[Player] Trying alternate format (${alts.length} candidates) for`, state.currentTrack?.identifier);
						element.src = alts[0];
						element.load();
						const p = element.play();
						if (p) p.catch(() => {});
					});
					return; // resolved async above; never fall through to skip logic for code 4
				}

				// Auto-skip on playback errors, but stop after MAX_CONSECUTIVE_ERRORS
				if (error?.code === 4 || error?.code === 2) {
					consecutiveErrors++;
					if (consecutiveErrors <= MAX_CONSECUTIVE_ERRORS) {
						devLog(`[Player] Skipping unplayable track (${consecutiveErrors}/${MAX_CONSECUTIVE_ERRORS})...`);
						// Otherwise the track simply does not play and something
						// unrelated starts, with no way to tell why.
						notifications.error('errors.trackWillNotPlay');
						// Use autoplayNext with last successful track as basis,
						// NOT the failed track (which would search for the wrong artist)
						setTimeout(() => this.autoplayNext(), 500);
					} else {
						console.warn('[Player] Too many consecutive errors, stopping playback');
						notifications.error('errors.playbackStopped');
						consecutiveErrors = 0;
					}
				}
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

			element.addEventListener('waiting', () => {});
			element.addEventListener('stalled', () => {});

			// Set initial volume
			element.volume = initialState.volume;

			// If there's a current track from restored state, load it into audio element.
			const currentState = get({ subscribe });
			if (currentState.currentTrack) {
				void loadRestoredTrack(element, currentState.currentTrack);
			}
		},

		// Play a track
		async play(track: Track) {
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

			// Stop the previous track *before* any await. If we don't pause
			// here, the timeupdate listener keeps firing on the old audio
			// during the WebDAV blob fetch (which can take a second or two)
			// and overwrites state.currentTime back to the old track's
			// position. Then when loadedmetadata fires on the new src, the
			// restore-position logic seeks the new track to that old offset.
			try {
				audioElement.pause();
				audioElement.removeAttribute('src');
				audioElement.load();
			} catch {
				// element might not have a src yet — that's fine.
			}

			// Downloaded tracks play from local storage, and are checked first so
			// they play without network even when the card carries no URL.
			// Only the *playback* URL is the session blob: URL: currentTrack
			// keeps its original streamUrl, because it is persisted
			// (lastPlayedTrack) and reused by the download button, and a blob:
			// URL is dead after a reload.
			let offlineUrl: string | null = null;
			try {
				const playable = await offlineStorage.getOfflineTrack(track.identifier);
				if (playToken !== latestPlayToken) return;
				if (playable?.streamUrl.startsWith('blob:')) {
					devLog('[Player] Using offline version:', track.title);
					offlineUrl = playable.streamUrl;
					if (!track.streamUrl || track.streamUrl.startsWith('blob:')) {
						const record = await offlineStorage.getTrack(track.identifier);
						if (playToken !== latestPlayToken) return;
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
					if (playToken !== latestPlayToken) return;
					await new Promise((r) => setTimeout(r, 800));
					if (playToken !== latestPlayToken) return;
					try {
						resolved = await getTrack(track.identifier);
					} catch (retryErr) {
						// Don't throw out of play(): most callers fire-and-forget,
						// and an unhandled rejection would be worse than the toast
						// the fall-through path produces.
						console.warn('[Player] Retry also failed:', retryErr);
					}
				}
				if (playToken !== latestPlayToken) return; // superseded by a newer click
				if (!resolved?.streamUrl) {
					console.warn('[Player] No playable URL for', track.identifier);
					update((state) => ({ ...state, isLoading: false, isPlaying: false }));
					return;
				}
				track = resolved;
			}

			devLog('[Player] Playing:', track.title, track.source || 'ia');

			// Revoke previous blob URL to prevent memory leaks
			if (currentBlobUrl) {
				URL.revokeObjectURL(currentBlobUrl);
				currentBlobUrl = null;
			}

			// WebDAV tracks must be fetched through the auth proxy (POST with
			// credentials in body) and converted to a blob URL before the audio
			// element can play them. Resolve the playable URL BEFORE updating
			// currentTrack, so a failed fetch (e.g. 401) doesn't leave the
			// player pinned to a phantom track that subsequent actions
			// (download, share, favorite) act on.
			let playUrl = offlineUrl || track.streamUrl;
			if (track.source === 'webdav' && !playUrl.startsWith('blob:')) {
				const decoded = decodeIdentifier(track.identifier);
				const library = decoded
					? findLibrary(settings.getWebDAVLibraries(), decoded.libraryId)
					: undefined;
				if (decoded && library) {
					try {
						const blob = await fetchTrackBlob(library, decoded.path);
						if (playToken !== latestPlayToken) {
							// A newer click won while we fetched; don't leak its blob.
							URL.revokeObjectURL(URL.createObjectURL(blob));
							return;
						}
						currentBlobUrl = URL.createObjectURL(blob);
						playUrl = currentBlobUrl;
					} catch (err) {
						console.error('[Player] WebDAV fetch failed:', err);
						update((state) => ({ ...state, isLoading: false, isPlaying: false }));
						return;
					}
				} else {
					console.error('[Player] No WebDAV library for', track.identifier);
					update((state) => ({ ...state, isLoading: false, isPlaying: false }));
					return;
				}
			}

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

			// Update Media Session API for lock screen/notification controls
			if ('mediaSession' in navigator) {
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

				// Set up action handlers for media controls
				navigator.mediaSession.setActionHandler('play', () => this.resume());
				navigator.mediaSession.setActionHandler('pause', () => this.pause());
				navigator.mediaSession.setActionHandler('previoustrack', () => this.previous());
				navigator.mediaSession.setActionHandler('nexttrack', () => this.next());
				navigator.mediaSession.setActionHandler('seekbackward', () => {
					const state = get({ subscribe });
					this.seek(Math.max(0, state.currentTime - 10));
				});
				navigator.mediaSession.setActionHandler('seekforward', () => {
					const state = get({ subscribe });
					this.seek(Math.min(state.duration, state.currentTime + 10));
				});
			}

			// All FW tracks now use /api/fw-listen proxy (local URL, no CORS).
			// IA tracks, blob: URLs, and proxy URLs all just set src directly.
			audioElement.src = playUrl;
			audioElement.currentTime = 0; // Ensure playback starts from beginning

			audioElement.load();
			const playPromise = audioElement.play();
			if (playPromise !== undefined) {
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

			// Preload the next queue track in a detached element so the bytes
			// are already in flight when this track ends — the gap between
			// tracks drops from a network round trip to near zero.
			preloadNextTrack();
		},

		// Resume playback
		resume() {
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
		async next() {
			const nextTrack = queue.next();
			if (nextTrack) {
				this.play(nextTrack);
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
					this.play(first);
					return;
				}
			}

			// Queue empty, try autoplay
			await this.autoplayNext();
		},

		// Get next track via autoplay
		async autoplayNext() {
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
							this.play(addedTrack);
							return;
						}
					}
				}
			} catch (e) {
				console.warn('[Autoplay] Failed:', e);
			}

			update((s) => ({ ...s, isLoading: false, isPlaying: false }));
		},

		// Skip to previous track
		previous() {
			const state = get({ subscribe });

			// If we're more than 3 seconds in, restart current track
			if (state.currentTime > 3) {
				this.seek(0);
				return;
			}

			// Otherwise go to previous track
			const prevTrack = queue.previous();
			if (prevTrack) {
				this.play(prevTrack);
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
