// Internet Archive: the order of a typed search.
//
// advancedsearch indexes whole descriptions and reviews, so a plain query for
// an artist is headed by programmes that happen to say the name, and boost
// operators do not help (measured: docs/internet-archive). The ranking is done
// here, with two queries that do not overlap:
//
//   strong    the words are in the title or creator, or are a tag. Fetched in
//             large blocks, most played first, and ordered here by where.
//   mentions  everything else that matches, in the archive's own order.
//
// Pages run through the first and then the second, so nothing is repeated or
// dropped. Two queries on purpose: each one costs the archive about a second,
// and it often answers them one after the other.

import type { SearchParams, SearchResult, Track } from '$lib/types';
import { IA_SEARCH_URL, CONFIG } from '$lib/utils/constants';
import { withCache } from '$lib/utils/cache';
import { fetchWithRetry } from '$lib/utils/retry';
import { words } from '$lib/utils/textMatch';
import { IASearchResponseSchema } from '$lib/schemas/archive';
import { docToTrack, isPlainTextQuery, SEARCH_FIELDS } from './query';

/** Strong matches fetched, and ordered, together. A multiple of the page size. */
export const BLOCK = 500;

/** The query as words and names, or '' when it uses search syntax of its own. */
export function rankablePhrase(query: string): string {
	// cleanSearchInput escapes "!" (Godspeed You! Black Emperor).
	const phrase = query.replace(/\\!/g, '').trim();
	return phrase && isPlainTextQuery(phrase) ? phrase : '';
}

export function queriesFor(phrase: string): { strong: string; mentions: string } {
	const terms = phrase.split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w));
	// Every word somewhere in the title or creators, in any order.
	const named = terms.map((w) => `(title:(${w}) OR creator:(${w}))`).join(' AND ');
	const strong = `((${named}) OR subject:"${phrase}")`;
	return { strong, mentions: `(${phrase}) AND NOT ${strong}` };
}

type Doc = Record<string, unknown>;

const list = (value: unknown): string[] =>
	(Array.isArray(value) ? value : value ? [value] : []).map(String);

const SPOKEN_COLLECTION = /podcast|radio|librivox/i;

/**
 * Where the words were found, best first: theirs (the first creator is exactly
 * that name), credited among others or within a longer name ("Ravi Shankar
 * Arya"), called that, tagged with it, words scattered over title and creators,
 * and last spoken programmes.
 */
export function bandOf(doc: Doc, phrase: string): number {
	const asked = words(phrase);
	// "Simon & Garfunkel" is "Simon and Garfunkel".
	const withoutAnd = (list: string[]) => list.filter((w) => w !== 'and');
	const wanted = withoutAnd(asked).length ? withoutAnd(asked) : asked;
	const sequence = wanted.join(' ');
	// Library catalogues credit "Cohen, Leonard, 1934-".
	const inverted = wanted.length === 2 ? `${wanted[1]} ${wanted[0]}` : sequence;
	const normal = (text: string) =>
		withoutAnd(words(text))
			.filter((w) => !/^(18|19|20)\d\d$/.test(w) || wanted.includes(w))
			.join(' ');
	const holds = (text: string) => {
		const padded = ` ${normal(text)} `;
		return padded.includes(` ${sequence} `) || padded.includes(` ${inverted} `);
	};

	const creators = list(doc.creator);
	const first = creators[0] === undefined ? '' : normal(creators[0]);
	if (first === sequence || first === inverted) return 0;
	if (creators.some(holds)) return 1;
	const subjects = list(doc.subject).flatMap((s) => s.split(';'));
	if (
		list(doc.collection).some((c) => SPOKEN_COLLECTION.test(c)) ||
		subjects.some((s) => /^\s*podcasts?\s*$/i.test(s))
	) {
		return 5;
	}
	if (list(doc.title).some(holds)) return 2;
	return subjects.some(holds) ? 3 : 4;
}

/**
 * `onProgress` receives the page's rows as soon as the strong matches are in,
 * while the rest is still out. Rows are only appended after that.
 */
export async function searchRanked(
	params: SearchParams,
	phrase: string,
	filters: string,
	signal?: AbortSignal,
	onProgress?: (items: Track[]) => void
): Promise<SearchResult> {
	const { page = 1, pageSize = CONFIG.defaultPageSize } = params;
	const queries = queriesFor(phrase);

	const load = (q: string, rows: number, resultPage: number, popular: boolean) => {
		const urlParams = new URLSearchParams({
			q: q + filters,
			fl: SEARCH_FIELDS.join(','),
			rows: String(rows),
			page: String(resultPage),
			output: 'json'
		});
		if (popular) urlParams.set('sort[]', 'downloads desc');
		const url = `${IA_SEARCH_URL}?${urlParams.toString()}`;
		return withCache(
			`search:ranked:${url}`,
			async () => {
				const response = await fetchWithRetry(url, { signal }, { maxAttempts: 3 });
				return IASearchResponseSchema.parse(await response.json());
			},
			3 * 60 * 1000
		);
	};

	const start = (page - 1) * pageSize;
	const block = Math.floor(start / BLOCK) + 1;
	const strongRequest = load(queries.strong, BLOCK, block, true);
	// Also tells how many mentions there are.
	const mentionsHead = load(queries.mentions, pageSize, 1, false);
	mentionsHead.catch(() => {}); // awaited below

	const strong = await strongRequest;
	const ordered = (strong.response.docs as Doc[])
		.map((doc) => ({ doc, band: bandOf(doc, phrase) }))
		.sort((a, b) => a.band - b.band) // stable: popularity within a band
		.map(({ doc }) => doc);
	const items = ordered.slice(start % BLOCK, (start % BLOCK) + pageSize).map(docToTrack);
	if (items.length > 0) onProgress?.([...items]);

	const strongTotal = strong.response.numFound;
	const head = await mentionsHead;
	const mentionsTotal = head.response.numFound;

	// Fill what is left of the page from the mentions.
	const skip = Math.max(0, start - strongTotal);
	const take = Math.min(pageSize - items.length, mentionsTotal - skip);
	if (take > 0) {
		const first = Math.floor(skip / pageSize) + 1;
		const last = Math.floor((skip + take - 1) / pageSize) + 1;
		const docs = [];
		for (let n = first; n <= last; n++) {
			const data = n === 1 ? head : await load(queries.mentions, pageSize, n, false);
			docs.push(...data.response.docs);
		}
		const from = skip - (first - 1) * pageSize;
		items.push(...docs.slice(from, from + take).map(docToTrack));
	}

	return { items, total: strongTotal + mentionsTotal, page, pageSize };
}
