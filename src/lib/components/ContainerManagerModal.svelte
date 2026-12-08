<script lang="ts">
	import { onMount } from 'svelte';
	import { containers, type ContainerEntry } from '../stores/containers.svelte.js';

	interface Props {
		onclose: () => void;
	}

	let { onclose }: Props = $props();

	const ICONS = ['🌲', '💼', '🏠', '📚', '💻', '💰', '🔐', '🧪', '🎯', '📁'];

	let newName = $state('');
	let newIcon = $state('💼');
	let nameInput = $state<HTMLInputElement>();

	onMount(() => {
		nameInput?.focus();
	});

	async function handleCreate(e: SubmitEvent) {
		e.preventDefault();
		if (!newName.trim()) return;
		await containers.createContainer(newName.trim(), newIcon);
		newName = '';
		onclose();
	}

	async function handleOpen(entry: ContainerEntry) {
		await containers.selectTab(entry.id);
		onclose();
	}

	function handleRename(entry: ContainerEntry) {
		const updated = window.prompt('Nuevo nombre del contenedor:', entry.name);
		if (updated && updated.trim()) {
			containers.renameContainer(entry.id, updated.trim());
		}
	}

	async function handleDelete(entry: ContainerEntry) {
		if (containers.containers.length <= 1) {
			window.alert('Debe quedar al menos un contenedor.');
			return;
		}
		const ok = window.confirm(
			`¿Eliminar permanentemente el contenedor "${entry.name}" y TODAS sus notas cifradas locales?`,
		);
		if (ok) {
			await containers.deleteContainer(entry.id);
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
		aria-label="Contenedores de AoniKeep"
		tabindex="-1"
		onclick={(e) => e.stopPropagation()}
		onkeydown={(e) => {
			if (e.key === 'Escape') onclose();
		}}>
		<header class="modal-header">
			<strong>Contenedores independientes</strong>
			<button type="button" class="close-btn" aria-label="Cerrar" onclick={onclose}>×</button>
		</header>

		<form class="create-box" onsubmit={handleCreate}>
			<div class="section-label">Crear nuevo contenedor (bóveda y clave independientes)</div>
			<div class="icon-row">
				{#each ICONS as icon}
					<button
						type="button"
						class="icon-opt"
						class:chosen={newIcon === icon}
						onclick={() => (newIcon = icon)}>
						{icon}
					</button>
				{/each}
			</div>
			<div class="input-row">
				<input
					bind:this={nameInput}
					type="text"
					bind:value={newName}
					placeholder="Ej: Trabajo, Personal, Finanzas…"
					required />
				<button type="submit" class="primary-btn">Crear</button>
			</div>
		</form>

		<div class="list-box">
			<div class="section-label">Tus contenedores ({containers.containers.length})</div>
			{#each containers.containers as entry (entry.id)}
				{@const isOpen = containers.openTabIds.includes(entry.id)}
				<div class="entry-row">
					<button type="button" class="entry-main" onclick={() => void handleOpen(entry)}>
						<span>{entry.icon}</span>
						<span class="entry-name">{entry.name}</span>
						<span class="entry-badge">{isOpen ? 'Abierto' : 'Cerrado'}</span>
					</button>
					<button
						type="button"
						class="small-btn"
						title="Renombrar"
						onclick={() => handleRename(entry)}>
						✏️
					</button>
					<button
						type="button"
						class="small-btn danger"
						title="Eliminar contenedor"
						disabled={containers.containers.length <= 1}
						onclick={() => void handleDelete(entry)}>
						🗑️
					</button>
				</div>
			{/each}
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
		max-width: 480px;
		max-height: 82vh;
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
		padding: 12px 16px;
		border-bottom: 1px solid var(--border-subtle);
	}

	.close-btn {
		border: none;
		background: transparent;
		color: var(--fg-secondary);
		font-size: 1.3rem;
		cursor: pointer;
	}

	.create-box {
		padding: 14px 16px;
		border-bottom: 1px solid var(--border-subtle);
		display: flex;
		flex-direction: column;
		gap: 10px;
	}

	.section-label {
		font-size: 0.78rem;
		color: var(--fg-muted);
	}

	.icon-row {
		display: flex;
		flex-wrap: wrap;
		gap: 4px;
	}

	.icon-opt {
		padding: 4px 7px;
		border-radius: 6px;
		border: 1px solid var(--border-subtle);
		background: var(--bg-surface);
		cursor: pointer;
		font-size: 0.92rem;
	}

	.icon-opt.chosen {
		border-color: var(--accent);
		background: var(--bg-selected);
	}

	.input-row {
		display: flex;
		gap: 8px;
	}

	.input-row input {
		flex: 1;
		padding: 8px 10px;
		border-radius: 8px;
		border: 1px solid var(--border-strong);
		background: var(--bg-app);
		color: var(--fg-primary);
		font-size: 0.9rem;
	}

	.primary-btn {
		padding: 8px 14px;
		border: none;
		border-radius: 8px;
		background: var(--accent-strong);
		color: #fff;
		font-weight: 600;
		cursor: pointer;
	}

	.list-box {
		padding: 12px 16px 16px;
		overflow-y: auto;
		display: flex;
		flex-direction: column;
		gap: 6px;
	}

	.entry-row {
		display: flex;
		align-items: center;
		gap: 6px;
	}

	.entry-main {
		flex: 1;
		display: flex;
		align-items: center;
		gap: 8px;
		padding: 8px 10px;
		border-radius: 8px;
		border: 1px solid var(--border-subtle);
		background: var(--bg-surface);
		color: var(--fg-primary);
		cursor: pointer;
		text-align: left;
	}

	.entry-main:hover {
		background: var(--bg-hover);
	}

	.entry-name {
		flex: 1;
		font-weight: 500;
	}

	.entry-badge {
		font-size: 0.72rem;
		color: var(--fg-muted);
	}

	.small-btn {
		padding: 7px 8px;
		border-radius: 8px;
		border: 1px solid var(--border-subtle);
		background: var(--bg-surface);
		cursor: pointer;
	}

	.small-btn:disabled {
		opacity: 0.4;
		cursor: not-allowed;
	}
</style>
