<script lang="ts">
	import { notifications } from '$lib/stores/notifications';
	import { unifiedSearch as searchAPI, unifiedGetTrack as getTrack } from '$lib/services/sources';
	import { player, currentTrack } from '$lib/stores/player';
	import { queue } from '$lib/stores/queue';
	import { settings } from '$lib/stores/settings';
	import { CONTENT_TYPES, POPULAR_TAGS } from '$lib/utils/constants';
	import { base } from '$app/paths';
	import type { Track, SearchParams } from '$lib/types';
	import Icon from '@iconify/svelte';
	import AudioCard from '$lib/components/AudioCard.svelte';
	import LocalResults from '$lib/components/LocalResults.svelte';
	import { offline } from '$lib/stores/offline';

	import { goto } from '$app/navigation';

	let downloadingIds = new Set<string>();

	async function lazyDownload(identifier: string) {
		if (downloadingIds.has(identifier)) return;
		downloadingIds.add(identifier);
		try {
			const cached = results.find((t) => t.identifier === identifier);
			const track = cached?.streamUrl ? cached : await getTrack(identifier);
			if (track) {
				await offline.downloadTrack(track);
			}
		} catch (err) {
			console.error('Lazy download failed:', err);
		} finally {
			downloadingIds.delete(identifier);
			downloadingIds = new Set(downloadingIds);
		}
	}
	import { onMount, onDestroy } from 'svelte';
	import { page } from '$app/stores';
	import { shareTrack } from '$lib/utils/share';
	import { debounce, batchExecute } from '$lib/utils/throttle';
	import { browser } from '$app/environment';
	import { _ } from '$lib/i18n';
	import { rightsFilterActive, rightsFromParam, rightsToParam } from '$lib/utils/license';
	import type { RightsFilter } from '$lib/types';

	let searchQuery = '';
	let selectedContentType = '';
	let selectedTag = '';
	let sortBy: 'relevance' | 'date' | 'downloads' = 'relevance';
	let rights: RightsFilter = {};
	let sourceIA = $settings.iaEnabled !== false;
	let sourceFW = true;
	let currentPage = 1;
	let pageSize = 50;

	let isSearching = false;
	let isTyping = false;
	let results: Track[] = [];
	let totalResults = 0;
	let pageCount = 0;
	let error = '';
	let loadingTrack: string | null = null;
	let showFilters = false;

	let userIsEditing = false;

	let initialized = false;

	onMount(() => {
		if (browser) {
			const urlParams = new URLSearchParams(window.location.search);
			const q = urlParams.get('q');
			const artist = urlParams.get('artist');
			const ct = urlParams.get('type');
			const tag = urlParams.get('tag');
			if (urlParams.has('rights')) rights = rightsFromParam(urlParams.get('rights'));
			if (ct) selectedContentType = ct;
			if (tag) selectedTag = tag;
			// A clicked artist name is an ordinary search for that name.
			if (artist || q) {
				searchQuery = (artist || q)!;
				handleSearch();
			} else if (ct || tag || rightsFilterActive(rights)) {
				// A bookmarked or shared browse link. Selecting a tab or a
				// genre in the app runs a search, but arriving on the same
				// state by URL only set the variables and left the page
				// empty.
				handleSearch();
			}
			setTimeout(() => { initialized = true; }, 0);
		}
	});

	// Follow the URL when it changes, not whenever the box loses focus: until a
	// search answers, the URL still holds the previous query and would be
	// copied back over what was just typed.
	let followedQuery = browser ? window.location.search : '';
	$: if (browser && initialized) followUrl($page.url);

	function followUrl(url: URL) {
		if (url.search === followedQuery) return;
		followedQuery = url.search;
		if (userIsEditing) return;
		const q = url.searchParams.get('q');
		const artist = url.searchParams.get('artist');
		if (artist) {
			// From the first page, even when already searching that name.
			searchQuery = artist;
			currentPage = 1;
			handleSearch();
		} else if (q && q !== searchQuery) {
			searchQuery = q;
			handleSearch();
		}
	}

	// Monotonic sequence so overlapping searches can't finish out of
	// order: a slow response from an older query must never overwrite
	// the results of a newer one.
	let searchSeq = 0;
	/** What the last search asked for, apart from the page number. */
	let lastAsked = '';
	let inFlight: AbortController | null = null;

	async function handleSearch() {
		// An explicit search supersedes any pending debounced one — without
		// this, Enter mid-debounce fires the same search twice.
		debouncedSearch.cancel();
		const seq = ++searchSeq;
		// A different question starts at its first page: page 3 of the previous
		// one may not exist in this one.
		const asked = JSON.stringify([searchQuery.trim(), selectedContentType, selectedTag, sortBy, rightsToParam(rights)]);
		if (asked !== lastAsked) currentPage = 1;
		lastAsked = asked;
		// Stop paying for the answer to a query nobody is waiting for.
		inFlight?.abort();
		inFlight = new AbortController();

		// A licence filter alone browses the most listened open recordings.
		const hasFilters = selectedContentType || selectedTag || rightsFilterActive(rights);
		if (!searchQuery.trim() && !hasFilters) {
			results = [];
			totalResults = 0;
			pageCount = 0;
			isTyping = false;
			error = '';
			// Clearing the box supersedes any search still in flight: bumping
			// searchSeq above already made that response a no-op, so its
			// `finally` will not run and this is the only place left that can
			// put the page back into its resting state. Without these two
			// lines the skeletons spin forever and ?q= keeps the old term,
			// which the $page watcher then types back into the box.
			isSearching = false;
			syncUrl();
			return;
		}

		isSearching = true;
		isTyping = false;
		error = '';

		// A selected tag is deliberately NOT folded into the query. It is a
		// filter on the archive's `subject` field now; using it as a keyword
		// as well would reintroduce exactly the noise that change removed.
		// The content-type name is still used as a fallback when there is
		// nothing else to search on, so the tab alone returns something.
		const effectiveQuery =
			searchQuery.trim() ||
			(selectedTag
				? ''
				: selectedContentType
					? CONTENT_TYPES.find((ct) => ct.id === selectedContentType)?.name.toLowerCase() || ''
					: '');

		const params: SearchParams = {
			query: effectiveQuery,
			sort: sortBy,
			page: currentPage,
			pageSize,
			sources: { ia: sourceIA, fw: sourceFW },
			ranked: !!searchQuery.trim()
		};

		if (selectedContentType) {
			params.contentType = selectedContentType;
		}
		if (selectedTag) {
			params.tag = selectedTag;
		}
		if (rightsFilterActive(rights)) {
			params.rights = rights;
		}

		try {
			const result = await searchAPI(params, {
				signal: inFlight.signal,
				// Internet Archive answers in a few hundred milliseconds;
				// a FunkWhale instance can take two seconds and usually adds
				// nothing. Show the archive's rows straight away and let the
				// merged set replace them when it arrives.
				onPartial: (partial) => {
					if (seq !== searchSeq) return; // a newer search owns the UI now
					results = partial.items;
					if (currentPage === 1) {
						totalResults = partial.total;
						pageCount = partial.pageCount ?? Math.ceil(partial.total / pageSize);
					}
					isSearching = false;
				}
			});
			if (seq !== searchSeq) return; // a newer search owns the UI now

			results = result.items;
			// The count belongs to the search, not to the page: a source that has
			// run out by page 2 would otherwise shrink it.
			if (currentPage === 1) {
				totalResults = result.total;
				pageCount = result.pageCount ?? Math.ceil(result.total / pageSize);
			}

			if (result.error) {
				error = result.error;
			} else {
				error = '';
			}
		} catch (e: any) {
			if (seq !== searchSeq) return;
			console.warn('[Search] Failed:', e.message || e);
			if (
				e.message?.includes('Network error') ||
				e.message?.includes('network') ||
				e.name === 'TimeoutError'
			) {
				error = $_('search.networkError');
			} else {
				// Don't swallow other failures — an outage rendered as
				// "No results" sends users away thinking the archive is empty.
				error = e.message || $_('search.networkError');
			}
		} finally {
			if (seq === searchSeq) {
				isSearching = false;
				syncUrl();
			}
		}
	}

	const debouncedSearch = debounce(() => {
		currentPage = 1;
		handleSearch();
	}, 400);

	// A search still queued when the user navigates away would fire against
	// the next page and syncUrl() would graft ?q= onto it.
	onDestroy(() => {
		debouncedSearch.cancel();
		inFlight?.abort();
	});

	/** Keep URL in sync with current search state so the $page watcher doesn't reset stale params */
	function syncUrl() {
		if (!browser) return;
		const url = new URL(window.location.href);
		// Clear old params
		url.searchParams.delete('q');
		url.searchParams.delete('artist');
		url.searchParams.delete('type');
		url.searchParams.delete('tag');
		url.searchParams.delete('rights');
		// Set current state
		if (searchQuery.trim()) {
			url.searchParams.set('q', searchQuery.trim());
		}
		if (selectedContentType) url.searchParams.set('type', selectedContentType);
		if (selectedTag) url.searchParams.set('tag', selectedTag);
		if (rightsFilterActive(rights)) url.searchParams.set('rights', rightsToParam(rights));
		goto(url.pathname + url.search, { replaceState: true, noScroll: true, keepFocus: true });
	}

	function onSearchInput() {
		isTyping = true;
		userIsEditing = true;
		debouncedSearch();
	}

	function selectContentType(id: string) {
		selectedContentType = selectedContentType === id ? '' : id;
		// Clear tag when switching content types (tags differ per type)
		selectedTag = '';
		currentPage = 1;
		handleSearch();
	}

	function selectTag(tag: string) {
		selectedTag = selectedTag === tag ? '' : tag;
		currentPage = 1;
		handleSearch();
	}

	async function resolveTrack(identifier: string): Promise<Track | null> {
		const cached = results.find((t) => t.identifier === identifier);
		if (cached?.streamUrl) return cached;
		return getTrack(identifier);
	}

	async function playTrack(identifier: string) {
		loadingTrack = identifier;
		try {
			const track = await resolveTrack(identifier);
			if (track) {
				queue.setQueue([track], 0);
				player.play(track);
			}
		} catch (e) {
			console.error('Failed to play track:', e);
			error = $_('search.loadTrackError');
		} finally {
			loadingTrack = null;
		}
	}

	async function addToQueue(identifier: string) {
		loadingTrack = identifier;
		try {
			const track = await resolveTrack(identifier);
			if (track) {
				queue.addToEnd(track);
			}
		} catch (e) {
			console.error('Failed to add track:', e);
		} finally {
			loadingTrack = null;
		}
	}

	async function playAll() {
		if (results.length === 0) return;
		// Results from advancedsearch carry no streamUrl — resolve them, and
		// don't start on the first row blindly: if that item has gone dark
		// the user gets an error despite 19 playable tracks sitting behind
		// it. Resolve a batch, then start on the first one that came back.
		const tasks = results.slice(0, 20).map((item) => async () => {
			try {
				return await resolveTrack(item.identifier);
			} catch {
				return null;
			}
		});
		const resolved = await batchExecute(tasks, 5, 300);
		const validTracks = resolved.filter((t): t is Track => t !== null && !!t.streamUrl);
		if (validTracks.length > 0) {
			queue.setQueue(validTracks, 0);
			player.play(validTracks[0]);
		} else {
			notifications.error('errors.tracksFailed');
		}
	}

	function clearFilters() {
		selectedContentType = '';
		selectedTag = '';
		sortBy = 'relevance';
		rights = {};
		currentPage = 1;
		handleSearch();
	}

	// Commercial use or modification both require a readable licence, so they
	// tick "open licence" too; unticking it clears them.
	function setRights(key: keyof RightsFilter, checked: boolean) {
		if (key === 'open') {
			rights = checked ? { ...rights, open: true } : {};
		} else {
			rights = { ...rights, [key]: checked, open: checked || rights.open };
		}
		currentPage = 1;
		handleSearch();
	}

	function toggleFilters() {
		showFilters = !showFilters;
	}

	function nextPage() {
		currentPage++;
		handleSearch();
		window.scrollTo({ top: 0, behavior: 'smooth' });
	}

	function prevPage() {
		if (currentPage > 1) {
			currentPage--;
			handleSearch();
			window.scrollTo({ top: 0, behavior: 'smooth' });
		}
	}

	async function handleShare(item: Track) {
		const result = await shareTrack(item);
		notifications[result.success ? 'info' : 'error'](result.messageKey);
	}

	$: totalPages = pageCount || Math.ceil(totalResults / pageSize);
	$: hasActiveFilters = selectedContentType !== '' || selectedTag !== '' || sortBy !== 'relevance' || !sourceIA || !sourceFW || rightsFilterActive(rights);
	$: activeTags = CONTENT_TYPES.find((ct) => ct.id === selectedContentType)?.tags ?? [];

	// Genre chips are a way to browse, not a way to refine. They filter on
	// the archive's `subject` field scoped to the current tab's collections,
	// which only works when there is a tab (the "All" tab has no collections
	// to scope to) and only makes sense when there is nothing to refine.
	//
	// They used to be shown always, and on "All" they showed the music genre
	// list regardless of the tab spanning podcasts and audiobooks.
	$: showTagChips = activeTags.length > 0 && !searchQuery.trim();
</script>

<div class="p-4 md:p-8">
	<h2 class="text-2xl md:text-3xl font-bold mb-4 md:mb-6">{$_('search.title')}</h2>

	<!-- Search Bar -->
	<div class="mb-4">
		<div class="relative">
			<input
				type="search"
				bind:value={searchQuery}
				on:input={onSearchInput}
				on:focus={() => { userIsEditing = true; }}
				on:blur={() => { userIsEditing = false; }}
				on:keydown={(e) => e.key === 'Enter' && handleSearch()}
				placeholder={$_('search.placeholder')}
				class="input input-bordered w-full pr-12"
				autocomplete="off"
				enterkeyhint="search"
			/>
			<div class="absolute right-3 top-1/2 -translate-y-1/2">
				{#if isTyping}
					<span class="loading loading-spinner loading-sm text-base-content/50"></span>
				{:else if isSearching}
					<span class="loading loading-spinner loading-sm text-primary"></span>
				{:else if searchQuery.trim()}
					<Icon icon="solar:magnifer-bold" width="20" className="text-base-content/50" />
				{:else}
					<Icon icon="solar:magnifer-linear" width="20" className="text-base-content/30" />
				{/if}
			</div>
		</div>

	</div>

	<!-- Content Type Tabs -->
	<div class="flex gap-1 mb-3 overflow-x-auto pb-1">
		<button
			on:click={() => selectContentType('')}
			class="btn btn-sm whitespace-nowrap"
			class:btn-primary={selectedContentType === ''}
			class:btn-ghost={selectedContentType !== ''}
		>
			{$_('search.all')}
		</button>
		{#each CONTENT_TYPES as ct}
			<button
				on:click={() => selectContentType(ct.id)}
				class="btn btn-sm whitespace-nowrap gap-1.5"
				class:btn-primary={selectedContentType === ct.id}
				class:btn-ghost={selectedContentType !== ct.id}
			>
				<Icon icon={ct.icon} width="16" />
				{$_(`browse.types.${ct.id}`, { default: ct.name })}
			</button>
		{/each}
	</div>

	<!-- Genre chips: a browse affordance, shown only on a content-type tab
	     and only while the search box is empty (see showTagChips).
	     badge-md is 20px tall, which is a miss on a phone; h-8 with real
	     horizontal padding gives these a tappable target without turning
	     them into buttons visually. -->
	{#if showTagChips}
		<div class="flex flex-wrap gap-2 mb-4">
			{#each activeTags as tag}
				<button
					on:click={() => selectTag(tag)}
					class="badge h-8 px-3 text-sm cursor-pointer transition-colors hover:bg-base-300"
					class:badge-primary={selectedTag === tag}
					class:badge-outline={selectedTag !== tag}
				>
					{tag}
				</button>
			{/each}
		</div>
	{/if}

	<!-- Active Filters & Controls Row -->
	<div class="flex items-center justify-between mb-4 gap-2">
		<div class="flex items-center gap-2 flex-wrap min-w-0">
			{#if searchQuery.trim() && totalResults > 0 && !isSearching}
				<span class="text-sm text-base-content/60">
					{$_('search.resultsCount', { values: { count: totalResults.toLocaleString() } })}
				</span>
			{/if}
			{#if selectedContentType}
				{@const ct = CONTENT_TYPES.find(t => t.id === selectedContentType)}
				{#if ct}
					<span class="badge badge-sm badge-primary gap-1">
						{$_(`browse.types.${ct.id}`, { default: ct.name })}
						<button on:click={() => selectContentType('')} class="hover:text-primary-content/80">x</button>
					</span>
				{/if}
			{/if}
			{#if selectedTag}
				<span class="badge badge-sm badge-primary gap-1">
					{selectedTag}
					<button on:click={() => selectTag('')} class="hover:text-primary-content/80">x</button>
				</span>
			{/if}
			{#if rightsFilterActive(rights)}
				<span class="badge badge-sm badge-primary gap-1" data-testid="rights-badge">
					{$_(rights.commercial || rights.modify ? 'search.rights.badgeConditions' : 'search.rights.badgeOpen', {
						values: {
							conditions: [
								rights.commercial ? $_('search.rights.commercialShort') : '',
								rights.modify ? $_('search.rights.modifyShort') : ''
							]
								.filter(Boolean)
								.join(', ')
						}
					})}
					<button on:click={() => setRights('open', false)} class="hover:text-primary-content/80" aria-label={$_('search.rights.clear')}>x</button>
				</span>
			{/if}
			{#if hasActiveFilters}
				<button on:click={clearFilters} class="text-xs text-base-content/50 hover:text-base-content/80">
					{$_('search.clearAll')}
				</button>
			{/if}
		</div>

		<div class="flex items-center gap-2 flex-shrink-0">
			<!-- Filter Toggle (sources, sort) -->
			<button
				on:click={toggleFilters}
				class="btn btn-ghost btn-sm gap-1"
				class:btn-active={showFilters}
			>
				<Icon icon="solar:filter-bold" width="16" />
				<span class="hidden sm:inline">{$_('search.filters')}</span>
			</button>

			{#if results.length > 0}
				<button on:click={playAll} class="btn btn-primary btn-sm gap-1">
					<Icon icon="solar:play-bold" width="16" />
					{$_('common.playAll')}
				</button>
			{/if}
		</div>
	</div>

	<!-- Collapsible Filter Panel -->
	{#if showFilters}
		<div class="bg-base-200 rounded-lg p-4 mb-4">
			<div class="flex flex-wrap gap-6">
				<!-- Source Toggles -->
				<div>
					<h4 class="text-xs font-semibold text-base-content/50 uppercase mb-2">{$_('search.sourcesHeader')}</h4>
					<div class="flex gap-3">
						<label class="flex items-center gap-2 cursor-pointer">
							<input
								type="checkbox"
								bind:checked={sourceIA}
								on:change={() => { if (searchQuery.trim()) handleSearch(); }}
								class="checkbox checkbox-sm checkbox-primary"
							/>
							<img src="{base}/internet-archive-icon.svg" alt="IA" class="w-4 h-4 opacity-60" />
							<span class="text-sm">archive.org</span>
						</label>
						<label class="flex items-center gap-2 cursor-pointer">
							<input
								type="checkbox"
								bind:checked={sourceFW}
								on:change={() => { if (searchQuery.trim()) handleSearch(); }}
								class="checkbox checkbox-sm checkbox-primary"
							/>
							<img src="{base}/funkwhale-icon.svg" alt="FW" class="w-4 h-4 opacity-60" />
							<span class="text-sm">open.audio</span>
						</label>
					</div>
				</div>

				<!-- Sort -->
				<div>
					<h4 class="text-xs font-semibold text-base-content/50 uppercase mb-2">{$_('search.sortHeader')}</h4>
					<div class="flex gap-3">
						<label class="flex items-center gap-1.5 cursor-pointer">
							<input type="radio" bind:group={sortBy} value="relevance" on:change={() => { if (searchQuery.trim()) { currentPage = 1; handleSearch(); } }} class="radio radio-sm radio-primary" />
							<span class="text-sm">{$_('search.sortRelevance')}</span>
						</label>
						<label class="flex items-center gap-1.5 cursor-pointer">
							<input type="radio" bind:group={sortBy} value="downloads" on:change={() => { if (searchQuery.trim()) { currentPage = 1; handleSearch(); } }} class="radio radio-sm radio-primary" />
							<span class="text-sm">{$_('search.sortPopular')}</span>
						</label>
						<label class="flex items-center gap-1.5 cursor-pointer">
							<input type="radio" bind:group={sortBy} value="date" on:change={() => { if (searchQuery.trim()) { currentPage = 1; handleSearch(); } }} class="radio radio-sm radio-primary" />
							<span class="text-sm">{$_('search.sortNewest')}</span>
						</label>
					</div>
				</div>

				<!-- Reuse: what the declared licence allows -->
				<div data-testid="rights-filter">
					<h4 class="text-xs font-semibold text-base-content/50 uppercase mb-2">{$_('search.rights.header')}</h4>
					<div class="flex flex-col gap-2">
						<label class="flex items-center gap-2 cursor-pointer">
							<input
								type="checkbox"
								checked={!!rights.open}
								on:change={(e) => setRights('open', e.currentTarget.checked)}
								class="checkbox checkbox-sm checkbox-primary"
							/>
							<span class="text-sm">{$_('search.rights.open')}</span>
						</label>
						<label class="flex items-center gap-2 cursor-pointer">
							<input
								type="checkbox"
								checked={!!rights.commercial}
								on:change={(e) => setRights('commercial', e.currentTarget.checked)}
								class="checkbox checkbox-sm checkbox-primary"
							/>
							<span class="text-sm">{$_('search.rights.commercial')}</span>
						</label>
						<label class="flex items-center gap-2 cursor-pointer">
							<input
								type="checkbox"
								checked={!!rights.modify}
								on:change={(e) => setRights('modify', e.currentTarget.checked)}
								class="checkbox checkbox-sm checkbox-primary"
							/>
							<span class="text-sm">{$_('search.rights.modify')}</span>
						</label>
					</div>
					<p class="text-xs text-base-content/50 mt-2 max-w-xs">{$_('search.rights.hint')}</p>
				</div>
			</div>
		</div>
	{/if}

	<!-- Results -->
	{#if searchQuery.trim()}
		<LocalResults query={searchQuery} />
	{/if}

	{#if error}
		<div class="alert alert-error mb-4">
			<span>{error}</span>
		</div>
	{/if}

	{#if isSearching}
		<div class="flex justify-center items-center py-20">
			<span class="loading loading-spinner loading-lg text-primary"></span>
		</div>
	{:else if results.length > 0}
		<div class="divide-y divide-base-300 border-y border-base-300 mb-6" data-testid="search-results">
			{#each results as item (item.identifier)}
				<AudioCard item={item} type="album" layout="list" />
			{/each}
		</div>

		<!-- Pagination -->
		{#if totalPages > 1}
			<div class="flex items-center justify-center gap-2">
				<button
					on:click={prevPage}
					disabled={currentPage === 1 || isSearching}
					class="btn btn-sm"
				>
					{$_('search.previous')}
				</button>
				<span class="text-sm">
					{$_('search.pageOf', { values: { current: currentPage, total: totalPages } })}
				</span>
				<button
					on:click={nextPage}
					disabled={currentPage >= totalPages || isSearching}
					class="btn btn-sm"
				>
					{$_('search.next')}
				</button>
			</div>
		{/if}
	{:else if searchQuery.trim() && !error}
		<!-- Suppressed while an error is shown: "No results" would wrongly
		     suggest the query matched nothing when the sources were down. -->
		<div class="text-center py-20 text-base-content/50">
			<Icon icon="solar:magnifer-linear" width="48" class="mx-auto mb-4 opacity-30" />
			<p class="text-lg">{$_('search.noResults', { values: { query: searchQuery } })}</p>
			<p class="text-sm mt-2">{$_('search.noResultsHint')}</p>
		</div>
	{:else if !error}
		<div class="text-center py-20 text-base-content/50">
			<Icon icon="solar:magnifer-linear" width="48" class="mx-auto mb-4 opacity-30" />
			<p class="text-lg">{$_('search.emptyPrompt')}</p>
			<p class="text-sm mt-2">{$_('search.emptyPromptSub')}</p>
		</div>
	{/if}

</div>
