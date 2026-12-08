<script lang="ts">
	import type { VaultStore } from '../stores/vault.svelte.js';
	import type { NodeMeta } from '../types.js';

	let {
		vault,
		node,
		onopenhistory,
	}: { vault: VaultStore; node: NodeMeta; onopenhistory?: () => void } = $props();

	let showStyleMenu = $state(false);

	const ICONS = ['📄', '📝', '📁', '🌲', '💡', '🔑', '📌', '📚', '💻', '✅', '⭐', '🧪'];
	const COLORS = [null, '#38bdf8', '#34d399', '#fbbf24', '#f87171', '#a78bfa', '#f472b6'];

	const isProtectedLocked = $derived(
		node.isProtected && !vault.unlockedProtectedIds.has(node.id),
	);

	async function toggleReadOnly() {
		if (isProtectedLocked) return;
		await vault.updateNodeMeta(node.id, { isReadOnly: !node.isReadOnly });
	}

	async function toggleProtected() {
		if (isProtectedLocked) return;
		await vault.updateNodeMeta(node.id, { isProtected: !node.isProtected });
	}

	async function handleDelete() {
		if (isProtectedLocked) return;
		const confirmed = window.confirm(
			`¿Eliminar "${node.title || 'Sin título'}" y todas sus sub-notas?`,
		);
		if (confirmed) {
			await vault.deleteNode(node.id);
		}
	}
</script>

<div class="props-bar">
	<button
		type="button"
		class="pill"
		class:active={showStyleMenu}
		disabled={isProtectedLocked}
		onclick={() => (showStyleMenu = !showStyleMenu)}>
		{node.icon ?? '📄'} Ícono / Color
	</button>

	<button
		type="button"
		class="pill"
		class:active={node.isReadOnly}
		disabled={isProtectedLocked}
		onclick={toggleReadOnly}>
		🔒 {node.isReadOnly ? 'Solo lectura' : 'Editable'}
	</button>

	<button
		type="button"
		class="pill"
		class:active={node.isProtected}
		disabled={isProtectedLocked}
		title={isProtectedLocked ? 'Desbloqueá esta nota con tu PIN o clave primero' : undefined}
		onclick={toggleProtected}>
		🛡️ {node.isProtected ? 'Protegida' : 'Proteger'}
	</button>

	{#if node.isProtected && vault.unlockedProtectedIds.has(node.id)}
		<button
			type="button"
			class="pill warn"
			onclick={() => vault.relockProtectedNode(node.id)}>
			Ocultar ahora
		</button>
	{/if}

	{#if onopenhistory && !isProtectedLocked}
		<button type="button" class="pill" onclick={onopenhistory}>
			🕒 Historial
		</button>
	{/if}

	<button type="button" class="pill danger" disabled={isProtectedLocked} onclick={handleDelete}>
		Eliminar
	</button>
</div>

{#if showStyleMenu}
	<div class="style-picker">
		<div class="picker-row">
			<span class="label">Ícono:</span>
			<button
				type="button"
				class="chip"
				onclick={() => vault.updateNodeMeta(node.id, { icon: null })}>
				Auto
			</button>
			{#each ICONS as icon}
				<button
					type="button"
					class="chip"
					class:chosen={node.icon === icon}
					onclick={() => vault.updateNodeMeta(node.id, { icon })}>
					{icon}
				</button>
			{/each}
		</div>
		<div class="picker-row">
			<span class="label">Color:</span>
			{#each COLORS as color}
				<button
					type="button"
					class="color-chip"
					class:chosen={node.color === color}
					style:background={color ?? 'transparent'}
					title={color ?? 'Sin color'}
					onclick={() => vault.updateNodeMeta(node.id, { color })}>
					{color ? '' : '×'}
				</button>
			{/each}
		</div>
	</div>
{/if}

<style>
	.props-bar {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 6px;
		padding: 8px 16px;
		border-bottom: 1px solid var(--border-subtle);
		background: var(--bg-app);
	}

	.pill {
		padding: 4px 10px;
		border-radius: 999px;
		border: 1px solid var(--border-subtle);
		background: var(--bg-surface);
		color: var(--fg-secondary);
		font-size: 0.78rem;
		cursor: pointer;
	}

	.pill:hover {
		background: var(--bg-hover);
		color: var(--fg-primary);
	}

	.pill.active {
		border-color: var(--accent);
		color: var(--accent);
		background: var(--bg-selected);
	}

	.pill.warn {
		border-color: var(--warning);
		color: var(--warning);
	}

	.pill.danger {
		margin-left: auto;
		color: var(--danger);
	}

	.style-picker {
		padding: 8px 16px;
		border-bottom: 1px solid var(--border-subtle);
		background: var(--bg-sidebar);
		display: flex;
		flex-direction: column;
		gap: 8px;
	}

	.picker-row {
		display: flex;
		align-items: center;
		flex-wrap: wrap;
		gap: 5px;
	}

	.label {
		font-size: 0.78rem;
		color: var(--fg-muted);
		margin-right: 4px;
	}

	.chip {
		padding: 3px 7px;
		border-radius: 6px;
		border: 1px solid var(--border-subtle);
		background: var(--bg-surface);
		cursor: pointer;
		font-size: 0.85rem;
	}

	.chip.chosen {
		border-color: var(--accent);
		background: var(--bg-selected);
	}

	.color-chip {
		width: 22px;
		height: 22px;
		border-radius: 50%;
		border: 1px solid var(--border-strong);
		cursor: pointer;
		padding: 0;
		font-size: 0.75rem;
		color: var(--fg-secondary);
	}

	.color-chip.chosen {
		outline: 2px solid var(--accent);
		outline-offset: 2px;
	}
</style>
