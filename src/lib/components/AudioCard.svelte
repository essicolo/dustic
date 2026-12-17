<script lang="ts">
	import { createEventDispatcher } from 'svelte';
	import { base } from '$app/paths';
	import { goto } from '$app/navigation';
	import Icon from '@iconify/svelte';

	// Stores
	import { library, favoriteIds } from '$lib/stores/library';
	import { queue } from '$lib/stores/queue';
	import { player } from '$lib/stores/player';
	import { notifications } from '$lib/stores/notifications';
	import { isOfflineAvailable, downloadCounts } from '$lib/stores/offline';
	import { requestRemoveDownload, openDownloadOptions } from '$lib/stores/downloadActions';
	import { longpress } from '$lib/actions/longpress';
	import {
		unavailableItems,
		isUnplayableItemError,
		isRestrictedItemError
	} from '$lib/stores/unavailable';

	// Services & Utils
	import { getAllTracks, getThumbnailUrl } from '$lib/services/internetArchive';
	import { unifiedGetTrack as getTrack } from '$lib/services/sources';
	import { shareTrack } from '$lib/utils/share';
	import { openSourceDialog, hasSourceInfo } from '$lib/stores/sourceDialog';
	import { getThumbnailFor } from '$lib/services/thumbnails';
	import { fetchAudioMetadata, type AudioMetadata } from '$lib/services/audioMetadata';
	import { decodeIdentifier as decodeWebDAVIdentifier, findLibrary as findWebDAVLibrary } from '$lib/services/webdavLibrary';
	import { settings } from '$lib/stores/settings';

	// Components
	import DownloadButton from '$lib/components/DownloadButton.svelte';
	import LoadingImage from './LoadingImage.svelte';
	import CoverFallback from './CoverFallback.svelte';

	// Types
	import type { ArchiveItem, Track } from '$lib/types';
	import { isFunkwhaleTrack } from '$lib/services/funkwhale';
	import { _ } from '$lib/i18n';

	// AudioCard accepts either a full Track (FW / WebDAV / loaded IA track)
	// or an ArchiveItem (IA album/listing). ArchiveItem already has an
	// index signature so Track fields like `streamUrl` / `thumbnailUrl` are
	// reachable without casts; we keep one narrow helper to keep TS happy
	// for the optional ones.
	type CardItem = ArchiveItem & Partial<Track>;
	export let item: CardItem;
	export let type: 'album' | 'track' = 'album';
	export let layout: 'tile' | 'list' = 'tile';
	export let compact = false;
	export let showRemoveFromQueue = false;
	export let inQueue = false; // When true, clicking plays at queue index instead of replacing queue
	export let queueIndex: number | undefined = undefined; // Index in queue (when inQueue is true)

	const dispatch = createEventDispatcher();

	let isFetching = false;
	let showPlaylistSelector = false;
	let showActions = false;
	let tracks: Track[] = item.tracks || [];
	let actionsButton: HTMLElement;
	let actionsMenu: HTMLElement;

	// Lists without a key reuse a card for another item. Nothing resolved or
	// opened for the previous one may carry over, or play would start it.
	let shownId = item.identifier;
	$: if (item.identifier !== shownId) {
		shownId = item.identifier;
		tracks = item.tracks || [];
		isFetching = false;
		showActions = false;
		showPlaylistSelector = false;
	}

	// --- Portal Action for Dropdown ---
	function portal(node: HTMLElement) {
		document.body.appendChild(node);
		node.style.display = 'block';

		return {
			destroy() {
				if (node.parentNode) {
					node.parentNode.removeChild(node);
				}
			}
		};
	}

	function positionActionsMenu() {
		if (!actionsButton || !actionsMenu) return;

		const btnRect = actionsButton.getBoundingClientRect();
		const gap = 4;

		// Position vertically below the button
		const top = btnRect.bottom + window.scrollY + gap;
		actionsMenu.style.top = `${top}px`;

		// Force layout so we get the real width
		const menuWidth = actionsMenu.scrollWidth || actionsMenu.offsetWidth || 224;

		// Always try to right-align (menu's right edge = button's right edge)
		const rightEdge = window.innerWidth - btnRect.right;
		const leftEdge = btnRect.right - menuWidth;

		if (leftEdge >= gap) {
			// Right-aligned fits within viewport
			actionsMenu.style.right = `${rightEdge}px`;
			actionsMenu.style.left = 'auto';
		} else {
			// Doesn't fit right-aligned, pin to left edge of viewport
			actionsMenu.style.left = `${gap}px`;
			actionsMenu.style.right = 'auto';
		}
	}

	function openActions() {
		showActions = true;
		setTimeout(positionActionsMenu, 0);
		// The menu names the album's track count; a failure here is reported
		// when the user actually asks for something.
		if (isAlbum && tracks.length === 0) void ensureTracks().catch(() => {});
	}

	function toggleActions(event: MouseEvent) {
		event.stopPropagation();
		if (showActions) showActions = false;
		else openActions();
	}

	// Page-wide listeners exist only while something is open: a results page
	// holds fifty cards.
	function actionsDismiss(node: HTMLElement) {
		const outside = (event: MouseEvent) => {
			const target = event.target as Node;
			if (!node.contains(target) && !actionsButton.contains(target)) showActions = false;
		};
		const escape = (event: KeyboardEvent) => {
			if (event.key === 'Escape') showActions = false;
		};
		const reposition = () => positionActionsMenu();
		document.addEventListener('click', outside, true);
		window.addEventListener('keydown', escape);
		window.addEventListener('scroll', reposition, true);
		window.addEventListener('resize', reposition);
		return {
			destroy() {
				document.removeEventListener('click', outside, true);
				window.removeEventListener('keydown', escape);
				window.removeEventListener('scroll', reposition, true);
				window.removeEventListener('resize', reposition);
			}
		};
	}

	function selectorDismiss(node: HTMLElement) {
		// Bubble phase: the button that toggles the selector stops propagation.
		const outside = (event: MouseEvent) => {
			if (!node.contains(event.target as Node)) showPlaylistSelector = false;
		};
		const escape = (event: KeyboardEvent) => {
			if (event.key === 'Escape') showPlaylistSelector = false;
		};
		document.addEventListener('click', outside);
		window.addEventListener('keydown', escape);
		return {
			destroy() {
				document.removeEventListener('click', outside);
				window.removeEventListener('keydown', escape);
			}
		};
	}


	$: isFavorite = $favoriteIds.has(item.identifier);
	$: playlists = showPlaylistSelector
		? Object.values($library.playlists).sort((a, b) => b.updated - a.updated)
		: [];
	$: isFW = isFunkwhaleTrack(item.identifier);
	$: isWD = item.identifier.startsWith('wd:');
	// An Internet Archive item holding possibly several tracks.
	$: isAlbum = type === 'album' && !isFW && !isWD && !item.identifier.includes('#');
	$: isDownloaded = isAlbum
		? $downloadCounts.has(item.identifier)
		: $isOfflineAvailable(item.identifier);
	$: downloadTarget = { identifier: item.identifier, title: displayTitle, album: isAlbum };

	// WebDAV cards display tags read from the file itself (overriding the
	// path-derived heuristics) and the embedded cover art when present.
	let parsedMeta: AudioMetadata | null = null;
	let fetchedThumb: string | null = null;
	let thumbLookupDone = false;
	let lookedUpId: string | null = null;

	$: displayTitle = (isWD && parsedMeta?.title) || item.title || $_('components.audioCard.untitled');
	$: displayArtist =
		(isWD && parsedMeta?.artist) ||
		item.artist ||
		(item as ArchiveItem).creator ||
		$_('components.audioCard.unknownArtist');
	$: displayAlbum = (isWD && parsedMeta?.album) || item.album || undefined;

	$: thumb = isFW
		? (item.thumbnailUrl || '')
		: isWD
			? parsedMeta?.pictureUrl || fetchedThumb || ''
			: getThumbnailUrl(item.identifier, layout === 'list' ? 'small' : 'default');
	$: sourceName = isFW
		? (item.identifier.split(':')[1] || $_('components.audioCard.sourceFW'))
		: isWD
			? (item.collection?.[0] || $_('components.audioCard.sourceWD'))
			: $_('components.audioCard.sourceIA');

	$: if (isWD && item.identifier !== lookedUpId) {
		lookedUpId = item.identifier;
		parsedMeta = null;
		fetchedThumb = null;
		thumbLookupDone = false;
		void loadWebDAVMetadata(item.identifier);
	}

	async function loadWebDAVMetadata(id: string) {
		const decoded = decodeWebDAVIdentifier(id);
		const library = decoded
			? findWebDAVLibrary(settings.getWebDAVLibraries(), decoded.libraryId)
			: undefined;
		if (!decoded || !library) {
			thumbLookupDone = true;
			return;
		}

		// 1. Read embedded ID3/Vorbis/MP4 tags.
		const meta = await fetchAudioMetadata(id, library, decoded.path);
		if (lookedUpId !== id) return;
		parsedMeta = meta;

		// 2. If no embedded picture, fall back to iTunes with whatever the
		// real tags gave us (more accurate than path heuristics).
		if (!meta?.pictureUrl) {
			const enriched: Track = {
				...(item as Track),
				artist: meta?.artist || item.artist || $_('components.audioCard.unknownArtist'),
				album: meta?.album || item.album,
				title: meta?.title || item.title || $_('components.audioCard.untitled')
			};
			const url = await getThumbnailFor(enriched);
			if (lookedUpId !== id) return;
			fetchedThumb = url;
		}
		thumbLookupDone = true;
	}

	/**
	 * Handle a failure from ensureTracks(). An item the archive no longer
	 * serves is a normal outcome, not a bug: its search document outlives it,
	 * so the row looked playable. Remember it so it stops coming back in
	 * results, and say so rather than failing silently.
	 */
	function reportTrackFailure(error: unknown, fallbackKey: string) {
		console.warn('[AudioCard] Failed for', item.identifier, error);
		if (isUnplayableItemError(error)) {
			unavailableItems.mark(item.identifier);
			notifications.error(
				isRestrictedItemError(error) ? 'errors.itemRestricted' : 'errors.itemUnavailable'
			);
		} else {
			notifications.error(fallbackKey);
		}
	}

	async function ensureTracks(): Promise<Track[]> {
		// A seeded track without a streamUrl is display data (a listing row,
		// a batched search hit), not something that can be played, queued or
		// downloaded. Treat it as absent so it gets resolved properly.
		if (tracks.length > 0 && tracks.every((t) => t.streamUrl)) return tracks;
		const requested = item;
		isFetching = true;
		try {
			let fetchedTracks: Track[] = [];
			if (isFW || isWD) {
				// FW & WebDAV tracks already arrive with full data including
				// streamUrl. Re-fetching loses upload data (FW v2) and incurs
				// extra PROPFIND calls (WebDAV).
				if (item.streamUrl) {
					fetchedTracks = [item as Track];
				} else {
					const track = await getTrack(item.identifier);
					if (track) fetchedTracks = [track];
				}
			} else if (type === 'album') {
				fetchedTracks = await getAllTracks(item.identifier);
			} else {
				const track = await getTrack(item.identifier);
				if (track) fetchedTracks = [track];
			}
			requested.tracks = fetchedTracks; // Cache on the item object
			// The card may show something else by now; the caller still gets
			// what it asked for.
			if (item.identifier === requested.identifier) tracks = fetchedTracks;
			return fetchedTracks;
		} finally {
			if (item.identifier === requested.identifier) isFetching = false;
		}
	}

	async function handlePlay(e?: MouseEvent | KeyboardEvent) {
		e?.stopPropagation();

		// CRITICAL: Unlock iOS audio synchronously BEFORE any await
		// This must happen in the user gesture context
		player.unlockIOSAudio();

		// If this track is in the queue, jump to it instead of replacing the queue
		if (inQueue && queueIndex !== undefined) {
			const track = queue.playAt(queueIndex);
			if (track) {
				player.play(track);
			}
			return;
		}

		// Normal behavior: replace queue with this track/album.
		// ensureTracks() reaches the network, and the archive regularly
		// returns search rows whose metadata has since been removed. Without
		// this catch the rejection escaped the handler and the play button
		// simply did nothing, with the only trace in the console.
		try {
			const tracksToPlay = await ensureTracks();
			if (tracksToPlay?.length > 0) {
				queue.setQueue(tracksToPlay, 0);
				player.play(tracksToPlay[0]);
			} else {
				notifications.error('errors.tracksFailed');
			}
		} catch (error) {
			reportTrackFailure(error, 'errors.playFailed');
		}
	}

	async function handleAddToQueue(e: Event) {
		e.stopPropagation();
		showActions = false;
		try {
			const tracksToAdd = await ensureTracks();
			if (tracksToAdd?.length > 0) {
				queue.addToEnd(tracksToAdd[0]);
			} else {
				notifications.error('errors.tracksFailed');
			}
		} catch (error) {
			reportTrackFailure(error, 'errors.tracksFailed');
		}
	}

	async function handleShare(e: Event) {
		e.stopPropagation();
		showActions = false;
		const tracksToShare = await ensureTracks().catch(() => []);
		if (!tracksToShare?.[0]) {
			notifications.error('errors.tracksFailed');
			return;
		}
		// Sharing from a card used to give no feedback at all; only the
		// page-level share buttons showed a toast.
		const result = await shareTrack(tracksToShare[0]);
		notifications[result.success ? 'info' : 'error'](result.messageKey);
	}

	async function handleSourceInfo(e: Event) {
		e.stopPropagation();
		showActions = false;
		// An album's licence is the item's; its first track stands for it.
		const resolved = await ensureTracks().catch(() => []);
		if (!resolved?.[0]) {
			notifications.error('errors.tracksFailed');
			return;
		}
		openSourceDialog(resolved[0]);
	}

	function handleToggleFavorite(e: Event) {
		e.stopPropagation();
		showActions = false;
		library.toggleFavorite(item.identifier, type === 'album' ? 'album' : 'track');
	}

	function handleAddToPlaylist(e: Event, playlistId: string) {
		e.stopPropagation();
		showActions = false;
		library.addToPlaylist(playlistId, item.identifier);
		showPlaylistSelector = false;
	}

	function handleRemoveFromQueue(e: Event) {
		e.stopPropagation();
		showActions = false;
		dispatch('removeFromQueue');
	}

	function handleNavigate() {
		// IA albums navigate to the album page; everything else (FW, WebDAV,
		// individual tracks) plays directly.
		if (type === 'album' && !isFW && !isWD) {
			goto(`${base}/item/${item.identifier}`);
		} else {
			handlePlay();
		}
	}

	function handleKeyDown(e: KeyboardEvent) {
		// Enter on a button inside the card belongs to that button.
		if (e.key === 'Enter' && e.target === e.currentTarget) {
			e.preventDefault();
			handleNavigate();
		}
		if (e.key === 'Escape') {
			showPlaylistSelector = false;
			showActions = false;
		}
	}

</script>

<!-- Tile keeps the card: a cover, a title and actions genuinely are one
     object, and the surface is what separates it from its neighbours in a
     grid. The list row drops it. Fifty stacked boxes are not a hierarchy,
     they are wallpaper; a row separated by a hairline reads as a list, packs
     more of the archive onto the screen, and lets the artwork be the only
     thing carrying colour. The hairline belongs to the container (divide-y),
     not to the row, so that anything the container groups with a row stays
     visually attached to it. -->
<div
	class="transition-colors duration-200 cursor-pointer group"
	class:offscreen-row={layout === 'list' && !showPlaylistSelector}
	class:card={layout === 'tile'}
	class:bg-base-200={layout === 'tile'}
	class:hover:bg-base-300={layout === 'tile'}
	class:h-full={layout === 'tile'}
	class:flex={layout === 'list'}
	class:items-center={layout === 'list'}
	class:gap-3={layout === 'list'}
	class:hover:bg-base-200={layout === 'list'}
	data-row={layout === 'list' ? '' : undefined}
	on:click={handleNavigate}
	on:keydown={handleKeyDown}
	role="button"
	tabindex="0"
	aria-label={$_('components.audioCard.playAria', { values: { title: item.title } })}
>
	<figure
		class="relative bg-neutral overflow-hidden"
		class:aspect-square={layout === 'tile'}
		class:w-14={layout === 'list'}
		class:h-14={layout === 'list'}
		class:rounded={layout === 'list'}
		class:my-2={layout === 'list'}
		class:ml-2={layout === 'list'}
		class:flex-shrink-0={layout === 'list'}
		use:longpress={openActions}
	>
		{#if isWD && !thumb}
			<!-- WebDAV tracks: pulse while the tag read and the Deezer lookup
			     are still out, then settle on the generated tile if neither
			     produced a cover. Gated on `thumb` (not just `fetchedThumb`)
			     so embedded covers from parsedMeta.pictureUrl actually render
			     — gating on fetchedThumb hid them whenever Deezer was skipped. -->
			{#if thumbLookupDone}
				<CoverFallback seed={item.identifier} className="w-full h-full" />
			{:else}
				<div class="w-full h-full bg-base-300 animate-pulse"></div>
			{/if}
		{:else}
			<LoadingImage
				src={thumb}
				alt={$_('components.audioCard.coverAlt', { values: { title: item.title } })}
				className="w-full h-full object-cover"
				aspectRatio="square"
				fallbackSeed={item.identifier}
			/>
		{/if}
		<div
			class="absolute inset-0 flex items-center justify-center bg-black/50 opacity-0 group-hover:opacity-100 transition-opacity"
		>
			{#if isFetching}
				<span class="loading loading-spinner text-primary"></span>
			{:else}
				<!-- The list row's thumbnail is 56px, so the default 48px
				     circle would all but fill it. -->
				<button
					class="btn btn-primary btn-circle"
					class:btn-sm={compact || layout === 'list'}
					on:click={handlePlay}
					aria-label={$_('components.audioCard.playButtonAria')}
				>
					<Icon icon="solar:play-bold" width={compact || layout === 'list' ? '18' : '28'} />
				</button>
			{/if}
		</div>
		{#if isDownloaded}
			<button
				type="button"
				class="absolute bottom-0.5 left-0.5 z-10 flex rounded-full bg-base-100/90 {layout === 'list'
					? 'p-0.5'
					: 'p-1 before:absolute before:-inset-1.5'}"
				use:longpress={() => openDownloadOptions(downloadTarget)}
				on:click|stopPropagation={() => requestRemoveDownload(downloadTarget)}
				title={$_('components.download.downloadedTitle')}
				aria-label={$_('components.download.downloadedTitle')}
				data-testid="downloaded-badge"
			>
				<Icon icon="solar:check-circle-bold" width="14" class="text-success" />
			</button>
		{/if}
	</figure>

	<div
		class="min-w-0 {layout === 'list'
			? 'flex flex-1 flex-row items-center justify-between gap-2 py-2 pr-2'
			: `card-body flex flex-col ${compact ? 'p-2' : 'p-4'}`}"
	>
		<!-- No max-width in list layout: the action cluster beside it is
		     already flex-shrink-0, so capping the title at 60% only left a
		     dead strip and truncated titles that had room to spare. -->
		<div class="flex-grow min-w-0">
			<h2
				class="card-title {layout === 'list' ? 'truncate' : 'card-title-clamp'} {compact ? 'text-sm' : 'text-base'}"
				title={displayTitle}
			>
				{displayTitle}
			</h2>
			<button
				class="text-sm opacity-70 truncate {compact ? 'text-xs' : 'text-sm'} hover:opacity-100 hover:underline text-left w-full"
				on:click={(e) => {
					e.stopPropagation();
					if (displayArtist && displayArtist !== 'Unknown Artist') {
						goto(`${base}/search?artist=${encodeURIComponent(displayArtist)}`);
					}
				}}
				title={$_('components.audioCard.searchByArtist')}
			>
				{displayArtist}
			</button>
			{#if layout !== 'list' && sourceName && sourceName !== displayArtist}
				<div class="text-xs opacity-50 truncate mt-0.5">{sourceName}</div>
			{/if}
		</div>

		<div
			class="card-actions items-center {layout === 'list'
				? 'flex-shrink-0 flex-nowrap gap-0'
				: 'justify-end mt-auto -mr-1 gap-0'}"
		>
			<slot name="extra-actions" />

			<button
				class="btn btn-ghost btn-circle {compact ? 'btn-xs' : 'btn-sm'}"
				title={$_('components.audioCard.favoriteTitle')}
				on:click={handleToggleFavorite}
				aria-label={isFavorite ? $_('player.removeFavorite') : $_('player.addFavorite')}
			>
				<Icon
					icon={isFavorite ? 'solar:heart-bold' : 'solar:heart-linear'}
					class={isFavorite ? 'text-primary' : ''}
					width="20"
				/>
			</button>

			<div class="relative">
				<button
					bind:this={actionsButton}
					on:click={toggleActions}
					class="btn btn-ghost btn-circle {compact ? 'btn-xs' : 'btn-sm'}"
					title={$_('components.audioCard.moreActions')}
					aria-label={$_('components.audioCard.moreActions')}
				>
					<Icon icon="solar:menu-dots-bold" width="20" />
				</button>

				{#if showActions}
						<div
							use:portal
							bind:this={actionsMenu}
							use:actionsDismiss
							class="fixed z-popover"
						>
							<ul
								class="menu p-2 shadow-2xl bg-base-300 rounded-box min-w-[14rem] w-max max-w-xs"
							>
								<li>
									<div class="flex flex-col items-stretch p-0">
										<DownloadButton
											track={isAlbum ? item : tracks?.[0] || item}
											lazy={!tracks?.length}
											album={isAlbum}
											albumTracks={tracks}
											loadAlbumTracks={ensureTracks}
											on:done={() => (showActions = false)}
											size="sm"
											showLabel={true}
											className="w-full justify-start gap-3 px-4 font-normal normal-case"
										/>
									</div>
								</li>
								<li>
									<button type="button" on:click={handleShare} class="flex items-center w-full text-left">
										<Icon icon="solar:share-linear" width="20" />
										{$_('components.audioCard.share')}
									</button>
								</li>
								{#if hasSourceInfo(item.identifier)}
									<li>
										<button type="button" on:click={handleSourceInfo} class="flex items-center w-full text-left" data-testid="source-info">
											<Icon icon="solar:document-text-linear" width="20" />
											{$_('rights.menu')}
										</button>
									</li>
								{/if}
								<li>
									<button type="button" on:click|stopPropagation={() => (showPlaylistSelector = !showPlaylistSelector)} class="flex items-center w-full text-left">
										<Icon icon="mdi:playlist-plus" width="20" />
										{$_('components.audioCard.addToPlaylist')}
									</button>
								</li>
								<li>
									<button type="button" on:click={handleAddToQueue} class="flex items-center w-full text-left">
										<Icon icon="mdi:playlist-music" width="20" />
										{$_('components.audioCard.addToQueue')}
									</button>
								</li>
								{#if showRemoveFromQueue}
									<li class="border-t border-base-content/10 mt-1 pt-1">
										<button type="button" on:click={handleRemoveFromQueue} class="flex items-center w-full text-left">
											<Icon icon="solar:close-circle-bold" width="20" />
											{$_('components.audioCard.removeFromQueue')}
										</button>
									</li>
								{/if}
							</ul>
						</div>
					{/if}

					{#if showPlaylistSelector}
						<div
							use:selectorDismiss
							class="absolute bottom-full right-0 mb-2 w-48 bg-base-100 rounded-lg shadow-2xl z-popover border border-base-content/10 max-h-60 overflow-y-auto"
						>
							<h3 class="text-xs font-bold p-2 text-base-content/70">{$_('components.audioCard.addToPlaylistHeader')}</h3>
							{#each playlists as p}
								<button
									class="w-full text-left px-3 py-2 hover:bg-base-300 text-sm truncate border-b border-base-content/5"
									on:click={(e) => handleAddToPlaylist(e, p.id)}
								>
									{p.name}
								</button>
							{/each}
							<a
								href="{base}/library/playlists"
								class="block px-3 py-2 text-sm text-primary hover:bg-base-300 font-bold"
							>
								{$_('components.audioCard.newPlaylist')}
							</a>
						</div>
					{/if}
				</div>
		</div>
	</div>
</div>

<style>
	/* Rows scrolled out of view skip layout and paint. Dropped while the
	   playlist selector is open, because containment would clip it. */
	.offscreen-row {
		content-visibility: auto;
		contain-intrinsic-size: auto 72px;
	}

	/* Reserve consistent space for 2-line titles (Change 2): prevents grid jitter
	   when some titles are short and others wrap. */
	.card-title-clamp {
		display: -webkit-box;
		-webkit-line-clamp: 2;
		line-clamp: 2;
		-webkit-box-orient: vertical;
		overflow: hidden;
		text-overflow: ellipsis;
		word-break: break-word;
		min-height: calc(2 * 1.25em);
		line-height: 1.25;
	}
</style>
