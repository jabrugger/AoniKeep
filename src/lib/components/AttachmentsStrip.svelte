<script lang="ts">
	import { formatFileSize } from '../editor/links.js';
	import type { AttachmentMeta } from '../types.js';

	interface AttachmentSeries {
		seriesId: string;
		latest: AttachmentMeta;
		versions: AttachmentMeta[];
	}

	interface Props {
		attachments: AttachmentMeta[];
		readOnly?: boolean;
		onopen: (att: AttachmentMeta) => void;
		onremove: (att: AttachmentMeta) => void;
		onremoveseries?: (seriesId: string, latest: AttachmentMeta, versionCount: number) => void;
		onreplace?: (att: AttachmentMeta, file: File) => Promise<void> | void;
		onrestore?: (att: AttachmentMeta) => Promise<void> | void;
	}

	let {
		attachments,
		readOnly = false,
		onopen,
		onremove,
		onremoveseries,
		onreplace,
		onrestore,
	}: Props = $props();

	let fileInputRef = $state<HTMLInputElement | null>(null);
	let replaceTarget = $state<AttachmentMeta | null>(null);
	let historySeriesId = $state<string | null>(null);
	let busy = $state(false);

	const seriesList = $derived.by<AttachmentSeries[]>(() => {
		const map = new Map<string, AttachmentMeta[]>();
		for (const att of attachments) {
			const sid = att.seriesId ?? att.id;
			const list = map.get(sid);
			if (list) list.push(att);
			else map.set(sid, [att]);
		}
		const result: AttachmentSeries[] = [];
		for (const [seriesId, list] of map.entries()) {
			const sorted = [...list].sort(
				(a, b) => (b.version ?? 1) - (a.version ?? 1) || b.createdAt - a.createdAt,
			);
			result.push({
				seriesId,
				latest: sorted[0],
				versions: sorted,
			});
		}
		return result.sort((a, b) => a.latest.createdAt - b.latest.createdAt);
	});

	const activeHistorySeries = $derived(
		historySeriesId ? (seriesList.find((s) => s.seriesId === historySeriesId) ?? null) : null,
	);

	function triggerReplace(att: AttachmentMeta) {
		replaceTarget = att;
		if (fileInputRef) {
			fileInputRef.value = '';
			fileInputRef.click();
		}
	}

	async function handleFilePicked(e: Event) {
		const input = e.currentTarget as HTMLInputElement;
		const file = input.files?.[0];
		const target = replaceTarget;
		replaceTarget = null;
		if (!file || !target || !onreplace) return;
		busy = true;
		try {
			await onreplace(target, file);
		} finally {
			busy = false;
		}
	}

	async function handleRestore(att: AttachmentMeta) {
		if (!onrestore) return;
		busy = true;
		try {
			await onrestore(att);
		} finally {
			busy = false;
		}
	}

	function formatDate(ts: number): string {
		return new Date(ts).toLocaleString('es-AR', {
			day: '2-digit',
			month: '2-digit',
			year: '2-digit',
			hour: '2-digit',
			minute: '2-digit',
		});
	}
</script>

<input
	bind:this={fileInputRef}
	type="file"
	class="hidden-file-input"
	onchange={handleFilePicked} />

{#if seriesList.length > 0}
	<div class="attachments-strip" aria-label="Adjuntos cifrados">
		<span class="label">📎 Adjuntos ({seriesList.length}):</span>
		<div class="chips">
			{#each seriesList as series (series.seriesId)}
				{@const att = series.latest}
				{@const versionNum = att.version ?? 1}
				<div class="att-chip">
					<button
						type="button"
						class="att-open"
						title={`Abrir ${att.name}`}
						onclick={() => onopen(att)}>
						{att.name} <small>({formatFileSize(att.size)})</small>
					</button>

					{#if series.versions.length > 1 || versionNum > 1}
						<button
							type="button"
							class="att-ver"
							title={`Ver historial (${series.versions.length} versiones)`}
							onclick={() => (historySeriesId = series.seriesId)}>
							v{versionNum}
						</button>
					{/if}

					{#if !readOnly && onreplace}
						<button
							type="button"
							class="att-action"
							title={`Subir nueva versión de ${att.name}`}
							aria-label={`Subir nueva versión de ${att.name}`}
							disabled={busy}
							onclick={() => triggerReplace(att)}>
							↻
						</button>
					{/if}

					{#if !readOnly}
						<button
							type="button"
							class="att-del"
							title={`Eliminar ${att.name}`}
							aria-label={`Eliminar ${att.name}`}
							onclick={() => {
								if (onremoveseries) {
									onremoveseries(series.seriesId, att, series.versions.length);
								} else {
									onremove(att);
								}
							}}>
							×
						</button>
					{/if}
				</div>
			{/each}
		</div>
	</div>
{/if}

{#if activeHistorySeries}
	<!-- svelte-ignore a11y_click_events_have_key_events -->
	<!-- svelte-ignore a11y_no_static_element_interactions -->
	<div class="modal-backdrop" onclick={() => (historySeriesId = null)}>
		<div
			class="modal-card"
			role="dialog"
			aria-modal="true"
			aria-label="Historial de versiones del adjunto"
			tabindex="-1"
			onclick={(e) => e.stopPropagation()}
			onkeydown={(e) => {
				if (e.key === 'Escape') historySeriesId = null;
			}}>
			<header class="modal-header">
				<strong>📎 Versiones — {activeHistorySeries.latest.name}</strong>
				<button
					type="button"
					class="close-btn"
					aria-label="Cerrar"
					onclick={() => (historySeriesId = null)}>
					×
				</button>
			</header>

			<div class="modal-body">
				{#if !readOnly && onreplace}
					<div class="history-top-actions">
						<button
							type="button"
							class="primary-btn"
							disabled={busy}
							onclick={() => triggerReplace(activeHistorySeries.latest)}>
							↻ Subir nueva versión
						</button>
					</div>
				{/if}

				<div class="version-list">
					{#each activeHistorySeries.versions as ver, idx (ver.id)}
						<div class="version-row" class:current={idx === 0}>
							<div class="ver-info">
								<div class="ver-title">
									<span class="ver-badge">v{ver.version ?? 1}</span>
									<strong>{ver.name}</strong>
									{#if idx === 0}
										<span class="current-pill">Actual</span>
									{/if}
								</div>
								<small>{formatFileSize(ver.size)} · {formatDate(ver.createdAt)}</small>
							</div>
							<div class="ver-btns">
								<button type="button" class="btn" onclick={() => onopen(ver)}>Abrir</button>
								{#if idx > 0 && !readOnly && onrestore}
									<button
										type="button"
										class="btn"
										disabled={busy}
										onclick={() => void handleRestore(ver)}>
										Restaurar
									</button>
								{/if}
								{#if idx > 0 && !readOnly}
									<button
										type="button"
										class="btn danger"
										disabled={busy}
										onclick={() => onremove(ver)}>
										Eliminar
									</button>
								{/if}
							</div>
						</div>
					{/each}
				</div>
			</div>
		</div>
	</div>
{/if}

<style>
	.hidden-file-input {
		display: none;
	}

	.attachments-strip {
		display: flex;
		align-items: center;
		flex-wrap: wrap;
		gap: 6px;
		padding: 6px 16px;
		border-bottom: 1px solid var(--border-subtle);
		background: var(--bg-sidebar);
		font-size: 0.78rem;
	}

	.label {
		color: var(--fg-muted);
		flex-shrink: 0;
	}

	.chips {
		display: flex;
		flex-wrap: wrap;
		gap: 6px;
	}

	.att-chip {
		display: inline-flex;
		align-items: center;
		border: 1px solid var(--border-subtle);
		border-radius: 999px;
		background: var(--bg-surface);
		overflow: hidden;
	}

	.att-open {
		border: none;
		background: transparent;
		padding: 3px 8px;
		font-size: 0.76rem;
		cursor: pointer;
		color: var(--fg-primary);
	}

	.att-open small {
		color: var(--fg-muted);
	}

	.att-open:hover {
		background: var(--bg-hover);
	}

	.att-ver {
		border: none;
		border-left: 1px solid var(--border-subtle);
		background: color-mix(in srgb, var(--accent, #2563eb) 14%, transparent);
		padding: 3px 6px;
		font-size: 0.72rem;
		font-weight: 600;
		cursor: pointer;
		color: var(--accent, #2563eb);
	}

	.att-ver:hover {
		background: color-mix(in srgb, var(--accent, #2563eb) 24%, transparent);
	}

	.att-action,
	.att-del {
		border: none;
		border-left: 1px solid var(--border-subtle);
		background: transparent;
		padding: 3px 7px;
		font-size: 0.85rem;
		cursor: pointer;
		color: var(--fg-muted);
	}

	.att-action:hover {
		color: var(--accent, #2563eb);
		background: var(--bg-hover);
	}

	.att-del:hover {
		color: var(--danger);
		background: var(--bg-hover);
	}

	.modal-backdrop {
		position: fixed;
		inset: 0;
		background: rgba(0, 0, 0, 0.5);
		display: grid;
		place-items: center;
		z-index: 95;
		padding: 1rem;
	}

	.modal-card {
		width: min(500px, 100%);
		max-height: 85vh;
		display: flex;
		flex-direction: column;
		background: var(--bg-surface);
		border: 1px solid var(--border-subtle);
		border-radius: 12px;
		box-shadow: 0 18px 40px rgba(0, 0, 0, 0.35);
		overflow: hidden;
	}

	.modal-header {
		display: flex;
		align-items: center;
		justify-content: space-between;
		padding: 0.8rem 1rem;
		border-bottom: 1px solid var(--border-subtle);
	}

	.close-btn {
		background: transparent;
		border: none;
		font-size: 1.25rem;
		color: var(--fg-secondary);
		cursor: pointer;
	}

	.modal-body {
		padding: 0.9rem 1rem;
		overflow-y: auto;
		display: flex;
		flex-direction: column;
		gap: 0.75rem;
	}

	.history-top-actions {
		display: flex;
		justify-content: flex-end;
	}

	.version-list {
		display: flex;
		flex-direction: column;
		gap: 0.5rem;
	}

	.version-row {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 0.6rem;
		padding: 0.55rem 0.7rem;
		border-radius: 8px;
		border: 1px solid var(--border-subtle);
		background: var(--bg-sidebar);
	}

	.version-row.current {
		border-left: 3px solid var(--accent, #2563eb);
	}

	.ver-info {
		display: flex;
		flex-direction: column;
		gap: 0.15rem;
		min-width: 0;
	}

	.ver-title {
		display: flex;
		align-items: center;
		gap: 0.4rem;
		font-size: 0.84rem;
		color: var(--fg-primary);
	}

	.ver-badge {
		font-size: 0.72rem;
		font-weight: 700;
		color: var(--accent, #2563eb);
	}

	.current-pill {
		font-size: 0.68rem;
		padding: 1px 6px;
		border-radius: 999px;
		background: color-mix(in srgb, #10b981 18%, transparent);
		color: #10b981;
		font-weight: 600;
	}

	.ver-info small {
		font-size: 0.74rem;
		color: var(--fg-secondary);
	}

	.ver-btns {
		display: flex;
		gap: 0.35rem;
		flex-shrink: 0;
	}

	.btn,
	.primary-btn {
		border-radius: 6px;
		padding: 0.3rem 0.6rem;
		font-size: 0.78rem;
		cursor: pointer;
		border: 1px solid var(--border-subtle);
		background: var(--bg-surface);
		color: var(--fg-primary);
	}

	.primary-btn {
		background: var(--accent, #2563eb);
		border-color: var(--accent, #2563eb);
		color: #fff;
		font-weight: 500;
	}

	.btn.danger {
		color: var(--danger, #ef4444);
		border-color: color-mix(in srgb, var(--danger, #ef4444) 45%, var(--border-subtle));
	}
</style>
