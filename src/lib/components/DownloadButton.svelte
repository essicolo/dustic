<script lang="ts">
	import { createEventDispatcher } from 'svelte';
	import {
		offline,
		downloadQueue,
		isOfflineAvailable,
		downloadCounts,
		itemIdOf
	} from '$lib/stores/offline';
	import { requestRemoveDownload, openDownloadOptions } from '$lib/stores/downloadActions';
	import { notifications } from '$lib/stores/notifications';
	import { longpress } from '$lib/actions/longpress';
	import type { Track, ArchiveItem } from '$lib/types';
	import Icon from '@iconify/svelte';
	import { unifiedGetTrack as getTrack } from '$lib/services/sources';
	import { _ } from '$lib/i18n';

	export let track: Track | ArchiveItem;
	export let size: 'xs' | 'sm' | 'md' = 'sm';
	export let lazy = false;
	export let showLabel = false;
	export let className = '';
	/** Download every track of the item, not just one. */
	export let album = false;
	/** The album's tracks, once the caller has them. */
	export let albumTracks: Track[] = [];
	export let loadAlbumTracks: (() => Promise<Track[]>) | null = null;

	// `done` tells a surrounding menu it can close.
	const dispatch = createEventDispatcher<{ done: void }>();

	let fetching = false;
	let fetchFailed = false;

	$: identifier = album ? itemIdOf(track.identifier) : track.identifier;
	$: title = ('album' in track && album ? track.album : track.title) || track.title || identifier;
	$: target = { identifier, title: String(title), album };

	$: entries = album
		? [...$downloadQueue.values()].filter((e) => itemIdOf(e.trackId) === identifier)
		: [$downloadQueue.get(identifier)].filter((e) => e !== undefined);
	$: pending = entries.filter((e) => e.status === 'queued' || e.status === 'downloading');
	$: failed = entries.find((e) => e.status === 'error');

	$: count = album
		? ($downloadCounts.get(identifier) ?? 0)
		: $isOfflineAvailable(identifier) || entries.some((e) => e.status === 'completed')
			? 1
			: 0;
	$: total = album ? albumTracks.length : 1;
	// With the track list unknown, whatever is stored counts as the download.
	$: complete = count > 0 && count >= total;
	$: partial = album && count > 0 && count < total;

	$: percent = album
		? Math.min(
				99,
				Math.round(((count + pending.reduce((s, e) => s + e.progress / 100, 0)) / (total || 1)) * 100)
			)
		: (pending[0]?.progress ?? 0);
	$: progressText = album && total > 1 ? `${Math.min(count, total)}/${total}` : `${percent}%`;

	$: iconSize = size === 'xs' ? 14 : 16;
	$: buttonClass = `btn btn-${size} btn-ghost ${showLabel ? '' : 'btn-circle'} ${className}`;

	async function handleDownload() {
		if (fetching) return;
		fetching = true;
		fetchFailed = false;
		try {
			if (album && loadAlbumTracks) {
				const tracks = await loadAlbumTracks();
				if (tracks.length === 0) throw new Error('No tracks');
				fetching = false;
				const result = await offline.downloadTracks(tracks, { manual: true });
				if (result.failed > 0) notifications.error('downloads.failed', { count: result.failed });
				return;
			}
			const full = lazy ? await getTrack(track.identifier) : (track as Track);
			if (!full) throw new Error('No track data');
			fetching = false;
			await offline.downloadTrack(full);
		} catch (err) {
			console.error('Failed to fetch track details for download', err);
			fetchFailed = true;
		} finally {
			fetching = false;
		}
	}

	function handleCancel() {
		offline.cancelDownload(identifier, album);
	}

	function handleRemove() {
		requestRemoveDownload(target);
		dispatch('done');
	}

	function handleOptions() {
		openDownloadOptions(target);
		dispatch('done');
	}
</script>

{#if fetching}
	<button type="button" class={buttonClass} disabled title={$_('components.download.preparing')}>
		<span class="loading loading-spinner text-primary"></span>
		{#if showLabel}<span>{$_('components.download.preparingLabel')}</span>{/if}
	</button>
{:else if pending.length > 0}
	<button
		type="button"
		class={buttonClass}
		on:click|stopPropagation={handleCancel}
		title={$_('components.download.cancelTitle', { values: { progress: progressText } })}
		aria-label={showLabel ? undefined : $_('components.download.cancelTitle', { values: { progress: progressText } })}
		data-testid="download-cancel"
	>
		<div class="radial-progress text-xs" style="--value:{percent}; --size:1.5rem; --thickness: 2px;">
			<Icon icon="solar:close-circle-bold" width={iconSize} />
		</div>
		{#if showLabel}<span>{$_('components.download.cancelLabel', { values: { progress: progressText } })}</span>{/if}
	</button>
{:else if failed || fetchFailed}
	<button
		type="button"
		class={buttonClass}
		on:click|stopPropagation={handleDownload}
		title={failed?.error === 'quota' ? $_('components.download.quotaTitle') : $_('components.download.failedTitle')}
	>
		<Icon icon="solar:danger-triangle-linear" width={iconSize} class="text-error" />
		{#if showLabel}<span>{$_('components.download.errorLabel')}</span>{/if}
	</button>
{:else if complete}
	<button
		type="button"
		use:longpress={handleOptions}
		on:click|stopPropagation={handleRemove}
		class={buttonClass}
		title={$_('components.download.downloadedTitle')}
		aria-label={showLabel ? undefined : $_('components.download.downloadedTitle')}
		data-testid="download-done"
	>
		<Icon icon="solar:check-circle-bold" width={iconSize} class="text-success" />
		{#if showLabel}<span>{$_('components.download.removeLabel', { values: { count } })}</span>{/if}
	</button>
{:else}
	<button
		type="button"
		on:click|stopPropagation={handleDownload}
		class={buttonClass}
		title={$_('components.download.forOffline')}
		aria-label={showLabel ? undefined : $_('components.download.forOffline')}
		data-testid="download-start"
	>
		<Icon icon="solar:download-minimalistic-linear" width={iconSize} />
		{#if showLabel}
			<span>
				{total > 1
					? $_('components.download.albumLabel', { values: { count: total } })
					: $_('components.download.downloadLabel')}
			</span>
		{/if}
	</button>
	{#if partial && showLabel}
		<button type="button" on:click|stopPropagation={handleRemove} class={buttonClass}>
			<Icon icon="solar:trash-bin-trash-linear" width={iconSize} />
			<span>{$_('components.download.removeLabel', { values: { count } })}</span>
		</button>
	{/if}
{/if}
