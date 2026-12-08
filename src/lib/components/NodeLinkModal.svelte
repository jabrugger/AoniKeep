<script lang="ts">
	import { onMount } from 'svelte';
	import type { NodeMeta } from '../types.js';

	interface Props {
		nodes: NodeMeta[];
		currentNodeId: string | null;
		onpick: (node: NodeMeta) => void;
		oncancel: () => void;
	}

	let { nodes, currentNodeId, onpick, oncancel }: Props = $props();

	let query = $state('');
	let searchInput = $state<HTMLInputElement>();

	const filtered = $derived(
		nodes
			.filter((n) => n.deletedAt === null && n.id !== currentNodeId)
			.filter((n) => !query.trim() || n.title.toLowerCase().includes(query.trim().toLowerCase()))
			.slice(0, 40),
	);

	onMount(() => {
		searchInput?.focus();
	});

	function onKeyDown(e: KeyboardEvent) {
		if (e.key === 'Escape') {
			e.preventDefault();
			oncancel();
		} else if (e.key === 'Enter' && filtered.length > 0) {
			e.preventDefault();
			onpick(filtered[0]);
		}
	}
</script>

<!-- svelte-ignore a11y_click_events_have_key_events -->
<!-- svelte-ignore a11y_no_static_element_interactions -->
<div class="modal-backdrop" onclick={oncancel}>
	<div
		class="modal-card"
		role="dialog"
		aria-modal="true"
		aria-label="Enlazar a otra nota"
		tabindex="-1"
		onclick={(e) => e.stopPropagation()}
		onkeydown={onKeyDown}>
		<header class="modal-header">
			<strong>Enlazar a otra nota</strong>
			<button type="button" class="close-btn" aria-label="Cerrar" onclick={oncancel}>×</button>
		</header>

		<input
			bind:this={searchInput}
			type="search"
			class="search-input"
			bind:value={query}
			placeholder="Buscar nota por título…" />

		<div class="results">
			{#if filtered.length === 0}
				<p class="empty">No se encontraron notas.</p>
			{:else}
				{#each filtered as node (node.id)}
					<button type="button" class="result-row" onclick={() => onpick(node)}>
						<span aria-hidden="true">{node.icon ?? '📄'}</span>
						<span class="title">{node.title || 'Sin título'}</span>
						{#if node.isProtected}
							<span class="badge" title="Nota protegida">🛡️</span>
						{/if}
					</button>
				{/each}
			{/if}
		</div>
	</div>
</div>

<style>
	.modal-backdrop {
		position: fixed;
		inset: 0;
		z-index: 60;
		background: rgba(0, 0, 0, 0.55);
		display: grid;
		place-items: center;
		padding: 16px;
	}

	.modal-card {
		width: 100%;
		max-width: 440px;
		max-height: 75vh;
		display: flex;
		flex-direction: column;
		background: var(--bg-sidebar);
		border: 1px solid var(--border-strong);
		border-radius: 12px;
		box-shadow: var(--shadow-md);
		overflow: hidden;
	}

	.modal-header {
		display: flex;
		align-items: center;
		justify-content: space-between;
		padding: 12px 14px;
		border-bottom: 1px solid var(--border-subtle);
	}

	.close-btn {
		border: none;
		background: transparent;
		font-size: 1.2rem;
		cursor: pointer;
		color: var(--fg-secondary);
		padding: 0 4px;
	}

	.search-input {
		margin: 10px 12px;
		padding: 8px 10px;
		border-radius: 8px;
		border: 1px solid var(--border-strong);
		background: var(--bg-app);
		color: var(--fg-primary);
		font-size: 0.9rem;
	}

	.results {
		flex: 1;
		overflow-y: auto;
		padding: 0 8px 10px;
		display: flex;
		flex-direction: column;
		gap: 2px;
	}

	.empty {
		text-align: center;
		color: var(--fg-muted);
		font-size: 0.88rem;
		padding: 18px 0;
	}

	.result-row {
		display: flex;
		align-items: center;
		gap: 8px;
		width: 100%;
		text-align: left;
		padding: 8px 10px;
		border: none;
		border-radius: 7px;
		background: transparent;
		color: var(--fg-primary);
		cursor: pointer;
		font-size: 0.88rem;
	}

	.result-row:hover {
		background: var(--bg-hover);
	}

	.title {
		flex: 1;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
</style>
