import { test, expect } from './fixtures';

test('an artist clicked on a later page runs the ordinary search for that name', async ({ page }) => {
	const queries: string[] = [];
	await page.route('**/*', (route) => {
		const u = new URL(route.request().url());
		if (u.pathname.includes('advancedsearch.php')) {
			const q = u.searchParams.get('q') ?? '';
			const number = Number(u.searchParams.get('page'));
			queries.push(q);
			// 120 strong matches and no mere mentions.
			const found = q.includes('AND NOT') ? 0 : 120;
			const name = q.includes('title:(Mock)') ? 'artist' : 'first';
			const docs = found
				? [{ identifier: `mock-${name}-${number}`, title: `${name} search, page ${number}`, creator: 'Mock Artist' }]
				: [];
			return route.fulfill({
				contentType: 'application/json',
				body: JSON.stringify({ response: { numFound: found, start: 0, docs } })
			});
		}
		return u.hostname === 'localhost' ? route.continue() : route.abort();
	});

	await page.goto('/search?q=mockband');
	await page.locator('button.btn-sm', { hasText: /^\s*Next\s*$/ }).click();
	await expect(page.getByText('first search, page 2')).toBeVisible();

	await page.getByRole('button', { name: 'Mock Artist' }).first().click();
	await expect(page.getByText('artist search, page 1')).toBeVisible();
	await expect(page.getByText('Page 1 of 3')).toBeVisible();
	await expect(page.locator('.alert-error')).toHaveCount(0);
	expect(queries.some((q) => q.includes(' AND creator:"Mock Artist"'))).toBe(false);
});
