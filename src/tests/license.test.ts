import { describe, it, expect } from 'vitest';
import {
	parseLicenseUrl,
	parseFunkwhaleLicense,
	licenseForTrack,
	sourcePageUrl,
	downloadFileName
} from '$lib/utils/license';
import { downloadOptionsFor } from '$lib/services/internetArchive';

// The licenseurl values below are the most frequent ones on archive.org audio
// items (top 3000 by downloads, checked 2026-12-17), plus the odd spellings
// that appear among them.

describe('parseLicenseUrl', () => {
	it('reads the public domain mark and the old public domain URL as free', () => {
		for (const url of [
			'http://creativecommons.org/publicdomain/mark/1.0/',
			'https://creativecommons.org/licenses/publicdomain/'
		]) {
			const info = parseLicenseUrl(url);
			expect(info.verdict).toBe('free');
			expect(info.label).toBe('Public Domain');
			expect(info.attribution).toBe(false);
		}
	});

	it('reads CC0 as free', () => {
		const info = parseLicenseUrl('http://creativecommons.org/publicdomain/zero/1.0/');
		expect(info).toMatchObject({ verdict: 'free', label: 'CC0 1.0' });
	});

	it('rules out any No-Derivatives licence for a video, commercial or not', () => {
		expect(parseLicenseUrl('http://creativecommons.org/licenses/by-nc-nd/3.0/').verdict).toBe('noDerivatives');
		expect(parseLicenseUrl('https://creativecommons.org/licenses/by-nd/4.0/').verdict).toBe('noDerivatives');
	});

	it('reads NC as non-commercial and keeps share-alike', () => {
		const info = parseLicenseUrl('http://creativecommons.org/licenses/by-nc-sa/3.0/us/');
		expect(info).toMatchObject({
			verdict: 'nonCommercial',
			label: 'CC BY-NC-SA 3.0',
			nonCommercial: true,
			shareAlike: true,
			attribution: true
		});
	});

	it('reads BY and BY-SA as usable with a credit', () => {
		expect(parseLicenseUrl('http://creativecommons.org/licenses/by/4.0/')).toMatchObject({
			verdict: 'credit',
			label: 'CC BY 4.0'
		});
		expect(parseLicenseUrl('http://creativecommons.org/licenses/by-sa/3.0/')).toMatchObject({
			verdict: 'credit',
			shareAlike: true
		});
	});

	it('understands the 1.0 "by-nd-nc" spelling', () => {
		expect(parseLicenseUrl('http://creativecommons.org/licenses/by-nd-nc/1.0/')).toMatchObject({
			verdict: 'noDerivatives',
			label: 'CC BY-NC-ND 1.0'
		});
	});

	it('serves the licence over https', () => {
		expect(parseLicenseUrl('http://creativecommons.org/licenses/by/3.0/').url).toBe(
			'https://creativecommons.org/licenses/by/3.0/'
		);
	});

	it('keeps an unrecognised licence visible without guessing', () => {
		const info = parseLicenseUrl('http://creativecommons.org/licenses/sampling+/1.0/');
		expect(info.verdict).toBe('unknown');
		expect(info.label).toBe('creativecommons.org/licenses/sampling+/1.0');
	});

	it('says unknown when there is nothing', () => {
		const info = parseLicenseUrl(undefined);
		expect(info.verdict).toBe('unknown');
		expect(info.label).toBeUndefined();
	});
});

describe('parseFunkwhaleLicense', () => {
	it('maps codes to their Creative Commons page', () => {
		expect(parseFunkwhaleLicense('cc-by-sa-4.0')).toMatchObject({
			verdict: 'credit',
			url: 'https://creativecommons.org/licenses/by-sa/4.0/'
		});
		expect(parseFunkwhaleLicense('cc-by-nc-nd-3.0-fr')).toMatchObject({
			verdict: 'noDerivatives',
			url: 'https://creativecommons.org/licenses/by-nc-nd/3.0/fr/'
		});
		expect(parseFunkwhaleLicense('cc0-1.0').verdict).toBe('free');
	});

	it('treats the Licence Art Libre as copyleft with a credit', () => {
		expect(parseFunkwhaleLicense('lal-1.3')).toMatchObject({ verdict: 'credit', shareAlike: true });
	});

	it('says unknown for null', () => {
		expect(parseFunkwhaleLicense(null).verdict).toBe('unknown');
	});
});

describe('licenseForTrack', () => {
	it('reads IA metadata, including a repeated field and HTML in rights', () => {
		const info = licenseForTrack({
			identifier: 'item#2',
			source: 'internetarchive',
			metadata: {
				licenseurl: ['http://creativecommons.org/licenses/by-nc/3.0/'],
				rights: '<p>Free for&nbsp;non-commercial use</p>'
			}
		});
		expect(info.verdict).toBe('nonCommercial');
		expect(info.rightsText).toBe('Free for non-commercial use');
	});

	it('reads the FunkWhale licence and copyright stored on the track', () => {
		const info = licenseForTrack({
			identifier: 'fw:open.audio:12',
			source: 'funkwhale',
			metadata: { funkwhaleLicense: 'cc-by-4.0', funkwhaleCopyright: '2019 Someone' }
		});
		expect(info).toMatchObject({ verdict: 'credit', rightsText: '2019 Someone' });
	});
});

describe('sourcePageUrl', () => {
	it('points an IA track at its item page', () => {
		expect(sourcePageUrl({ identifier: 'item#3', metadata: {} })).toBe('https://archive.org/details/item');
	});

	it('points a FunkWhale track at its instance', () => {
		expect(
			sourcePageUrl({
				identifier: 'fw:open.audio:12',
				metadata: { funkwhaleInstance: 'https://open.audio', funkwhaleTrackId: 12 }
			})
		).toBe('https://open.audio/library/tracks/12');
	});

	it('has nothing for a WebDAV file', () => {
		expect(sourcePageUrl({ identifier: 'wd:abc:/x.mp3', metadata: {} })).toBeUndefined();
	});
});

describe('downloadFileName', () => {
	it('names the file after artist and title, without characters filesystems reject', () => {
		expect(downloadFileName({ artist: 'AC/DC', title: 'What? "Live"' }, 'MP3')).toBe('AC_DC - What_ _Live_.mp3');
	});

	it('adds the album when the track has its own title', () => {
		expect(downloadFileName({ artist: 'Band', album: 'Live', title: '01. Intro' }, 'mp3')).toBe(
			'Band - Live - 01. Intro.mp3'
		);
	});

	it('leaves out an unknown artist', () => {
		expect(downloadFileName({ artist: 'Unknown Artist', title: 'Song' }, 'flac')).toBe('Song.flac');
	});
});

describe('downloadOptionsFor', () => {
	const files = [
		{ name: 'd1t01.flac', format: 'Flac', source: 'original', size: '30000000' },
		{ name: 'd1t01.mp3', format: 'VBR MP3', source: 'derivative', original: 'd1t01.flac', size: '7000000' },
		{ name: 'd1t01.ogg', format: 'Ogg Vorbis', source: 'derivative', original: 'd1t01.flac', size: '5000000' },
		{ name: 'd1t02.flac', format: 'Flac', source: 'original', size: '20000000' },
		{ name: 'd1t02.mp3', format: 'VBR MP3', source: 'derivative', original: 'd1t02.flac' },
		{ name: 'd1t01_spectrogram.png', format: 'PNG', source: 'derivative', original: 'd1t01.flac' },
		{ name: 'item_meta.xml', format: 'Metadata', source: 'original' }
	];

	it('lists every format of the playing track, original first, then lighter files', () => {
		const options = downloadOptionsFor('item', files, 'd1t01.mp3');
		expect(options.map((o) => o.filename)).toEqual(['d1t01.flac', 'd1t01.ogg', 'd1t01.mp3']);
		expect(options[0]).toMatchObject({ original: true, extension: 'flac', size: 30000000 });
		expect(options[0].url).toBe('https://archive.org/download/item/d1t01.flac');
	});

	it('follows the original link when names differ', () => {
		const odd = [
			{ name: 'Side A.wav', format: 'WAVE', source: 'original' },
			{ name: 'Side A_vbr.mp3', format: 'VBR MP3', source: 'derivative', original: 'Side A.wav' }
		];
		expect(downloadOptionsFor('item', odd, 'Side A_vbr.mp3').map((o) => o.filename)).toEqual([
			'Side A.wav',
			'Side A_vbr.mp3'
		]);
	});

	it('encodes file names, keeping subfolders', () => {
		const tricky = [{ name: 'Disc 1/01 #1 hit.mp3', format: 'VBR MP3', source: 'original' }];
		expect(downloadOptionsFor('item', tricky, 'Disc 1/01 #1 hit.mp3')[0].url).toBe(
			'https://archive.org/download/item/Disc%201/01%20%231%20hit.mp3'
		);
	});
});
