// What a recording's licence allows, read from what each source publishes.
//
// Internet Archive: `licenseurl` (a Creative Commons URL for ~14% of audio
// items) and a free-text `rights` field on a few more. FunkWhale: a licence
// code per track (`cc-by-sa-4.0`, `cc0-1.0`, `lal-1.3`…) plus a copyright
// line. Nothing is verified by either source: the uploader says so.
//
// The verdict answers one question, "can I put this under my video?", because
// that is the use people asked about. Creative Commons 4.0 states that syncing
// a sound recording to moving images always makes an adaptation, so a
// No-Derivatives licence rules it out even when nothing is sold.

import type { Track } from '$lib/types';

export type LicenseVerdict =
	/** Public domain or CC0: no conditions. */
	| 'free'
	/** BY / BY-SA / Art Libre: allowed with a credit. */
	| 'credit'
	/** BY-NC(-SA): allowed with a credit, never for anything commercial. */
	| 'nonCommercial'
	/** BY-ND, BY-NC-ND: a video is an adaptation, so no. */
	| 'noDerivatives'
	/** No licence stated, or one this module does not recognise. */
	| 'unknown';

export interface LicenseInfo {
	verdict: LicenseVerdict;
	/** Short name, e.g. "CC BY-NC-SA 3.0". Absent when nothing is known. */
	label?: string;
	/** Where the licence text lives. */
	url?: string;
	attribution: boolean;
	shareAlike: boolean;
	nonCommercial: boolean;
	noDerivatives: boolean;
	/** The uploader's own words, when they gave some (IA `rights`). */
	rightsText?: string;
}

const NONE: LicenseInfo = {
	verdict: 'unknown',
	attribution: false,
	shareAlike: false,
	nonCommercial: false,
	noDerivatives: false
};

function first(value: unknown): string | undefined {
	const v = Array.isArray(value) ? value[0] : value;
	return typeof v === 'string' && v.trim() ? v.trim() : undefined;
}

function stripHtml(text: string): string {
	return text
		.replace(/<[^>]*>/g, ' ')
		.replace(/&nbsp;/g, ' ')
		.replace(/&amp;/g, '&')
		.replace(/\s+/g, ' ')
		.trim();
}

/** Build the info for a Creative Commons licence from its parts. */
function creativeCommons(parts: string, version: string | undefined, url: string): LicenseInfo {
	// Version 1.0 had a "by-nd-nc" spelling; the order carries no meaning.
	const flags = new Set(parts.split('-'));
	const nonCommercial = flags.has('nc');
	const noDerivatives = flags.has('nd');
	const shareAlike = flags.has('sa');
	const ordered = ['by', 'nc', 'nd', 'sa'].filter((f) => flags.has(f)).join('-');
	return {
		verdict: noDerivatives ? 'noDerivatives' : nonCommercial ? 'nonCommercial' : 'credit',
		label: `CC ${ordered.toUpperCase()}${version ? ` ${version}` : ''}`,
		url,
		attribution: true,
		shareAlike,
		nonCommercial,
		noDerivatives
	};
}

function publicDomain(label: string, url: string): LicenseInfo {
	return { ...NONE, verdict: 'free', label, url };
}

/** Read an Internet Archive `licenseurl`. */
export function parseLicenseUrl(raw: string | undefined): LicenseInfo {
	if (!raw) return NONE;
	const url = raw.trim().replace(/^http:\/\//i, 'https://');
	const path = url.toLowerCase().replace(/^https?:\/\/(www\.)?/, '');

	if (path.startsWith('creativecommons.org/publicdomain/zero')) {
		return publicDomain('CC0 1.0', url);
	}
	if (
		path.startsWith('creativecommons.org/publicdomain/mark') ||
		path.startsWith('creativecommons.org/licenses/publicdomain')
	) {
		return publicDomain('Public Domain', url);
	}
	const cc = path.match(/^creativecommons\.org\/licenses\/(by(?:-(?:nc|nd|sa)){0,2})\/(\d\.\d)/);
	if (cc) return creativeCommons(cc[1], cc[2], url);

	// Sampling+, GPL on a recording, a link to copyright.gov… shown as-is.
	return { ...NONE, label: url.replace(/^https?:\/\/(www\.)?/, '').replace(/\/$/, ''), url };
}

/** Read a FunkWhale licence code (see funkwhale/music/licenses.py). */
export function parseFunkwhaleLicense(code: string | undefined | null): LicenseInfo {
	if (!code) return NONE;
	const c = code.trim().toLowerCase();
	if (c.startsWith('cc0')) {
		return publicDomain('CC0 1.0', 'https://creativecommons.org/publicdomain/zero/1.0/');
	}
	if (c.startsWith('lal')) {
		return {
			verdict: 'credit',
			label: 'Licence Art Libre',
			url: 'https://artlibre.org/licence/lal/',
			attribution: true,
			shareAlike: true,
			nonCommercial: false,
			noDerivatives: false
		};
	}
	const cc = c.match(/^cc-(by(?:-(?:nc|nd|sa)){0,2})-(\d\.\d)(?:-([a-z]{2}))?$/);
	if (cc) {
		const [, parts, version, port] = cc;
		const url = `https://creativecommons.org/licenses/${parts}/${version}/${port ? `${port}/` : ''}`;
		return creativeCommons(parts, version, url);
	}
	return { ...NONE, label: code };
}

/** Everything the source says about a track's rights. */
export function licenseForTrack(track: Pick<Track, 'source' | 'identifier' | 'metadata'>): LicenseInfo {
	const meta = track.metadata ?? {};
	if (track.source === 'funkwhale' || track.identifier.startsWith('fw:')) {
		const info = parseFunkwhaleLicense(meta.funkwhaleLicense);
		const copyright = first(meta.funkwhaleCopyright);
		return copyright ? { ...info, rightsText: copyright } : info;
	}
	const info = parseLicenseUrl(first(meta.licenseurl));
	const rights = first(meta.rights);
	return rights ? { ...info, rightsText: stripHtml(rights) } : info;
}

/** The page a credit should point to. */
export function sourcePageUrl(track: Pick<Track, 'identifier' | 'metadata'>): string | undefined {
	if (track.identifier.startsWith('fw:')) {
		const instance = track.metadata?.funkwhaleInstance;
		const id = track.metadata?.funkwhaleTrackId;
		return instance && id ? `${instance}/library/tracks/${id}` : undefined;
	}
	if (track.identifier.startsWith('wd:')) return undefined;
	return `https://archive.org/details/${track.identifier.split('#')[0]}`;
}

/** A file name a person would recognise in their Downloads folder. */
export function downloadFileName(
	track: Pick<Track, 'title' | 'artist' | 'album'>,
	extension: string
): string {
	const album = track.album && track.album !== track.title ? track.album : undefined;
	const name = [track.artist, album, track.title]
		.filter((s) => s && !/^unknown/i.test(s))
		.join(' - ')
		.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '_')
		.replace(/\s+/g, ' ')
		.trim()
		.slice(0, 150);
	return `${name || 'audio'}.${extension.replace(/^\./, '').toLowerCase()}`;
}
