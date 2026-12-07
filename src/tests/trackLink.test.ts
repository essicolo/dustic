import { describe, it, expect } from 'vitest';
import { trackPageHref } from '$lib/utils/trackLink';
import { encodeIdentifier } from '$lib/services/webdavLibrary';
import type { WebDAVLibrary } from '$lib/types';

const lib = (id: string, rootPath = '/'): WebDAVLibrary =>
	({ id, name: 'NAS', url: 'https://dav.example.com', username: '', password: '', rootPath, enabled: true }) as WebDAVLibrary;

describe('trackPageHref', () => {
	it('sends a WebDAV track to its folder, not to the Internet Archive item page', () => {
		// The link a user followed from the player bar.
		const id =
			'wd:1352517e-dffc-4817-9e8d-1239a511006b:L0xlb25hcmQgQ29oZW4vWW91IHdhbnQgaXQgZGFya2VyLzA5U3RyaW5nUmVwcmlzZS1UcmVhdHkubXAz';
		const href = trackPageHref(id, [lib('1352517e-dffc-4817-9e8d-1239a511006b')]);
		expect(href).not.toContain('/item/');
		expect(href).toBe(
			'/library/webdav/1352517e-dffc-4817-9e8d-1239a511006b?p=' +
				encodeURIComponent('/Leonard Cohen/You want it darker')
		);
	});

	it('gives the folder relative to the library root', () => {
		const id = encodeIdentifier('nas', '/music/Rock/Live/song.mp3');
		expect(trackPageHref(id, [lib('nas', '/music')])).toBe(
			'/library/webdav/nas?p=' + encodeURIComponent('/Rock/Live')
		);
	});

	it('handles a file at the root of the library', () => {
		const id = encodeIdentifier('nas', '/music/song.mp3');
		expect(trackPageHref(id, [lib('nas', '/music')])).toBe('/library/webdav/nas?p=%2F');
	});

	it('still links when the library is no longer configured', () => {
		// The folder page then says the library is missing, which is true.
		const id = encodeIdentifier('gone', '/A/b.mp3');
		expect(trackPageHref(id, [])).toBe('/library/webdav/gone?p=%2FA');
	});

	it('links an archive track to its item page without restarting playback', () => {
		expect(trackPageHref('some-album#3', [])).toBe('/item/some-album');
		expect(trackPageHref('some-album', [])).toBe('/item/some-album');
	});

	it('keeps a FunkWhale id whole', () => {
		expect(trackPageHref('fw:open.audio:42', [])).toBe('/item/' + encodeURIComponent('fw:open.audio:42'));
	});
});
