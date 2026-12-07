<script lang="ts">
	// Every file stored on this device, with filtering and bulk removal.
	import { offline, isInOfflineFolder, sourceOf, type SourceKey } from '$lib/stores/offline';
	import { downloadDialog, requestRemoveDownload, openDownloadOptions } from '$lib/stores/downloadActions';
	import { library } from '$lib/stores/library';
	import { player } from '$lib/stores/player';
	import { queue } from '$lib/stores/queue';
	import { findOrphanedTracks } from '$lib/services/orphanDetection';
	import { formatBytes, type OfflineTrack } from '$lib/services/offlineStorage';
	import { longpress } from '$lib/actions/longpress';
	import Icon from './Icon.svelte';
	import { _ } from '$lib/i18n';

	type Sort = 'newest' | 'largest' | 'title';

	let sort = $state<Sort>('newest');
	let source = $state<'all' | SourceKey>('all');
	let looseOnly = $state(false);
	let selected = $state<string[]>([]);

	/** Downloads that no favorite, playlist or offline folder points to. */
	let loose = $derived(
		new Set(
			findOrphanedTracks(
				$offline.offlineTracks,
				$library.favorites,
				$library.playlists,
				$isInOfflineFolder
			).map((r) => r.track.identifier)
		)
	);

	const compare: Record<Sort, (a: OfflineTrack, b: OfflineTrack) => number> = {
		newest: (a, b) => b.downloadedAt - a.downloadedAt,
		largest: (a, b) => (b.fileSize || 0) - (a.fileSize || 0),
		title: (a, b) => (a.track.title || '').localeCompare(b.track.title || '')
	};

	let visible = $derived(
		$offline.offlineTracks
			.filter((r) => source === 'all' || sourceOf(r.track) === source)
			.filter((r) => !looseOnly || loose.has(r.track.identifier))
			.sort(compare[sort])
	);

	// Only what is on screen can be removed: a filter never hides a selection
	// that the button would still act on.
	let chosen = $derived.by(() => {
		const ids = new Set(selected);
		return visible.filter((r) => ids.has(r.track.identifier));
	});
	let chosenBytes = $derived(chosen.reduce((sum, r) => sum + (r.fileSize || 0), 0));
	let allChosen = $derived(visible.length > 0 && chosen.length === visible.length);

	function toggleAll() {
		selected = allChosen ? [] : visible.map((r) => r.track.identifier);
	}

	function removeChosen() {
		downloadDialog.set({ kind: 'bulk', records: chosen, onRemoved: () => (selected = []) });
	}

	function play(index: number) {
		player.unlockIOSAudio();
		const tracks = visible.map((r) => r.track);
		queue.setQueue(tracks, index);
		player.play(tracks[index]);
	}

	function target(record: OfflineTrack) {
		return { identifier: record.track.identifier, title: record.track.title };
	}
</script>

<section id="downloads" class="border-t border-base-300 pt-6" data-testid="downloads-list">
	<h3 class="text-lg font-semibold mb-3">{$_('downloads.title')}</h3>

	{#if $offline.offlineTracks.length === 0}
		<p class="text-sm text-base-content/50 italic">{$_('downloads.empty')}</p>
	{:else}
		<div class="flex flex-wrap items-center gap-2 mb-2">
			<select class="select select-bordered select-sm" bind:value={sort} aria-label={$_('downloads.sortLabel')}>
				<option value="newest">{$_('downloads.sortNewest')}</option>
				<option value="largest">{$_('downloads.sortLargest')}</option>
				<option value="title">{$_('downloads.sortTitle')}</option>
			</select>
			<select class="select select-bordered select-sm" bind:value={source} aria-label={$_('settings.offline.colSource')}>
				<option value="all">{$_('downloads.allSources')}</option>
				<option value="ia">{$_('settings.offline.source.ia')}</option>
				<option value="funkwhale">{$_('settings.offline.source.funkwhale')}</option>
				<option value="webdav">{$_('settings.offline.source.webdav')}</option>
			</select>
			<label class="flex items-center gap-2 text-sm cursor-pointer">
				<input type="checkbox" class="checkbox checkbox-sm" bind:checked={looseOnly} />
				{$_('downloads.looseOnly')}
			</label>
		</div>

		<div class="flex items-center justify-between gap-2 min-h-8 mb-1">
			<label class="flex items-center gap-2 text-sm cursor-pointer px-1">
				<input
					type="checkbox"
					class="checkbox checkbox-sm"
					checked={allChosen}
					disabled={visible.length === 0}
					onchange={toggleAll}
				/>
				{$_('downloads.selectAll')}
			</label>
			{#if chosen.length > 0}
				<button type="button" class="btn btn-error btn-outline btn-sm" onclick={removeChosen}>
					{$_('downloads.removeSelected', { values: { count: chosen.length, size: formatBytes(chosenBytes) } })}
				</button>
			{/if}
		</div>

		{#if visible.length === 0}
			<p class="text-sm text-base-content/50 italic">{$_('downloads.noMatch')}</p>
		{:else}
			<ul class="max-h-96 overflow-y-auto divide-y divide-base-300 border-y border-base-300">
				{#each visible as record, index (record.track.identifier)}
					<li class="flex items-center gap-2 px-1 py-1.5">
						<input
							type="checkbox"
							class="checkbox checkbox-sm"
							value={record.track.identifier}
							bind:group={selected}
							aria-label={record.track.title}
						/>
						<button
							type="button"
							class="flex-1 min-w-0 text-left hover:underline"
							use:longpress={() => openDownloadOptions(target(record))}
							onclick={() => play(index)}
						>
							<span class="block truncate text-sm">{record.track.title}</span>
							<span class="block truncate text-xs text-base-content/50">
								{record.track.artist} · {formatBytes(record.fileSize || 0)} ·
								{new Date(record.downloadedAt).toLocaleDateString()}
							</span>
						</button>
						<button
							type="button"
							class="btn btn-ghost btn-sm btn-square"
							title={$_('downloads.remove')}
							aria-label={$_('downloads.remove')}
							onclick={() => requestRemoveDownload(target(record))}
						>
							<Icon icon="solar:trash-bin-trash-linear" width="16" />
						</button>
					</li>
				{/each}
			</ul>
		{/if}
	{/if}
</section>
