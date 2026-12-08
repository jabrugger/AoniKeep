<script lang="ts">
	import { onMount } from 'svelte';
	import type { VaultStore } from '../stores/vault.svelte.js';
	import type { NodeMeta, NodeRevision } from '../types.js';

	interface Props {
		vault: VaultStore;
		node: NodeMeta;
		onclose: () => void;
	}

	let { vault, node, onclose }: Props = $props();

	let revisions = $state<NodeRevision[]>([]);
	let selected = $state<NodeRevision | null>(null);
	let loading = $state(true);
	let busy = $state(false);

	async function load() {
		loading = true;
		revisions = await vault.getNodeRevisions(node.id);
		selected = revisions[0] ?? null;
		loading = false;
	}

	onMount(() => {
		void load();
	});

	function formatDate(ts: number): string {
		return new Date(ts).toLocaleString();
	}

	function reasonLabel(reason: NodeRevision['reason']): string {
		if (reason === 'manual') return 'Punto manual';
		if (reason === 'restore') return 'Antes de rebobinar';
		if (reason === 'pre-delete') return 'Antes de eliminar';
		return 'Auto-guardado';
	}

	async function handleSnapshot() {
		busy = true;
		try {
			await vault.createNodeSnapshot(node.id, 'manual');
			await load();
		} finally {
			busy = false;
		}
	}

	async function handleRewind(rev: NodeRevision) {
		if (node.isReadOnly) return;
		const ok = window.confirm(
			`¿Rebobinar "${node.title}" a la versión del ${formatDate(rev.createdAt)}? (Se guardará un respaldo automático de la versión actual).`,
		);
		if (!ok) return;
		busy = true;
		try {
			await vault.restoreNodeRevision(rev);
			onclose();
		} finally {
			busy = false;
		}
	}
</script>

<!-- svelte-ignore a11y_click_events_have_key_events -->
<!-- svelte-ignore a11y_no_static_element_interactions -->
<div class="modal-backdrop" onclick={onclose}>
	<div
		class="modal-card"
		role="dialog"
		aria-modal="true"
		aria-label="Historial de la nota"
		tabindex="-1"
		onclick={(e) => e.stopPropagation()}
		onkeydown={(e) => {
			if (e.key === 'Escape') onclose();
		}}>
		<header class="modal-header">
			<div>
				<strong>🕒 Historial: {node.title || 'Sin título'}</strong>
			</div>
			<div class="header-actions">
				<button type="button" class="action-btn" disabled={busy} onclick={() => void handleSnapshot()}>
					+ Guardar punto ahora
				</button>
				<button type="button" class="close-btn" aria-label="Cerrar" onclick={onclose}>×</button>
			</div>
		</header>

		<div class="split-body">
			<aside class="rev-list">
				{#if loading}
					<p class="empty">Cargando historial…</p>
				{:else if revisions.length === 0}
					<p class="empty">
						Todavía no hay versiones guardadas para esta nota. Podés crear un punto manual ahora o se guardarán automáticamente al editar.
					</p>
				{:else}
					{#each revisions as rev (rev.id)}
						<button
							type="button"
							class="rev-item"
							class:active={selected?.id === rev.id}
							onclick={() => (selected = rev)}>
							<div class="rev-date">{formatDate(rev.createdAt)}</div>
							<div class="rev-meta">
								<span class="tag">{reasonLabel(rev.reason)}</span>
								<span class="chars">{rev.content.length} cars.</span>
							</div>
						</button>
					{/each}
				{/if}
			</aside>

			<section class="rev-preview">
				{#if selected}
					<div class="preview-bar">
						<div>
							<strong>{selected.title || 'Sin título'}</strong>
							<small>{formatDate(selected.createdAt)}</small>
						</div>
						<button
							type="button"
							class="primary-btn"
							disabled={busy || node.isReadOnly}
							onclick={() => void handleRewind(selected!)}>
							⏪ Rebobinar a esta versión
						</button>
					</div>
					<pre class="preview-content">{selected.content || '(Nota vacía)'}</pre>
				{:else}
					<p class="empty">Seleccioná una versión para consultar su contenido.</p>
				{/if}
			</section>
		</div>
	</div>
</div>

<style>
	.modal-backdrop {
		position: fixed;
		inset: 0;
		z-index: 80;
		background: rgba(0, 0, 0, 0.58);
		display: grid;
		place-items: center;
		padding: 16px;
	}

	.modal-card {
		width: 100%;
		max-width: 820px;
		height: 76vh;
		display: flex;
		flex-direction: column;
		background: var(--bg-sidebar);
		border: 1px solid var(--border-strong);
		border-radius: 14px;
		box-shadow: var(--shadow-md);
		overflow: hidden;
	}

	.modal-header {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 10px;
		padding: 12px 16px;
		border-bottom: 1px solid var(--border-subtle);
	}

	.header-actions {
		display: flex;
		align-items: center;
		gap: 8px;
	}

	.action-btn {
		padding: 5px 10px;
		border-radius: 7px;
		border: 1px solid var(--border-subtle);
		background: var(--bg-surface);
		color: var(--fg-primary);
		font-size: 0.8rem;
		cursor: pointer;
	}

	.close-btn {
		border: none;
		background: transparent;
		font-size: 1.3rem;
		color: var(--fg-secondary);
		cursor: pointer;
	}

	.split-body {
		flex: 1;
		min-height: 0;
		display: flex;
	}

	.rev-list {
		width: 260px;
		border-right: 1px solid var(--border-subtle);
		overflow-y: auto;
		padding: 8px;
		display: flex;
		flex-direction: column;
		gap: 4px;
	}

	.rev-item {
		width: 100%;
		text-align: left;
		padding: 8px 10px;
		border-radius: 8px;
		border: 1px solid transparent;
		background: transparent;
		color: var(--fg-primary);
		cursor: pointer;
	}

	.rev-item:hover {
		background: var(--bg-hover);
	}

	.rev-item.active {
		background: var(--bg-selected);
		border-color: var(--accent);
	}

	.rev-date {
		font-size: 0.82rem;
		font-weight: 600;
	}

	.rev-meta {
		display: flex;
		justify-content: space-between;
		font-size: 0.72rem;
		color: var(--fg-muted);
		margin-top: 3px;
	}

	.rev-preview {
		flex: 1;
		min-width: 0;
		display: flex;
		flex-direction: column;
		background: var(--bg-surface);
	}

	.preview-bar {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 10px;
		padding: 10px 14px;
		border-bottom: 1px solid var(--border-subtle);
	}

	.preview-bar small {
		display: block;
		color: var(--fg-muted);
		font-size: 0.75rem;
	}

	.primary-btn {
		padding: 6px 12px;
		border: none;
		border-radius: 8px;
		background: var(--accent-strong);
		color: #fff;
		font-size: 0.82rem;
		font-weight: 600;
		cursor: pointer;
	}

	.primary-btn:disabled {
		opacity: 0.5;
		cursor: not-allowed;
	}

	.preview-content {
		flex: 1;
		margin: 0;
		padding: 14px 16px;
		overflow: auto;
		white-space: pre-wrap;
		word-break: break-word;
		font-family: inherit;
		font-size: 0.88rem;
		line-height: 1.55;
		color: var(--fg-primary);
	}

	.empty {
		padding: 20px 14px;
		color: var(--fg-muted);
		font-size: 0.86rem;
		line-height: 1.45;
	}

	@media (max-width: 680px) {
		.split-body {
			flex-direction: column;
		}
		.rev-list {
			width: 100%;
			max-height: 38%;
			border-right: none;
			border-bottom: 1px solid var(--border-subtle);
		}
	}
</style>
