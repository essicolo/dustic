import { test, expect } from './fixtures';
import type { Page } from '@playwright/test';

// One Creative Commons album: a FLAC original and the MP3 the archive derived.
async function mockLicensedItem(page: Page) {
	await page.route('**/*', async (route) => {
		const u = new URL(route.request().url());
		const json = (body: unknown) =>
			route.fulfill({
				contentType: 'application/json',
				headers: { 'access-control-allow-origin': '*' },
				body: JSON.stringify(body)
			});
		if (u.pathname.includes('advancedsearch.php')) {
			const docs = [{ identifier: 'cc-album', title: 'CC Album', creator: 'Open Band' }];
			return json({ response: { numFound: 1, start: 0, docs } });
		}
		if (u.hostname.endsWith('archive.org') && u.pathname === '/metadata/cc-album') {
			return json({
				metadata: {
					identifier: 'cc-album',
					title: 'CC Album',
					creator: 'Open Band',
					licenseurl: 'http://creativecommons.org/licenses/by-nc-sa/4.0/'
				},
				files: [
					{ name: 'song.flac', format: 'Flac', source: 'original', size: '4096' },
					{ name: 'song.mp3', format: 'VBR MP3', source: 'derivative', original: 'song.flac', size: '2048' }
				]
			});
		}
		if (u.hostname.endsWith('archive.org') && /\.(mp3|flac)$/.test(u.pathname)) {
			return route.fulfill({
				contentType: 'application/octet-stream',
				headers: { 'access-control-allow-origin': '*' },
				body: Buffer.alloc(u.pathname.endsWith('.flac') ? 4096 : 2048)
			});
		}
		if (u.hostname !== 'localhost') return route.abort();
		return route.continue();
	});
}

test('see what a licence allows, copy the credit, and save the original file', async ({ page }) => {
	await mockLicensedItem(page);
	await page.goto('/search?q=openband');
	await expect(page.getByText('CC Album')).toBeVisible();

	await page.getByRole('button', { name: 'More actions' }).click();
	await page.getByTestId('source-info').click();

	const dialog = page.getByTestId('source-dialog');
	await expect(dialog.getByTestId('source-verdict')).toHaveAttribute('data-verdict', 'nonCommercial');
	await expect(dialog).toContainText('Non-commercial use only');
	await expect(dialog).toContainText('Share-alike');
	await expect(dialog.getByRole('link', { name: 'CC BY-NC-SA 4.0' })).toHaveAttribute(
		'href',
		'https://creativecommons.org/licenses/by-nc-sa/4.0/'
	);
	await expect(dialog.getByTestId('source-credit')).toHaveText(
		'"Chapter 1" (CC Album) by Open Band, https://archive.org/details/cc-album, CC BY-NC-SA 4.0'
	);
	await page.screenshot({ path: 'test-results/source-dialog.png' });

	// The original comes first and saves as a real file.
	const saves = dialog.getByTestId('source-save');
	await expect(saves).toHaveCount(2);
	await expect(dialog.locator('li').first()).toContainText('Flac');
	const [download] = await Promise.all([page.waitForEvent('download'), saves.first().click()]);
	expect(download.suggestedFilename()).toBe('Open Band - CC Album - Chapter 1.flac');

	await page.keyboard.press('Escape');
	await expect(dialog).toBeHidden();

	// The item page shows the licence and opens the same dialog.
	await page.goto('/item/cc-album');
	await page.getByTestId('item-license').click();
	await expect(dialog).toContainText('Non-commercial use only');
});
