<script lang="ts">
	// "Your library", shown above the online results of a search.
	import { onMount } from 'svelte';
	import { base } from '$app/paths';
	import { library } from '$lib/stores/library';
	import { history } from '$lib/stores/history';
	import { settings } from '$lib/stores/settings';
	import { offlineRecords } from '$lib/stores/offline';
	import { searchIndex, loadSearchIndex } from '$lib/services/searchIndex';
	import { searchLocal, unnamedIds, type LocalSources } from '$lib/services/localSearch';
	import { backfillSearchIndex } from '$lib/services/searchBackfill';
	import { toRelativePath } from '$lib/services/webdavLibrary';
	import type { FolderRef } from '$lib/types';
	import AudioCard from './AudioCard.svelte';
	import Icon from './Icon.svelte';
	import { _ } from '$lib/i18n';

	let { query }: { query: string } = $props();

	const PREVIEW = 5;
	const MAX = 50;

	let expanded = $state(false);
	let ready = $state(false);

	let sources: LocalSources = $derived({
		favorites: $library.favorites,
		playlists: $library.playlists,
		history: $history.entries,
		downloads: $offlineRecords,
		index: $searchIndex,
		libraries: $settings.webdavLibraries || []
	});
	// One letter matches nearly everything.
	let hits = $derived(query.trim().length > 1 ? searchLocal(query, sources) : []);
	let shown = $derived(hits.slice(0, expanded ? MAX : PREVIEW));

	onMount(async () => {
		await loadSearchIndex();
		ready = true;
	});

	// Names are fetched only once someone is actually searching.
	$effect(() => {
		if (ready && query.trim().length > 1) void backfillSearchIndex(unnamedIds(sources));
	});

	function folderHref(folder: FolderRef): string {
		const lib = $settings.webdavLibraries?.find((l) => l.id === folder.libraryId);
		const path = lib ? toRelativePath(lib, folder.path) : folder.path;
		return `${base}/library/webdav/${folder.libraryId}?p=${encodeURIComponent(path)}`;
	}
</script>

{#if hits.length > 0}
	<section class="mb-6" data-testid="local-results">
		<h3 class="text-lg font-semibold mb-2">{$_('search.yourLibrary')}</h3>
		<div class="divide-y divide-base-300 border-y border-base-300">
			{#each shown as hit (hit.id)}
				{#if hit.kind === 'audio'}
					<AudioCard item={hit.item} type={hit.type} layout="list">
						<span slot="extra-actions" class="hidden sm:inline text-xs text-base-content/50 mr-2">
							{hit.tags.map((tag) => $_(`search.tag.${tag}`)).join(' · ')}
						</span>
					</AudioCard>
				{:else}
					<a
						class="flex items-center gap-3 px-2 py-3 hover:bg-base-200"
						href={hit.kind === 'playlist'
							? `${base}/library/playlists/${hit.playlistId}`
							: folderHref(hit.folder)}
					>
						<Icon icon={hit.kind === 'playlist' ? 'mdi:playlist-music' : 'mdi:folder-music'} width="24" />
						<span class="flex-1 min-w-0 truncate font-medium">{hit.title}</span>
						<span class="text-xs text-base-content/50">
							{hit.kind === 'playlist'
								? $_('search.playlistTracks', { values: { count: hit.count } })
								: $_('search.folder')}
						</span>
					</a>
				{/if}
			{/each}
		</div>
		{#if hits.length > PREVIEW}
			<button type="button" class="btn btn-ghost btn-sm mt-1" onclick={() => (expanded = !expanded)}>
				{expanded
					? $_('search.showFewer')
					: $_('search.showAll', { values: { count: Math.min(hits.length, MAX) } })}
			</button>
		{/if}
		<h3 class="text-lg font-semibold mt-4">{$_('search.online')}</h3>
	</section>
{/if}
