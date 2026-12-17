// The "Source & rights" dialog: mounted once in the root layout, opened from a
// card's menu or an item page with the track it is about.

import { writable } from 'svelte/store';
import type { Track } from '$lib/types';

export const sourceDialog = writable<Track | null>(null);

export function openSourceDialog(track: Track): void {
	sourceDialog.set(track);
}

/** WebDAV files are the listener's own: there is nothing to look up. */
export function hasSourceInfo(identifier: string | undefined): boolean {
	return !!identifier && !identifier.startsWith('wd:');
}
