<script lang="ts">
	import { notifications } from '$lib/stores/notifications';
	import { page } from '$app/stores';
	import { getAllTracks, getItemMetadata } from '$lib/services/internetArchive';
	import { getTrack as fwGetTrack, getAlbumTracks as fwGetAlbumTracks, isFunkwhaleTrack } from '$lib/services/funkwhale';
	import { player } from '$lib/stores/player';
	import { queue } from '$lib/stores/queue';
	import {
		unavailableItems,
		isUnplayableItemError,
		isRestrictedItemError
	} from '$lib/stores/unavailable';
	import { library } from '$lib/stores/library';
	import { offline } from '$lib/stores/offline';
	import type { Track } from '$lib/types';
	import Icon from '@iconify/svelte';
	import AudioCard from '$lib/components/AudioCard.svelte';
	import { onMount } from 'svelte';
	import { shareTrack } from '$lib/utils/share';
	import { openSourceDialog } from '$lib/stores/sourceDialog';
	import { licenseForTrack } from '$lib/utils/license';
	import { goto } from '$app/navigation';
	import { base } from '$app/paths';
	import { browser } from '$app/environment';
	import { _ } from '$lib/i18n';
	import { settings } from '$lib/stores/settings';
	import { isWebDAVTrack } from '$lib/services/webdavLibrary';
	import { trackPageHref } from '$lib/utils/trackLink';

	let itemId = '';
	let tracks: Track[] = [];
	let itemMetadata: any = null;
	let isLoading = false;
	let error = '';
	let isDownloadingAll = false;
	let showPlaylistSelector = false;
	let selectedPlaylistId: string | 'new' = 'new';
	let newPlaylistName = '';
	let newPlaylistDescription = '';

	// Smart back navigation
	function goBack() {
		if (browser && window.history.length > 1) {
			// Use browser history to go back
			window.history.back();
		} else {
			// Fallback to home if no history
			goto(base || '/');
		}
	}

	$: playlists = Object.values($library.playlists).sort((a, b) => b.updated - a.updated);
	$: isFavorite = $library.favorites.some((f) => f.id === itemId);

	$: itemId = $page.params.id || '';

	onMount(() => {
		if (itemId) {
			loadItem();
		}
	});

	$: isFW = isFunkwhaleTrack(itemId);
	// IA licences are per item; a FunkWhale page shows its first track's.
	$: license = tracks[0]
		? licenseForTrack(isFW ? tracks[0] : { identifier: itemId, metadata: itemMetadata ?? {} })
		: null;
	$: licenseLabel =
		license?.kind === 'publicDomain' && license.label === 'Public Domain' ? $_('rights.publicDomain') : license?.label;

	async function loadItem() {
		// A WebDAV file has no item page; links made before the player bar
		// knew that (shares, bookmarks) go to the folder holding it.
		if (isWebDAVTrack(itemId)) {
			goto(`${base}${trackPageHref(itemId, settings.getWebDAVLibraries())}`, { replaceState: true });
			return;
		}
		isLoading = true;
		error = '';

		try {
			if (isFW) {
				// FunkWhale track - fetch track and its album tracks
				const track = await fwGetTrack(itemId);
				if (!track) {
					error = $_('item.trackNotFoundFW');
					return;
				}

				// Build metadata from FW track info
				itemMetadata = {
					title: track.album || track.title,
					creator: track.artist,
					date: track.date,
					identifier: itemId,
					subject: track.genre
				};

				// Try to get album tracks if we have an album ID
				const albumId = track.metadata?.funkwhaleAlbumId;
				const instanceUrl = track.metadata?.funkwhaleInstance;
				if (albumId && instanceUrl) {
					tracks = await fwGetAlbumTracks(instanceUrl, albumId);
				}
				if (tracks.length === 0) {
					tracks = [track];
				}
			} else {
				// Internet Archive item
				const [tracksData, metadata] = await Promise.all([
					getAllTracks(itemId),
					getItemMetadata(itemId)
				]);

				tracks = tracksData;
				itemMetadata = metadata.metadata;
			}

			if (tracks.length === 0) {
				error = $_('item.noAudio');
			} else {
				// Check if URL has a track parameter and auto-play
				const trackParam = $page.url.searchParams.get('track');
				if (trackParam !== null) {
					const trackIndex = parseInt(trackParam, 10);
					if (!isNaN(trackIndex) && trackIndex >= 0 && trackIndex < tracks.length) {
						queue.setQueue(tracks, trackIndex);
						player.play(tracks[trackIndex]);
					}
				}
			}
		} catch (e) {
			console.error('Failed to load item:', e);
			// "Please try again" is wrong advice for an item the archive has
			// removed or darkened — retrying can never help. Say what actually
			// happened, and remember it so the item stops being offered.
			if (isUnplayableItemError(e)) {
				unavailableItems.mark(itemId);
				error = $_(isRestrictedItemError(e) ? 'errors.itemRestricted' : 'errors.itemUnavailable');
			} else {
				error = $_('item.loadError');
			}
		} finally {
			isLoading = false;
		}
	}

	async function playAll() {
		if (tracks.length > 0) {
			queue.setQueue(tracks, 0);
			player.play(tracks[0]);

			// Update URL to include track index
			const url = new URL(window.location.href);
			url.searchParams.set('track', '0');
			goto(url.pathname + url.search, { replaceState: true, noScroll: true });
		}
	}

	function openPlaylistSelector() {
		showPlaylistSelector = true;
		selectedPlaylistId = 'new';
		newPlaylistName = '';
		newPlaylistDescription = '';
	}

	function addAllToPlaylist() {
		if (tracks.length === 0) return;

		let playlistId: string;

		if (selectedPlaylistId === 'new') {
			if (!newPlaylistName.trim()) return;
			playlistId = library.createPlaylist(newPlaylistName.trim(), newPlaylistDescription.trim());
		} else {
			playlistId = selectedPlaylistId;
		}

		// Add all tracks to the playlist
		tracks.forEach(track => {
			library.addToPlaylist(playlistId, track.identifier);
		});

		// Show success message
		notifications.info('item.addedToast', { count: tracks.length });

		// Close selector
		showPlaylistSelector = false;
		selectedPlaylistId = 'new';
		newPlaylistName = '';
		newPlaylistDescription = '';
	}

	async function handleShare(track: Track) {
		const result = await shareTrack(track);
		notifications[result.success ? 'info' : 'error'](result.messageKey);
	}

	function getTotalDuration(): string {
		const total = tracks.reduce((sum, track) => sum + (track.duration || 0), 0);
		const hours = Math.floor(total / 3600);
		const mins = Math.floor((total % 3600) / 60);
		if (hours > 0) {
			return $_('item.durationH', { values: { h: hours, m: mins } });
		}
		return $_('item.durationM', { values: { m: mins } });
	}

	async function downloadAll() {
		if (tracks.length === 0) return;
		isDownloadingAll = true;

		try {
			// Download all tracks sequentially
			for (const track of tracks) {
				await offline.downloadTrack(track);
			}
		} catch (e) {
			console.error('Failed to download all tracks:', e);
			error = $_('item.downloadAllError');
		} finally {
			isDownloadingAll = false;
		}
	}
</script>

<div class="p-4 md:p-8">
	<!-- Back Button -->
	<button on:click={goBack} class="btn btn-ghost btn-sm mb-6">
		<Icon icon="solar:arrow-left-linear" width="20" />
		<span>{$_('common.back')}</span>
	</button>

	{#if error}
		<div class="alert alert-error mb-4">
			<span>{error}</span>
		</div>
	{/if}

	{#if isLoading}
		<div class="flex justify-center items-center py-20">
			<span class="loading loading-spinner loading-lg text-primary"></span>
		</div>
	{:else if itemMetadata && tracks.length > 0}
		<!-- Item Header -->
		<div class="grid grid-cols-1 md:grid-cols-3 gap-6 mb-8">
			<!-- Thumbnail -->
			<div class="md:col-span-1">
				{#if tracks[0].thumbnailUrl}
					<img
						src={tracks[0].thumbnailUrl}
						alt={itemMetadata.title}
						class="w-full aspect-square object-cover rounded-lg shadow-lg bg-base-300"
					/>
				{:else}
					<div
						class="w-full aspect-square flex items-center justify-center bg-base-300 rounded-lg shadow-lg"
					>
						<Icon icon="solar:music-note-bold" width="128" className="text-base-content/30" />
					</div>
				{/if}
			</div>

			<!-- Info -->
			<div class="md:col-span-2 flex flex-col justify-center">
				<h1 class="text-3xl md:text-4xl font-bold mb-3">{itemMetadata.title || $_('common.untitled')}</h1>

				{#if itemMetadata.creator}
					<button
						class="text-xl text-base-content/80 mb-4 hover:text-primary transition-colors text-left"
						on:click={() => {
							const creator = Array.isArray(itemMetadata.creator) ? itemMetadata.creator[0] : itemMetadata.creator;
							goto(`${base}/search?q=creator:"${encodeURIComponent(creator)}"`);
						}}
						title={$_('item.searchMoreByArtist')}
					>
						{Array.isArray(itemMetadata.creator) ? itemMetadata.creator.join(', ') : itemMetadata.creator}
					</button>
				{/if}

				<!-- Stats -->
				<div class="flex flex-wrap gap-4 mb-4 text-sm text-base-content/70">
					<div class="flex items-center gap-2">
						<Icon icon="solar:music-library-2-bold" width="16" />
						<span>{$_('item.trackCount', { values: { count: tracks.length } })}</span>
					</div>
					<div class="flex items-center gap-2">
						<Icon icon="solar:clock-circle-bold" width="16" />
						<span>{getTotalDuration()}</span>
					</div>
					{#if itemMetadata.date}
						<div class="flex items-center gap-2">
							<Icon icon="solar:calendar-bold" width="16" />
							<span>{itemMetadata.date}</span>
						</div>
					{/if}
					{#if licenseLabel}
						<button
							type="button"
							class="flex items-center gap-2 hover:text-primary transition-colors"
							on:click={() => openSourceDialog(tracks[0])}
							title={$_('rights.menu')}
							data-testid="item-license"
						>
							<Icon icon="solar:copyright-linear" width="16" />
							<span>{licenseLabel}</span>
						</button>
					{/if}
					{#if itemMetadata.language}
						<div class="flex items-center gap-2">
							<Icon icon="solar:global-bold" width="16" />
							<span>{Array.isArray(itemMetadata.language) ? itemMetadata.language[0] : itemMetadata.language}</span>
						</div>
					{/if}
				</div>

				<!-- Actions -->
				<div class="flex flex-wrap items-center gap-2">
					<button on:click={playAll} class="btn btn-primary gap-2">
						<Icon icon="solar:play-bold" width="20" />
						<span>{$_('common.playAll')}</span>
					</button>
					<button
						on:click={downloadAll}
						class="btn btn-outline gap-2"
						disabled={isDownloadingAll}
						title={$_('item.downloadAllTitle')}
					>
						{#if isDownloadingAll}
							<span class="loading loading-spinner loading-sm"></span>
							<span>{$_('item.downloading')}</span>
						{:else}
							<Icon icon="solar:download-minimalistic-bold" width="20" />
							<span>{$_('item.downloadAll')}</span>
						{/if}
					</button>
					<button
						on:click={openPlaylistSelector}
						class="btn btn-outline gap-2"
						title={$_('item.addAllToPlaylistTitle')}
					>
						<Icon icon="solar:list-heart-bold" width="20" />
						<span>{$_('item.addAllToPlaylist')}</span>
					</button>
					<button
						on:click={() => library.toggleFavorite(itemId, 'album')}
						class="btn btn-ghost btn-circle"
						title={isFavorite ? $_('player.removeFavorite') : $_('player.addFavorite')}
					>
						<Icon
							icon={isFavorite ? 'solar:heart-bold' : 'solar:heart-linear'}
							class={isFavorite ? 'text-primary' : ''}
							width="24"
						/>
					</button>
					<button
						on:click={() => openSourceDialog(tracks[0])}
						class="btn btn-ghost btn-circle"
						title={$_('rights.menu')}
						aria-label={$_('rights.menu')}
						data-testid="item-source-info"
					>
						<Icon icon="solar:document-text-linear" width="24" />
					</button>
					<button
						on:click={() => handleShare(tracks[0])}
						class="btn btn-ghost btn-circle"
						title={$_('item.share')}
					>
						<Icon icon="solar:share-linear" width="24" />
					</button>
					{#if isFW}
					{@const parts = itemId.split(':')}
					<a
						href="https://{parts[1]}"
						target="_blank"
						rel="noopener noreferrer"
						class="btn btn-ghost btn-circle"
						title={$_('item.viewOn', { values: { host: parts[1] } })}
					>
						<Icon icon="solar:link-circle-linear" width="24" />
					</a>
				{:else}
					<a
						href="https://archive.org/details/{itemId}"
						target="_blank"
						rel="noopener noreferrer"
						class="btn btn-ghost btn-circle"
						title={$_('item.viewOnIA')}
					>
						<Icon icon="solar:link-circle-linear" width="24" />
					</a>
				{/if}
				</div>

				<!-- Description -->
				{#if itemMetadata.description}
					{@const desc = Array.isArray(itemMetadata.description) ? itemMetadata.description[0] : itemMetadata.description}
					<div class="mt-6 text-sm text-base-content/70 max-w-3xl">
						{#if desc.includes('<') && desc.includes('>')}
							<!-- Render as HTML if it contains HTML tags -->
							<div class="prose prose-sm max-w-none [&>*]:line-clamp-4">
								{@html desc}
							</div>
						{:else}
							<!-- Plain text -->
							<p class="line-clamp-4">{desc}</p>
						{/if}
					</div>
				{/if}

				<!-- Subjects/Tags -->
				{#if itemMetadata.subject}
					{@const subjects = Array.isArray(itemMetadata.subject) ? itemMetadata.subject : [itemMetadata.subject]}
					<div class="flex flex-wrap gap-2 mt-4">
						{#each subjects.slice(0, 10) as subject}
							<button
								class="badge badge-sm hover:bg-base-300 transition-colors cursor-pointer"
								on:click={() => goto(`${base}/search?q=subject:"${encodeURIComponent(subject)}"`)}
								title={$_('item.searchMoreSubject', { values: { subject } })}
							>
								{subject}
							</button>
						{/each}
					</div>
				{/if}
			</div>
		</div>

		<!-- Track List -->
		<div>
			<h2 class="text-xl font-bold mb-4">{$_('item.tracksHeader')}</h2>
			<div class="divide-y divide-base-300 border-y border-base-300">
				{#each tracks as track (track.identifier)}
					<AudioCard
						item={{ ...track, tracks: [track] }}
						type="track"
						layout="list"
					/>
				{/each}
			</div>
		</div>
	{/if}

	<!-- Playlist Selector Modal -->
	{#if showPlaylistSelector}
		<div
			class="fixed inset-0 bg-black/50 z-modal flex items-center justify-center p-4"
			on:click={() => showPlaylistSelector = false}
			on:keydown={(e) => e.key === 'Escape' && (showPlaylistSelector = false)}
			role="button"
			tabindex="-1"
			aria-label={$_('item.closePlaylistSelector')}
		>
			<div
				class="bg-base-200 rounded-lg p-6 max-w-md w-full"
				on:click={(e) => e.stopPropagation()}
				on:keydown={(e) => e.stopPropagation()}
				role="dialog"
				tabindex="-1"
			>
				<h3 class="text-lg font-bold mb-4">{$_('item.dialogTitle', { values: { count: tracks.length } })}</h3>

				<div class="space-y-4">
					<!-- Playlist Selector -->
					<div class="form-control">
						<label class="label" for="playlist-select">
							<span class="label-text">{$_('item.selectPlaylist')}</span>
						</label>
						<select
							id="playlist-select"
							bind:value={selectedPlaylistId}
							class="select select-bordered w-full"
						>
							<option value="new">{$_('item.createNew')}</option>
							{#each playlists as playlist}
								<option value={playlist.id}>{$_('item.existingTracks', { values: { name: playlist.name, count: playlist.tracks.length } })}</option>
							{/each}
						</select>
					</div>

					{#if selectedPlaylistId === 'new'}
						<!-- New Playlist Form -->
						<div class="form-control">
							<label class="label" for="playlist-name">
								<span class="label-text">{$_('item.playlistName')}</span>
							</label>
							<input
								id="playlist-name"
								type="text"
								bind:value={newPlaylistName}
								placeholder={$_('item.playlistNamePlaceholder')}
								class="input input-bordered"
								on:keydown={(e) => e.key === 'Enter' && addAllToPlaylist()}
							/>
						</div>
						<div class="form-control">
							<label class="label" for="playlist-description">
								<span class="label-text">{$_('item.descriptionLabel')}</span>
							</label>
							<input
								id="playlist-description"
								type="text"
								bind:value={newPlaylistDescription}
								placeholder={$_('item.descriptionPlaceholder')}
								class="input input-bordered"
								on:keydown={(e) => e.key === 'Enter' && addAllToPlaylist()}
							/>
						</div>
					{/if}

					<!-- Actions -->
					<div class="flex gap-2 justify-end">
						<button
							on:click={() => showPlaylistSelector = false}
							class="btn btn-ghost"
						>
							{$_('common.cancel')}
						</button>
						<button
							on:click={addAllToPlaylist}
							disabled={selectedPlaylistId === 'new' && !newPlaylistName.trim()}
							class="btn btn-primary"
						>
							{#if selectedPlaylistId === 'new'}
								{$_('item.createAndAdd')}
							{:else}
								{$_('item.addAllToPlaylist')}
							{/if}
						</button>
					</div>
				</div>
			</div>
		</div>
	{/if}

</div>
