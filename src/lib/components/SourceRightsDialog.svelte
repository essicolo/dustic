<script lang="ts">
	// "Source & rights": what a recording's licence allows, a credit ready to
	// paste, and the file itself to save. Mounted once in the root layout.
	import { sourceDialog } from '$lib/stores/sourceDialog';
	import { notifications } from '$lib/stores/notifications';
	import { getItemMetadata, downloadOptionsFor, type FileDownloadOption } from '$lib/services/internetArchive';
	import { getTrack as fwGetTrack, isFunkwhaleTrack } from '$lib/services/funkwhale';
	import { unifiedGetTrack } from '$lib/services/sources';
	import { fetchAudio, formatBytes } from '$lib/services/offlineStorage';
	import {
		licenseForTrack,
		sourcePageUrl,
		downloadFileName,
		type LicenseInfo,
		type LicenseKind
	} from '$lib/utils/license';
	import type { Track } from '$lib/types';
	import Icon from './Icon.svelte';
	import { _ } from '$lib/i18n';

	const KIND: Record<LicenseKind, { icon: string; tone: string }> = {
		publicDomain: { icon: 'solar:check-circle-linear', tone: 'text-success' },
		open: { icon: 'solar:document-text-linear', tone: 'text-base-content' },
		unknown: { icon: 'solar:question-circle-linear', tone: 'text-base-content/70' }
	};

	let loading = $state(false);
	let failed = $state(false);
	let track = $state<Track | null>(null);
	let info = $state<LicenseInfo | null>(null);
	let files = $state<FileDownloadOption[]>([]);
	let saving = $state<string | null>(null);

	let requested = $derived($sourceDialog);
	let sourceUrl = $derived(track ? sourcePageUrl(track) : undefined);
	let licenseName = $derived(
		info?.kind === 'publicDomain' && info.label === 'Public Domain' ? $_('rights.publicDomain') : info?.label
	);
	let needsCredit = $derived(!!info && info.kind !== 'unknown');
	// What an open licence grants, one line each.
	let permissions = $derived(
		info?.kind === 'open'
			? [
					{ key: 'share', allowed: true },
					{ key: 'commercial', allowed: !info.nonCommercial },
					{ key: 'modify', allowed: !info.noDerivatives }
				]
			: []
	);
	let credit = $derived(
		track && info
			? $_(licenseName ? 'rights.creditLine' : 'rights.creditLineNoLicense', {
					values: {
						title: track.title,
						// A track named after its position needs its album to be found.
						hasAlbum: track.album && track.album !== track.title ? 'yes' : 'no',
						album: track.album ?? '',
						artist: track.artist,
						url: sourceUrl ?? '',
						license: licenseName ?? ''
					}
				})
			: ''
	);

	// A later open replaces an earlier one still loading.
	let generation = 0;
	$effect(() => {
		const target = requested;
		if (target) void load(target, ++generation);
	});

	async function load(target: Track, gen: number) {
		loading = true;
		failed = false;
		track = target;
		info = null;
		files = [];
		try {
			if (isFunkwhaleTrack(target.identifier)) {
				// Tracks saved before licences were read carry none: ask again.
				const full = (await fwGetTrack(target.identifier)) ?? target;
				if (gen !== generation) return;
				track = full;
				info = licenseForTrack(full);
				files = full.streamUrl
					? [
							{
								filename: '',
								format: full.format.toUpperCase(),
								extension: full.format || 'mp3',
								original: true,
								url: full.streamUrl
							}
						]
					: [];
			} else {
				// A search result knows its item, not which file it plays.
				const full = target.filename ? target : ((await unifiedGetTrack(target.identifier)) ?? target);
				const itemId = target.identifier.split('#')[0];
				const meta = await getItemMetadata(itemId);
				if (gen !== generation) return;
				track = { ...full, metadata: meta.metadata };
				info = licenseForTrack(track);
				files = full.filename ? downloadOptionsFor(itemId, meta.files, full.filename) : [];
			}
		} catch (error) {
			console.error('Failed to load source details:', error);
			if (gen === generation) failed = true;
		} finally {
			if (gen === generation) loading = false;
		}
	}

	function showModal(node: HTMLDialogElement) {
		node.showModal();
	}

	function close() {
		generation++;
		sourceDialog.set(null);
	}

	async function copyCredit() {
		try {
			await navigator.clipboard.writeText(credit);
			notifications.info('rights.creditCopied');
		} catch {
			notifications.error('rights.copyFailed');
		}
	}

	async function save(file: FileDownloadOption) {
		if (!track || saving) return;
		saving = file.url;
		try {
			const response = await fetchAudio(file.url);
			const blob = await response.blob();
			const href = URL.createObjectURL(blob);
			const a = document.createElement('a');
			a.href = href;
			a.download = downloadFileName(track, file.extension);
			document.body.appendChild(a);
			a.click();
			a.remove();
			// Safari reads the blob after click() returns.
			setTimeout(() => URL.revokeObjectURL(href), 60_000);
		} catch (error) {
			console.error('Failed to save file:', error);
			notifications.error('rights.downloadFailed');
		} finally {
			saving = null;
		}
	}
</script>

{#if requested}
	<dialog
		class="modal modal-bottom sm:modal-middle"
		use:showModal
		onclose={close}
		aria-labelledby="source-dialog-title"
		data-testid="source-dialog"
	>
		<div class="modal-box max-w-lg">
			<h3 id="source-dialog-title" class="text-lg font-bold">{$_('rights.title')}</h3>
			<p class="mt-1 text-sm text-base-content/70 break-words">
				{requested.title}{#if requested.artist}{` · ${requested.artist}`}{/if}
			</p>

			{#if loading}
				<div class="flex justify-center py-8">
					<span class="loading loading-spinner"></span>
				</div>
			{:else if failed || !info}
				<p class="mt-4 text-sm text-error">{$_('rights.loadFailed')}</p>
			{:else}
				{@const k = KIND[info.kind]}
				<!-- Licence and what it allows -->
				<section class="mt-4 border border-base-300 p-3" data-testid="source-license" data-kind={info.kind}>
					<div class="flex items-start gap-3">
						<Icon icon={k.icon} width="24" class="{k.tone} shrink-0 mt-0.5" />
						<div class="min-w-0 flex-1">
							<p class="font-semibold">
								{#if info.kind === 'open' && licenseName}
									{#if info.url}
										<a href={info.url} target="_blank" rel="noopener noreferrer" class="link">{licenseName}</a>
									{:else}
										{licenseName}
									{/if}
								{:else}
									{$_(`rights.kind.${info.kind}.title`)}
								{/if}
							</p>
							{#if info.kind === 'open'}
								<ul class="mt-2 space-y-1 text-sm" data-testid="source-permissions">
									{#each permissions as p (p.key)}
										<li class="flex items-start gap-2" data-allowed={p.allowed}>
											<Icon
												icon={p.allowed ? 'solar:check-circle-linear' : 'solar:forbidden-circle-linear'}
												width="18"
												class="{p.allowed ? 'text-success' : 'text-error'} shrink-0 mt-px"
											/>
											<span>
												{$_(`rights.permission.${p.key}.${p.allowed ? 'yes' : 'no'}`)}
												{#if p.key === 'modify'}
													<span class="text-base-content/60">{$_('rights.permission.modify.examples')}</span>
												{/if}
											</span>
										</li>
									{/each}
								</ul>
								<p class="mt-2 text-sm text-base-content/70">{$_('rights.condition.credit')}</p>
								{#if info.shareAlike && !info.noDerivatives}
									<p class="mt-1 text-sm text-base-content/70">{$_('rights.condition.shareAlike')}</p>
								{/if}
							{:else}
								<p class="text-sm text-base-content/70 mt-1">
									{$_(
										info.kind === 'unknown' && info.label
											? 'rights.kind.unrecognized'
											: `rights.kind.${info.kind}.body`
									)}
								</p>
								{#if info.label && info.url}
									<p class="text-sm mt-2">
										{$_('rights.license')}
										<a href={info.url} target="_blank" rel="noopener noreferrer" class="link">{licenseName}</a>
									</p>
								{/if}
							{/if}
							{#if info.rightsText}
								<p class="text-sm mt-2 break-words">
									<span class="text-base-content/70">{$_('rights.rightsText')}</span>
									{info.rightsText}
								</p>
							{/if}
						</div>
					</div>
				</section>

				<!-- Credit, ready to paste -->
				{#if needsCredit}
					<section class="mt-4">
						<h4 class="text-sm font-semibold">{$_('rights.creditHeader')}</h4>
						<div class="mt-1 flex items-start gap-2">
							<p class="flex-1 min-w-0 text-sm bg-base-200 p-2 break-words select-all" data-testid="source-credit">
								{credit}
							</p>
							<button
								type="button"
								class="btn btn-ghost btn-sm btn-square"
								onclick={copyCredit}
								title={$_('rights.copyCredit')}
								aria-label={$_('rights.copyCredit')}
							>
								<Icon icon="solar:copy-linear" width="18" />
							</button>
						</div>
					</section>
				{/if}

				<!-- The file itself -->
				<section class="mt-4">
					<h4 class="text-sm font-semibold">{$_('rights.filesHeader')}</h4>
					{#if files.length === 0}
						<p class="mt-1 text-sm text-base-content/70">{$_('rights.noFiles')}</p>
					{:else}
						<ul class="mt-1 divide-y divide-base-300 border-y border-base-300" data-testid="source-files">
							{#each files as file (file.url)}
								<li class="flex items-center gap-3 py-2">
									<div class="flex-1 min-w-0 text-sm">
										<span class="font-medium">{file.format}</span>
										{#if file.size}<span class="text-base-content/70"> · {formatBytes(file.size)}</span>{/if}
										{#if file.original && files.length > 1}
											<span class="badge badge-sm ms-1">{$_('rights.original')}</span>
										{/if}
									</div>
									<button
										type="button"
										class="btn btn-ghost btn-sm"
										onclick={() => save(file)}
										disabled={saving !== null}
										data-testid="source-save"
									>
										{#if saving === file.url}
											<span class="loading loading-spinner loading-xs"></span>
										{:else}
											<Icon icon="solar:download-minimalistic-linear" width="18" />
										{/if}
										{$_('rights.save')}
									</button>
								</li>
							{/each}
						</ul>
						{#if files.length > 1}
							<p class="mt-1 text-xs text-base-content/70">{$_('rights.formatHint')}</p>
						{/if}
					{/if}
				</section>

				<p class="mt-4 text-xs text-base-content/70">{$_('rights.disclaimer')}</p>
			{/if}

			<div class="modal-action flex-col-reverse gap-2 sm:flex-row [&>*]:!ms-0">
				{#if sourceUrl}
					<a href={sourceUrl} target="_blank" rel="noopener noreferrer" class="btn btn-ghost">
						<Icon icon="solar:link-circle-linear" width="18" />
						{$_('rights.viewSource')}
					</a>
				{/if}
				<button type="button" class="btn btn-primary" onclick={close}>{$_('common.close')}</button>
			</div>
		</div>
		<form method="dialog" class="modal-backdrop">
			<button>{$_('common.close')}</button>
		</form>
	</dialog>
{/if}
