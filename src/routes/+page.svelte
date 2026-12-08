<script lang="ts">
	import { onMount } from 'svelte';
	import '../app.css';
	import AttachmentsStrip from '../lib/components/AttachmentsStrip.svelte';
	import GlobalSearchModal from '../lib/components/GlobalSearchModal.svelte';
	import NodeLinkModal from '../lib/components/NodeLinkModal.svelte';
	import NodePropertiesBar from '../lib/components/NodePropertiesBar.svelte';
	import ProtectedGate from '../lib/components/ProtectedGate.svelte';
	import TreeSidebar from '../lib/components/TreeSidebar.svelte';
	import VaultLockScreen from '../lib/components/VaultLockScreen.svelte';
	import WysiwygEditor from '../lib/components/WysiwygEditor.svelte';
	import type { GlobalSearchHit } from '../lib/search/globalSearch.js';
	import { theme } from '../lib/stores/theme.svelte.js';
	import { vault } from '../lib/stores/vault.svelte.js';
	import { getBreadcrumb } from '../lib/tree/treeUtils.js';
	import type { AttachmentMeta, NodeMeta } from '../lib/types.js';

	let mobileSidebarOpen = $state(false);
	let globalSearchOpen = $state(false);
	let saveTimer: ReturnType<typeof setTimeout> | null = null;
	let pendingSave: { id: string; content: string } | null = null;
	let draftTitle = $state('');
	let editorRef = $state<{
		openFind: (
			withReplace?: boolean,
			preset?: { query: string; matchCase?: boolean; wholeWord?: boolean; useRegex?: boolean },
		) => void;
	}>();

	let nodeLinkResolver = $state<((node: NodeMeta | null) => void) | null>(null);

	$effect(() => {
		draftTitle = vault.selectedNode?.title ?? '';
	});

	function flushPendingSave() {
		if (saveTimer) {
			clearTimeout(saveTimer);
			saveTimer = null;
		}
		if (pendingSave) {
			const { id, content } = pendingSave;
			pendingSave = null;
			void vault.saveNodeContent(id, content);
		}
	}

	onMount(() => {
		theme.init();
		void vault.init();

		if ('serviceWorker' in navigator && !('__TAURI_INTERNALS__' in window)) {
			navigator.serviceWorker.register('/sw.js').catch(() => {});
		}

		const onActivity = () => vault.touchActivity();
		const onGlobalKeyDown = (e: KeyboardEvent) => {
			const mod = e.ctrlKey || e.metaKey;
			if (vault.status === 'unlocked' && mod && e.shiftKey && e.key.toLowerCase() === 'f') {
				e.preventDefault();
				flushPendingSave();
				globalSearchOpen = true;
			}
		};
		window.addEventListener('pointerdown', onActivity, { passive: true });
		window.addEventListener('keydown', onActivity, { passive: true });
		window.addEventListener('keydown', onGlobalKeyDown);
		return () => {
			window.removeEventListener('pointerdown', onActivity);
			window.removeEventListener('keydown', onActivity);
			window.removeEventListener('keydown', onGlobalKeyDown);
			flushPendingSave();
		};
	});

	function onTitleInput(value: string) {
		draftTitle = value;
		const id = vault.selectedNodeId;
		if (!id) return;
		void vault.updateNodeMeta(id, { title: value });
	}

	function onEditorChange(content: string) {
		const id = vault.selectedNodeId;
		if (!id) return;
		if (pendingSave && pendingSave.id !== id) {
			flushPendingSave();
		}
		pendingSave = { id, content };
		if (saveTimer) clearTimeout(saveTimer);
		saveTimer = setTimeout(() => {
			flushPendingSave();
		}, 180);
	}

	async function openInternalNode(targetNodeId: string) {
		flushPendingSave();
		const trail = getBreadcrumb(vault.nodes, targetNodeId);
		for (let i = 0; i < trail.length - 1; i++) {
			vault.expandNode(trail[i].id);
		}
		await vault.selectNode(targetNodeId);
	}

	async function handleGlobalSearchHit(
		hit: GlobalSearchHit,
		opts: { query: string; matchCase: boolean; wholeWord: boolean; useRegex: boolean },
	) {
		globalSearchOpen = false;
		await openInternalNode(hit.node.id);
		queueMicrotask(() => {
			editorRef?.openFind(false, opts);
		});
	}

	function requestNodeLink(): Promise<NodeMeta | null> {
		return new Promise((resolve) => {
			nodeLinkResolver = resolve;
		});
	}

	function finishNodeLink(node: NodeMeta | null) {
		const resolve = nodeLinkResolver;
		nodeLinkResolver = null;
		resolve?.(node);
	}

	async function handleUploadFile(file: File): Promise<AttachmentMeta | null> {
		const id = vault.selectedNodeId;
		if (!id) return null;
		return vault.addAttachment(id, file);
	}

	async function handleOpenAttachment(att: AttachmentMeta) {
		const url = await vault.getAttachmentObjectUrl(att.id);
		if (url) window.open(url, '_blank', 'noopener,noreferrer');
	}

	async function handleRemoveAttachment(att: AttachmentMeta) {
		const id = vault.selectedNodeId;
		if (!id) return;
		if (window.confirm(`¿Eliminar el adjunto "${att.name}"?`)) {
			await vault.removeAttachment(id, att.id);
		}
	}

	function themeIcon() {
		if (theme.mode === 'dark') return '🌙';
		if (theme.mode === 'light') return '☀️';
		return '🖥️';
	}
</script>

{#if vault.status === 'loading'}
	<div class="loading-screen">Cargando AoniKeep…</div>
{:else if vault.status === 'uninitialized' || vault.status === 'locked'}
	<VaultLockScreen />
{:else}
	<div class="workspace">
		{#if mobileSidebarOpen}
			<button
				type="button"
				class="backdrop"
				aria-label="Cerrar menú lateral"
				onclick={() => (mobileSidebarOpen = false)}></button>
		{/if}

		<div class="sidebar-wrap" class:open={mobileSidebarOpen}>
			<TreeSidebar
				onselect={() => {
					flushPendingSave();
					mobileSidebarOpen = false;
				}} />
		</div>

		<section class="main-pane">
			<header class="topbar">
				<button
					type="button"
					class="menu-btn"
					aria-label="Abrir árbol de notas"
					onclick={() => (mobileSidebarOpen = !mobileSidebarOpen)}>
					☰
				</button>

				<nav class="breadcrumb" aria-label="Ruta del nodo">
					{#each vault.selectedBreadcrumb as crumb, idx (crumb.id)}
						{#if idx > 0}
							<span class="sep">/</span>
						{/if}
						<button
							type="button"
							class="crumb-btn"
							onclick={() => void openInternalNode(crumb.id)}>
							{crumb.title || 'Sin título'}
						</button>
					{/each}
				</nav>

				<div class="topbar-actions">
					<button
						type="button"
						class="top-btn"
						title="Buscar en todo el árbol (Ctrl+Shift+F)"
						onclick={() => {
							flushPendingSave();
							globalSearchOpen = true;
						}}>
						🔍 Buscar
					</button>
					<button
						type="button"
						class="top-btn"
						title={`Tema: ${theme.mode}`}
						onclick={() => theme.cycle()}>
						{themeIcon()}
					</button>
					<button
						type="button"
						class="top-btn"
						title="Bloquear bóveda ahora"
						onclick={() => {
							flushPendingSave();
							vault.lock();
						}}>
						🔒 Bloquear
					</button>
				</div>
			</header>

			{#if !vault.selectedNode}
				<div class="empty-editor">
					<p>Seleccioná una nota del árbol o creá una nueva.</p>
				</div>
			{:else}
				<NodePropertiesBar node={vault.selectedNode} />

				{#if vault.isSelectedProtectedLocked}
					<ProtectedGate nodeId={vault.selectedNode.id} title={vault.selectedNode.title} />
				{:else}
					<AttachmentsStrip
						attachments={vault.selectedAttachments}
						readOnly={vault.selectedNode.isReadOnly}
						onopen={handleOpenAttachment}
						onremove={handleRemoveAttachment} />

					<div class="editor-shell">
						<input
							class="title-input"
							type="text"
							value={draftTitle}
							readonly={vault.selectedNode.isReadOnly}
							placeholder="Título de la nota"
							oninput={(e) => onTitleInput(e.currentTarget.value)} />

						{#if vault.loadingBody}
							<p class="loading-note">Descifrando nota…</p>
						{:else}
							<WysiwygEditor
								bind:this={editorRef}
								nodeId={vault.selectedNode.id}
								value={vault.selectedBody?.content ?? ''}
								readOnly={vault.selectedNode.isReadOnly}
								onchange={onEditorChange}
								onopennode={(targetId) => void openInternalNode(targetId)}
								onrequestnodelink={requestNodeLink}
								onuploadfile={handleUploadFile}
								onresolveattachment={(attId) => vault.getAttachmentObjectUrl(attId)} />
						{/if}
					</div>
				{/if}
			{/if}
		</section>
	</div>

	{#if nodeLinkResolver}
		<NodeLinkModal
			nodes={vault.nodes}
			currentNodeId={vault.selectedNodeId}
			onpick={(node) => finishNodeLink(node)}
			oncancel={() => finishNodeLink(null)} />
	{/if}

	{#if globalSearchOpen}
		<GlobalSearchModal
			onselecthit={(hit, opts) => void handleGlobalSearchHit(hit, opts)}
			onclose={() => (globalSearchOpen = false)} />
	{/if}
{/if}

<style>
	.loading-screen {
		height: 100%;
		display: grid;
		place-items: center;
		color: var(--fg-secondary);
	}

	.workspace {
		height: 100%;
		width: 100%;
		display: flex;
		position: relative;
		overflow: hidden;
	}

	.sidebar-wrap {
		height: 100%;
		flex-shrink: 0;
	}

	.backdrop {
		display: none;
	}

	.main-pane {
		flex: 1;
		min-width: 0;
		height: 100%;
		display: flex;
		flex-direction: column;
		background: var(--bg-surface);
	}

	.topbar {
		height: 46px;
		padding: 0 12px;
		border-bottom: 1px solid var(--border-subtle);
		background: var(--bg-sidebar);
		display: flex;
		align-items: center;
		gap: 10px;
		flex-shrink: 0;
	}

	.menu-btn {
		display: none;
		padding: 6px 9px;
		border-radius: 7px;
		border: 1px solid var(--border-subtle);
		background: var(--bg-surface);
		cursor: pointer;
	}

	.breadcrumb {
		flex: 1;
		min-width: 0;
		display: flex;
		align-items: center;
		gap: 4px;
		overflow-x: auto;
		white-space: nowrap;
	}

	.sep {
		color: var(--fg-muted);
		font-size: 0.8rem;
	}

	.crumb-btn {
		border: none;
		background: transparent;
		color: var(--fg-secondary);
		font-size: 0.84rem;
		cursor: pointer;
		padding: 3px 5px;
		border-radius: 5px;
	}

	.crumb-btn:hover {
		background: var(--bg-hover);
		color: var(--fg-primary);
	}

	.topbar-actions {
		display: flex;
		align-items: center;
		gap: 6px;
	}

	.top-btn {
		padding: 5px 10px;
		border-radius: 7px;
		border: 1px solid var(--border-subtle);
		background: var(--bg-surface);
		color: var(--fg-primary);
		font-size: 0.82rem;
		cursor: pointer;
	}

	.top-btn:hover {
		background: var(--bg-hover);
	}

	.empty-editor {
		flex: 1;
		display: grid;
		place-items: center;
		color: var(--fg-secondary);
	}

	.editor-shell {
		flex: 1;
		min-height: 0;
		display: flex;
		flex-direction: column;
		max-width: 900px;
		width: 100%;
		margin: 0 auto;
		padding: 16px 24px 0;
	}

	.title-input {
		width: 100%;
		border: none;
		background: transparent;
		font-size: 1.6rem;
		font-weight: 700;
		color: var(--fg-primary);
		padding: 4px 0 10px;
		border-bottom: 1px solid var(--border-subtle);
		margin-bottom: 4px;
		outline: none;
	}

	.loading-note {
		color: var(--fg-muted);
		font-size: 0.9rem;
	}

	@media (max-width: 768px) {
		.menu-btn {
			display: inline-flex;
		}
		.sidebar-wrap {
			position: fixed;
			top: 0;
			bottom: 0;
			left: 0;
			z-index: 30;
			transform: translateX(-100%);
			transition: transform 0.18s ease-out;
		}
		.sidebar-wrap.open {
			transform: translateX(0);
		}
		.backdrop {
			display: block;
			position: fixed;
			inset: 0;
			z-index: 20;
			background: rgba(0, 0, 0, 0.45);
			border: none;
			padding: 0;
		}
		.editor-shell {
			padding: 12px 14px 0;
		}
	}
</style>
