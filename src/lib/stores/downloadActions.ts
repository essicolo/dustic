// What happens when someone acts on something already downloaded: the shared
// dialog (mounted once, in the root layout) and removal with undo.

import { writable, get } from 'svelte/store';
import { offline, downloadsFor } from './offline';
import { settings } from './settings';
import { notifications } from './notifications';
import type { OfflineTrack, RemovedDownload } from '$lib/services/offlineStorage';

export interface DownloadTarget {
	identifier: string;
	title: string;
	/** Act on every downloaded track of the item. */
	album?: boolean;
}

export type DownloadDialogState =
	/** Options for one item or track; also serves as the removal confirm. */
	| { kind: 'item'; title: string; records: OfflineTrack[] }
	/** Confirmation for a multi-selection. No undo, so it always asks. */
	| { kind: 'bulk'; records: OfflineTrack[]; onRemoved?: () => void };

export const downloadDialog = writable<DownloadDialogState | null>(null);

function recordsFor(target: DownloadTarget): OfflineTrack[] {
	return downloadsFor(get(offline).offlineTracks, target.identifier, target.album);
}

export async function removeWithUndo(identifiers: string[]): Promise<void> {
	let removed: RemovedDownload[];
	try {
		removed = await offline.removeDownloads(identifiers, { undoable: true });
	} catch (error) {
		console.error('Failed to remove download:', error);
		notifications.error('downloads.removeFailed');
		return;
	}
	if (removed.length === 0) return;
	notifications.info(
		'downloads.removed',
		{ count: removed.length },
		{
			labelKey: 'downloads.undo',
			run: () => {
				offline.restoreDownloads(removed).catch((error) => {
					console.error('Failed to restore download:', error);
					notifications.error('downloads.restoreFailed');
				});
			}
		}
	);
}

/** Long press / right click: always show the options. */
export function openDownloadOptions(target: DownloadTarget): void {
	const records = recordsFor(target);
	if (records.length === 0) return;
	downloadDialog.set({ kind: 'item', title: target.title, records });
}

/** Plain click: ask first, unless the user turned that off. */
export function requestRemoveDownload(target: DownloadTarget): void {
	if (settings.get().confirmRemoveDownload !== false) {
		openDownloadOptions(target);
		return;
	}
	const records = recordsFor(target);
	void removeWithUndo(records.map((r) => r.track.identifier));
}
