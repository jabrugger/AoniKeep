<script lang="ts">
	import { onMount } from 'svelte';
	import type { VaultStore } from '../stores/vault.svelte.js';
	import type { NodeMeta, NodeRevision } from '../types.js';

	interface Props {
		vault: VaultStore;
		containerName: string;
		onopenrestored: (nodeId: string) => void;
		onclose: () => void;
	}

	let { vault, containerName, onopenrestored, onclose }: Props = $props();

	let tab = $state<'trash' | 'timeline'>('trash');
	let recentRevisions = $state<NodeRevision[]>([]);
	let loading = $state(true);

	let previewTitle = $state('');
	let previewDate = $state<number | null>(null);
	let previewContent = $state<string | null>(null);
	let selectedDeleted = $state<NodeMeta | null>(null);
	let selectedRevision = $state<NodeRevision | null>(null);

	async function loadTimeline() {
		loading = true;
		recentRevisions = await vault.getContainerRecentRevisions(100);
		loading = false;
	}

	onMount(() => {
		void loadTimeline();
	});

	function formatDate(ts: number | null): string {
		return ts ? new Date(ts).toLocaleString() : '';
	}

	async function inspectDeleted(node: NodeMeta) {
		selectedDeleted = node;
		selectedRevision = null;
		previewTitle = node.title || 'Sin título';
		previewDate = node.deletedAt;
		const body = await vault.getDeletedNodeBody(node.id);
		previewContent =
			body === null ? '🛡️ Nota protegida: restaurá la nota para desbloquearla.' : body;
	}

	function inspectRevision(rev: NodeRevision) {
		selectedRevision = rev;
		selectedDeleted = null;
		previewTitle = rev.title || 'Sin título';
		previewDate = rev.createdAt;
		previewContent = rev.content;
	}

	async function handleRestoreDeleted(node: NodeMeta) {
		await vault.restoreDeletedNode(node.id);
		selectedDeleted = null;
		previewContent = null;
		onopenrestored(node.id);
		onclose();
	}

	async function handlePurgeDeleted(node: NodeMeta) {
		if (!window.confirm(`¿Eliminar definitivamente "${node.title}"? No se podrá recuperar.`)) {
			return;
		}
		await vault.purgeDeletedNode(node.id);
		if (selectedDeleted?.id === node.id) {
			selectedDeleted = null;
			previewContent = null;
		}
	}

	async function handleRewindRevision(rev: NodeRevision) {
		if (
			!window.confirm(
				`¿Rebobinar "${rev.title}" a la versión del ${formatDate(rev.createdAt)}?`,
			)
		) {
			return;
		}
		await vault.restoreNodeRevision(rev);
		onopenrestored(rev.nodeId);
		onclose();
	}
</script>

<!-- svelte-ignore a11y_click_events_have_key_events -->
<!-- svelte-ignore a11y_no_static_element_interactions -->
<div class="modal-backdrop" onclick={onclose}>
	<div
		class="modal-card"
		role="dialog"
		aria-modal="true"
		aria-label="Historial y papelera del contenedor"
		tabindex="-1"
		onclick={(e) => e.stopPropagation()}
		onkeydown={(e) => {
			if (e.key === 'Escape') onclose();
		}}>
		<header class="modal-header">
			<div class="header-left">
				<strong>🕒 Historial y Papelera — {containerName}</strong>
				<div class="tabs">
					<button
						type="button"
						class="tab-btn"
						class:active={tab === 'trash'}
						onclick={() => (tab = 'trash')}>
						🗑️ Eliminadas ({vault.deletedNodes.length})
					</button>
					<button
						type="button"
						class="tab-btn"
						class:active={tab === 'timeline'}
						onclick={() => (tab = 'timeline')}>
						⏪ Cambios recientes ({recentRevisions.length})
					</button>
				</div>
			</div>
			<button type="button" class="close-btn" aria-label="Cerrar" onclick={onclose}>×</button>
		</header>

		<div class="split-body">
			<aside class="list-pane">
				{#if tab === 'trash'}
					{#if vault.deletedNodes.length === 0}
						<p class="empty">No hay notas eliminadas en este contenedor.</p>
					{:else}
						{#each vault.deletedNodes as node (node.id)}
							<button
								type="button"
								class="list-item"
								class:active={selectedDeleted?.id === node.id}
								onclick={() => void inspectDeleted(node)}>
								<div class="item-title">
									<span>{node.icon ?? '📄'}</span>
									<span>{node.title || 'Sin título'}</span>
								</div>
								<div class="item-sub">Eliminada: {formatDate(node.deletedAt)}</div>
							</button>
						{/each}
					{/if}
				{:else if loading}
					<p class="empty">Cargando cambios del contenedor…</p>
				{:else if recentRevisions.length === 0}
					<p class="empty">Todavía no hay revisiones registradas en este contenedor.</p>
				{:else}
					{#each recentRevisions as rev (rev.id)}
						<button
							type="button"
							class="list-item"
							class:active={selectedRevision?.id === rev.id}
							onclick={() => inspectRevision(rev)}>
							<div class="item-title">{rev.title || 'Sin título'}</div>
							<div class="item-sub">
								{formatDate(rev.createdAt)} · {rev.reason}
							</div>
						</button>
					{/each}
				{/if}
			</aside>

			<section class="preview-pane">
				{#if previewContent !== null}
					<div class="preview-bar">
						<div>
							<strong>{previewTitle}</strong>
							<small>{formatDate(previewDate)}</small>
						</div>
						<div class="preview-actions">
							{#if selectedDeleted}
								<button
									type="button"
									class="primary-btn"
									onclick={() => void handleRestoreDeleted(selectedDeleted!)}>
									♻️ Restaurar
								</button>
								<button
									type="button"
									class="danger-btn"
									onclick={() => void handlePurgeDeleted(selectedDeleted!)}>
									Purgar
								</button>
							{:else if selectedRevision}
								<button
									type="button"
									class="primary-btn"
									onclick={() => void handleRewindRevision(selectedRevision!)}>
									⏪ Rebobinar nota
								</button>
							{/if}
						</div>
					</div>
					<pre class="preview-content">{previewContent || '(Nota vacía)'}</pre>
				{:else}
					<p class="empty">
						Seleccioná una nota eliminada o una revisión reciente para consultarla o restaurarla.
					</p>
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
		max-width: 860px;
		height: 78vh;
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
		align-items: flex-start;
		justify-content: space-between;
		gap: 10px;
		padding: 12px 16px;
		border-bottom: 1px solid var(--border-subtle);
	}

	.header-left {
		display: flex;
		flex-direction: column;
		gap: 8px;
	}

	.tabs {
		display: flex;
		gap: 6px;
	}

	.tab-btn {
		padding: 5px 10px;
		border-radius: 7px;
		border: 1px solid var(--border-subtle);
		background: var(--bg-surface);
		color: var(--fg-secondary);
		font-size: 0.8rem;
		cursor: pointer;
	}

	.tab-btn.active {
		border-color: var(--accent);
		color: var(--accent);
		background: var(--bg-selected);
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

	.list-pane {
		width: 280px;
		border-right: 1px solid var(--border-subtle);
		overflow-y: auto;
		padding: 8px;
		display: flex;
		flex-direction: column;
		gap: 4px;
	}

	.list-item {
		width: 100%;
		text-align: left;
		padding: 8px 10px;
		border-radius: 8px;
		border: 1px solid transparent;
		background: transparent;
		color: var(--fg-primary);
		cursor: pointer;
	}

	.list-item:hover {
		background: var(--bg-hover);
	}

	.list-item.active {
		background: var(--bg-selected);
		border-color: var(--accent);
	}

	.item-title {
		display: flex;
		gap: 6px;
		font-size: 0.85rem;
		font-weight: 600;
	}

	.item-sub {
		font-size: 0.72rem;
		color: var(--fg-muted);
		margin-top: 3px;
	}

	.preview-pane {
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

	.preview-actions {
		display: flex;
		gap: 6px;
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

	.danger-btn {
		padding: 6px 10px;
		border-radius: 8px;
		border: 1px solid var(--border-subtle);
		background: transparent;
		color: var(--danger);
		font-size: 0.8rem;
		cursor: pointer;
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
		.list-pane {
			width: 100%;
			max-height: 38%;
			border-right: none;
			border-bottom: 1px solid var(--border-subtle);
		}
	}
</style>
