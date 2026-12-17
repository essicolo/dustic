// What a recording's licence allows, read from what each source publishes.
//
// Internet Archive: `licenseurl` (a Creative Commons URL for ~14% of audio
// items) and a free-text `rights` field on a few more. FunkWhale: a licence
// code per track (`cc-by-sa-4.0`, `cc0-1.0`, `lal-1.3`…) plus a copyright
// line. Nothing is verified by either source: the uploader says so.
//
// The result is described as permissions (share, use commercially, modify)
// rather than as an answer for one kind of project. Note that under Creative
// Commons 4.0, setting a recording to moving images always counts as a
// modification, so a No-Derivatives licence rules out a film soundtrack.

import type { Track, RightsFilter } from '$lib/types';

export type LicenseKind =
	/** Public domain mark or CC0: no conditions at all. */
	| 'publicDomain'
	/** A licence this module can read (Creative Commons, Art Libre). */
	| 'open'
	/** No licence stated, or one this module does not recognise. */
	| 'unknown';

export interface LicenseInfo {
	kind: LicenseKind;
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
	kind: 'unknown',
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
		kind: 'open',
		label: `CC ${ordered.toUpperCase()}${version ? ` ${version}` : ''}`,
		url,
		attribution: true,
		shareAlike,
		nonCommercial,
		noDerivatives
	};
}

function publicDomain(label: string, url: string): LicenseInfo {
	return { ...NONE, kind: 'publicDomain', label, url };
}

/** Read an Internet Archive `licenseurl`. */
export function parseLicenseUrl(raw: string | undefined): LicenseInfo {
	if (!raw) return NONE;
	// A few uploaders pasted the URL percent-encoded.
	let decoded = raw.trim();
	try {
		if (/^https?%3a/i.test(decoded)) decoded = decodeURIComponent(decoded);
	} catch {
		// keep it as given
	}
	const url = decoded.replace(/^http:\/\//i, 'https://');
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
			kind: 'open',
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

// ---- Search filter ----

/** Whether any reuse condition is asked for. */
export function rightsFilterActive(filter: RightsFilter | undefined): boolean {
	return !!(filter && (filter.open || filter.commercial || filter.modify));
}

/**
 * The same filter as an Internet Archive query clause.
 *
 * The search engine matches wildcards against the whole licenseurl, but a
 * hyphen inside one fails the query (`*-nd*` errors), so the flags are matched
 * as bare `nc` and `nd`. Neither appears anywhere else in a Creative Commons
 * URL: checked 2026-12-17, CC items minus `*nc*` (867 090) plus `*by-nc*`
 * (1 132 430) adds up to all CC items (2 002 357), give or take recent uploads.
 */
export function iaRightsClause(filter: RightsFilter | undefined): string {
	if (!rightsFilterActive(filter)) return '';
	let clause = ' AND licenseurl:*creativecommons.org*';
	if (filter!.commercial) clause += ' AND NOT licenseurl:*nc*';
	if (filter!.modify) clause += ' AND NOT licenseurl:*nd*';
	return clause;
}

/** Whether a licence grants what the filter asks for. Unknown never does. */
export function matchesRights(info: LicenseInfo, filter: RightsFilter | undefined): boolean {
	if (!rightsFilterActive(filter)) return true;
	if (info.kind === 'unknown') return false;
	if (filter!.commercial && info.nonCommercial) return false;
	if (filter!.modify && info.noDerivatives) return false;
	return true;
}

/** `?rights=commercial,modify` and back. `open` alone is written as `open`. */
export function rightsToParam(filter: RightsFilter | undefined): string {
	if (!rightsFilterActive(filter)) return '';
	const parts = (['commercial', 'modify'] as const).filter((k) => filter![k]);
	return parts.length ? parts.join(',') : 'open';
}

export function rightsFromParam(value: string | null | undefined): RightsFilter {
	const parts = new Set((value ?? '').split(',').map((p) => p.trim()));
	const commercial = parts.has('commercial');
	const modify = parts.has('modify');
	return { open: commercial || modify || parts.has('open'), commercial, modify };
}
