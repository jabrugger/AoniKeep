<script lang="ts">
	import { onMount, untrack } from 'svelte';
	import '../app.css';
	import AttachmentsStrip from '../lib/components/AttachmentsStrip.svelte';
	import CalendarView from '../lib/components/CalendarView.svelte';
	import ChecklistEditor from '../lib/components/ChecklistEditor.svelte';
	import ContainerHistoryModal from '../lib/components/ContainerHistoryModal.svelte';
	import ContainerManagerModal from '../lib/components/ContainerManagerModal.svelte';
	import ContainerTabBar from '../lib/components/ContainerTabBar.svelte';
	import DeviceUnlockModal from '../lib/components/DeviceUnlockModal.svelte';
	import GlobalSearchModal from '../lib/components/GlobalSearchModal.svelte';
	import NodeHistoryModal from '../lib/components/NodeHistoryModal.svelte';
	import NodeLinkModal from '../lib/components/NodeLinkModal.svelte';
	import NodePropertiesBar from '../lib/components/NodePropertiesBar.svelte';
	import NotificationsModal from '../lib/components/NotificationsModal.svelte';
	import PortabilityModal from '../lib/components/PortabilityModal.svelte';
	import ProtectedGate from '../lib/components/ProtectedGate.svelte';
	import QuickJumpModal, { type QuickJumpActionId } from '../lib/components/QuickJumpModal.svelte';
	import SecretFieldsStrip from '../lib/components/SecretFieldsStrip.svelte';
	import SheetEditor from '../lib/components/SheetEditor.svelte';
	import SyncModal from '../lib/components/SyncModal.svelte';
	import TemplatesAndCaptureModal from '../lib/components/TemplatesAndCaptureModal.svelte';
	import TreeSidebar from '../lib/components/TreeSidebar.svelte';
	import UpdateDialog from '../lib/components/UpdateDialog.svelte';
	import AboutDialog from '../lib/components/AboutDialog.svelte';
	import VaultLockScreen from '../lib/components/VaultLockScreen.svelte';
	import WelcomeWizard from '../lib/components/WelcomeWizard.svelte';
	import WysiwygEditor from '../lib/components/WysiwygEditor.svelte';
	import { isSafeInlinePreviewMime } from '../lib/editor/links.js';
	import {
		extractHeadings,
		type BacklinkHit,
		type TocHeading,
	} from '../lib/editor/outlineAndBacklinks.js';
	import type { GlobalSearchHit } from '../lib/search/globalSearch.js';
	import { autoBackupManager } from '../lib/stores/autoBackup.svelte.js';
	import { VaultDb } from '../lib/storage/vaultDb.js';
	import { containers } from '../lib/stores/containers.svelte.js';
	import { reminderManager } from '../lib/stores/reminders.svelte.js';
	import { getSyncProviderLabel, syncManager } from '../lib/stores/sync.svelte.js';
	import { theme } from '../lib/stores/theme.svelte.js';
	import { updateStore } from '../lib/stores/update.svelte.js';
	import type { VaultStore } from '../lib/stores/vault.svelte.js';
	import { getBreadcrumb } from '../lib/tree/treeUtils.js';
	import type { AttachmentMeta, NodeMeta } from '../lib/types.js';

	let mobileSidebarOpen = $state(false);
	let aboutOpen = $state(false);
	let globalSearchOpen = $state(false);
	let quickJumpOpen = $state(false);
	let containerManagerOpen = $state(false);
	let nodeHistoryOpen = $state(false);
	let containerHistoryOpen = $state(false);
	let syncModalOpen = $state(false);
	let portabilityOpen = $state(false);
	let notificationsOpen = $state(false);
	let deviceUnlockOpen = $state(false);
	let templatesModalTab = $state<'templates' | 'capture' | null>(null);
	let activeView = $state<'notes' | 'calendar'>('notes');
	let saveTimer: ReturnType<typeof setTimeout> | null = null;
	let titleTimer: ReturnType<typeof setTimeout> | null = null;
	let pendingSave: { store: VaultStore; id: string; content: string } | null = null;
	let pendingTitle: { store: VaultStore; id: string; title: string } | null = null;
	let hasUnsavedDraft = $state(false);
	let draftTitle = $state('');
	let lastTitleKey = '';
	let tocOpen = $state(false);
	let backlinksOpen = $state(true);
	let backlinks = $state<BacklinkHit[]>([]);
	let openAddSecretSignal = $state(0);
	let focusMode = $state(false);
	const autoSyncedOnUnlock = new Set<string>();
	let editorRef = $state<{
		openFind: (
			withReplace?: boolean,
			preset?: { query: string; matchCase?: boolean; wholeWord?: boolean; useRegex?: boolean },
		) => void;
		scrollToHeading: (headingIndex: number) => void;
	}>();

	let nodeLinkResolver = $state<((node: NodeMeta | null) => void) | null>(null);

	const activeVault = $derived(containers.activeVault);
	const activeContainer = $derived(containers.activeContainer);
	const activeSyncProvider = $derived(
		activeContainer ? syncManager.getProvider(activeContainer.id, activeContainer.name) : 'none',
	);
	const activeSyncConnected = $derived(
		activeContainer ? syncManager.isConnected(activeContainer.id) : false,
	);
	const activeSyncNeedsNetwork = $derived(
		activeSyncProvider !== 'local-folder' && activeSyncProvider !== 'none',
	);
	const activePendingChanges = $derived(
		activeVault
			? activeVault.pendingSyncCount > 0
				? activeVault.pendingSyncCount
				: hasUnsavedDraft
					? 1
					: 0
			: 0,
	);
	const tocHeadings = $derived<TocHeading[]>(
		activeVault &&
			!activeVault.isSelectedProtectedLocked &&
			(activeVault.selectedNode?.noteKind ?? 'note') === 'note'
			? extractHeadings(activeVault.selectedBody?.content ?? '')
			: [],
	);

	const textStats = $derived.by(() => {
		const raw = activeVault?.selectedBody?.content ?? '';
		const plain = raw
			.replace(/```[\s\S]*?```/g, ' ')
			.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
			.replace(/[#*_~`>]/g, ' ')
			.trim();
		const words = plain ? plain.split(/\s+/).filter(Boolean).length : 0;
		const chars = raw.length;
		const minutes = Math.max(1, Math.ceil(words / 200));
		return { words, chars, minutes };
	});

	$effect(() => {
		const store = activeVault;
		const nodeId = store?.selectedNodeId ?? null;
		// Track node rev changes so backlinks refresh when another note is edited
		const revSignature = store?.nodes.map((n) => `${n.id}:${n.rev}`).join('|') ?? '';
		void revSignature;
		if (!store || store.status !== 'unlocked' || !nodeId || store.isSelectedProtectedLocked) {
			backlinks = [];
			return;
		}
		let cancelled = false;
		void store.getBacklinks(nodeId).then((hits) => {
			if (!cancelled) backlinks = hits;
		});
		return () => {
			cancelled = true;
		};
	});

	$effect(() => {
		const key = `${containers.activeId ?? ''}:${activeVault?.selectedNodeId ?? ''}`;
		if (key !== lastTitleKey) {
			lastTitleKey = key;
			draftTitle = activeVault?.selectedNode?.title ?? '';
		}
	});

	$effect(() => {
		const container = activeContainer;
		const vault = activeVault;
		const status = vault?.status;
		untrack(() => {
			if (container && vault && status === 'unlocked') {
				if (!autoSyncedOnUnlock.has(container.id)) {
					autoSyncedOnUnlock.add(container.id);
					void (async () => {
						await syncManager.applyStagedIfAny(container.id, container.name, vault).catch(() => {});
						const restored = await syncManager.restoreSession(container.id, container.name, vault);
						if (restored) {
							const cfg = syncManager.getConfig(container.id, container.name);
							const canSync =
								syncManager.online || !syncManager.requiresNetwork(container.id, container.name);
							if (cfg.autoSync && canSync) {
								await flushPendingSave();
								await syncManager.syncNow(container.id, container.name, vault).catch(() => {});
							}
						}
					})();
				} else {
					void syncManager.restoreSession(container.id, container.name, vault);
				}
				if ('__TAURI_INTERNALS__' in window) {
					void autoBackupManager.runIfDue(container.id, container.name, vault);
				}
			} else if (container) {
				autoSyncedOnUnlock.delete(container.id);
				syncManager.suspendSession(container.id);
				syncModalOpen = false;
			}
		});
	});

	$effect(() => {
		const containerId = activeContainer?.id;
		const status = activeVault?.status;
		const calendarItems = status === 'unlocked' ? activeVault?.calendarItems : null;
		untrack(() => {
			if (containerId && status === 'unlocked' && calendarItems) {
				reminderManager.syncContainerSchedule(containerId, calendarItems);
			}
		});
	});

	$effect(() => {
		const containerId = activeContainer?.id;
		const containerName = activeContainer?.name;
		const vault = activeVault;
		const status = vault?.status;
		const pendingCount = vault?.pendingSyncCount ?? 0;
		const dirtyAt = vault?.lastDirtyAt ?? 0;
		const connected = activeSyncConnected;
		const online = syncManager.online;
		void dirtyAt;
		if (!containerId || !containerName || !vault || status !== 'unlocked' || !connected || pendingCount <= 0) {
			return;
		}
		const cfg = syncManager.getConfig(containerId, containerName);
		if (!cfg.autoSync) return;
		if (!online && syncManager.requiresNetwork(containerId, containerName)) return;

		const timer = setTimeout(() => {
			void (async () => {
				if (vault.status !== 'unlocked' || !syncManager.isConnected(containerId)) return;
				if (syncManager.getStatus(containerId) === 'syncing') return;
				await flushPendingSave();
				if (vault.status !== 'unlocked' || !syncManager.isConnected(containerId)) return;
				if (vault.pendingSyncCount <= 0) return;
				await syncManager.syncNow(containerId, containerName, vault).catch(() => {});
			})();
		}, 10_000);
		return () => clearTimeout(timer);
	});

	async function flushPendingSave(): Promise<void> {
		if (titleTimer) {
			clearTimeout(titleTimer);
			titleTimer = null;
		}
		if (pendingTitle) {
			const { store, id, title } = pendingTitle;
			pendingTitle = null;
			await store.updateNodeMeta(id, { title });
		}
		if (saveTimer) {
			clearTimeout(saveTimer);
			saveTimer = null;
		}
		if (pendingSave) {
			const { store, id, content } = pendingSave;
			pendingSave = null;
			await store.saveNodeContent(id, content);
			await store.waitForPendingWrites();
			hasUnsavedDraft = Boolean(pendingSave || pendingTitle);
			return;
		}
		hasUnsavedDraft = Boolean(pendingSave || pendingTitle);
		if (activeVault) {
			await activeVault.waitForPendingWrites();
		}
	}

	onMount(() => {
		theme.init();
		updateStore.init();
		const runStartupBlindSync = async () => {
			for (const entry of containers.containers) {
				const existingStore = containers.getStore(entry.id);
				if (existingStore) {
					if (existingStore.status === 'unlocked') continue;
					await syncManager.blindSyncAtStartup(entry.id, entry.name, existingStore);
				} else {
					const tempDb = new VaultDb(entry.dbName);
					try {
						await syncManager.blindSyncAtStartup(entry.id, entry.name, tempDb);
					} finally {
						await tempDb.close();
					}
				}
			}
		};
		void containers.init().then(() => {
			void runStartupBlindSync();
		});

		if ('serviceWorker' in navigator && !('__TAURI_INTERNALS__' in window)) {
			navigator.serviceWorker.register('/sw.js').catch(() => {});
		}
		if (navigator.storage?.persist) {
			void navigator.storage.persist().catch(() => {});
		}

		const runAutoSyncIfDue = async (force = false) => {
			const c = containers.activeContainer;
			const v = containers.activeVault;
			if (!c || !v || v.status !== 'unlocked' || !syncManager.isConnected(c.id)) return;
			const cfg = syncManager.getConfig(c.id, c.name);
			if (!cfg.autoSync) return;
			if (!force && cfg.lastSyncAt) {
				const intervalMs = Math.max(1, cfg.intervalMinutes || 5) * 60_000;
				if (Date.now() - cfg.lastSyncAt < intervalMs) return;
			}
			await flushPendingSave();
			await syncManager.syncNow(c.id, c.name, v).catch(() => {});
		};

		const cleanupReminders = reminderManager.init((containerId, itemId) => {
			const store = containers.getStore(containerId);
			if (!store || store.status !== 'unlocked') return null;
			return store.calendarItems.find((i) => i.id === itemId && i.deletedAt === null) ?? null;
		});

		const cleanupLock = containers.onContainerLock((id) => {
			autoSyncedOnUnlock.delete(id);
			syncManager.suspendSession(id);
			if (containers.activeId === id) {
				syncModalOpen = false;
				deviceUnlockOpen = false;
				quickJumpOpen = false;
				templatesModalTab = null;
				focusMode = false;
			}
		});

		const cleanupNet = syncManager.initNetworkListeners(() => {
			void runAutoSyncIfDue(true);
		});
		const autoSyncTimer = setInterval(() => {
			void runAutoSyncIfDue(false);
		}, 60_000);
		const autoBackupTimer = setInterval(() => {
			if (!('__TAURI_INTERNALS__' in window)) return;
			const c = containers.activeContainer;
			const v = containers.activeVault;
			if (!c || !v || v.status !== 'unlocked') return;
			void autoBackupManager.runIfDue(c.id, c.name, v);
		}, 15 * 60_000);

		const onPageHide = () => {
			void flushPendingSave();
			syncManager.suspendAllSessions();
		};
		window.addEventListener('pagehide', onPageHide);
		window.addEventListener('beforeunload', onPageHide);

		const onActivity = () => containers.touchActiveActivity();
		const onGlobalKeyDown = (e: KeyboardEvent) => {
			const mod = e.ctrlKey || e.metaKey;
			if (
				containers.activeVault?.status === 'unlocked' &&
				mod &&
				e.shiftKey &&
				e.key.toLowerCase() === 'f'
			) {
				e.preventDefault();
				flushPendingSave();
				globalSearchOpen = true;
			} else if (
				containers.activeVault?.status === 'unlocked' &&
				mod &&
				!e.shiftKey &&
				(e.key.toLowerCase() === 'k' || e.key.toLowerCase() === 'p')
			) {
				e.preventDefault();
				flushPendingSave();
				quickJumpOpen = true;
			} else if (
				containers.activeVault?.status === 'unlocked' &&
				mod &&
				e.shiftKey &&
				e.key.toLowerCase() === 'n'
			) {
				e.preventDefault();
				flushPendingSave();
				templatesModalTab = 'capture';
			} else if (
				containers.activeVault?.status === 'unlocked' &&
				mod &&
				e.shiftKey &&
				e.key.toLowerCase() === 'm'
			) {
				e.preventDefault();
				if (activeView === 'notes') focusMode = !focusMode;
			} else if (focusMode && e.key === 'Escape') {
				e.preventDefault();
				focusMode = false;
			} else if (
				containers.activeVault?.status === 'unlocked' &&
				mod &&
				e.shiftKey &&
				e.key.toLowerCase() === 'l'
			) {
				e.preventDefault();
				void flushPendingSave().finally(() => {
					containers.activeVault?.lock();
				});
			}
		};

		let unlistenTrayLock: (() => void) | null = null;
		if ('__TAURI_INTERNALS__' in window) {
			void import('@tauri-apps/api/event')
				.then(({ listen }) =>
					listen('aonikeep://lock-all', () => {
						void flushPendingSave().finally(() => {
							containers.lockAll();
						});
					}),
				)
				.then((unlisten) => {
					unlistenTrayLock = unlisten;
				})
				.catch(() => {});
		}
		window.addEventListener('pointerdown', onActivity, { passive: true });
		window.addEventListener('keydown', onActivity, { passive: true });
		window.addEventListener('keydown', onGlobalKeyDown);
		return () => {
			window.removeEventListener('pointerdown', onActivity);
			window.removeEventListener('keydown', onActivity);
			window.removeEventListener('keydown', onGlobalKeyDown);
			window.removeEventListener('pagehide', onPageHide);
			window.removeEventListener('beforeunload', onPageHide);
			clearInterval(autoSyncTimer);
			clearInterval(autoBackupTimer);
			unlistenTrayLock?.();
			cleanupReminders();
			cleanupLock();
			cleanupNet();
			syncManager.suspendAllSessions();
			void flushPendingSave();
		};
	});

	function onTitleInput(value: string) {
		draftTitle = value;
		const store = activeVault;
		const id = store?.selectedNodeId;
		if (!store || !id) return;
		if (pendingTitle && (pendingTitle.store !== store || pendingTitle.id !== id)) {
			void flushPendingSave();
		}
		if (
			!pendingTitle &&
			store.selectedNode?.id === id &&
			store.selectedNode.title === value
		) {
			return;
		}
		pendingTitle = { store, id, title: value };
		hasUnsavedDraft = true;
		if (titleTimer) clearTimeout(titleTimer);
		titleTimer = setTimeout(() => {
			if (pendingTitle) {
				const { store: s, id: nid, title: t } = pendingTitle;
				pendingTitle = null;
				hasUnsavedDraft = Boolean(pendingSave || pendingTitle);
				void s.updateNodeMeta(nid, { title: t });
			}
		}, 200);
	}

	function onEditorChange(content: string) {
		const store = activeVault;
		const id = store?.selectedNodeId;
		if (!store || !id) return;
		if (pendingSave && (pendingSave.store !== store || pendingSave.id !== id)) {
			void flushPendingSave();
		}
		if (
			!pendingSave &&
			store.selectedBody?.id === id &&
			store.selectedBody.content === content
		) {
			return;
		}
		pendingSave = { store, id, content };
		hasUnsavedDraft = true;
		if (saveTimer) clearTimeout(saveTimer);
		saveTimer = setTimeout(() => {
			void flushPendingSave();
		}, 180);
	}

	async function openInternalNode(targetNodeId: string) {
		const store = activeVault;
		if (!store) return;
		await flushPendingSave();
		const trail = getBreadcrumb(store.nodes, targetNodeId);
		for (let i = 0; i < trail.length - 1; i++) {
			store.expandNode(trail[i].id);
		}
		await store.selectNode(targetNodeId);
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
		const store = activeVault;
		const id = store?.selectedNodeId;
		if (!store || !id) return null;
		return store.addAttachment(id, file);
	}

	function triggerBlobDownload(url: string, filename: string) {
		const a = document.createElement('a');
		a.href = url;
		a.download = filename || 'adjunto';
		a.rel = 'noopener noreferrer';
		document.body.appendChild(a);
		a.click();
		a.remove();
	}

	async function handleOpenAttachment(att: AttachmentMeta) {
		const store = activeVault;
		if (!store) return;
		const url = await store.getAttachmentObjectUrl(att.id);
		if (!url) return;
		if (isSafeInlinePreviewMime(att.mimeType)) {
			window.open(url, '_blank', 'noopener,noreferrer');
		} else {
			triggerBlobDownload(url, att.name);
		}
	}

	async function handleOpenAttachmentById(attachmentId: string) {
		const store = activeVault;
		if (!store) return;
		const att = store.selectedAttachments.find((a) => a.id === attachmentId);
		const url = await store.getAttachmentObjectUrl(attachmentId);
		if (!url) return;
		if (att && isSafeInlinePreviewMime(att.mimeType)) {
			window.open(url, '_blank', 'noopener,noreferrer');
		} else {
			triggerBlobDownload(url, att?.name ?? 'adjunto');
		}
	}

	async function handleRemoveAttachment(att: AttachmentMeta) {
		const store = activeVault;
		const id = store?.selectedNodeId;
		if (!store || !id) return;
		if (window.confirm(`¿Eliminar la versión v${att.version ?? 1} de "${att.name}"?`)) {
			await store.removeAttachment(id, att.id);
		}
	}

	async function handleRemoveAttachmentSeries(
		seriesId: string,
		latest: AttachmentMeta,
		versionCount: number,
	) {
		const store = activeVault;
		const id = store?.selectedNodeId;
		if (!store || !id) return;
		const msg =
			versionCount > 1
				? `¿Eliminar "${latest.name}" y sus ${versionCount} versiones?`
				: `¿Eliminar el adjunto "${latest.name}"?`;
		if (window.confirm(msg)) {
			await store.removeAttachmentSeries(id, seriesId);
		}
	}

	async function handleReplaceAttachment(att: AttachmentMeta, file: File) {
		const store = activeVault;
		const id = store?.selectedNodeId;
		if (!store || !id) return;
		await flushPendingSave();
		await store.replaceAttachmentVersion(id, att.id, file);
	}

	async function handleRestoreAttachment(att: AttachmentMeta) {
		const store = activeVault;
		const id = store?.selectedNodeId;
		if (!store || !id) return;
		await flushPendingSave();
		await store.restoreAttachmentVersion(id, att.id);
	}

	async function handleQuickJumpAction(actionId: QuickJumpActionId) {
		const store = activeVault;
		if (!store || store.status !== 'unlocked') return;
		await flushPendingSave();
		if (actionId === 'new-note') {
			const created = await store.createNode(null, 'Nueva nota');
			activeView = 'notes';
			await store.selectNode(created.id);
		} else if (actionId === 'open-templates') {
			templatesModalTab = 'templates';
		} else if (actionId === 'open-capture') {
			templatesModalTab = 'capture';
		} else if (actionId === 'open-calendar') {
			activeView = 'calendar';
		} else if (actionId === 'open-global-search') {
			globalSearchOpen = true;
		} else if (actionId === 'open-sync') {
			syncModalOpen = true;
		} else if (actionId === 'open-access') {
			deviceUnlockOpen = true;
		} else if (actionId === 'lock-vault') {
			store.lock();
		}
	}
</script>

<div class="app-shell">
	{#if !containers.ready}
		<div class="loading-screen">Cargando AoniKeep…</div>
	{:else if containers.containers.length === 0}
		<WelcomeWizard onopenabout={() => (aboutOpen = true)} />
	{:else}
		{#if !focusMode}
			<ContainerTabBar
				onbeforechange={flushPendingSave}
				onopenabout={() => (aboutOpen = true)}
				onopennotifications={() => (notificationsOpen = true)}
				onopenmanager={() => {
					flushPendingSave();
					containerManagerOpen = true;
				}} />
		{/if}

		<div class="app-body">
			{#if !activeVault || activeVault.status === 'loading'}
				<div class="loading-screen">Cargando AoniKeep…</div>
			{:else if activeVault.status === 'uninitialized' || activeVault.status === 'locked'}
			<VaultLockScreen
				vault={activeVault}
				containerName={activeContainer?.name ?? 'AoniKeep'}
				containerIcon={activeContainer?.icon ?? '🌲'}
				blindSyncing={activeContainer
					? Boolean(syncManager.blindSyncingByContainer[activeContainer.id])
					: false}
				stagedCount={activeContainer
					? (syncManager.stagedCountByContainer[activeContainer.id] ?? 0)
					: 0}
				keyRotationRequired={activeContainer
					? (syncManager.keyRotationRequiredByContainer[activeContainer.id] ?? null)
					: null}
				onrelink={activeContainer
					? async (oldPass, newPass) => {
							await syncManager.relinkAfterRemoteKeyRotation(
								activeContainer.id,
								activeContainer.name,
								activeVault,
								oldPass,
								newPass,
							);
						}
					: undefined}
				pendingNotificationsCount={activeContainer
					? reminderManager.getUnreadCountForContainer(activeContainer.id)
					: 0} />
		{:else}
			<div class="workspace" class:focus-mode={focusMode}>
				{#if !focusMode}
					{#if mobileSidebarOpen}
						<button
							type="button"
							class="backdrop"
							aria-label="Cerrar menú lateral"
							onclick={() => (mobileSidebarOpen = false)}></button>
					{/if}

					<div class="sidebar-wrap" class:open={mobileSidebarOpen}>
						<TreeSidebar
							vault={activeVault}
							containerId={activeContainer?.id ?? ''}
							containerName={activeContainer?.name ?? 'AoniKeep'}
							containerIcon={activeContainer?.icon ?? '🌲'}
							{hasUnsavedDraft}
							onselect={() => {
								flushPendingSave();
								activeView = 'notes';
								mobileSidebarOpen = false;
							}}
							onforcesync={async () => {
								if (!activeContainer || !activeVault || activeVault.status !== 'unlocked') return;
								await flushPendingSave();
								await syncManager.syncNow(activeContainer.id, activeContainer.name, activeVault).catch(() => {});
							}}
							onopensync={() => {
								flushPendingSave();
								syncModalOpen = true;
							}}
							onopentemplates={() => {
								flushPendingSave();
								templatesModalTab = 'templates';
							}} />
					</div>
				{/if}

				<section class="main-pane">
					{#if focusMode}
						<button
							type="button"
							class="exit-focus-btn"
							title="Salir del modo foco (Esc)"
							onclick={() => (focusMode = false)}>
							✕ Salir de modo foco (Esc)
						</button>
					{:else}
					<header class="topbar">
						<button
							type="button"
							class="menu-btn"
							aria-label="Abrir árbol de notas"
							onclick={() => (mobileSidebarOpen = !mobileSidebarOpen)}>
							☰
						</button>

						<nav class="breadcrumb" aria-label="Ruta del nodo">
							{#each activeVault.selectedBreadcrumb as crumb, idx (crumb.id)}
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
							<div class="view-switch" role="tablist" aria-label="Vista principal">
								<button
									type="button"
									role="tab"
									aria-selected={activeView === 'notes'}
									class="top-btn view-tab"
									class:active={activeView === 'notes'}
									onclick={() => (activeView = 'notes')}>
									📝 Notas
								</button>
								<button
									type="button"
									role="tab"
									aria-selected={activeView === 'calendar'}
									class="top-btn view-tab"
									class:active={activeView === 'calendar'}
									onclick={() => {
										flushPendingSave();
										activeView = 'calendar';
									}}>
									📅 Calendario
								</button>
							</div>
							<button
								type="button"
								class="top-btn"
								title="Salto rápido a nota, #etiqueta o acción (Ctrl+K)"
								onclick={() => {
									flushPendingSave();
									quickJumpOpen = true;
								}}>
								⚡ <span class="btn-label">Ir a…</span>
							</button>
							<button
								type="button"
								class="top-btn"
								title="Buscar en este contenedor (Ctrl+Shift+F)"
								onclick={() => {
									flushPendingSave();
									globalSearchOpen = true;
								}}>
								🔍 <span class="btn-label">Buscar</span>
							</button>
							{#if activeView === 'notes' && activeVault.selectedNode}
								<button
									type="button"
									class="top-btn"
									title="Modo foco sin distracciones (Ctrl+Shift+M)"
									onclick={() => (focusMode = true)}>
									⛶ <span class="btn-label">Foco</span>
								</button>
							{/if}

							<span class="topbar-sep" aria-hidden="true"></span>

							<button
								type="button"
								class="top-btn"
								title={activeSyncConnected
									? activePendingChanges > 0
										? `Sincronización (${getSyncProviderLabel(activeSyncProvider)}) — ${activePendingChanges === 1 ? '1 cambio pendiente' : `${activePendingChanges} cambios pendientes`}`
										: `Sincronización (${getSyncProviderLabel(activeSyncProvider)})`
									: 'Sincronización (Drive, WebDAV o carpeta local)'}
								onclick={() => {
									flushPendingSave();
									syncModalOpen = true;
								}}>
								{#if activeContainer && syncManager.getStatus(activeContainer.id) === 'syncing'}
									🔄 Sync…
								{:else if activeSyncConnected && activeSyncNeedsNetwork && !syncManager.online}
									☁️ Offline
								{:else if activeSyncConnected && activePendingChanges > 0}
									🟡 Sync ({activePendingChanges})
								{:else if activeSyncConnected}
									{activeSyncProvider === 'local-folder'
										? '📁'
										: activeSyncProvider === 'webdav'
											? '🌐'
											: '☁️'} Sync ✓
								{:else}
									🔄 Sync
								{/if}
							</button>
							<button
								type="button"
								class="top-btn"
								title="Importar, Exportar y Backup (.aonikeep)"
								onclick={() => {
									flushPendingSave();
									portabilityOpen = true;
								}}>
								📦
							</button>
							<button
								type="button"
								class="top-btn"
								title="Historial y papelera de este contenedor"
								onclick={() => {
									flushPendingSave();
									containerHistoryOpen = true;
								}}>
								🕒 <span class="btn-label">Historial</span>{#if activeVault.deletedNodes.length > 0} ({activeVault.deletedNodes.length}){/if}
							</button>
							<button
								type="button"
								class="top-btn"
								title="PIN y huella/biometría de este dispositivo"
								onclick={() => {
									flushPendingSave();
									deviceUnlockOpen = true;
								}}>
								🔑 <span class="btn-label">Acceso</span>
							</button>
							<button
								type="button"
								class="top-btn"
								title="Bloquear este contenedor (Ctrl+Shift+L)"
								onclick={async () => {
									await flushPendingSave();
									activeVault.lock();
								}}>
								🔒 <span class="btn-label">Bloquear</span>
							</button>
						</div>
					</header>
					{/if}

					{#if activeView === 'calendar'}
						<CalendarView
							vault={activeVault}
							onopennode={(nodeId) => {
								activeView = 'notes';
								void openInternalNode(nodeId);
							}} />
					{:else if !activeVault.selectedNode}
						<div class="empty-editor">
							<p>Seleccioná una nota del árbol o creá una nueva.</p>
						</div>
					{:else}
						{#if !focusMode}
							<NodePropertiesBar
								vault={activeVault}
								node={activeVault.selectedNode}
								onaddsecret={() => (openAddSecretSignal += 1)}
								onopenhistory={() => {
									flushPendingSave();
									nodeHistoryOpen = true;
								}} />
						{/if}

						{#if activeVault.isSelectedProtectedLocked}
							<ProtectedGate
								vault={activeVault}
								nodeId={activeVault.selectedNode.id}
								title={activeVault.selectedNode.title} />
						{:else}
							<SecretFieldsStrip
								secrets={activeVault.selectedBody?.secrets ?? []}
								readOnly={activeVault.selectedNode.isReadOnly}
								openAddSignal={openAddSecretSignal}
								onsave={async (nextSecrets) => {
									const id = activeVault.selectedNodeId;
									if (!id) return;
									await flushPendingSave();
									await activeVault.saveNodeSecrets(id, nextSecrets);
								}} />

							<AttachmentsStrip
								attachments={activeVault.selectedAttachments}
								readOnly={activeVault.selectedNode.isReadOnly}
								onopen={handleOpenAttachment}
								onremove={handleRemoveAttachment}
								onremoveseries={handleRemoveAttachmentSeries}
								onreplace={handleReplaceAttachment}
								onrestore={handleRestoreAttachment} />

							<div class="editor-shell">
								<div class="title-row">
									<input
										class="title-input"
										type="text"
										value={draftTitle}
										readonly={activeVault.selectedNode.isReadOnly}
										placeholder="Título de la nota"
										oninput={(e) => onTitleInput(e.currentTarget.value)} />
									{#if tocHeadings.length > 0}
										<button
											type="button"
											class="toc-toggle-btn"
											class:active={tocOpen}
											title="Tabla de contenidos (encabezados)"
											onclick={() => (tocOpen = !tocOpen)}>
											📑 Índice ({tocHeadings.length})
										</button>
									{/if}
								</div>

								{#if tocOpen && tocHeadings.length > 0}
									<nav class="toc-panel" aria-label="Tabla de contenidos">
										<div class="toc-header">
											<span>Tabla de contenidos</span>
											<button type="button" class="toc-close" onclick={() => (tocOpen = false)}>×</button>
										</div>
										<div class="toc-items">
											{#each tocHeadings as h (h.index)}
												<button
													type="button"
													class="toc-item"
													style:padding-left={`${(h.level - 1) * 14 + 8}px`}
													onclick={() => editorRef?.scrollToHeading(h.index)}>
													{h.text}
												</button>
											{/each}
										</div>
									</nav>
								{/if}

								{#if activeVault.loadingBody}
									<p class="loading-note">Descifrando nota…</p>
								{:else if activeVault.selectedNode.noteKind === 'checklist'}
									<ChecklistEditor
										nodeId={`${containers.activeId}:${activeVault.selectedNode.id}`}
										value={activeVault.selectedBody?.content ?? ''}
										readOnly={activeVault.selectedNode.isReadOnly}
										onchange={onEditorChange} />
								{:else if activeVault.selectedNode.noteKind === 'sheet'}
									<SheetEditor
										nodeId={`${containers.activeId}:${activeVault.selectedNode.id}`}
										value={activeVault.selectedBody?.content ?? ''}
										title={activeVault.selectedNode.title}
										readOnly={activeVault.selectedNode.isReadOnly}
										onchange={onEditorChange} />
								{:else}
									<WysiwygEditor
										bind:this={editorRef}
										nodeId={`${containers.activeId}:${activeVault.selectedNode.id}`}
										value={activeVault.selectedBody?.content ?? ''}
										readOnly={activeVault.selectedNode.isReadOnly}
										onchange={onEditorChange}
										onopennode={(targetId) => void openInternalNode(targetId)}
										onrequestnodelink={requestNodeLink}
										onuploadfile={handleUploadFile}
										onresolveattachment={(attId) => activeVault.getAttachmentObjectUrl(attId)}
										onopenattachment={(attId) => void handleOpenAttachmentById(attId)} />
								{/if}

								{#if backlinks.length > 0 && !focusMode}
									<section class="backlinks-panel" aria-label="Notas que enlazan a esta">
										<button
											type="button"
											class="backlinks-toggle"
											onclick={() => (backlinksOpen = !backlinksOpen)}>
											<span>{backlinksOpen ? '▾' : '▸'} 🔗 Enlazada desde ({backlinks.length})</span>
										</button>
										{#if backlinksOpen}
											<div class="backlinks-list">
												{#each backlinks as hit (hit.node.id)}
													<button
														type="button"
														class="backlink-item"
														onclick={() => void openInternalNode(hit.node.id)}>
														<strong>{hit.node.icon ?? '📄'} {hit.node.title || 'Sin título'}</strong>
														{#if hit.snippet}
															<small>{hit.snippet}</small>
														{/if}
													</button>
												{/each}
											</div>
										{/if}
									</section>
								{/if}

								<footer class="editor-stats" aria-label="Estadísticas de la nota">
									<span>{textStats.words} {textStats.words === 1 ? 'palabra' : 'palabras'}</span>
									<span>·</span>
									<span>{textStats.chars} caracteres</span>
									{#if textStats.words > 0}
										<span>·</span>
										<span>~{textStats.minutes} min de lectura</span>
									{/if}
								</footer>
							</div>
						{/if}
					{/if}
				</section>
			</div>

			{#if nodeLinkResolver}
				<NodeLinkModal
					nodes={activeVault.nodes}
					currentNodeId={activeVault.selectedNodeId}
					onpick={(node) => finishNodeLink(node)}
					oncancel={() => finishNodeLink(null)} />
			{/if}

			{#if globalSearchOpen}
				<GlobalSearchModal
					vault={activeVault}
					onselecthit={(hit, opts) => void handleGlobalSearchHit(hit, opts)}
					onclose={() => (globalSearchOpen = false)} />
			{/if}

			{#if quickJumpOpen}
				<QuickJumpModal
					vault={activeVault}
					onselectnote={(nodeId) => {
						activeView = 'notes';
						void openInternalNode(nodeId);
					}}
					onselectcalendar={() => (activeView = 'calendar')}
					onaction={(actionId) => void handleQuickJumpAction(actionId)}
					onclose={() => (quickJumpOpen = false)} />
			{/if}

			{#if nodeHistoryOpen && activeVault.selectedNode && !activeVault.isSelectedProtectedLocked}
				<NodeHistoryModal
					vault={activeVault}
					node={activeVault.selectedNode}
					onclose={() => (nodeHistoryOpen = false)} />
			{/if}

			{#if containerHistoryOpen}
				<ContainerHistoryModal
					vault={activeVault}
					containerName={activeContainer?.name ?? 'AoniKeep'}
					onopenrestored={(nodeId) => void openInternalNode(nodeId)}
					onclose={() => (containerHistoryOpen = false)} />
			{/if}

			{#if syncModalOpen && activeContainer}
				<SyncModal
					containerId={activeContainer.id}
					containerName={activeContainer.name}
					vault={activeVault}
					onclose={() => (syncModalOpen = false)} />
			{/if}

			{#if portabilityOpen && activeContainer}
				<PortabilityModal
					vault={activeVault}
					containerId={activeContainer.id}
					containerName={activeContainer.name}
					onclose={() => (portabilityOpen = false)} />
			{/if}

			{#if deviceUnlockOpen && activeContainer}
				<DeviceUnlockModal
					vault={activeVault}
					containerId={activeContainer.id}
					containerName={activeContainer.name}
					onclose={() => (deviceUnlockOpen = false)} />
			{/if}

			{#if templatesModalTab}
				<TemplatesAndCaptureModal
					vault={activeVault}
					initialTab={templatesModalTab}
					oncreated={(nodeId) => {
						activeView = 'notes';
						void openInternalNode(nodeId);
					}}
					onclose={() => (templatesModalTab = null)} />
			{/if}
		{/if}
	</div>

	{#if containerManagerOpen}
		<ContainerManagerModal onclose={() => (containerManagerOpen = false)} />
	{/if}
	{/if}

	{#if notificationsOpen}
		<NotificationsModal
			onclose={() => (notificationsOpen = false)}
			onopenitem={(containerId) => {
				void containers.selectTab(containerId);
				activeView = 'calendar';
			}} />
	{/if}

	<UpdateDialog onbeforeexit={flushPendingSave} />

	{#if aboutOpen}
		<AboutDialog onclose={() => (aboutOpen = false)} />
	{/if}
</div>

<style>
	.app-shell {
		height: 100%;
		width: 100%;
		display: flex;
		flex-direction: column;
		overflow: hidden;
	}

	.app-body {
		flex: 1;
		min-height: 0;
		width: 100%;
		display: flex;
		overflow: hidden;
	}

	.loading-screen {
		flex: 1;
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
		min-height: 44px;
		padding: 6px 10px;
		border-bottom: 1px solid var(--border-subtle);
		background: var(--bg-sidebar);
		display: flex;
		align-items: center;
		gap: 8px;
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
		gap: 5px;
		flex-shrink: 0;
		min-width: 0;
		overflow-x: auto;
		scrollbar-width: none;
	}

	.topbar-actions::-webkit-scrollbar {
		display: none;
	}

	.top-btn {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		gap: 4px;
		white-space: nowrap;
		flex-shrink: 0;
		height: 30px;
		padding: 5px 8px;
		border-radius: 7px;
		border: 1px solid var(--border-subtle);
		background: var(--bg-surface);
		color: var(--fg-primary);
		font-size: 0.8rem;
		line-height: 1.2;
		cursor: pointer;
	}

	.topbar-sep {
		width: 1px;
		height: 18px;
		background: var(--border-subtle);
		flex-shrink: 0;
		margin: 0 2px;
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

	.title-row {
		display: flex;
		align-items: center;
		gap: 8px;
		border-bottom: 1px solid var(--border-subtle);
		margin-bottom: 4px;
	}

	.title-input {
		flex: 1;
		min-width: 0;
		border: none;
		background: transparent;
		font-size: 1.6rem;
		font-weight: 700;
		color: var(--fg-primary);
		padding: 4px 0 10px;
		outline: none;
	}

	.toc-toggle-btn {
		flex-shrink: 0;
		padding: 4px 9px;
		border-radius: 6px;
		border: 1px solid var(--border-subtle);
		background: var(--bg-sidebar);
		color: var(--fg-secondary);
		font-size: 0.76rem;
		cursor: pointer;
	}

	.toc-toggle-btn.active {
		border-color: var(--accent, #2563eb);
		color: var(--accent, #2563eb);
	}

	.toc-panel {
		margin: 6px 0 8px;
		padding: 8px 10px;
		border-radius: 8px;
		border: 1px solid var(--border-subtle);
		background: var(--bg-sidebar);
		max-height: 200px;
		overflow-y: auto;
	}

	.toc-header {
		display: flex;
		align-items: center;
		justify-content: space-between;
		font-size: 0.74rem;
		font-weight: 600;
		text-transform: uppercase;
		color: var(--fg-secondary);
		margin-bottom: 4px;
	}

	.toc-close {
		border: none;
		background: transparent;
		color: var(--fg-secondary);
		cursor: pointer;
		font-size: 1rem;
	}

	.toc-items {
		display: flex;
		flex-direction: column;
		gap: 2px;
	}

	.toc-item {
		border: none;
		background: transparent;
		color: var(--fg-primary);
		font-size: 0.82rem;
		text-align: left;
		padding: 3px 8px;
		border-radius: 5px;
		cursor: pointer;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}

	.toc-item:hover {
		background: var(--bg-hover);
		color: var(--accent, #2563eb);
	}

	.backlinks-panel {
		border-top: 1px solid var(--border-subtle);
		padding: 8px 0 12px;
		margin-top: 6px;
		flex-shrink: 0;
	}

	.backlinks-toggle {
		border: none;
		background: transparent;
		color: var(--fg-secondary);
		font-size: 0.8rem;
		font-weight: 600;
		cursor: pointer;
		padding: 2px 0;
	}

	.backlinks-list {
		margin-top: 6px;
		display: flex;
		flex-direction: column;
		gap: 4px;
		max-height: 150px;
		overflow-y: auto;
	}

	.backlink-item {
		display: flex;
		flex-direction: column;
		align-items: flex-start;
		gap: 2px;
		width: 100%;
		padding: 6px 10px;
		border-radius: 7px;
		border: 1px solid var(--border-subtle);
		background: var(--bg-sidebar);
		color: var(--fg-primary);
		text-align: left;
		cursor: pointer;
	}

	.backlink-item:hover {
		background: var(--bg-hover);
	}

	.backlink-item strong {
		font-size: 0.82rem;
	}

	.backlink-item small {
		font-size: 0.74rem;
		color: var(--fg-secondary);
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
		max-width: 100%;
	}

	.exit-focus-btn {
		position: fixed;
		top: 12px;
		right: 16px;
		z-index: 60;
		padding: 5px 10px;
		border-radius: 999px;
		border: 1px solid var(--border-subtle);
		background: var(--bg-sidebar);
		color: var(--fg-secondary);
		font-size: 0.76rem;
		cursor: pointer;
		opacity: 0.75;
		transition: opacity 0.15s;
	}

	.exit-focus-btn:hover {
		opacity: 1;
		color: var(--fg-primary);
	}

	.editor-stats {
		display: flex;
		align-items: center;
		gap: 6px;
		padding: 5px 2px 8px;
		border-top: 1px solid var(--border-subtle);
		font-size: 0.72rem;
		color: var(--fg-muted, var(--fg-secondary));
		flex-shrink: 0;
	}

	.loading-note {
		color: var(--fg-muted);
		font-size: 0.9rem;
	}

	.view-switch {
		display: inline-flex;
		flex-shrink: 0;
		gap: 2px;
		padding: 2px;
		border-radius: 7px;
		border: 1px solid var(--border-subtle, var(--border));
		background: var(--bg-elevated, var(--bg-sidebar));
	}

	.view-tab {
		height: 26px;
		padding: 3px 8px;
		border: none;
		background: transparent;
	}

	.view-tab.active {
		background: var(--accent, #2563eb);
		color: #fff;
		border-radius: 5px;
	}

	@media (max-width: 1360px) {
		.btn-label {
			display: none;
		}
	}

	@media (max-width: 768px) {
		.menu-btn {
			display: inline-flex;
		}
		.sidebar-wrap {
			position: fixed;
			top: 36px;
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
			inset: 36px 0 0 0;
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
