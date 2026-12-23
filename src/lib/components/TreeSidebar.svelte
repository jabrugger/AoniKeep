<script lang="ts">
	import { getSyncProviderLabel, syncManager } from '../stores/sync.svelte.js';
	import type { VaultStore } from '../stores/vault.svelte.js';
	import type { SortMode } from '../types.js';

	interface Props {
		vault: VaultStore;
		containerId?: string;
		containerName?: string;
		containerIcon?: string;
		hasUnsavedDraft?: boolean;
		onselect?: () => void;
		onforcesync?: () => Promise<void> | void;
		onopensync?: () => void;
		onopentemplates?: () => void;
	}

	let {
		vault,
		containerId = '',
		containerName = 'AoniKeep',
		containerIcon = '🌲',
		hasUnsavedDraft = false,
		onselect,
		onforcesync,
		onopensync,
		onopentemplates,
	}: Props = $props();

	const syncStatus = $derived(containerId ? syncManager.getStatus(containerId) : 'idle');
	const syncConnected = $derived(containerId ? syncManager.isConnected(containerId) : false);
	const syncExpired = $derived(containerId ? syncManager.isSessionExpired(containerId) : false);
	const keyRotationRequired = $derived(
		containerId ? (syncManager.keyRotationRequiredByContainer[containerId] ?? null) : null,
	);
	const syncProvider = $derived(
		containerId ? syncManager.getProvider(containerId, containerName) : 'none',
	);
	const providerLabel = $derived(getSyncProviderLabel(syncProvider));
	const needsNetwork = $derived(syncProvider !== 'local-folder' && syncProvider !== 'none');
	const pendingChanges = $derived(
		vault.pendingSyncCount > 0 ? vault.pendingSyncCount : hasUnsavedDraft ? 1 : 0,
	);
	const syncSummary = $derived(containerId ? (syncManager.summaryByContainer[containerId] ?? null) : null);
	const syncError = $derived(containerId ? (syncManager.errorByContainer[containerId] ?? null) : null);
	const lastSyncAt = $derived(
		containerId
			? (syncSummary?.timestamp ?? syncManager.getConfig(containerId, containerName).lastSyncAt)
			: null,
	);

	function formatSyncTime(ts: number | null): string {
		if (!ts) return 'Nunca';
		return new Date(ts).toLocaleTimeString('es-AR', {
			hour: '2-digit',
			minute: '2-digit',
		});
	}

	let draggedId = $state<string | null>(null);
	let dropTargetId = $state<string | '__root__' | null>(null);
	let activeTagFilter = $state<string | null>(null);
	let showArchived = $state(false);

	const filteredTagNodes = $derived(
		activeTagFilter
			? vault.nodes
					.filter((n) => n.deletedAt === null && Boolean(n.tags?.includes(activeTagFilter!)))
					.sort((a, b) => a.title.localeCompare(b.title))
			: [],
	);

	$effect(() => {
		if (activeTagFilter && !vault.allTags.some((t) => t.tag === activeTagFilter)) {
			activeTagFilter = null;
		}
		if (showArchived && vault.archivedNodes.length === 0) {
			showArchived = false;
		}
	});

	function cycleSort() {
		const order: SortMode[] = ['manual', 'alpha-asc', 'alpha-desc'];
		const next = order[(order.indexOf(vault.sortMode) + 1) % order.length];
		vault.sortMode = next;
	}

	function sortLabel(mode: SortMode): string {
		if (mode === 'alpha-asc') return 'A→Z';
		if (mode === 'alpha-desc') return 'Z→A';
		return 'Manual';
	}

	async function addRootNode() {
		const node = await vault.createNode(null, 'Nueva nota');
		await vault.selectNode(node.id);
		onselect?.();
	}

	async function addChildNode(parentId: string, e?: MouseEvent) {
		e?.stopPropagation();
		const node = await vault.createNode(parentId, 'Sub-nota');
		await vault.selectNode(node.id);
		onselect?.();
	}

	async function handleSelect(id: string) {
		await vault.selectNode(id);
		onselect?.();
	}

	function onDragStart(id: string, e: DragEvent) {
		draggedId = id;
		e.dataTransfer?.setData('text/plain', id);
		if (e.dataTransfer) e.dataTransfer.effectAllowed = 'move';
	}

	function onDragOverNode(id: string, e: DragEvent) {
		if (!draggedId || draggedId === id) return;
		e.preventDefault();
		dropTargetId = id;
	}

	async function onDropOnNode(targetId: string, e: DragEvent) {
		e.preventDefault();
		const sourceId = draggedId ?? e.dataTransfer?.getData('text/plain');
		draggedId = null;
		dropTargetId = null;
		if (!sourceId || sourceId === targetId) return;
		const childCount = vault.nodes.filter((n) => n.parentId === targetId).length;
		await vault.moveNode(sourceId, targetId, childCount);
	}

	function onDragOverRoot(e: DragEvent) {
		if (!draggedId) return;
		e.preventDefault();
		dropTargetId = '__root__';
	}

	async function onDropOnRoot(e: DragEvent) {
		e.preventDefault();
		const sourceId = draggedId ?? e.dataTransfer?.getData('text/plain');
		draggedId = null;
		dropTargetId = null;
		if (!sourceId) return;
		const rootCount = vault.nodes.filter((n) => n.parentId === null).length;
		await vault.moveNode(sourceId, null, rootCount);
	}

	function onDragEnd() {
		draggedId = null;
		dropTargetId = null;
	}
</script>

<aside class="sidebar">
	<div class="sidebar-top">
		<div class="brand">
			<span aria-hidden="true">{containerIcon}</span>
			<strong>{containerName}</strong>
		</div>
		<div class="top-actions">
			<button
				type="button"
				class="icon-btn"
				title="Nueva nota raíz"
				onclick={addRootNode}>
				+ Nota
			</button>
			{#if onopentemplates}
				<button
					type="button"
					class="icon-btn"
					title="Plantillas y captura rápida (Ctrl+Shift+N)"
					onclick={onopentemplates}>
					📋
				</button>
			{/if}
			<button
				type="button"
				class="icon-btn"
				title="Cambiar orden del árbol"
				onclick={cycleSort}>
				{sortLabel(vault.sortMode)}
			</button>
			{#if vault.archivedNodes.length > 0}
				<button
					type="button"
					class="icon-btn"
					class:active-filter={showArchived}
					title="Ver notas archivadas"
					onclick={() => {
						showArchived = !showArchived;
						if (showArchived) activeTagFilter = null;
					}}>
					📦 {vault.archivedNodes.length}
				</button>
			{/if}
		</div>
	</div>

	{#if vault.pinnedNodes.length > 0}
		<div class="pinned-section" aria-label="Favoritos">
			<div class="section-label">⭐ Favoritos</div>
			<div class="pinned-list">
				{#each vault.pinnedNodes as pinned (pinned.id)}
					<button
						type="button"
						class="pinned-row"
						class:selected={vault.selectedNodeId === pinned.id}
						onclick={() => handleSelect(pinned.id)}>
						<span aria-hidden="true">{pinned.icon ?? '📄'}</span>
						<span class="pinned-title">{pinned.title || 'Sin título'}</span>
					</button>
				{/each}
			</div>
		</div>
	{/if}

	{#if vault.allTags.length > 0}
		<div class="tags-filter-section" aria-label="Filtrar por etiqueta">
			<div class="section-label-row">
				<span class="section-label">🏷️ Etiquetas</span>
				{#if showArchived}
			<div class="archive-banner">
				<span>📦 Notas archivadas ({vault.archivedNodes.length})</span>
				<button type="button" class="clear-tag-btn" onclick={() => (showArchived = false)}>
					Volver al árbol
				</button>
			</div>
			{#each vault.archivedNodes as node (node.id)}
				<button
					type="button"
					class="tree-row tag-result-row"
					class:selected={vault.selectedNodeId === node.id}
					onclick={() => handleSelect(node.id)}>
					<span class="node-icon" aria-hidden="true">{node.icon ?? '📦'}</span>
					<span class="node-title">{node.title || 'Sin título'}</span>
				</button>
			{/each}
		{:else if activeTagFilter}
					<button type="button" class="clear-tag-btn" onclick={() => (activeTagFilter = null)}>
						× Quitar
					</button>
				{/if}
			</div>
			<div class="tag-pills">
				{#each vault.allTags as entry (entry.tag)}
					<button
						type="button"
						class="tag-filter-pill"
						class:active={activeTagFilter === entry.tag}
						onclick={() =>
							(activeTagFilter = activeTagFilter === entry.tag ? null : entry.tag)}>
						#{entry.tag} <small>({entry.count})</small>
					</button>
				{/each}
			</div>
		</div>
	{/if}

	<div
		class="tree-list"
		role="tree"
		tabindex="-1"
		aria-label="Árbol de notas"
		ondragover={onDragOverRoot}
		ondrop={onDropOnRoot}>
		{#if showArchived}
			<div class="archive-banner">
				<span>📦 Notas archivadas ({vault.archivedNodes.length})</span>
				<button type="button" class="clear-tag-btn" onclick={() => (showArchived = false)}>
					Volver al árbol
				</button>
			</div>
			{#each vault.archivedNodes as node (node.id)}
				<button
					type="button"
					class="tree-row tag-result-row"
					class:selected={vault.selectedNodeId === node.id}
					onclick={() => handleSelect(node.id)}>
					<span class="node-icon" aria-hidden="true">{node.icon ?? '📦'}</span>
					<span class="node-title">{node.title || 'Sin título'}</span>
				</button>
			{/each}
		{:else if activeTagFilter}
			{#if filteredTagNodes.length === 0}
				<div class="empty-tree">
					<p>No hay notas con #{activeTagFilter}.</p>
				</div>
			{:else}
				{#each filteredTagNodes as node (node.id)}
					<button
						type="button"
						class="tree-row tag-result-row"
						class:selected={vault.selectedNodeId === node.id}
						onclick={() => handleSelect(node.id)}>
						<span class="node-icon" aria-hidden="true">{node.icon ?? '📄'}</span>
						<span class="node-title">{node.title || 'Sin título'}</span>
					</button>
				{/each}
			{/if}
		{:else if vault.visibleTree.length === 0}
			<div class="empty-tree">
				<p>No hay notas todavía.</p>
				<button type="button" class="icon-btn" onclick={addRootNode}>Crear primera nota</button>
			</div>
		{:else}
			{#each vault.visibleTree as item (item.node.id)}
				<div
					class="tree-row"
					class:selected={vault.selectedNodeId === item.node.id}
					class:drop-target={dropTargetId === item.node.id}
					style:padding-left={`${8 + item.depth * 18}px`}
					role="treeitem"
					aria-selected={vault.selectedNodeId === item.node.id}
					aria-expanded={item.hasChildren ? item.isExpanded : undefined}
					tabindex="0"
					draggable="true"
					ondragstart={(e) => onDragStart(item.node.id, e)}
					ondragover={(e) => onDragOverNode(item.node.id, e)}
					ondrop={(e) => onDropOnNode(item.node.id, e)}
					ondragend={onDragEnd}
					onclick={() => handleSelect(item.node.id)}
					onkeydown={(e) => {
						if (e.key === 'Enter' || e.key === ' ') {
							e.preventDefault();
							handleSelect(item.node.id);
						} else if (e.key === 'ArrowRight' && item.hasChildren && !item.isExpanded) {
							vault.toggleExpand(item.node.id);
						} else if (e.key === 'ArrowLeft' && item.hasChildren && item.isExpanded) {
							vault.toggleExpand(item.node.id);
						}
					}}>
					<button
						type="button"
						class="twist"
						class:invisible={!item.hasChildren}
						aria-label={item.isExpanded ? 'Contraer' : 'Expandir'}
						onclick={(e) => {
							e.stopPropagation();
							vault.toggleExpand(item.node.id);
						}}>
						{item.isExpanded ? '▾' : '▸'}
					</button>

					{#if item.node.color}
						<span class="color-dot" style:background={item.node.color} aria-hidden="true"></span>
					{/if}

					<span class="node-icon" aria-hidden="true">
						{item.node.icon ??
							(item.node.noteKind === 'checklist'
								? '☑️'
								: item.node.noteKind === 'sheet'
									? '📊'
									: item.hasChildren
										? '📁'
										: '📄')}
					</span>

					<span class="node-title">{item.node.title || 'Sin título'}</span>

					<span class="badges">
						{#if item.node.isProtected}
							<span class="badge" title="Nota protegida">🛡️</span>
						{/if}
						{#if item.node.isReadOnly}
							<span class="badge" title="Solo lectura">🔒</span>
						{/if}
					</span>

					<button
						type="button"
						class="row-add"
						title="Agregar sub-nota"
						aria-label={`Agregar sub-nota en ${item.node.title}`}
						onclick={(e) => addChildNode(item.node.id, e)}>
						+
					</button>
				</div>
			{/each}

			{#if draggedId}
				<div class="root-dropzone" class:active={dropTargetId === '__root__'}>
					Soltar aquí para mover a la raíz
				</div>
			{/if}
		{/if}
	</div>

	{#if containerId}
		<footer class="sync-footer" aria-label="Estado de sincronización">
			<button
				type="button"
				class="sync-status-btn"
				title={syncError ?? 'Abrir configuración de sincronización'}
				onclick={() => onopensync?.()}>
				<span class="sync-state-line">
					{#if keyRotationRequired}
						<span class="dot warn"></span>
						<strong>Clave rotada</strong>
					{:else if syncStatus === 'syncing'}
						<span class="dot syncing"></span>
						<strong>Sincronizando…</strong>
					{:else if (syncConnected || syncExpired) && needsNetwork && !syncManager.online}
						<span class="dot offline"></span>
						<strong>Sin conexión</strong>
					{:else if syncStatus === 'error'}
						<span class="dot error"></span>
						<strong>Error de sync</strong>
					{:else if syncExpired && !syncConnected}
						<span class="dot warn"></span>
						<strong>Sesión vencida</strong>
					{:else if syncConnected && pendingChanges > 0}
						<span class="dot warn"></span>
						<strong>Cambios sin sincronizar</strong>
					{:else if syncConnected}
						<span class="dot ok"></span>
						<strong>Sincronizado</strong>
					{:else}
						<span class="dot idle"></span>
						<strong>Sync sin conectar</strong>
					{/if}
				</span>
				<span class="sync-subline">
					{#if keyRotationRequired}
						Revincular con nueva clave
					{:else if syncError}
						{syncError}
					{:else if syncConnected && pendingChanges > 0}
						{pendingChanges === 1
							? '1 cambio pendiente'
							: `${pendingChanges} cambios pendientes`}{lastSyncAt ? ` · Última: ${formatSyncTime(lastSyncAt)}` : ''}
					{:else if syncSummary}
						{syncProvider !== 'none' ? `${providerLabel} · ` : ''}{formatSyncTime(lastSyncAt)} · ↑{syncSummary.pushedNodes + (syncSummary.pushedCalendar ?? 0)} ↓{syncSummary.pulledNodes + (syncSummary.pulledCalendar ?? 0)}
					{:else if lastSyncAt}
						{syncProvider !== 'none' ? `${providerLabel} · ` : ''}Última: {formatSyncTime(lastSyncAt)}
					{:else if syncConnected}
						{providerLabel} listo
					{:else if syncExpired && syncProvider !== 'none'}
						Reconectar {providerLabel}
					{:else}
						Drive, WebDAV o carpeta local
					{/if}
				</span>
			</button>

			{#if syncConnected}
				<button
					type="button"
					class="force-sync-btn"
					disabled={syncStatus === 'syncing' || (needsNetwork && !syncManager.online)}
					onclick={() => void onforcesync?.()}>
					{syncStatus === 'syncing' ? '↻ Sincronizando…' : '↻ Sincronizar'}
				</button>
			{:else}
				<button
					type="button"
					class="force-sync-btn secondary"
					onclick={() => onopensync?.()}>
					{syncExpired ? '🔄 Reconectar' : '🔄 Configurar sync'}
				</button>
			{/if}
		</footer>
	{/if}
</aside>

<style>
	.sidebar {
		width: 280px;
		min-width: 220px;
		max-width: 360px;
		height: 100%;
		display: flex;
		flex-direction: column;
		background: var(--bg-sidebar);
		border-right: 1px solid var(--border-subtle);
		user-select: none;
	}

	.sidebar-top {
		padding: 12px 10px 10px;
		border-bottom: 1px solid var(--border-subtle);
		display: flex;
		flex-direction: column;
		gap: 8px;
	}

	.brand {
		display: flex;
		align-items: center;
		gap: 8px;
		font-size: 0.98rem;
		padding: 0 4px;
	}

	.top-actions {
		display: flex;
		gap: 6px;
	}

	.icon-btn {
		padding: 5px 10px;
		border-radius: 7px;
		border: 1px solid var(--border-subtle);
		background: var(--bg-surface);
		color: var(--fg-primary);
		font-size: 0.8rem;
		cursor: pointer;
		transition: background 0.12s;
	}

	.icon-btn:hover {
		background: var(--bg-hover);
	}

	.icon-btn.active-filter {
		border-color: var(--accent, #2563eb);
		color: var(--accent, #2563eb);
	}

	.archive-banner {
		display: flex;
		align-items: center;
		justify-content: space-between;
		padding: 4px 8px 6px;
		font-size: 0.74rem;
		font-weight: 600;
		color: var(--fg-secondary);
	}

	.tree-list {
		flex: 1;
		overflow-y: auto;
		padding: 6px 4px 16px;
	}

	.pinned-section,
	.tags-filter-section {
		border-bottom: 1px solid var(--border-subtle);
		padding: 6px 10px 8px;
		display: flex;
		flex-direction: column;
		gap: 5px;
		flex-shrink: 0;
	}

	.section-label-row {
		display: flex;
		align-items: center;
		justify-content: space-between;
	}

	.section-label {
		font-size: 0.72rem;
		font-weight: 600;
		text-transform: uppercase;
		letter-spacing: 0.03em;
		color: var(--fg-secondary);
	}

	.clear-tag-btn {
		border: none;
		background: transparent;
		color: var(--accent, #2563eb);
		font-size: 0.72rem;
		cursor: pointer;
		padding: 0;
	}

	.pinned-list {
		display: flex;
		flex-direction: column;
		gap: 2px;
		max-height: 120px;
		overflow-y: auto;
	}

	.pinned-row {
		display: flex;
		align-items: center;
		gap: 6px;
		width: 100%;
		border: none;
		background: transparent;
		color: var(--fg-primary);
		font-size: 0.82rem;
		padding: 4px 6px;
		border-radius: 6px;
		cursor: pointer;
		text-align: left;
	}

	.pinned-row:hover {
		background: var(--bg-hover);
	}

	.pinned-row.selected {
		background: var(--bg-selected);
		font-weight: 600;
	}

	.pinned-title {
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
		flex: 1;
	}

	.tag-pills {
		display: flex;
		flex-wrap: wrap;
		gap: 4px;
		max-height: 76px;
		overflow-y: auto;
	}

	.tag-filter-pill {
		border: 1px solid var(--border-subtle);
		background: var(--bg-surface);
		color: var(--fg-secondary);
		border-radius: 999px;
		padding: 2px 7px;
		font-size: 0.72rem;
		cursor: pointer;
	}

	.tag-filter-pill:hover {
		background: var(--bg-hover);
		color: var(--fg-primary);
	}

	.tag-filter-pill.active {
		border-color: var(--accent, #2563eb);
		background: color-mix(in srgb, var(--accent, #2563eb) 18%, var(--bg-surface));
		color: var(--fg-primary);
		font-weight: 600;
	}

	.tag-result-row {
		width: 100%;
		border: none;
		background: transparent;
		text-align: left;
	}

	.sync-footer {
		border-top: 1px solid var(--border-subtle);
		padding: 8px 10px 10px;
		display: flex;
		flex-direction: column;
		gap: 6px;
		background: color-mix(in srgb, var(--bg-surface) 35%, var(--bg-sidebar));
		flex-shrink: 0;
	}

	.sync-status-btn {
		display: flex;
		flex-direction: column;
		align-items: flex-start;
		gap: 2px;
		width: 100%;
		padding: 4px 6px;
		border: none;
		border-radius: 6px;
		background: transparent;
		color: var(--fg-primary);
		cursor: pointer;
		text-align: left;
	}

	.sync-status-btn:hover {
		background: var(--bg-hover);
	}

	.sync-state-line {
		display: inline-flex;
		align-items: center;
		gap: 6px;
		font-size: 0.8rem;
	}

	.sync-subline {
		font-size: 0.72rem;
		color: var(--fg-secondary);
		width: 100%;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}

	.dot {
		width: 8px;
		height: 8px;
		border-radius: 999px;
		flex-shrink: 0;
	}

	.dot.ok {
		background: #10b981;
	}

	.dot.syncing {
		background: var(--accent, #2563eb);
	}

	.dot.error {
		background: #ef4444;
	}

	.dot.warn {
		background: #f59e0b;
	}

	.dot.offline,
	.dot.idle {
		background: var(--fg-muted, #94a3b8);
	}

	.force-sync-btn {
		width: 100%;
		padding: 6px 10px;
		border-radius: 7px;
		border: 1px solid var(--accent, #2563eb);
		background: color-mix(in srgb, var(--accent, #2563eb) 14%, var(--bg-surface));
		color: var(--fg-primary);
		font-size: 0.8rem;
		font-weight: 600;
		cursor: pointer;
		transition: background 0.12s;
	}

	.force-sync-btn:hover:not(:disabled) {
		background: color-mix(in srgb, var(--accent, #2563eb) 24%, var(--bg-surface));
	}

	.force-sync-btn.secondary {
		border-color: var(--border-subtle);
		background: var(--bg-surface);
		font-weight: 500;
	}

	.force-sync-btn:disabled {
		opacity: 0.55;
		cursor: not-allowed;
	}

	.empty-tree {
		padding: 24px 12px;
		text-align: center;
		color: var(--fg-secondary);
		font-size: 0.88rem;
	}

	.tree-row {
		display: flex;
		align-items: center;
		gap: 5px;
		padding: 6px 8px;
		border-radius: 7px;
		cursor: pointer;
		font-size: 0.88rem;
		color: var(--fg-primary);
		transition: background 0.1s;
	}

	.tree-row:hover {
		background: var(--bg-hover);
	}

	.tree-row.selected {
		background: var(--bg-selected);
		font-weight: 600;
	}

	.tree-row.drop-target {
		outline: 2px dashed var(--accent);
		outline-offset: -2px;
	}

	.twist {
		width: 18px;
		height: 18px;
		border: none;
		background: transparent;
		color: var(--fg-muted);
		cursor: pointer;
		padding: 0;
		flex-shrink: 0;
		font-size: 0.78rem;
	}

	.twist.invisible {
		visibility: hidden;
	}

	.color-dot {
		width: 7px;
		height: 7px;
		border-radius: 50%;
		flex-shrink: 0;
	}

	.node-icon {
		font-size: 0.9rem;
		flex-shrink: 0;
	}

	.node-title {
		flex: 1;
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}

	.badges {
		display: inline-flex;
		gap: 2px;
		font-size: 0.75rem;
	}

	.row-add {
		opacity: 0;
		width: 20px;
		height: 20px;
		border: none;
		border-radius: 5px;
		background: transparent;
		color: var(--fg-secondary);
		cursor: pointer;
		font-size: 0.95rem;
		line-height: 1;
		padding: 0;
		flex-shrink: 0;
	}

	.tree-row:hover .row-add,
	.tree-row.selected .row-add,
	.row-add:focus-visible {
		opacity: 1;
	}

	.row-add:hover {
		background: var(--bg-elevated);
		color: var(--fg-primary);
	}

	.root-dropzone {
		margin: 10px 8px 0;
		padding: 10px;
		border-radius: 8px;
		border: 1px dashed var(--border-strong);
		text-align: center;
		font-size: 0.78rem;
		color: var(--fg-secondary);
	}

	.root-dropzone.active {
		border-color: var(--accent);
		color: var(--accent);
		background: var(--bg-selected);
	}

	@media (max-width: 768px) {
		.sidebar {
			width: 100%;
			max-width: 300px;
		}
		.row-add {
			opacity: 0.8;
		}
	}
</style>
