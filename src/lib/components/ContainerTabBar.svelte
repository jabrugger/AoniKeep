<script lang="ts">
	import { containers } from '../stores/containers.svelte.js';

	interface Props {
		onbeforechange?: () => Promise<void> | void;
		onopenmanager: () => void;
	}

	let { onbeforechange, onopenmanager }: Props = $props();

	async function handleSelect(id: string) {
		if (containers.activeId === id) return;
		await onbeforechange?.();
		await containers.selectTab(id);
	}

	async function handleClose(id: string, e: MouseEvent) {
		e.stopPropagation();
		await onbeforechange?.();
		await containers.closeTab(id);
	}
</script>

<div class="tab-bar" role="tablist" aria-label="Contenedores abiertos">
	<div class="tabs-scroll">
		{#each containers.openTabs as tab (tab.id)}
			{@const store = containers.getStore(tab.id)}
			{@const isLocked = store?.status === 'locked'}
			{@const isActive = containers.activeId === tab.id}
			<div
				class="tab"
				class:active={isActive}
				role="tab"
				aria-selected={isActive}
				tabindex="0"
				onclick={() => void handleSelect(tab.id)}
				onkeydown={(e) => {
					if (e.key === 'Enter' || e.key === ' ') {
						e.preventDefault();
						void handleSelect(tab.id);
					}
				}}>
				<span class="tab-icon" aria-hidden="true">{tab.icon}</span>
				<span class="tab-name">{tab.name}</span>
				{#if isLocked}
					<span class="tab-lock" title="Contenedor bloqueado">🔒</span>
				{/if}
				{#if containers.openTabs.length > 1}
					<button
						type="button"
						class="tab-close"
						title={`Cerrar pestaña ${tab.name} (bloquea en memoria)`}
						aria-label={`Cerrar ${tab.name}`}
						onclick={(e) => void handleClose(tab.id, e)}>
						×
					</button>
				{/if}
			</div>
		{/each}

		<button
			type="button"
			class="add-tab-btn"
			title="Nuevo contenedor o abrir existente"
			aria-label="Gestionar contenedores"
			onclick={onopenmanager}>
			+
		</button>
	</div>

	{#if containers.openTabs.length > 1}
		<button
			type="button"
			class="lock-all-btn"
			title="Bloquear todos los contenedores"
			onclick={async () => {
				await onbeforechange?.();
				containers.lockAll();
			}}>
			🔒 Todo
		</button>
	{/if}
</div>

<style>
	.tab-bar {
		height: 36px;
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 6px;
		padding: 0 8px;
		background: var(--bg-app);
		border-bottom: 1px solid var(--border-subtle);
		user-select: none;
		flex-shrink: 0;
	}

	.tabs-scroll {
		display: flex;
		align-items: flex-end;
		gap: 4px;
		overflow-x: auto;
		height: 100%;
		padding-top: 4px;
		flex: 1;
		min-width: 0;
	}

	.tab {
		height: 31px;
		max-width: 210px;
		display: inline-flex;
		align-items: center;
		gap: 6px;
		padding: 0 10px;
		border-radius: 8px 8px 0 0;
		border: 1px solid transparent;
		border-bottom: none;
		background: transparent;
		color: var(--fg-secondary);
		font-size: 0.82rem;
		cursor: pointer;
		flex-shrink: 0;
		transition: background 0.12s, color 0.12s;
	}

	.tab:hover {
		background: var(--bg-hover);
		color: var(--fg-primary);
	}

	.tab.active {
		background: var(--bg-sidebar);
		border-color: var(--border-subtle);
		color: var(--fg-primary);
		font-weight: 600;
	}

	.tab-icon {
		font-size: 0.88rem;
	}

	.tab-name {
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}

	.tab-lock {
		font-size: 0.72rem;
		opacity: 0.8;
	}

	.tab-close {
		width: 18px;
		height: 18px;
		border: none;
		border-radius: 4px;
		background: transparent;
		color: var(--fg-muted);
		cursor: pointer;
		padding: 0;
		font-size: 0.95rem;
		line-height: 1;
		display: inline-flex;
		align-items: center;
		justify-content: center;
	}

	.tab-close:hover {
		background: var(--bg-elevated);
		color: var(--fg-primary);
	}

	.add-tab-btn {
		height: 26px;
		width: 26px;
		margin-bottom: 3px;
		border-radius: 6px;
		border: 1px solid var(--border-subtle);
		background: var(--bg-surface);
		color: var(--fg-secondary);
		font-size: 1rem;
		line-height: 1;
		cursor: pointer;
		flex-shrink: 0;
	}

	.add-tab-btn:hover {
		background: var(--bg-hover);
		color: var(--fg-primary);
	}

	.lock-all-btn {
		padding: 3px 8px;
		border-radius: 6px;
		border: 1px solid var(--border-subtle);
		background: var(--bg-surface);
		color: var(--fg-secondary);
		font-size: 0.74rem;
		cursor: pointer;
		flex-shrink: 0;
	}

	.lock-all-btn:hover {
		background: var(--bg-hover);
		color: var(--fg-primary);
	}
</style>
