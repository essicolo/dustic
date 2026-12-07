import { test, expect } from './fixtures';
import type { Page } from '@playwright/test';

// One mocked two-track album on the Internet Archive.
async function mockArchive(page: Page) {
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

test('download an album, remove it, undo, and stop being asked', async ({ page }) => {
	await mockArchive(page);
	await page.goto('/search?q=mockband');
	await expect(page.getByText('Mock Album')).toBeVisible();

	const badge = page.getByTestId('downloaded-badge');
	const dialog = page.getByTestId('download-dialog');
	const undo = page.getByRole('button', { name: 'Undo' });

	// The card menu downloads every track of the album.
	await page.getByRole('button', { name: 'More actions' }).click();
	await page.getByRole('button', { name: 'Download album (2 tracks)' }).click();
	await expect(page.getByRole('button', { name: /Remove download \(2 tracks\)/ })).toBeVisible();
	await page.keyboard.press('Escape');
	await expect(badge).toBeVisible();
	// The badge must not sit over the play button of a small list thumbnail.
	// (A trial click fails if another element would receive it.)
	await page.getByRole('button', { name: 'Play', exact: true }).first().click({ trial: true });
	await page.screenshot({ path: 'test-results/downloaded-badge.png' });

	// Clicking the badge asks; Cancel keeps the files.
	await badge.click();
	await expect(dialog).toContainText('2 files · 4 KB');
	await page.screenshot({ path: 'test-results/download-dialog.png' });
	await dialog.getByRole('button', { name: 'Cancel' }).click();
	await expect(dialog).toBeHidden();
	await expect(badge).toBeVisible();
	await expect(page).toHaveURL(/search/); // the card underneath did not open

	// Remove, then undo.
	await badge.click();
	await dialog.getByRole('button', { name: 'Remove download' }).click();
	await expect(badge).toBeHidden();
	await undo.click();
	await expect(badge).toBeVisible();

	// "Don't ask again": the next click removes straight away.
	await badge.click();
	await dialog.getByRole('checkbox').check();
	await dialog.getByRole('button', { name: 'Remove download' }).click();
	await expect(badge).toBeHidden();
	await undo.click();
	await badge.click();
	await expect(badge).toBeHidden();
	await expect(dialog).toBeHidden();
	await undo.click();

	// A long press still opens the options.
	await badge.hover();
	await page.mouse.down();
	await expect(dialog).toBeVisible();
	await page.mouse.up();
	await expect(dialog).toBeVisible();
	await page.keyboard.press('Escape');

	// The setting is visible and reversible, and the files are listed.
	await page.goto('/settings/offline');
	const toggle = page.getByTestId('confirm-remove-toggle');
	await expect(toggle).not.toBeChecked();
	await toggle.check();
	const list = page.getByTestId('downloads-list');
	await expect(list.getByRole('listitem')).toHaveCount(2);
	await page.screenshot({ path: 'test-results/downloads-list.png', fullPage: true });

	// Bulk removal confirms first.
	await list.getByRole('checkbox', { name: 'Select all' }).check();
	await list.getByRole('button', { name: /Remove selected/ }).click();
	await dialog.getByRole('button', { name: 'Remove download' }).click();
	await expect(list).toContainText('Nothing downloaded yet.');
});
