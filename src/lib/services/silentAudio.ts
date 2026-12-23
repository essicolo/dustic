// Inaudible looping audio that keeps the browser's media session active.
//
// Chrome on Android runs background audio inside a foreground service and
// demotes it whenever nothing on the page is playing, which includes the
// moment between two tracks. Android 12+ does not let an app in the background
// promote it again, and then cuts its network access. Overlapping the
// transitions with a silent player means the session never goes idle.

const SAMPLE_RATE = 8000;
// Chrome ignores players shorter than 5 seconds when deciding whether a page
// is playing media.
const SECONDS = 30;

let element: HTMLAudioElement | null = null;

function silentWav(): Blob {
	const size = SAMPLE_RATE * SECONDS;
	const header = new DataView(new ArrayBuffer(44));
	const text = (offset: number, value: string) =>
		[...value].forEach((c, i) => header.setUint8(offset + i, c.charCodeAt(0)));
	text(0, 'RIFF');
	header.setUint32(4, 36 + size, true);
	text(8, 'WAVEfmt ');
	header.setUint32(16, 16, true); // fmt chunk size
	header.setUint16(20, 1, true); // PCM
	header.setUint16(22, 1, true); // mono
	header.setUint32(24, SAMPLE_RATE, true);
	header.setUint32(28, SAMPLE_RATE, true); // bytes per second
	header.setUint16(32, 1, true); // bytes per frame
	header.setUint16(34, 8, true); // bits per sample
	text(36, 'data');
	header.setUint32(40, size, true);
	// 8-bit PCM is unsigned: silence is the midpoint.
	return new Blob([header.buffer, new Uint8Array(size).fill(128)], { type: 'audio/wav' });
}

export async function startSilentAudio(): Promise<void> {
	if (!element) {
		element = new Audio(URL.createObjectURL(silentWav()));
		element.loop = true;
	}
	if (element.paused) await element.play();
}

export function stopSilentAudio(): void {
	element?.pause();
}
