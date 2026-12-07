import { test, expect } from './fixtures';

test('an artist clicked on a later results page opens at their first page', async ({ page }) => {
	await page.route('**/*', (route) => {
		const u = new URL(route.request().url());
		if (u.pathname.includes('advancedsearch.php')) {
			const q = u.searchParams.get('q') ?? '';
			const number = Number(u.searchParams.get('page'));
			// The artist has one recording; the plain search has several pages.
			const artistOnly = q.includes('AND creator:"');
			const docs =
				artistOnly && number > 1
					? []
					: [{ identifier: `mock-${artistOnly ? 'own' : number}`, title: artistOnly ? 'Own Record' : `Page ${number} Result`, creator: 'Mock Artist' }];
			return route.fulfill({
				contentType: 'application/json',
				body: JSON.stringify({ response: { numFound: artistOnly ? 1 : 120, start: 0, docs } })
			});
		}
		return u.hostname === 'localhost' ? route.continue() : route.abort();
	});

	await page.goto('/search?q=mockband');
	await page.locator('button.btn-sm', { hasText: /^\s*Next\s*$/ }).click();
	await expect(page.getByText('Page 2 Result')).toBeVisible();

	await page.getByRole('button', { name: 'Mock Artist' }).first().click();
	await expect(page.getByText('Own Record')).toBeVisible();
	await expect(page.locator('.alert-error')).toHaveCount(0);
});
