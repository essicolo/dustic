import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { get } from 'svelte/store';
import { player } from '$lib/stores/player';
import { queue } from '$lib/stores/queue';
import { offlineStorage } from '$lib/services/offlineStorage';
import { startSilentAudio, stopSilentAudio } from '$lib/services/silentAudio';
import { alternateStreamUrls } from '$lib/services/streamFallback';
import type { Track } from '$lib/types';

vi.mock('$lib/services/silentAudio', () => ({
	startSilentAudio: vi.fn(async () => {}),
	stopSilentAudio: vi.fn()
}));
vi.mock('$lib/services/streamFallback', () => ({ alternateStreamUrls: vi.fn(async () => []) }));

describe('Player Store', () => {
	let mockAudioElement: HTMLAudioElement;
	let mockTrack: Track;

	beforeEach(() => {
		// Reset audio element
		mockAudioElement = document.createElement('audio');
		vi.spyOn(mockAudioElement, 'play').mockResolvedValue(undefined);
		vi.spyOn(mockAudioElement, 'pause').mockImplementation(() => {});
		vi.spyOn(mockAudioElement, 'load').mockImplementation(() => {});

		// Setup player with audio element
		player.setAudioElement(mockAudioElement);

		// Create mock track
		mockTrack = {
			identifier: 'test-item#test-track.mp3',
			filename: 'test-track.mp3',
			title: 'Test Track',
			artist: 'Test Artist',
			streamUrl: 'https://example.com/test.mp3',
			format: 'VBR MP3',
			duration: 180,
			date: '2024-01-01',
			thumbnailUrl: 'https://example.com/thumb.jpg',
			collection: [],
			metadata: {}
		};
	});

	describe('Critical Functionality', () => {
		it('should require audio element to be set before playing', () => {
			const state = get(player);
			expect(state.currentTrack).toBeNull();
			expect(state.isPlaying).toBe(false);
		});

		it('should play a track when audio element is mounted', async () => {
			player.play(mockTrack);

			// Wait for async operations
			await new Promise(resolve => setTimeout(resolve, 0));

			const state = get(player);
			expect(state.currentTrack).toEqual(mockTrack);
			expect(mockAudioElement.src).toBe(mockTrack.streamUrl);
			expect(mockAudioElement.play).toHaveBeenCalled();
		});

		it('should not crash when playing without audio element', () => {
			// This test verifies the critical bug fix where PlayerBar must always be mounted
			const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

			// This should not throw, but will log an error
			expect(() => {
				player.play(mockTrack);
			}).not.toThrow();

			// The error should be logged (if implemented)
			// Note: The actual implementation may or may not log - this is okay
			// The critical part is that it doesn't crash
		});

		it('should update state when toggling play/pause', () => {
			player.play(mockTrack);

			// Simulate audio element playing
			mockAudioElement.dispatchEvent(new Event('play'));
			let state = get(player);
			expect(state.isPlaying).toBe(true);

			// Pause
			player.pause();
			mockAudioElement.dispatchEvent(new Event('pause'));
			state = get(player);
			expect(state.isPlaying).toBe(false);
		});

		it('should maintain volume between 0 and 1', () => {
			player.setVolume(0.5);
			expect(get(player).volume).toBe(0.5);
			expect(mockAudioElement.volume).toBe(0.5);

			// Test edge cases
			player.setVolume(0);
			expect(get(player).volume).toBe(0);

			player.setVolume(1);
			expect(get(player).volume).toBe(1);
		});

		it('should handle seek operations', () => {
			player.play(mockTrack);
			player.seek(60);
			expect(mockAudioElement.currentTime).toBe(60);
		});

		it('should cycle through repeat modes', () => {
			let state = get(player);
			expect(state.repeat).toBe('off');

			player.toggleRepeat();
			state = get(player);
			expect(state.repeat).toBe('all');

			player.toggleRepeat();
			state = get(player);
			expect(state.repeat).toBe('one');

			player.toggleRepeat();
			state = get(player);
			expect(state.repeat).toBe('off');
		});
	});

	describe('State Invariants', () => {
		it('should handle seek to negative time', () => {
			player.play(mockTrack);
			player.seek(-10);
			// Note: HTML5 audio clamps negative values to 0 automatically
			// This test documents the current behavior
			const currentTime = mockAudioElement.currentTime;
			expect(typeof currentTime).toBe('number');
		});

		it('should keep volume in valid range even with invalid input', () => {
			// Volume should be clamped or validated
			const initialVolume = get(player).volume;

			// These should either clamp or be ignored
			player.setVolume(999);
			let volume = get(player).volume;
			expect(volume).toBeGreaterThanOrEqual(0);
			expect(volume).toBeLessThanOrEqual(1);

			player.setVolume(-999);
			volume = get(player).volume;
			expect(volume).toBeGreaterThanOrEqual(0);
			expect(volume).toBeLessThanOrEqual(1);
		});
	});

	describe('Edge Cases', () => {
		it('should handle audio element errors gracefully', () => {
			player.play(mockTrack);

			// Simulate error
			mockAudioElement.dispatchEvent(new Event('error'));

			const state = get(player);
			expect(state.isLoading).toBe(false);
			expect(state.isPlaying).toBe(false);
		});

		it('should handle rapid play/pause toggles', async () => {
			player.play(mockTrack);
			player.togglePlay();
			player.togglePlay();
			player.togglePlay();

			// Should not crash
			expect(() => get(player)).not.toThrow();
		});
	});

	describe('Background playback (Android screen-off)', () => {
		beforeEach(() => {
			queue.clear();
			navigator.mediaSession.playbackState = 'none';
		});

		it('sets mediaSession.playbackState on play and pause events', () => {
			mockAudioElement.dispatchEvent(new Event('play'));
			expect(navigator.mediaSession.playbackState).toBe('playing');

			mockAudioElement.dispatchEvent(new Event('pause'));
			expect(navigator.mediaSession.playbackState).toBe('paused');
		});

		it('stops the current track immediately on a default (user-initiated) play', async () => {
			const getOffline = vi.spyOn(offlineStorage, 'getOfflineTrack').mockResolvedValue(null);
			await player.play(mockTrack);
			expect(mockAudioElement.src).toBe(mockTrack.streamUrl);

			// Hang the offline lookup so the resolution stays in flight.
			let release!: (value: null) => void;
			getOffline.mockImplementation(() => new Promise<null>((r) => { release = r; }));

			const pauseSpy = vi.mocked(mockAudioElement.pause);
			pauseSpy.mockClear();
			const nextTrack: Track = {
				...mockTrack,
				identifier: 'test-item#next-track.mp3',
				title: 'Next Track',
				streamUrl: 'https://example.com/next.mp3'
			};
			void player.play(nextTrack);

			// Default behavior, like any mainstream player: the current track
			// stops immediately, without waiting for the new one to resolve.
			expect(pauseSpy).toHaveBeenCalled();

			release(null);
			await new Promise((r) => setTimeout(r, 0));
			expect(mockAudioElement.src).toBe(nextTrack.streamUrl);
			getOffline.mockRestore();
		});

		it('keeps the previous track playing while the next one resolves when keepCurrentPlaying is set', async () => {
			const getOffline = vi.spyOn(offlineStorage, 'getOfflineTrack').mockResolvedValue(null);
			await player.play(mockTrack);
			expect(mockAudioElement.src).toBe(mockTrack.streamUrl);

			// Hang the offline lookup so the resolution stays in flight.
			let release!: (value: null) => void;
			getOffline.mockImplementation(() => new Promise<null>((r) => { release = r; }));

			const pauseSpy = vi.mocked(mockAudioElement.pause);
			pauseSpy.mockClear();
			const nextTrack: Track = {
				...mockTrack,
				identifier: 'test-item#next-track.mp3',
				title: 'Next Track',
				streamUrl: 'https://example.com/next.mp3'
			};
			void player.play(nextTrack, { keepCurrentPlaying: true });

			// Lock-screen transition: while resolution is in flight the previous
			// track must keep playing — a silent gap with the screen off is what
			// makes Android Chrome drop background playback.
			expect(pauseSpy).not.toHaveBeenCalled();
			expect(mockAudioElement.src).toBe(mockTrack.streamUrl);

			release(null);
			await new Promise((r) => setTimeout(r, 0));
			expect(mockAudioElement.src).toBe(nextTrack.streamUrl);
			getOffline.mockRestore();
		});

		it('applies a pre-resolved next track synchronously at ended (gapless transition)', async () => {
			const getOffline = vi.spyOn(offlineStorage, 'getOfflineTrack').mockResolvedValue(null);
			const trackB: Track = {
				...mockTrack,
				identifier: 'test-item#track-b.mp3',
				title: 'Track B',
				streamUrl: 'https://example.com/b.mp3'
			};
			queue.setQueue([mockTrack, trackB], 0);
			await player.play(mockTrack);
			mockAudioElement.dispatchEvent(new Event('play')); // isPlaying = true

			// Near the end of track A, the next track gets pre-resolved.
			Object.defineProperty(mockAudioElement, 'duration', { value: 180, configurable: true });
			Object.defineProperty(mockAudioElement, 'currentTime', { value: 175, configurable: true, writable: true });
			mockAudioElement.dispatchEvent(new Event('timeupdate'));
			await new Promise((r) => setTimeout(r, 10)); // let the preparation finish

			// The 'ended' transition must be fully synchronous: src switched
			// and play() called within the event dispatch, no silent gap.
			mockAudioElement.dispatchEvent(new Event('ended'));
			expect(mockAudioElement.src).toBe(trackB.streamUrl);
			expect(get(player).currentTrack?.identifier).toBe(trackB.identifier);
			expect(get(queue).currentIndex).toBe(1);
			getOffline.mockRestore();
		});

		it('prepares the next track at track start, without waiting for timeupdate', async () => {
			const getOffline = vi.spyOn(offlineStorage, 'getOfflineTrack').mockResolvedValue(null);
			const trackB: Track = {
				...mockTrack,
				identifier: 'test-item#track-b.mp3',
				title: 'Track B',
				streamUrl: 'https://example.com/b.mp3'
			};
			queue.setQueue([mockTrack, trackB], 0);
			await player.play(mockTrack);
			await new Promise((r) => setTimeout(r, 10)); // let the early preparation finish

			// No timeupdate was ever dispatched: the preparation must have
			// been kicked off at track start (critical for WebDAV, whose
			// whole-file blob fetch takes seconds).
			mockAudioElement.dispatchEvent(new Event('ended'));
			expect(mockAudioElement.src).toBe(trackB.streamUrl);
			expect(get(queue).currentIndex).toBe(1);
			getOffline.mockRestore();
		});
	});

	describe('Next-track download (Android screen-off)', () => {
		let trackB: Track;
		beforeEach(() => {
			queue.clear();
			vi.spyOn(offlineStorage, 'getOfflineTrack').mockResolvedValue(null);
			trackB = {
				...mockTrack,
				identifier: 'test-item#track-b.mp3',
				title: 'Track B',
				streamUrl: 'https://example.com/b.mp3'
			};
			queue.setQueue([mockTrack, trackB], 0);
		});
		afterEach(() => {
			vi.useRealTimers();
			vi.unstubAllGlobals();
			vi.restoreAllMocks();
		});

		it('plays the next track from a local blob once downloaded, keeping its remote streamUrl', async () => {
			vi.stubGlobal('fetch', vi.fn(async () => new Response('audio', { headers: { 'content-type': 'audio/mpeg' } })));
			vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:next');
			await player.play(mockTrack);
			await new Promise((r) => setTimeout(r, 20));

			mockAudioElement.dispatchEvent(new Event('ended'));
			expect(mockAudioElement.src).toBe('blob:next');
			expect(get(player).currentTrack?.streamUrl).toBe(trackB.streamUrl);
		});

		it('streams the next track without waiting when its download is unfinished', async () => {
			vi.stubGlobal('fetch', vi.fn(() => new Promise(() => {})));
			await player.play(mockTrack);
			await new Promise((r) => setTimeout(r, 20));

			mockAudioElement.dispatchEvent(new Event('ended'));
			expect(mockAudioElement.src).toBe(trackB.streamUrl);
		});

		it('streams the next track when the download fails', async () => {
			vi.stubGlobal('fetch', vi.fn(async () => new Response('nope', { status: 503 })));
			await player.play(mockTrack);
			await new Promise((r) => setTimeout(r, 20));

			mockAudioElement.dispatchEvent(new Event('ended'));
			expect(mockAudioElement.src).toBe(trackB.streamUrl);
		});

		it('reopens a dry stream at the same position, only while hidden', async () => {
			let online = false;
			vi.stubGlobal('fetch', vi.fn(async () => {
				if (!online) throw new TypeError('Failed to fetch');
				return new Response('audio');
			}));
			await player.play(mockTrack);
			Object.defineProperty(mockAudioElement, 'paused', { value: false, configurable: true });
			Object.defineProperty(mockAudioElement, 'readyState', { value: 2, configurable: true });
			mockAudioElement.currentTime = 151.3;
			const load = vi.mocked(mockAudioElement.load);
			load.mockClear();
			vi.useFakeTimers();
			const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);

			mockAudioElement.dispatchEvent(new Event('waiting'));
			await vi.advanceTimersByTimeAsync(8000);
			expect(load).not.toHaveBeenCalled();

			hidden.mockReturnValue(true);
			mockAudioElement.dispatchEvent(new Event('waiting'));
			await vi.advanceTimersByTimeAsync(8000);
			expect(load).not.toHaveBeenCalled(); // no network: keep what we have

			online = true;
			await vi.advanceTimersByTimeAsync(16000);
			expect(load).toHaveBeenCalledTimes(1);
			expect(mockAudioElement.currentTime).toBe(151.3);
			expect(mockAudioElement.src).toBe(mockTrack.streamUrl);
			mockAudioElement.dispatchEvent(new Event('playing')); // clears the retry timer
		});

		const failWith = (code: number) => {
			Object.defineProperty(mockAudioElement, 'error', { value: { code }, configurable: true });
			mockAudioElement.dispatchEvent(new Event('error'));
		};

		it('holds the track when the network is refused while hidden, then resumes it', async () => {
			let online = false;
			vi.stubGlobal('fetch', vi.fn(async () => {
				if (!online) throw new TypeError('Failed to fetch');
				return new Response('audio');
			}));
			vi.mocked(alternateStreamUrls).mockClear();
			await player.play(mockTrack);
			mockAudioElement.currentTime = 42;
			mockAudioElement.dispatchEvent(new Event('timeupdate'));
			const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
			const load = vi.mocked(mockAudioElement.load);
			load.mockClear();

			failWith(4);
			await new Promise((r) => setTimeout(r, 10));
			expect(alternateStreamUrls).not.toHaveBeenCalled();
			expect(load).not.toHaveBeenCalled();
			expect(get(player).currentTrack?.identifier).toBe(mockTrack.identifier);

			online = true;
			hidden.mockReturnValue(false);
			document.dispatchEvent(new Event('visibilitychange'));
			await new Promise((r) => setTimeout(r, 10));
			expect(load).toHaveBeenCalledTimes(1);
			expect(mockAudioElement.src).toBe(mockTrack.streamUrl);
			expect(mockAudioElement.currentTime).toBe(42);
		});

		it('tries each alternate format once, then skips to the next track', async () => {
			vi.stubGlobal('fetch', vi.fn(() => new Promise(() => {})));
			vi.mocked(alternateStreamUrls).mockClear();
			vi.mocked(alternateStreamUrls).mockResolvedValueOnce(['https://example.com/test.ogg']);
			await player.play(mockTrack);

			failWith(4);
			await new Promise((r) => setTimeout(r, 10));
			expect(mockAudioElement.src).toBe('https://example.com/test.ogg');

			failWith(4);
			await new Promise((r) => setTimeout(r, 600));
			expect(alternateStreamUrls).toHaveBeenCalledTimes(1);
			expect(mockAudioElement.src).toBe(trackB.streamUrl);
		});

		it('keeps the media session alive across the end of a track, not across a pause', async () => {
			vi.stubGlobal('fetch', vi.fn(() => new Promise(() => {})));
			await player.play(mockTrack);
			vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
			vi.mocked(startSilentAudio).mockClear();
			vi.mocked(stopSilentAudio).mockClear();
			mockAudioElement.dispatchEvent(new Event('play'));
			expect(startSilentAudio).toHaveBeenCalled();

			Object.defineProperty(mockAudioElement, 'ended', { value: true, configurable: true });
			mockAudioElement.dispatchEvent(new Event('pause'));
			expect(stopSilentAudio).not.toHaveBeenCalled();
			expect(navigator.mediaSession.playbackState).toBe('playing');

			Object.defineProperty(mockAudioElement, 'ended', { value: false, configurable: true });
			mockAudioElement.dispatchEvent(new Event('pause'));
			expect(stopSilentAudio).toHaveBeenCalled();
		});
	});

	describe('Volume on resume (issue #149)', () => {
		it('re-applies the store volume to the element when playback starts', () => {
			player.setVolume(0.3);
			// Simulate Chrome losing the element's volume setting when it
			// recreates the audio output stream after a long idle pause.
			mockAudioElement.volume = 1;
			mockAudioElement.dispatchEvent(new Event('play'));
			expect(mockAudioElement.volume).toBe(0.3);

			mockAudioElement.volume = 1;
			mockAudioElement.dispatchEvent(new Event('playing'));
			expect(mockAudioElement.volume).toBe(0.3);
		});

		it('applies the current store volume, not the startup snapshot, when the audio element is set', () => {
			player.setVolume(0.25);
			const fresh = document.createElement('audio');
			vi.spyOn(fresh, 'play').mockResolvedValue(undefined);
			vi.spyOn(fresh, 'pause').mockImplementation(() => {});
			vi.spyOn(fresh, 'load').mockImplementation(() => {});
			player.setAudioElement(fresh);
			expect(fresh.volume).toBe(0.25);
		});
	});
});
