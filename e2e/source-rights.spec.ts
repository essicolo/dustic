import { test, expect } from './fixtures';
import type { Page } from '@playwright/test';

// One Creative Commons album: a FLAC original and the MP3 the archive derived.
async function mockLicensedItem(page: Page, queries: string[] = []) {
	await page.route('**/*', async (route) => {
		const u = new URL(route.request().url());
		const json = (body: unknown) =>
			route.fulfill({
				contentType: 'application/json',
				headers: { 'access-control-allow-origin': '*' },
				body: JSON.stringify(body)
			});
		if (u.pathname.includes('advancedsearch.php')) {
			queries.push(u.searchParams.get('q') ?? '');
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
	const license = dialog.getByTestId('source-license');
	await expect(license).toHaveAttribute('data-kind', 'open');
	await expect(license.getByRole('link', { name: 'CC BY-NC-SA 4.0' })).toHaveAttribute(
		'href',
		'https://creativecommons.org/licenses/by-nc-sa/4.0/'
	);
	const permissions = dialog.getByTestId('source-permissions').locator('li');
	await expect(permissions).toHaveText([
		'Share and redistribute as-is',
		'Non-commercial use only',
		'Modification allowed (remix, edit, setting it to images)'
	]);
	await expect(permissions.nth(1)).toHaveAttribute('data-allowed', 'false');
	await expect(license).toContainText('Share-alike');
	await expect(dialog.getByTestId('source-credit')).toHaveText(
		'"Chapter 1" (CC Album) by Open Band, https://archive.org/details/cc-album, CC BY-NC-SA 4.0'
	);
	await page.screenshot({ path: 'test-results/source-dialog.png' });

	// The original comes first and saves as a real file.
	const saves = dialog.getByTestId('source-save');
	await expect(saves).toHaveCount(2);
	await expect(dialog.getByTestId('source-files').locator('li').first()).toContainText('Flac');
	const [download] = await Promise.all([page.waitForEvent('download'), saves.first().click()]);
	expect(download.suggestedFilename()).toBe('Open Band - CC Album - Chapter 1.flac');

	await page.keyboard.press('Escape');
	await expect(dialog).toBeHidden();

	// The item page shows the licence and opens the same dialog.
	await page.goto('/item/cc-album');
	await page.getByTestId('item-license').click();
	await expect(dialog.getByTestId('source-license')).toHaveAttribute('data-kind', 'open');
});

test('filter a search by what the licence allows', async ({ page }) => {
	const queries: string[] = [];
	await mockLicensedItem(page, queries);
	await page.goto('/search?q=openband');
	await expect(page.getByText('CC Album')).toBeVisible();

	await page.getByRole('button', { name: 'Filters' }).click();
	const panel = page.getByTestId('rights-filter');
	const open = panel.getByRole('checkbox', { name: 'Open licence declared' });
	const commercial = panel.getByRole('checkbox', { name: 'Commercial use allowed' });
	const modify = panel.getByRole('checkbox', { name: 'Modification allowed' });

	// A condition needs a licence to read, so it ticks "open licence" too.
	queries.length = 0;
	await modify.check();
	await expect(open).toBeChecked();
	await expect(commercial).not.toBeChecked();
	await expect(page).toHaveURL(/rights=modify/);
	await expect(page.getByTestId('rights-badge')).toHaveText(/Open licence: modifiable/);
	await expect.poll(() => queries.at(-1)).toContain('licenseurl:*creativecommons.org*');
	expect(queries.at(-1)).toContain('NOT licenseurl:*nd*');
	expect(queries.at(-1)).not.toContain('*nc*');
	await page.screenshot({ path: 'test-results/rights-filter.png' });

	// A shared link keeps the filter.
	await page.goto('/search?q=openband&rights=commercial,modify');
	await page.getByRole('button', { name: 'Filters' }).click();
	await expect(commercial).toBeChecked();
	await expect(modify).toBeChecked();

	// Unticking "open licence" clears the conditions with it.
	await open.uncheck();
	await expect(commercial).not.toBeChecked();
	await expect(page).not.toHaveURL(/rights=/);
});
