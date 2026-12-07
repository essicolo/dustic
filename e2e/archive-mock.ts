import type { Page } from '@playwright/test';

// One mocked two-track album on the Internet Archive.
export async function mockArchive(page: Page) {
	await page.route('**/*', async (route) => {
		const u = new URL(route.request().url());
		const json = (body: unknown) =>
			route.fulfill({
				contentType: 'application/json',
				headers: { 'access-control-allow-origin': '*' },
				body: JSON.stringify(body)
			});
		if (u.pathname.includes('advancedsearch.php')) {
			const docs = [{ identifier: 'mock-album', title: 'Mock Album', creator: 'Mock Artist' }];
			return json({ response: { numFound: 1, start: 0, docs } });
		}
		if (u.hostname.endsWith('archive.org') && u.pathname === '/metadata/mock-album') {
			return json({
				metadata: { identifier: 'mock-album', title: 'Mock Album', creator: 'Mock Artist' },
				files: [
					{ name: '01.mp3', format: 'VBR MP3', size: '2048' },
					{ name: '02.mp3', format: 'VBR MP3', size: '2048' }
				]
			});
		}
		if (u.hostname.endsWith('archive.org') && u.pathname.endsWith('.mp3')) {
			return route.fulfill({
				contentType: 'audio/mpeg',
				headers: { 'access-control-allow-origin': '*' },
				body: Buffer.alloc(2048)
			});
		}
		if (u.hostname !== 'localhost') return route.abort();
		return route.continue();
	});
}
