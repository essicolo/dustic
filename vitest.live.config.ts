import { defineConfig } from 'vitest/config';
import { resolve } from 'path';

// Checks against the live Internet Archive (docs/internet-archive). Kept apart
// from `npm test`, which must not depend on the network.
export default defineConfig({
	test: {
		environment: 'node',
		include: ['src/live/**/*.live.ts'],
		testTimeout: 120_000,
		// The archive is sometimes slow or briefly unavailable.
		retry: 2,
		// One request at a time: this is a courtesy to a free service.
		fileParallelism: false
	},
	resolve: {
		alias: {
			$lib: resolve('./src/lib'),
			'$app/environment': resolve('./src/live/environment.ts')
		}
	}
});
