import { GoogleDriveAdapter, requestGoogleDriveToken } from '../sync/googleDriveAdapter.js';
import { loadContainerSyncConfig, saveContainerSyncConfig } from '../sync/syncConfig.js';
import type { ContainerSyncConfig, SyncStatus, SyncSummary } from '../sync/types.js';
import type { VaultStore } from './vault.svelte.js';

class SyncManager {
	statusByContainer = $state<Record<string, SyncStatus>>({});
	summaryByContainer = $state<Record<string, SyncSummary | null>>({});
	errorByContainer = $state<Record<string, string | null>>({});
	connectedByContainer = $state<Record<string, boolean>>({});
	online = $state<boolean>(typeof navigator !== 'undefined' ? navigator.onLine : true);

	private adapters = new Map<string, GoogleDriveAdapter>();

	initNetworkListeners(onReconnect: () => void): () => void {
		if (typeof window === 'undefined') return () => {};
		const handleOnline = () => {
			this.online = true;
			onReconnect();
		};
		const handleOffline = () => {
			this.online = false;
		};
		window.addEventListener('online', handleOnline);
		window.addEventListener('offline', handleOffline);
		return () => {
			window.removeEventListener('online', handleOnline);
			window.removeEventListener('offline', handleOffline);
		};
	}

	getConfig(containerId: string, containerName: string): ContainerSyncConfig {
		return loadContainerSyncConfig(containerId, containerName);
	}

	updateConfig(
		containerId: string,
		containerName: string,
		patch: Partial<ContainerSyncConfig>,
	): ContainerSyncConfig {
		const next = { ...this.getConfig(containerId, containerName), ...patch };
		saveContainerSyncConfig(containerId, next);
		const adapter = this.adapters.get(containerId);
		if (adapter && patch.folderName) {
			adapter.setFolderName(patch.folderName);
		}
		return next;
	}

	private getOrCreateAdapter(containerId: string, containerName: string): GoogleDriveAdapter {
		let adapter = this.adapters.get(containerId);
		if (!adapter) {
			const cfg = this.getConfig(containerId, containerName);
			adapter = new GoogleDriveAdapter(cfg.folderName);
			this.adapters.set(containerId, adapter);
		}
		return adapter;
	}

	isConnected(containerId: string): boolean {
		return Boolean(this.connectedByContainer[containerId]);
	}

	getStatus(containerId: string): SyncStatus {
		if (!this.online) return 'offline';
		return this.statusByContainer[containerId] ?? 'idle';
	}

	async connectGoogleDrive(containerId: string, containerName: string): Promise<void> {
		this.errorByContainer = { ...this.errorByContainer, [containerId]: null };
		const cfg = this.getConfig(containerId, containerName);
		const token = await requestGoogleDriveToken(cfg.googleClientId);
		const adapter = this.getOrCreateAdapter(containerId, containerName);
		adapter.setFolderName(cfg.folderName);
		adapter.setAccessToken(token);
		this.connectedByContainer = { ...this.connectedByContainer, [containerId]: true };
	}

	setManualToken(containerId: string, containerName: string, token: string): void {
		const trimmed = token.trim();
		const adapter = this.getOrCreateAdapter(containerId, containerName);
		const cfg = this.getConfig(containerId, containerName);
		adapter.setFolderName(cfg.folderName);
		adapter.setAccessToken(trimmed || null);
		this.connectedByContainer = { ...this.connectedByContainer, [containerId]: Boolean(trimmed) };
		this.errorByContainer = { ...this.errorByContainer, [containerId]: null };
	}

	disconnect(containerId: string): void {
		const adapter = this.adapters.get(containerId);
		adapter?.setAccessToken(null);
		this.connectedByContainer = { ...this.connectedByContainer, [containerId]: false };
		this.statusByContainer = { ...this.statusByContainer, [containerId]: 'idle' };
	}

	async syncNow(
		containerId: string,
		containerName: string,
		vault: VaultStore,
	): Promise<SyncSummary | null> {
		if (!this.online) {
			this.statusByContainer = { ...this.statusByContainer, [containerId]: 'offline' };
			return null;
		}
		const adapter = this.adapters.get(containerId);
		if (!adapter || !adapter.isConnected()) {
			throw new Error('Conectá Google Drive primero para sincronizar este contenedor.');
		}
		if (this.statusByContainer[containerId] === 'syncing') return null;

		this.statusByContainer = { ...this.statusByContainer, [containerId]: 'syncing' };
		this.errorByContainer = { ...this.errorByContainer, [containerId]: null };

		try {
			const cfg = this.getConfig(containerId, containerName);
			adapter.setFolderName(cfg.folderName);
			const result = await vault.syncWithAdapter(adapter, cfg.syncedNodeRevs);

			this.updateConfig(containerId, containerName, {
				lastSyncAt: result.summary.timestamp,
				syncedNodeRevs: result.syncedNodeRevs,
			});

			this.summaryByContainer = { ...this.summaryByContainer, [containerId]: result.summary };
			this.statusByContainer = { ...this.statusByContainer, [containerId]: 'synced' };
			return result.summary;
		} catch (err) {
			const message = err instanceof Error ? err.message : 'Error de sincronización';
			this.errorByContainer = { ...this.errorByContainer, [containerId]: message };
			this.statusByContainer = { ...this.statusByContainer, [containerId]: 'error' };
			if (!adapter.isConnected()) {
				this.connectedByContainer = { ...this.connectedByContainer, [containerId]: false };
			}
			throw err;
		}
	}
}

export const syncManager = new SyncManager();
