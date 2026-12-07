import 'fake-indexeddb/auto';
import { describe, it, expect, vi } from 'vitest';
import { render, fireEvent } from '@testing-library/svelte';
import type { Track } from '$lib/types';

const getAllTracks = vi.fn(async (id: string) => [
	{ identifier: `${id}#0`, title: id, artist: 'x', streamUrl: `https://example.org/${id}.mp3` } as Track
]);
vi.mock('$lib/services/internetArchive', async (original) => ({
	...(await original<typeof import('$lib/services/internetArchive')>()),
	getAllTracks: (id: string) => getAllTracks(id)
}));

const { player } = await import('$lib/stores/player');
const { default: AudioCard } = await import('$lib/components/AudioCard.svelte');

describe('AudioCard reused for another item', () => {
	it('plays the item it now shows', async () => {
		const play = vi.spyOn(player, 'play').mockImplementation(async () => {});
		const view = render(AudioCard, { item: { identifier: 'first', title: 'First' } });
		const press = () => fireEvent.click(view.getByRole('button', { name: 'Play' }));

		await press();
		await vi.waitFor(() => expect(play).toHaveBeenCalledTimes(1));
		await view.rerender({ item: { identifier: 'second', title: 'Second' } });
		await press();
		await vi.waitFor(() => expect(play).toHaveBeenCalledTimes(2));

		expect(play.mock.calls[1][0].identifier).toBe('second#0');
	});
});
