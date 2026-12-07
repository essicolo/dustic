// Unified source aggregator - routes to Internet Archive or FunkWhale

import type { Track, SearchParams, SearchResult } from '$lib/types';
import { smartSearch as iaSearch, getTrack as iaGetTrack } from './internetArchive';
import { search as fwSearch, getTrack as fwGetTrack, isFunkwhaleTrack } from './funkwhale';
import { isWebDAVTrack, decodeIdentifier, buildTrack as buildWebDAVTrack, findLibrary } from './webdavLibrary';
import { settings } from '$lib/stores/settings';
import { unavailableItems } from '$lib/stores/unavailable';
import { CONTENT_TYPES } from '$lib/utils/constants';
import { withCache } from '$lib/utils/cache';
import { matchScore } from '$lib/utils/textMatch';
import { remember } from './searchIndex';

interface EnrichedParams {
	params: SearchParams;
	/** Extra keywords FW should prepend to its query (content-type tags). */
	fwTags: string[];
}

/**
 * Apply content type filtering to search params.
 * Maps content types to IA collections and FW tag queries.
 */
function applyContentType(params: SearchParams): EnrichedParams {
	if (!params.contentType) return { params, fwTags: [] };

	const ct = CONTENT_TYPES.find((t) => t.id === params.contentType);
	if (!ct) return { params, fwTags: [] };

	const updated = { ...params };

	// Set IA collections from content type (unless already specified)
	if (!updated.collection?.length && ct.iaCollections.length > 0) {
		updated.collection = ct.iaCollections;
	}

	// Some types are defined by what they are not; see iaExcludeCollections.
	if (!updated.excludeCollection?.length && ct.iaExcludeCollections?.length) {
		updated.excludeCollection = ct.iaExcludeCollections;
	}

	// FW doesn't support tag filtering in the API; pass tags through so the
	// caller can fold them into the FW query as keywords.
	return { params: updated, fwTags: ct.fwTags };
}

/**
 * Apply a genre tag to search params.
 *
 * The tag used to be appended to the query as a keyword, which did not filter
 * by genre at all — it added a term the archive then matched against
 * descriptions and transcripts. Measured: "Tori Amos" ranks the artist second,
 * while "Tori Amos rock" returns 137 documents headed by Voice of America
 * broadcasts, with the artist gone entirely. A tag made results worse.
 *
 * Tags are now a browse filter on the `subject` field instead, and the UI only
 * offers them when there is no query to damage. `subject` alone is still far
 * too noisy (`subject:("rock")` is 368k documents, mostly radio station
 * recordings, because the radio archive tags everything with genre-like
 * subjects), so it is always scoped to the collections of the active content
 * type — which is what makes it return music rather than talk radio.
 *
 * FunkWhale has no equivalent field, so there the tag stays a keyword.
 */
function applyTag(params: SearchParams): SearchParams {
	if (!params.tag) return params;
	return { ...params, subject: params.tag };
}

/** Exposed for tests; the mapping is the whole point of the change. */
export const applyTagForTest = applyTag;

/** FunkWhale has no subject field; fold the tag into its text query instead. */
function applyTagForFunkwhale(params: SearchParams): SearchParams {
	const tag = params.tag;
	if (!tag) return params;
	if (params.query?.toLowerCase().includes(tag.toLowerCase())) return params;
	return { ...params, query: params.query ? `${params.query} ${tag}` : tag };
}

export interface UnifiedSearchOptions {
	/**
	 * Called as soon as Internet Archive answers, before FunkWhale has.
	 *
	 * The two sources are queried in parallel but differ by an order of
	 * magnitude: measured over several queries, IA returns in ~130-340ms
	 * while a FunkWhale instance takes 350-1900ms, and for most queries it
	 * contributes nothing. Waiting for both before showing anything made
	 * every search as slow as the slowest source. Callers that pass this get
	 * the archive's results immediately and the merged set when it is ready.
	 *
	 * Skipped when IA is disabled or returned nothing, since there would be
	 * nothing to show early.
	 */
	onPartial?: (result: SearchResult) => void;
	/** Cancels the requests of a search that has been superseded. */
	signal?: AbortSignal;
}

/** The results list is keyed by identifier, so a repeat would break it. */
function unique(items: Track[]): Track[] {
	const seen = new Set<string>();
	return items.filter((t) => !seen.has(t.identifier) && !!seen.add(t.identifier));
}

/**
 * Unified search across all sources (Internet Archive + FunkWhale instances)
 * Supports content type filtering and tag-based discovery.
 */
export async function unifiedSearch(
	params: SearchParams,
	options: UnifiedSearchOptions = {}
): Promise<SearchResult> {
	const enableIA = params.sources?.ia !== false;
	const enableFW = params.sources?.fw !== false;

	// Apply content type and tag filters
	const { params: typedParams, fwTags } = applyContentType(params);
	const enriched = applyTag(typedParams);

	// For FW, build a separate query with content-type tags folded in.
	const fwParams = applyTagForFunkwhale({ ...enriched });
	if (fwTags.length && !fwParams.query) {
		fwParams.query = fwTags[0];
	}

	// Search enabled sources in parallel
	const iaPromise = enableIA ? iaSearch(enriched, options.signal) : null;
	const fwPromise = enableFW ? fwSearch(fwParams, options.signal) : null;

	// Hand the archive's results to the caller the moment they land, rather
	// than holding them until the slower source finishes.
	if (options.onPartial && iaPromise && fwPromise) {
		iaPromise
			.then((early) => {
				const items = unique(unavailableItems.filter(early.items));
				if (items.length === 0) return;
				const pageSize = params.pageSize || 50;
				options.onPartial!({
					items,
					total: early.total,
					page: params.page || 1,
					pageSize,
					pageCount: early.pageCount ?? Math.ceil(early.total / pageSize)
				});
			})
			.catch(() => {
				// Handled below, where both outcomes are reconciled.
			});
	}

	const promises: [Promise<SearchResult> | null, Promise<SearchResult> | null] = [
		iaPromise,
		fwPromise
	];

	const settled = await Promise.allSettled(
		promises.filter((p): p is Promise<SearchResult> => p !== null)
	);
	options.signal?.throwIfAborted();

	// Map results back based on which sources were enabled
	let iaSettled: PromiseSettledResult<SearchResult> | undefined;
	let fwSettled: PromiseSettledResult<SearchResult> | undefined;
	let idx = 0;
	if (enableIA) iaSettled = settled[idx++];
	if (enableFW) fwSettled = settled[idx++];

	// Every enabled source failed: throw instead of returning an empty
	// result, so the UI can distinguish "sources unreachable" from
	// "genuinely no results".
	const rejections = settled.filter(
		(s): s is PromiseRejectedResult => s.status === 'rejected'
	);
	if (settled.length > 0 && rejections.length === settled.length) {
		const reason = rejections[0].reason;
		throw reason instanceof Error ? reason : new Error(String(reason));
	}

	const iaItems = iaSettled?.status === 'fulfilled' ? iaSettled.value.items : [];
	const iaTotal = iaSettled?.status === 'fulfilled' ? iaSettled.value.total : 0;

	let fwItems = fwSettled?.status === 'fulfilled' ? fwSettled.value.items : [];
	let fwTotal = fwSettled?.status === 'fulfilled' ? fwSettled.value.total : 0;
	// FunkWhale has no artist filter, only a text search. On an artist's page,
	// drop what merely mentions the name.
	const creator = params.creator;
	if (creator) {
		fwItems = fwItems.filter((t) => matchScore(creator, t.artist) > 0);
		fwTotal = fwItems.length;
	}
	// FunkWhale reports its own page count, because with several instances
	// the sum of their totals over-counts: every page queries all of them.
	const fwPages =
		fwSettled?.status === 'fulfilled' && (!creator || fwItems.length > 0)
			? (fwSettled.value.pageCount ?? Math.ceil(fwTotal / (params.pageSize || 50)))
			: 0;

	// Pass through IA errors; if one source failed and the other came back
	// empty, surface the failure rather than implying "no results".
	let error = iaSettled?.status === 'fulfilled' ? iaSettled.value.error : undefined;
	if (!error && rejections.length > 0 && iaItems.length + fwItems.length === 0) {
		const reason = rejections[0].reason;
		error = reason instanceof Error ? reason.message : String(reason);
	}

	// FunkWhale answers in upload order, so for typed searches only hits whose
	// names match earn a place among the archive's results; the rest follow.
	// Browsing sends a type or genre as the query, which names rarely contain.
	const words = params.query?.trim().toLowerCase() ?? '';
	const typeName = CONTENT_TYPES.find((t) => t.id === params.contentType)?.name.toLowerCase();
	const typed = !!words && words !== typeName && words !== params.tag?.toLowerCase();
	const matches = (t: Track) =>
		!typed || matchScore(words, t.title, `${t.artist} ${t.album ?? ''}`) > 0;
	// Recordings by the artist typed come before anything that names them.
	const byArtist = (t: Track) => typed && matchScore(words, t.artist) > 0;
	const own = [...iaItems.filter(byArtist), ...fwItems.filter(byArtist)];
	const otherIa = iaItems.filter((t) => !byArtist(t));
	const otherFw = fwItems.filter((t) => !byArtist(t));
	const relevant = otherFw.filter(matches);

	// Interleave: a few IA results, then a FW one, so both sources are visible.
	const merged: typeof iaItems = [...own];
	let ia = 0, fw = 0;
	while (ia < otherIa.length || fw < relevant.length) {
		for (let i = 0; i < 3 && ia < otherIa.length; i++) {
			merged.push(otherIa[ia++]);
		}
		if (fw < relevant.length) {
			merged.push(relevant[fw++]);
		}
	}
	merged.push(...otherFw.filter((t) => !matches(t)));

	// Drop rows the archive has already told us it no longer serves. Its
	// search index outlives removed items, so a dead item keeps returning a
	// healthy-looking document (formats, byte size, download count) until
	// someone presses play. See stores/unavailable.ts.
	const items = unique(unavailableItems.filter(merged));

	const pageSize = params.pageSize || 50;
	return {
		items,
		total: iaTotal + fwTotal,
		page: params.page || 1,
		pageSize,
		// Each page pulls up to pageSize from BOTH sources, so the real
		// page count follows the larger source. Deriving it from the
		// combined total would promise trailing pages that come up empty.
		pageCount: Math.max(Math.ceil(iaTotal / pageSize), fwPages),
		error
	};
}

/**
 * Unified getTrack - routes to the correct source based on identifier prefix
 * FunkWhale identifiers start with "fw:", everything else goes to Internet Archive
 * Results are cached for 30 minutes to avoid refetching on page revisits.
 */
export async function unifiedGetTrack(identifier: string): Promise<Track | null> {
	const resolve = () => withCache(
		`track:${identifier}`,
		async () => {
			if (isWebDAVTrack(identifier)) {
				const decoded = decodeIdentifier(identifier);
				if (!decoded) return null;
				const library = findLibrary(settings.getWebDAVLibraries(), decoded.libraryId);
				if (!library) return null;
				const name = decoded.path.split('/').filter(Boolean).pop() || decoded.path;
				return buildWebDAVTrack(library, { type: 'file', name, path: decoded.path });
			}
			if (isFunkwhaleTrack(identifier)) {
				return fwGetTrack(identifier);
			}
			return iaGetTrack(identifier);
		},
		30 * 60 * 1000 // 30 minutes
	);
	const track = await resolve();
	if (track) void remember([{ ...track, identifier }]);
	return track;
}
