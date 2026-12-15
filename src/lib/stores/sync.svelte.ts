import { assertVaultFormatCompatible } from '../crypto/vaultCrypto.js';
import {
	connectGoogleDriveOAuth,
	disconnectGoogleDriveOAuth,
	hasStoredGoogleDriveSession,
	isTauriDesktop,
	moveStoredGoogleDriveSession,
	refreshGoogleDriveOAuth,
	revokeGoogleAccessToken,
	type OAuthTokenResult,
} from '../sync/googleAuth.js';
import { GoogleDriveAdapter } from '../sync/googleDriveAdapter.js';
import { loadContainerSyncConfig, saveContainerSyncConfig } from '../sync/syncConfig.js';
import type { ContainerSyncConfig, GoogleDriveSpace, SyncStatus, SyncSummary } from '../sync/types.js';
import type { VaultMeta } from '../types.js';
import type { VaultStore } from './vault.svelte.js';

const PENDING_LINK_CONTAINER_ID = '__pending_link__';

export class SyncManager {
	statusByContainer = $state<Record<string, SyncStatus>>({});
	summaryByContainer = $state<Record<string, SyncSummary | null>>({});
	errorByContainer = $state<Record<string, string | null>>({});
	connectedByContainer = $state<Record<string, boolean>>({});
	sessionExpiredByContainer = $state<Record<string, boolean>>({});
	online = $state<boolean>(typeof navigator !== 'undefined' ? navigator.onLine : true);

	private adapters = new Map<string, GoogleDriveAdapter>();
	private restoredChecked = new Set<string>();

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
		if (adapter && patch.googleDriveSpace) {
			adapter.setSpace(patch.googleDriveSpace);
		}
		return next;
	}

	private getOrCreateAdapter(containerId: string, containerName: string): GoogleDriveAdapter {
		let adapter = this.adapters.get(containerId);
		if (!adapter) {
			const cfg = this.getConfig(containerId, containerName);
			adapter = new GoogleDriveAdapter(cfg.folderName, null, cfg.googleDriveSpace);
			this.adapters.set(containerId, adapter);
		}
		return adapter;
	}

	private attachDesktopRefresher(
		adapter: GoogleDriveAdapter,
		containerId: string,
		containerName: string,
	): void {
		adapter.setTokenRefresher(async () => {
			const cfg = this.getConfig(containerId, containerName);
			const refreshed = await refreshGoogleDriveOAuth({
				containerId,
				overrideClientId: cfg.googleClientId,
			});
			return {
				accessToken: refreshed.accessToken,
				expiresAt: refreshed.expiresAt,
			};
		});
	}

	isConnected(containerId: string): boolean {
		return Boolean(this.connectedByContainer[containerId]);
	}

	isSessionExpired(containerId: string): boolean {
		return Boolean(this.sessionExpiredByContainer[containerId]);
	}

	getStatus(containerId: string): SyncStatus {
		if (!this.online) return 'offline';
		return this.statusByContainer[containerId] ?? 'idle';
	}

	private assertContainerUnlocked(containerId: string, vault: VaultStore | null | undefined): void {
		if (!vault || vault.status !== 'unlocked') {
			this.suspendSession(containerId);
			throw new Error('Desbloqueá el contenedor para usar el enlace con Google Drive.');
		}
	}

	/**
	 * Suspends any active in-memory Google Drive session for a container when it locks or closes.
	 * On Web, also revokes the ephemeral access token so it cannot be reused while locked.
	 * On Desktop, detaches the refresher and wipes the in-memory access token while keeping the
	 * OS keyring refresh token sealed until the user unlocks this container again.
	 */
	suspendSession(containerId: string): void {
		if (!containerId) return;
		const adapter = this.adapters.get(containerId);
		const currentToken = adapter?.getAccessToken() ?? null;
		adapter?.setTokenRefresher(null);
		adapter?.setAccessToken(null, null);
		if (this.connectedByContainer[containerId]) {
			this.connectedByContainer = { ...this.connectedByContainer, [containerId]: false };
		}
		if (this.statusByContainer[containerId] && this.statusByContainer[containerId] !== 'idle') {
			this.statusByContainer = { ...this.statusByContainer, [containerId]: 'idle' };
		}
		this.restoredChecked.delete(containerId);
		if (!isTauriDesktop() && currentToken) {
			void revokeGoogleAccessToken(currentToken);
		}
	}

	suspendAllSessions(): void {
		const ids = new Set<string>([
			...this.adapters.keys(),
			...Object.keys(this.connectedByContainer),
		]);
		for (const id of ids) {
			this.suspendSession(id);
		}
	}

	/**
	 * Cleans up a temporary OAuth session started while linking a remote container
	 * if verification or unlocking failed.
	 */
	async cleanupPendingLinkSession(accessToken?: string | null): Promise<void> {
		await disconnectGoogleDriveOAuth(PENDING_LINK_CONTAINER_ID, accessToken ?? null).catch(
			() => {},
		);
	}

	/**
	 * On Desktop (Tauri), checks Windows Credential Manager for a saved refresh token
	 * ONLY when the container is unlocked so a locked container never exposes or uses its Google link.
	 */
	async restoreSession(
		containerId: string,
		containerName: string,
		vault: VaultStore | null | undefined,
	): Promise<boolean> {
		if (!containerId || !vault || vault.status !== 'unlocked') {
			if (containerId) this.suspendSession(containerId);
			return false;
		}
		if (this.connectedByContainer[containerId]) return true;
		if (this.restoredChecked.has(containerId)) return false;
		this.restoredChecked.add(containerId);

		const hasSession = await hasStoredGoogleDriveSession(containerId);
		if (!hasSession || vault.status !== 'unlocked') {
			if (vault.status !== 'unlocked') this.suspendSession(containerId);
			return false;
		}

		const cfg = this.getConfig(containerId, containerName);
		const adapter = this.getOrCreateAdapter(containerId, containerName);
		adapter.setFolderName(cfg.folderName);
		adapter.setSpace(cfg.googleDriveSpace);
		this.attachDesktopRefresher(adapter, containerId, containerName);
		this.connectedByContainer = { ...this.connectedByContainer, [containerId]: true };
		this.sessionExpiredByContainer = { ...this.sessionExpiredByContainer, [containerId]: false };
		return true;
	}

	async connectGoogleDrive(
		containerId: string,
		containerName: string,
		vault: VaultStore | null | undefined,
	): Promise<void> {
		this.assertContainerUnlocked(containerId, vault);
		this.errorByContainer = { ...this.errorByContainer, [containerId]: null };
		this.sessionExpiredByContainer = { ...this.sessionExpiredByContainer, [containerId]: false };
		const cfg = this.getConfig(containerId, containerName);
		const tokenRes = await connectGoogleDriveOAuth({
			containerId,
			space: cfg.googleDriveSpace,
			overrideClientId: cfg.googleClientId,
		});
		if (!vault || vault.status !== 'unlocked') {
			if (!isTauriDesktop()) {
				void revokeGoogleAccessToken(tokenRes.accessToken);
			}
			this.suspendSession(containerId);
			throw new Error('El contenedor se bloqueó durante la conexión con Google Drive.');
		}
		const adapter = this.getOrCreateAdapter(containerId, containerName);
		adapter.setFolderName(cfg.folderName);
		adapter.setSpace(cfg.googleDriveSpace);
		adapter.setAccessToken(tokenRes.accessToken, tokenRes.expiresAt);
		if (tokenRes.hasRefreshToken) {
			this.attachDesktopRefresher(adapter, containerId, containerName);
		} else {
			adapter.setTokenRefresher(null);
		}
		this.connectedByContainer = { ...this.connectedByContainer, [containerId]: true };
	}

	setManualToken(
		containerId: string,
		containerName: string,
		token: string,
		vault: VaultStore | null | undefined,
	): void {
		this.assertContainerUnlocked(containerId, vault);
		const trimmed = token.trim();
		const adapter = this.getOrCreateAdapter(containerId, containerName);
		const cfg = this.getConfig(containerId, containerName);
		adapter.setFolderName(cfg.folderName);
		adapter.setSpace(cfg.googleDriveSpace);
		adapter.setTokenRefresher(null);
		adapter.setAccessToken(trimmed || null, null);
		this.connectedByContainer = { ...this.connectedByContainer, [containerId]: Boolean(trimmed) };
		this.sessionExpiredByContainer = { ...this.sessionExpiredByContainer, [containerId]: false };
		this.errorByContainer = { ...this.errorByContainer, [containerId]: null };
	}

	async attachLinkedSession(
		containerId: string,
		containerName: string,
		session: OAuthTokenResult,
		vault: VaultStore | null | undefined,
	): Promise<void> {
		if (!vault || vault.status !== 'unlocked') {
			await this.cleanupPendingLinkSession(session.accessToken);
			throw new Error('Desbloqueá el contenedor antes de vincular la sesión de Google Drive.');
		}
		const adapter = this.getOrCreateAdapter(containerId, containerName);
		const cfg = this.getConfig(containerId, containerName);
		adapter.setFolderName(cfg.folderName);
		adapter.setSpace(cfg.googleDriveSpace);
		adapter.setAccessToken(session.accessToken, session.expiresAt);

		if (session.hasRefreshToken) {
			const moved = await moveStoredGoogleDriveSession(PENDING_LINK_CONTAINER_ID, containerId);
			if (moved) {
				this.attachDesktopRefresher(adapter, containerId, containerName);
			}
		} else {
			adapter.setTokenRefresher(null);
		}
		this.connectedByContainer = { ...this.connectedByContainer, [containerId]: true };
		this.sessionExpiredByContainer = { ...this.sessionExpiredByContainer, [containerId]: false };
		this.errorByContainer = { ...this.errorByContainer, [containerId]: null };
	}

	async disconnect(containerId: string): Promise<void> {
		const adapter = this.adapters.get(containerId);
		const currentToken = adapter?.getAccessToken() ?? null;
		adapter?.setTokenRefresher(null);
		adapter?.setAccessToken(null, null);
		this.connectedByContainer = { ...this.connectedByContainer, [containerId]: false };
		this.sessionExpiredByContainer = { ...this.sessionExpiredByContainer, [containerId]: false };
		this.statusByContainer = { ...this.statusByContainer, [containerId]: 'idle' };
		this.errorByContainer = { ...this.errorByContainer, [containerId]: null };
		this.restoredChecked.delete(containerId);
		await disconnectGoogleDriveOAuth(containerId, currentToken);
	}

	/**
	 * Fetches `vault.meta.json` from an existing Google Drive folder so a second device
	 * can link and decrypt an existing container using the same master password.
	 */
	async fetchRemoteVaultMetaFromGoogleDrive(options: {
		folderName: string;
		space?: GoogleDriveSpace;
		googleClientId?: string;
		manualToken?: string;
	}): Promise<{ vaultMeta: VaultMeta; session: OAuthTokenResult }> {
		const space = options.space ?? 'appDataFolder';
		const session: OAuthTokenResult = options.manualToken?.trim()
			? {
					accessToken: options.manualToken.trim(),
					expiresAt: Date.now() + 3600_000,
					hasRefreshToken: false,
				}
			: await connectGoogleDriveOAuth({
					containerId: PENDING_LINK_CONTAINER_ID,
					space,
					overrideClientId: options.googleClientId,
				});
		const adapter = new GoogleDriveAdapter(
			options.folderName,
			session.accessToken,
			space,
			session.expiresAt,
		);
		const raw = await adapter.getText('vault.meta.json');
		if (!raw) {
			throw new Error(
				`No se encontró vault.meta.json en la carpeta "${options.folderName}" de Google Drive.`,
			);
		}
		const vaultMeta = JSON.parse(raw) as VaultMeta;
		if (!vaultMeta.vaultId || !vaultMeta.salt || !vaultMeta.verifier) {
			throw new Error('El archivo vault.meta.json remoto no es válido.');
		}
		assertVaultFormatCompatible(vaultMeta);
		return { vaultMeta, session };
	}

	async syncNow(
		containerId: string,
		containerName: string,
		vault: VaultStore,
	): Promise<SyncSummary | null> {
		this.assertContainerUnlocked(containerId, vault);
		if (!this.online) {
			this.statusByContainer = { ...this.statusByContainer, [containerId]: 'offline' };
			return null;
		}
		if (!this.isConnected(containerId)) {
			await this.restoreSession(containerId, containerName, vault);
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
			const result = await vault.syncWithAdapter(adapter, cfg.syncedNodeRevs, cfg.syncedFileEtags);

			this.updateConfig(containerId, containerName, {
				lastSyncAt: result.summary.timestamp,
				syncedNodeRevs: result.syncedNodeRevs,
				syncedFileEtags: result.syncedFileEtags,
			});

			this.summaryByContainer = { ...this.summaryByContainer, [containerId]: result.summary };
			this.statusByContainer = { ...this.statusByContainer, [containerId]: 'synced' };
			this.sessionExpiredByContainer = {
				...this.sessionExpiredByContainer,
				[containerId]: false,
			};
			return result.summary;
		} catch (err) {
			const message = err instanceof Error ? err.message : 'Error de sincronización';
			this.errorByContainer = { ...this.errorByContainer, [containerId]: message };
			this.statusByContainer = { ...this.statusByContainer, [containerId]: 'error' };
			if (!adapter.isConnected()) {
				this.connectedByContainer = { ...this.connectedByContainer, [containerId]: false };
				if (/venci[óo]|expir[óo]|revocada/i.test(message)) {
					this.sessionExpiredByContainer = {
						...this.sessionExpiredByContainer,
						[containerId]: true,
					};
				}
			}
			throw err;
		}
	}
}

export const syncManager = new SyncManager();
