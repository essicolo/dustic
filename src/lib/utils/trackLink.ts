import type { WebDAVLibrary } from '$lib/types';
import { webdavFolderOf } from '$lib/services/webdavLibrary';

/**
 * The page a track's title links to, without the app's `base` prefix.
 *
 * - WebDAV: the folder holding the file (it has no page of its own).
 * - Internet Archive and FunkWhale: the item page, which knows both.
 *
 * No `?track=`: on the item page that parameter starts playback, and
 * following a link to what is already playing must not restart it.
 */
export function trackPageHref(identifier: string, libraries: WebDAVLibrary[]): string {
	const wd = webdavFolderOf(identifier, libraries);
	if (wd) {
		return `/library/webdav/${encodeURIComponent(wd.libraryId)}?p=${encodeURIComponent(wd.folder)}`;
	}
	const item = identifier.startsWith('fw:') ? identifier : identifier.split('#')[0];
	return `/item/${encodeURIComponent(item)}`;
}
