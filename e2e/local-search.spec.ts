import { test, expect } from './fixtures';
import { mockArchive } from './archive-mock';

test('what you have is searchable and playable without the network', async ({ page }) => {
	await mockArchive(page);
	await page.goto('/search?q=mockband');
	await expect(page.getByTestId('search-results').getByText('Mock Album')).toBeVisible();

	// Favorite and download the album while online.
	await page.getByRole('button', { name: 'Add to favorites' }).first().click();
	await page.getByRole('button', { name: 'More actions' }).click();
	await page.getByRole('button', { name: 'Download album (2 tracks)' }).click();
	await expect(page.getByTestId('downloaded-badge')).toBeVisible();
	await page.keyboard.press('Escape');

	// The favorite gets its name looked up; the card appears in the library.
	const local = page.getByTestId('local-results');
	const input = page.locator('input[type="search"]');
	await input.fill('mock album');
	await expect(local.getByText('Favorite', { exact: true })).toBeVisible();

	// Everything external goes away.
	await page.unroute('**/*');
	await page.route('**/*', (route) =>
		new URL(route.request().url()).hostname === 'localhost' ? route.continue() : route.abort()
	);
	await input.fill('mock artist');
	await expect(local.getByText(/Downloaded/)).toHaveCount(2);
	await page.screenshot({ path: 'test-results/local-search.png' });

	await local.getByRole('button', { name: 'Play', exact: true }).first().click();
	await expect
		.poll(() => page.evaluate(() => document.querySelector('audio')?.src ?? ''))
		.toMatch(/^blob:/);
});
