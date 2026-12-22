<script lang="ts">
	import type { VaultStore } from '../stores/vault.svelte.js';
	import type { NodeMeta, NoteKind } from '../types.js';

	let {
		vault,
		node,
		onopenhistory,
		onaddsecret,
	}: {
		vault: VaultStore;
		node: NodeMeta;
		onopenhistory?: () => void;
		onaddsecret?: () => void;
	} = $props();

	let showStyleMenu = $state(false);
	let tagInput = $state('');

	const ICONS = ['📄', '📝', '📁', '🌲', '💡', '🔑', '📌', '📚', '💻', '✅', '⭐', '🧪'];
	const COLORS = [null, '#38bdf8', '#34d399', '#fbbf24', '#f87171', '#a78bfa', '#f472b6'];

	const isProtectedLocked = $derived(
		node.isProtected && !vault.unlockedProtectedIds.has(node.id),
	);

	async function togglePin() {
		if (isProtectedLocked) return;
		await vault.togglePinNode(node.id);
	}

	async function toggleArchive() {
		if (isProtectedLocked) return;
		await vault.toggleArchiveNode(node.id);
	}

	async function commitTagInput() {
		if (isProtectedLocked || node.isReadOnly) return;
		const val = tagInput.trim();
		if (!val) return;
		tagInput = '';
		for (const part of val.split(',')) {
			if (part.trim()) {
				await vault.addTagToNode(node.id, part);
			}
		}
	}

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

	<select
		class="pill kind-select"
		aria-label="Tipo de nota"
		title="Cambiar tipo de nota (el contenido se conserva en Markdown GFM)"
		disabled={isProtectedLocked || node.isReadOnly}
		value={node.noteKind ?? 'note'}
		onchange={(e) =>
			void vault.updateNodeMeta(node.id, {
				noteKind: e.currentTarget.value as NoteKind,
			})}>
		<option value="note">📝 Nota</option>
		<option value="checklist">☑️ Checklist</option>
		<option value="sheet">📊 Hoja de cálculo</option>
	</select>

	<button
		type="button"
		class="pill"
		class:active={Boolean(node.isPinned)}
		disabled={isProtectedLocked}
		title={node.isPinned ? 'Quitar de favoritos' : 'Fijar en favoritos'}
		onclick={togglePin}>
		{node.isPinned ? '⭐ Fijada' : '☆ Fijar'}
	</button>

	<button
		type="button"
		class="pill"
		class:active={Boolean(node.isArchived)}
		disabled={isProtectedLocked}
		title={node.isArchived ? 'Restaurar al árbol activo' : 'Archivar nota (ocultar del árbol activo)'}
		onclick={toggleArchive}>
		📦 {node.isArchived ? 'Archivada' : 'Archivar'}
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

	{#if onaddsecret && !isProtectedLocked && !node.isReadOnly}
		<button type="button" class="pill" title="Agregar campo secreto o código 2FA (TOTP)" onclick={onaddsecret}>
			🔑 + Secreto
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

{#if !isProtectedLocked}
	<div class="tags-bar" aria-label="Etiquetas de la nota">
		<span class="tags-label">🏷️</span>
		{#each node.tags ?? [] as tag (tag)}
			<span class="tag-chip">
				#{tag}
				{#if !node.isReadOnly}
					<button
						type="button"
						class="tag-del"
						aria-label={`Quitar etiqueta ${tag}`}
						onclick={() => void vault.removeTagFromNode(node.id, tag)}>
						×
					</button>
				{/if}
			</span>
		{/each}
		{#if !node.isReadOnly}
			<input
				type="text"
				class="tag-input"
				list="aonikeep-all-tags"
				bind:value={tagInput}
				placeholder="+ etiqueta (Enter)"
				onkeydown={(e) => {
					if (e.key === 'Enter' || e.key === ',') {
						e.preventDefault();
						void commitTagInput();
					}
				}}
				onblur={() => void commitTagInput()} />
			<datalist id="aonikeep-all-tags">
				{#each vault.allTags as entry (entry.tag)}
					<option value={entry.tag}></option>
				{/each}
			</datalist>
		{/if}
	</div>
{/if}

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

	.kind-select {
		font-family: inherit;
	}

	.tags-bar {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 5px;
		padding: 5px 16px;
		border-bottom: 1px solid var(--border-subtle);
		background: var(--bg-app);
		font-size: 0.76rem;
	}

	.tags-label {
		opacity: 0.75;
	}

	.tag-chip {
		display: inline-flex;
		align-items: center;
		gap: 4px;
		padding: 2px 8px;
		border-radius: 999px;
		background: color-mix(in srgb, var(--accent, #2563eb) 14%, var(--bg-surface));
		border: 1px solid color-mix(in srgb, var(--accent, #2563eb) 35%, var(--border-subtle));
		color: var(--fg-primary);
		font-weight: 500;
	}

	.tag-del {
		border: none;
		background: transparent;
		color: var(--fg-secondary);
		cursor: pointer;
		padding: 0 2px;
		font-size: 0.85rem;
		line-height: 1;
	}

	.tag-del:hover {
		color: var(--danger, #ef4444);
	}

	.tag-input {
		border: 1px dashed var(--border-subtle);
		background: transparent;
		color: var(--fg-primary);
		border-radius: 999px;
		padding: 2px 9px;
		font-size: 0.75rem;
		width: 130px;
		outline: none;
	}

	.tag-input:focus {
		border-color: var(--accent, #2563eb);
		border-style: solid;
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
