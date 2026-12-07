// Fetch names for older favorites, playlists and history, once per session.

import { fetchItemsByIdentifiers } from './internetArchive';
import { unifiedGetTrack } from './sources';

const attempted = new Set<string>();
/** Enough to cover a large library over a few visits without a burst. */
const MAX_IA = 200;
const MAX_FUNKWHALE = 20;

export async function backfillSearchIndex(ids: string[]): Promise<void> {
	const fresh = ids.filter((id) => !attempted.has(id));
	const ia = [...new Set(fresh.filter((id) => !id.startsWith('fw:')).map((id) => id.split('#')[0]))]
		.slice(0, MAX_IA);
	const funkwhale = fresh.filter((id) => id.startsWith('fw:')).slice(0, MAX_FUNKWHALE);
	fresh.forEach((id) => attempted.add(id));

	// Both lookups record what they find. Offline or gone: try next session.
	await fetchItemsByIdentifiers(ia).catch(() => {});
	for (const id of funkwhale) await unifiedGetTrack(id).catch(() => {});
}
