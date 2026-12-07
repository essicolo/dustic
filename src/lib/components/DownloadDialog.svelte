<script lang="ts">
	// Mounted once in the root layout, so it survives the card menu or list row
	// that opened it.
	import { downloadDialog, removeWithUndo } from '$lib/stores/downloadActions';
	import { offline, isInOfflineFolder } from '$lib/stores/offline';
	import { settings } from '$lib/stores/settings';
	import { notifications } from '$lib/stores/notifications';
	import { formatBytes } from '$lib/services/offlineStorage';
	import Icon from './Icon.svelte';
	import { _ } from '$lib/i18n';

	let dontAsk = $state(false);
	let busy = $state(false);

	let dialog = $derived($downloadDialog);
	let records = $derived(dialog?.records ?? []);
	let bytes = $derived(records.reduce((sum, r) => sum + (r.fileSize || 0), 0));
	let inFolder = $derived(records.some((r) => $isInOfflineFolder(r.track.identifier)));
	let asks = $derived($settings.confirmRemoveDownload !== false);

	function showModal(node: HTMLDialogElement) {
		node.showModal();
	}

	function close() {
		dontAsk = false;
		downloadDialog.set(null);
	}

	async function remove() {
		if (!dialog || busy) return;
		const current = dialog;
		const identifiers = current.records.map((r) => r.track.identifier);
		if (current.kind === 'item') {
			if (dontAsk) settings.setConfirmRemoveDownload(false);
			close();
			await removeWithUndo(identifiers);
			return;
		}
		busy = true;
		try {
			await offline.removeDownloads(identifiers);
			current.onRemoved?.();
		} catch (error) {
			console.error('Failed to remove downloads:', error);
			notifications.error('downloads.removeFailed');
		} finally {
			busy = false;
			close();
		}
	}

	function downloadAgain() {
		const tracks = records.map((r) => r.track);
		close();
		void offline.downloadTracks(tracks, { force: true, manual: true }).then((result) => {
			if (result.failed > 0) notifications.error('downloads.failed', { count: result.failed });
		});
	}
</script>

{#if dialog}
	<dialog
		class="modal modal-bottom sm:modal-middle"
		use:showModal
		onclose={close}
		aria-labelledby="download-dialog-title"
		data-testid="download-dialog"
	>
		<div class="modal-box">
			<h3 id="download-dialog-title" class="text-lg font-bold">
				{dialog.kind === 'bulk'
					? $_('downloads.bulkTitle', { values: { count: records.length } })
					: $_('downloads.dialogTitle')}
			</h3>
			<p class="mt-1 text-sm text-base-content/70 break-words">
				{#if dialog.kind === 'item'}
					{dialog.title}<br />
				{/if}
				{$_('downloads.fileStats', { values: { count: records.length, size: formatBytes(bytes) } })}
			</p>
			{#if inFolder}
				<p class="mt-2 text-sm text-warning">{$_('downloads.inFolder')}</p>
			{/if}

			{#if dialog.kind === 'item' && asks}
				<label class="mt-4 flex items-center gap-2 text-sm cursor-pointer">
					<input type="checkbox" class="checkbox checkbox-sm" bind:checked={dontAsk} />
					{$_('downloads.dontAsk')}
				</label>
			{/if}

			<!-- Stacked on phones, with the main action on top. -->
			<div class="modal-action flex-col-reverse gap-2 sm:flex-row [&>*]:!ms-0">
				<button type="button" class="btn btn-ghost" onclick={close}>{$_('common.cancel')}</button>
				{#if dialog.kind === 'item'}
					<button type="button" class="btn btn-ghost" onclick={downloadAgain}>
						{$_('downloads.again')}
					</button>
				{/if}
				<button type="button" class="btn btn-error" onclick={remove} disabled={busy}>
					{#if busy}
						<span class="loading loading-spinner loading-xs"></span>
					{:else}
						<Icon icon="solar:trash-bin-trash-linear" width="18" />
					{/if}
					{$_('downloads.remove')}
				</button>
			</div>
		</div>
		<form method="dialog" class="modal-backdrop">
			<button>{$_('common.close')}</button>
		</form>
	</dialog>
{/if}
