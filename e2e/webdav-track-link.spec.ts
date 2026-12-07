// A WebDAV file has no Internet Archive page. Clicking its title in the
// player bar used to open /item/wd:…, ask the archive about it and report
// "no longer available on Internet Archive". It must lead to its folder.
// The WebDAV server is simulated at the proxy boundary.
import { test, expect } from './fixtures';

const xml = (items: string) =>
	`<?xml version="1.0"?><d:multistatus xmlns:d="DAV:">${items}</d:multistatus>`;
const folder = (href: string) =>
	`<d:response><d:href>${href}</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop></d:propstat></d:response>`;
const file = (href: string, size: number) =>
	`<d:response><d:href>${href}</d:href><d:propstat><d:prop><d:resourcetype/><d:getcontentlength>${size}</d:getcontentlength></d:prop></d:propstat></d:response>`;

const ALBUM = '/dav/Leonard%20Cohen/You%20want%20it%20darker/';
const LISTINGS: Record<string, string> = {
	[`https://dav.example.com${ALBUM}`]: xml(
		folder(ALBUM) + file(`${ALBUM}09StringReprise-Treaty.mp3`, 1000)
	)
};

let archiveAsked: string[] = [];

test.afterEach(() => {
	expect(archiveAsked, 'the archive was asked about a WebDAV file').toEqual([]);
});

test.beforeEach(async ({ page }) => {
	await page.route('**/api/webdav-proxy', async (route) => {
		const req = route.request().postDataJSON() as { url: string; method: string };
		if (req.method === 'PROPFIND') {
			return route.fulfill({ status: 207, contentType: 'application/xml', body: LISTINGS[req.url] ?? xml('') });
		}
		return route.fulfill({ status: 200, headers: { 'content-type': 'audio/mpeg' }, body: Buffer.alloc(1000, 1) });
	});
	// Offline from the archive; remember any request about a WebDAV file.
	archiveAsked = [];
	await page.route('**/archive.org/**', (route) => {
		const url = decodeURIComponent(route.request().url());
		if (url.includes('wd:')) archiveAsked.push(url);
		return route.abort();
	});

	await page.goto('/');
	await page.evaluate(async () => {
		const { settings } = (await import('/src/lib/stores/settings.ts' as string)) as any;
		settings.addWebDAVLibrary({
			id: 'lib1',
			name: 'My NAS',
			url: 'https://dav.example.com/dav',
			username: 'u',
			password: 'p',
			rootPath: '/',
			enabled: true
		});
	});
	await page.waitForFunction(() => (localStorage.getItem('dustic-profile') || '').includes('lib1'));
});

const albumFolder = /\/library\/webdav\/lib1\?p=%2FLeonard%20Cohen%2FYou%20want%20it%20darker$/;

test('the player bar title of a WebDAV track opens its folder', async ({ page }) => {
	await page.goto('/library/webdav/lib1?p=%2FLeonard%20Cohen%2FYou%20want%20it%20darker');
	await page.getByText('09StringReprise-Treaty').first().click();

	const bar = page.locator('footer.fixed.bottom-0');
	const title = bar.getByRole('link', { name: /09StringReprise-Treaty/ }).last();
	await expect(title).toBeVisible();

	// Go elsewhere first, so following the link is a real navigation.
	await page.goto('/library');
	await bar.getByRole('link', { name: /09StringReprise-Treaty/ }).last().click();

	await expect(page).toHaveURL(albumFolder);
	await expect(page.getByText(/Internet Archive/)).toHaveCount(0);
	await expect(page.getByText('09StringReprise-Treaty').first()).toBeVisible();
});

test('an old /item link to a WebDAV track lands on its folder', async ({ page }) => {
	const id = await page.evaluate(async () => {
		const { encodeIdentifier } = (await import('/src/lib/services/webdavLibrary.ts' as string)) as any;
		return encodeIdentifier('lib1', '/Leonard Cohen/You want it darker/09StringReprise-Treaty.mp3');
	});
	await page.goto(`/item/${id}`);
	await expect(page).toHaveURL(albumFolder);
	await expect(page.getByText(/Internet Archive/)).toHaveCount(0);

	const marked = await page.evaluate(() => localStorage.getItem('dustic-unavailable-items') || '[]');
	expect(marked).not.toContain('wd:');
});
