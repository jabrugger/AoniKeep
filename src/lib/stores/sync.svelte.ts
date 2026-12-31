import {
	assertVaultFormatCompatible,
	RemoteChangedDuringRotationError,
	VaultKeyRotatedRemotelyError,
} from '../crypto/vaultCrypto.js';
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
import { LocalFolderAdapter, type LocalFolderBackend } from '../sync/localFolderAdapter.js';
import { loadContainerSyncConfig, saveContainerSyncConfig } from '../sync/syncConfig.js';
import type {
	ContainerSyncConfig,
	GoogleDriveSpace,
	SyncAdapter,
	SyncProvider,
	SyncStatus,
	SyncSummary,
} from '../sync/types.js';
import {
	blindSyncLockedVault,
	buildRemoteFilesFingerprintMap,
	remoteFingerprintMapsEqual,
	type BlindSyncResult,
} from '../sync/syncEngine.js';
import type { VaultDb } from '../storage/vaultDb.js';
import {
	clearWebDavCredentials,
	hasWebDavCredentials,
	saveWebDavCredentials,
	WebDavAdapter,
} from '../sync/webdavAdapter.js';
import type { VaultMeta } from '../types.js';
import type { VaultStore } from './vault.svelte.js';

const PENDING_LINK_CONTAINER_ID = '__pending_link__';

export function getSyncProviderLabel(provider: SyncProvider): string {
	switch (provider) {
		case 'local-folder':
			return 'Carpeta local';
		case 'webdav':
			return 'WebDAV';
		case 'none':
			return 'Sin sync';
		case 'google-drive':
		default:
			return 'Google Drive';
	}
}

export interface SyncManagerTestOptions {
	localBackend?: LocalFolderBackend;
	webdavFetch?: typeof fetch;
	forceWebFetch?: boolean;
	isDesktop?: () => boolean;
}

export class SyncManager {
	statusByContainer = $state<Record<string, SyncStatus>>({});
	summaryByContainer = $state<Record<string, SyncSummary | null>>({});
	errorByContainer = $state<Record<string, string | null>>({});
	connectedByContainer = $state<Record<string, boolean>>({});
	sessionExpiredByContainer = $state<Record<string, boolean>>({});
	providerByContainer = $state<Record<string, SyncProvider>>({});
	stagedCountByContainer = $state<Record<string, number>>({});
	blindSyncingByContainer = $state<Record<string, boolean>>({});
	keyRotationRequiredByContainer = $state<
		Record<string, { remoteKeyGen: number; localKeyGen: number } | null>
	>({});
	rotationRecoveryRequiredByContainer = $state<
		Record<string, { canAutoMerge: boolean; changedPaths: string[] } | null>
	>({});
	online = $state<boolean>(typeof navigator !== 'undefined' ? navigator.onLine : true);

	private adapters = new Map<string, SyncAdapter>();
	private restoredChecked = new Set<string>();
	private restoreInFlight = new Map<string, Promise<boolean>>();
	private rotationInFlight = new Set<string>();
	private options: SyncManagerTestOptions;

	constructor(options: SyncManagerTestOptions = {}) {
		this.options = options;
	}

	private isDesktopMode(): boolean {
		return this.options.isDesktop ? this.options.isDesktop() : isTauriDesktop();
	}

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

	getProvider(containerId: string, containerName = ''): SyncProvider {
		const cached = this.providerByContainer[containerId];
		if (cached) return cached;
		if (!containerId) return 'none';
		return this.getConfig(containerId, containerName).provider;
	}

	requiresNetwork(containerId: string, containerName = ''): boolean {
		const provider = this.getProvider(containerId, containerName);
		return provider !== 'local-folder' && provider !== 'none';
	}

	updateConfig(
		containerId: string,
		containerName: string,
		patch: Partial<ContainerSyncConfig>,
	): ContainerSyncConfig {
		const prev = this.getConfig(containerId, containerName);
		const targetChanged =
			(patch.provider !== undefined && patch.provider !== prev.provider) ||
			(patch.localFolderPath !== undefined &&
				patch.localFolderPath.trim() !== (prev.localFolderPath ?? '').trim()) ||
			(patch.webdavUrl !== undefined &&
				patch.webdavUrl.trim() !== (prev.webdavUrl ?? '').trim()) ||
			(patch.webdavBasePath !== undefined &&
				patch.webdavBasePath.trim() !== (prev.webdavBasePath ?? '').trim()) ||
			(patch.googleDriveSpace !== undefined && patch.googleDriveSpace !== prev.googleDriveSpace);

		const next: ContainerSyncConfig = {
			...prev,
			...patch,
			...(targetChanged
				? {
						syncedNodeRevs: patch.syncedNodeRevs ?? {},
						syncedFileEtags: patch.syncedFileEtags ?? {},
					}
				: {}),
		};
		saveContainerSyncConfig(containerId, next);

		if (this.providerByContainer[containerId] !== next.provider) {
			this.providerByContainer = { ...this.providerByContainer, [containerId]: next.provider };
		}

		if (patch.provider !== undefined && patch.provider !== prev.provider) {
			this.suspendSession(containerId);
			this.adapters.delete(containerId);
		} else {
			const adapter = this.adapters.get(containerId);
			if (adapter instanceof GoogleDriveAdapter) {
				if (patch.folderName) adapter.setFolderName(patch.folderName);
				if (patch.googleDriveSpace) adapter.setSpace(patch.googleDriveSpace);
			} else if (adapter instanceof LocalFolderAdapter) {
				if (patch.localFolderPath !== undefined) adapter.setFolderPath(patch.localFolderPath);
			} else if (adapter instanceof WebDavAdapter) {
				adapter.updateConfig({
					baseUrl: patch.webdavUrl,
					basePath: patch.webdavBasePath,
					username: patch.webdavUsername,
				});
			}
		}
		return next;
	}

	private getOrCreateGoogleAdapter(containerId: string, containerName: string): GoogleDriveAdapter {
		const existing = this.adapters.get(containerId);
		if (existing instanceof GoogleDriveAdapter) {
			return existing;
		}
		const cfg = this.getConfig(containerId, containerName);
		const adapter = new GoogleDriveAdapter(cfg.folderName, null, cfg.googleDriveSpace);
		this.adapters.set(containerId, adapter);
		return adapter;
	}

	private createLocalAdapter(folderPath: string, connected = true): LocalFolderAdapter {
		return new LocalFolderAdapter(folderPath, connected, this.options.localBackend);
	}

	private createWebDavAdapter(
		containerId: string,
		cfg: { url: string; basePath: string; username: string; password?: string | null },
		connected = true,
	): WebDavAdapter {
		return new WebDavAdapter({
			baseUrl: cfg.url,
			basePath: cfg.basePath,
			username: cfg.username,
			containerId,
			password: cfg.password ?? null,
			connected,
			fetchFn: this.options.webdavFetch,
			forceWebFetch: this.options.forceWebFetch,
		});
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
		if (!this.online && this.requiresNetwork(containerId)) return 'offline';
		return this.statusByContainer[containerId] ?? 'idle';
	}

	private assertContainerUnlocked(containerId: string, vault: VaultStore | null | undefined): void {
		if (!vault || vault.status !== 'unlocked') {
			this.suspendSession(containerId);
			throw new Error('Desbloqueá el contenedor para usar la sincronización.');
		}
	}

	/**
	 * Suspends any active in-memory sync session for a container when it locks or closes.
	 * - Google Drive: wipes in-memory token (revokes on Web; keeps OS keyring sealed on Desktop).
	 * - WebDAV: wipes RAM password (keeps OS keyring sealed on Desktop).
	 * - Local Folder: disconnects the adapter while locked.
	 */
	suspendSession(containerId: string): void {
		if (!containerId) return;
		const adapter = this.adapters.get(containerId);
		if (adapter instanceof GoogleDriveAdapter) {
			const currentToken = adapter.getAccessToken() ?? null;
			adapter.setTokenRefresher(null);
			adapter.setAccessToken(null, null);
			if (!this.isDesktopMode() && currentToken) {
				void revokeGoogleAccessToken(currentToken);
			}
		} else if (adapter instanceof WebDavAdapter) {
			adapter.wipeCredentials();
		} else if (adapter instanceof LocalFolderAdapter) {
			adapter.setConnected(false);
		}
		if (this.connectedByContainer[containerId]) {
			this.connectedByContainer = { ...this.connectedByContainer, [containerId]: false };
		}
		if (this.statusByContainer[containerId] && this.statusByContainer[containerId] !== 'idle') {
			this.statusByContainer = { ...this.statusByContainer, [containerId]: 'idle' };
		}
		this.restoredChecked.delete(containerId);
		this.restoreInFlight.delete(containerId);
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
	 * Restores a saved sync session ONLY when the container is unlocked so a locked
	 * container never exposes or uses its external sync link or credentials.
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

		const cfg = this.getConfig(containerId, containerName);
		if (this.providerByContainer[containerId] !== cfg.provider) {
			this.providerByContainer = { ...this.providerByContainer, [containerId]: cfg.provider };
		}

		if (this.connectedByContainer[containerId]) return true;
		const inFlight = this.restoreInFlight.get(containerId);
		if (inFlight) return inFlight;
		if (this.restoredChecked.has(containerId)) return false;

		let task!: Promise<boolean>;
		task = (async () => {
			if (cfg.provider === 'none') return false;

			if (cfg.provider === 'local-folder') {
				const folderPath = (cfg.localFolderPath ?? '').trim();
				if (!folderPath || !this.isDesktopMode()) return false;
				if (vault.status !== 'unlocked') {
					this.suspendSession(containerId);
					return false;
				}
				const adapter = this.createLocalAdapter(folderPath, true);
				this.adapters.set(containerId, adapter);
				this.connectedByContainer = { ...this.connectedByContainer, [containerId]: true };
				this.sessionExpiredByContainer = { ...this.sessionExpiredByContainer, [containerId]: false };
				return true;
			}

			if (cfg.provider === 'webdav') {
				const url = (cfg.webdavUrl ?? '').trim();
				const username = (cfg.webdavUsername ?? '').trim();
				if (!url || !username || !this.isDesktopMode()) return false;
				const hasCreds = await hasWebDavCredentials(containerId);
				if (this.restoreInFlight.get(containerId) !== task) return false;
				if (!hasCreds || vault.status !== 'unlocked') {
					if (vault.status !== 'unlocked') this.suspendSession(containerId);
					return false;
				}
				const adapter = this.createWebDavAdapter(
					containerId,
					{
						url,
						basePath: (cfg.webdavBasePath ?? `AoniKeep - ${containerName}`).trim(),
						username,
						password: null,
					},
					true,
				);
				this.adapters.set(containerId, adapter);
				this.connectedByContainer = { ...this.connectedByContainer, [containerId]: true };
				this.sessionExpiredByContainer = { ...this.sessionExpiredByContainer, [containerId]: false };
				return true;
			}

			// Default: Google Drive
			const hasSession = await hasStoredGoogleDriveSession(containerId);
			if (this.restoreInFlight.get(containerId) !== task) return false;
			if (!hasSession || vault.status !== 'unlocked') {
				if (vault.status !== 'unlocked') this.suspendSession(containerId);
				return false;
			}

			const adapter = this.getOrCreateGoogleAdapter(containerId, containerName);
			adapter.setFolderName(cfg.folderName);
			adapter.setSpace(cfg.googleDriveSpace);
			this.attachDesktopRefresher(adapter, containerId, containerName);
			this.connectedByContainer = { ...this.connectedByContainer, [containerId]: true };
			this.sessionExpiredByContainer = { ...this.sessionExpiredByContainer, [containerId]: false };
			return true;
		})();

		this.restoreInFlight.set(containerId, task);
		try {
			return await task;
		} finally {
			if (this.restoreInFlight.get(containerId) === task) {
				this.restoreInFlight.delete(containerId);
				if (vault.status === 'unlocked') {
					this.restoredChecked.add(containerId);
				}
			}
		}
	}

	async connectGoogleDrive(
		containerId: string,
		containerName: string,
		vault: VaultStore | null | undefined,
	): Promise<void> {
		this.assertContainerUnlocked(containerId, vault);
		this.errorByContainer = { ...this.errorByContainer, [containerId]: null };
		this.sessionExpiredByContainer = { ...this.sessionExpiredByContainer, [containerId]: false };
		const cfg = this.updateConfig(containerId, containerName, { provider: 'google-drive' });
		const tokenRes = await connectGoogleDriveOAuth({
			containerId,
			space: cfg.googleDriveSpace,
			overrideClientId: cfg.googleClientId,
		});
		if (!vault || vault.status !== 'unlocked') {
			if (!this.isDesktopMode()) {
				void revokeGoogleAccessToken(tokenRes.accessToken);
			}
			this.suspendSession(containerId);
			throw new Error('El contenedor se bloqueó durante la conexión con Google Drive.');
		}
		const adapter = this.getOrCreateGoogleAdapter(containerId, containerName);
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

	async connectLocalFolder(
		containerId: string,
		containerName: string,
		folderPath: string,
		vault: VaultStore | null | undefined,
	): Promise<void> {
		this.assertContainerUnlocked(containerId, vault);
		const trimmed = folderPath.trim();
		if (!trimmed) {
			throw new Error('Elegí o ingresá una carpeta local válida.');
		}
		if (!this.isDesktopMode() && !this.options.localBackend) {
			throw new Error(
				'La sincronización por carpeta local / Syncthing requiere la app de escritorio Windows.',
			);
		}
		this.errorByContainer = { ...this.errorByContainer, [containerId]: null };
		this.sessionExpiredByContainer = { ...this.sessionExpiredByContainer, [containerId]: false };

		const adapter = this.createLocalAdapter(trimmed, true);
		await adapter.listFiles();

		if (!vault || vault.status !== 'unlocked') {
			adapter.setConnected(false);
			this.suspendSession(containerId);
			throw new Error('El contenedor se bloqueó durante la conexión con la carpeta local.');
		}

		this.updateConfig(containerId, containerName, {
			provider: 'local-folder',
			localFolderPath: trimmed,
		});
		this.adapters.set(containerId, adapter);
		this.connectedByContainer = { ...this.connectedByContainer, [containerId]: true };
	}

	async connectWebDav(
		containerId: string,
		containerName: string,
		options: { url: string; basePath: string; username: string; password: string },
		vault: VaultStore | null | undefined,
	): Promise<void> {
		this.assertContainerUnlocked(containerId, vault);
		const url = options.url.trim();
		const basePath = options.basePath.trim() || `AoniKeep - ${containerName}`;
		const username = options.username.trim();
		const password = options.password;

		if (!url) throw new Error('Ingresá la URL del servidor WebDAV.');
		if (!username) throw new Error('Ingresá el usuario WebDAV.');
		if (!password) throw new Error('Ingresá la contraseña o token de aplicación WebDAV.');

		this.errorByContainer = { ...this.errorByContainer, [containerId]: null };
		this.sessionExpiredByContainer = { ...this.sessionExpiredByContainer, [containerId]: false };

		const adapter = this.createWebDavAdapter(
			containerId,
			{ url, basePath, username, password },
			true,
		);
		await adapter.testConnection();

		if (!vault || vault.status !== 'unlocked') {
			adapter.wipeCredentials();
			this.suspendSession(containerId);
			throw new Error('El contenedor se bloqueó durante la conexión con WebDAV.');
		}

		if (this.isDesktopMode() && !this.options.forceWebFetch) {
			await saveWebDavCredentials(containerId, password);
			// Clear RAM copy so desktop relies strictly on OS Credential Manager.
			adapter.setPassword(null);
		}

		this.updateConfig(containerId, containerName, {
			provider: 'webdav',
			webdavUrl: url,
			webdavBasePath: basePath,
			webdavUsername: username,
		});
		this.adapters.set(containerId, adapter);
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
		const cfg = this.updateConfig(containerId, containerName, { provider: 'google-drive' });
		const adapter = this.getOrCreateGoogleAdapter(containerId, containerName);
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
		const cfg = this.getConfig(containerId, containerName);
		const adapter = this.getOrCreateGoogleAdapter(containerId, containerName);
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
		this.providerByContainer = { ...this.providerByContainer, [containerId]: 'google-drive' };
		this.connectedByContainer = { ...this.connectedByContainer, [containerId]: true };
		this.sessionExpiredByContainer = { ...this.sessionExpiredByContainer, [containerId]: false };
		this.errorByContainer = { ...this.errorByContainer, [containerId]: null };
	}

	async disconnect(containerId: string): Promise<void> {
		const adapter = this.adapters.get(containerId);
		const googleToken =
			adapter instanceof GoogleDriveAdapter ? (adapter.getAccessToken() ?? null) : null;
		if (adapter instanceof GoogleDriveAdapter) {
			adapter.setTokenRefresher(null);
			adapter.setAccessToken(null, null);
		} else if (adapter instanceof WebDavAdapter) {
			adapter.wipeCredentials();
		} else if (adapter instanceof LocalFolderAdapter) {
			adapter.setConnected(false);
		}
		this.adapters.delete(containerId);
		this.connectedByContainer = { ...this.connectedByContainer, [containerId]: false };
		this.sessionExpiredByContainer = { ...this.sessionExpiredByContainer, [containerId]: false };
		this.statusByContainer = { ...this.statusByContainer, [containerId]: 'idle' };
		this.errorByContainer = { ...this.errorByContainer, [containerId]: null };
		this.restoredChecked.delete(containerId);
		this.restoreInFlight.delete(containerId);
		await disconnectGoogleDriveOAuth(containerId, googleToken);
		await clearWebDavCredentials(containerId);
	}

	private parseAndCheckRemoteMeta(raw: string | null, notFoundMessage: string): VaultMeta {
		if (!raw) {
			throw new Error(notFoundMessage);
		}
		const vaultMeta = JSON.parse(raw) as VaultMeta;
		if (!vaultMeta.vaultId || !vaultMeta.salt || !vaultMeta.verifier) {
			throw new Error('El archivo vault.meta.json remoto no es válido.');
		}
		assertVaultFormatCompatible(vaultMeta);
		return vaultMeta;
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
		const vaultMeta = this.parseAndCheckRemoteMeta(
			raw,
			`No se encontró vault.meta.json en la carpeta "${options.folderName}" de Google Drive.`,
		);
		return { vaultMeta, session };
	}

	/**
	 * Fetches `vault.meta.json` from a local / Syncthing folder on Desktop.
	 */
	async fetchRemoteVaultMetaFromLocalFolder(folderPath: string): Promise<VaultMeta> {
		const trimmed = folderPath.trim();
		if (!trimmed) {
			throw new Error('Elegí o ingresá una carpeta local válida.');
		}
		const adapter = this.createLocalAdapter(trimmed, true);
		const raw = await adapter.getText('vault.meta.json');
		return this.parseAndCheckRemoteMeta(
			raw,
			`No se encontró vault.meta.json en "${trimmed}".`,
		);
	}

	/**
	 * Fetches `vault.meta.json` from a WebDAV / Nextcloud folder using temporary credentials.
	 */
	async fetchRemoteVaultMetaFromWebDav(options: {
		url: string;
		basePath: string;
		username: string;
		password: string;
	}): Promise<VaultMeta> {
		const adapter = this.createWebDavAdapter(
			PENDING_LINK_CONTAINER_ID,
			{
				url: options.url,
				basePath: options.basePath,
				username: options.username,
				password: options.password,
			},
			true,
		);
		try {
			const raw = await adapter.getText('vault.meta.json');
			return this.parseAndCheckRemoteMeta(
				raw,
				`No se encontró vault.meta.json en "${options.basePath || '/'}" del servidor WebDAV.`,
			);
		} finally {
			adapter.wipeCredentials();
		}
	}

	/**
	 * Performs a zero-knowledge blind download of new encrypted remote envelopes
	 * into IndexedDB `sync_staging` even while the container is locked.
	 * Uses a short-lived ephemeral adapter that is wiped immediately in `finally`,
	 * never leaving credentials in RAM and never altering live records while locked.
	 */
	async blindSyncAtStartup(
		containerId: string,
		containerName: string,
		dbOrVault: VaultDb | VaultStore,
	): Promise<BlindSyncResult | null> {
		if (!containerId) return null;
		const cfg = this.getConfig(containerId, containerName);
		if (this.providerByContainer[containerId] !== cfg.provider) {
			this.providerByContainer = { ...this.providerByContainer, [containerId]: cfg.provider };
		}
		if (!cfg.autoSync || cfg.provider === 'none') return null;
		if (cfg.provider !== 'local-folder' && !this.online) return null;
		if (this.blindSyncingByContainer[containerId]) return null;

		let ephemeralAdapter: SyncAdapter | null = null;
		if (cfg.provider === 'local-folder') {
			const folderPath = (cfg.localFolderPath ?? '').trim();
			if (!folderPath || (!this.isDesktopMode() && !this.options.localBackend)) return null;
			ephemeralAdapter = this.createLocalAdapter(folderPath, true);
		} else if (cfg.provider === 'webdav') {
			const url = (cfg.webdavUrl ?? '').trim();
			const username = (cfg.webdavUsername ?? '').trim();
			if (!url || !username || !this.isDesktopMode()) return null;
			const hasCreds = await hasWebDavCredentials(containerId);
			if (!hasCreds) return null;
			ephemeralAdapter = this.createWebDavAdapter(
				containerId,
				{
					url,
					basePath: (cfg.webdavBasePath ?? `AoniKeep - ${containerName}`).trim(),
					username,
					password: null,
				},
				true,
			);
		} else if (cfg.provider === 'google-drive') {
			if (!this.isDesktopMode()) return null;
			const hasSession = await hasStoredGoogleDriveSession(containerId);
			if (!hasSession) return null;
			const gAdapter = new GoogleDriveAdapter(cfg.folderName, null, cfg.googleDriveSpace);
			this.attachDesktopRefresher(gAdapter, containerId, containerName);
			ephemeralAdapter = gAdapter;
		} else {
			return null;
		}

		this.blindSyncingByContainer = { ...this.blindSyncingByContainer, [containerId]: true };
		try {
			const result =
				'blindSyncWithAdapter' in dbOrVault
					? await dbOrVault.blindSyncWithAdapter(ephemeralAdapter, cfg.syncedFileEtags)
					: await blindSyncLockedVault(dbOrVault, ephemeralAdapter, cfg.syncedFileEtags);
			this.stagedCountByContainer = {
				...this.stagedCountByContainer,
				[containerId]: result.stagedTotal,
			};
			if (result.keyRotatedRemotely) {
				this.keyRotationRequiredByContainer = {
					...this.keyRotationRequiredByContainer,
					[containerId]: {
						remoteKeyGen: result.remoteKeyGeneration ?? 2,
						localKeyGen: result.localKeyGeneration ?? 1,
					},
				};
			}
			return result;
		} catch (err) {
			console.warn(`[AoniKeep] Sync ciego inicial omitido para ${containerName}:`, err);
			return null;
		} finally {
			if (ephemeralAdapter instanceof GoogleDriveAdapter) {
				ephemeralAdapter.setTokenRefresher(null);
				ephemeralAdapter.setAccessToken(null, null);
			} else if (ephemeralAdapter instanceof WebDavAdapter) {
				ephemeralAdapter.wipeCredentials();
			} else if (ephemeralAdapter instanceof LocalFolderAdapter) {
				ephemeralAdapter.setConnected(false);
			}
			this.blindSyncingByContainer = { ...this.blindSyncingByContainer, [containerId]: false };
		}
	}

	/**
	 * Verifies and applies any encrypted remote envelopes staged while the container was locked.
	 */
	async applyStagedIfAny(
		containerId: string,
		containerName: string,
		vault: VaultStore,
	): Promise<SyncSummary | null> {
		this.assertContainerUnlocked(containerId, vault);
		const cfg = this.getConfig(containerId, containerName);
		let result;
		try {
			result = await vault.applyStagedSync(
				cfg.syncedNodeRevs,
				cfg.syncedFileEtags,
				cfg.syncedNodeWriteIds,
			);
		} catch (err) {
			if (err instanceof VaultKeyRotatedRemotelyError) {
				this.keyRotationRequiredByContainer = {
					...this.keyRotationRequiredByContainer,
					[containerId]: {
						remoteKeyGen: err.remoteKeyGeneration,
						localKeyGen: err.localKeyGeneration,
					},
				};
				this.stagedCountByContainer = { ...this.stagedCountByContainer, [containerId]: 0 };
				this.errorByContainer = { ...this.errorByContainer, [containerId]: err.message };
			}
			throw err;
		}
		if (!result) {
			if (this.stagedCountByContainer[containerId]) {
				this.stagedCountByContainer = { ...this.stagedCountByContainer, [containerId]: 0 };
			}
			return null;
		}
		this.updateConfig(containerId, containerName, {
			lastSyncAt: result.summary.timestamp,
			syncedNodeRevs: result.syncedNodeRevs,
			syncedNodeWriteIds: result.syncedNodeWriteIds,
			syncedFileEtags: result.syncedFileEtags,
		});
		this.summaryByContainer = { ...this.summaryByContainer, [containerId]: result.summary };
		this.stagedCountByContainer = { ...this.stagedCountByContainer, [containerId]: 0 };
		return result.summary;
	}

	async syncNow(
		containerId: string,
		containerName: string,
		vault: VaultStore,
	): Promise<SyncSummary | null> {
		if (this.rotationInFlight.has(containerId)) {
			throw new Error('Hay un cambio de clave maestra en curso. Esperá a que termine antes de sincronizar.');
		}
		return this.syncNowInternal(containerId, containerName, vault);
	}

	private async syncNowInternal(
		containerId: string,
		containerName: string,
		vault: VaultStore,
		options?: {
			rotationBaseline?: Record<string, string>;
			mergeDivergentRemoteDuringRotation?: boolean;
			oldPasswordForRotationMerge?: string;
		},
	): Promise<SyncSummary | null> {
		this.assertContainerUnlocked(containerId, vault);
		const cfg = this.getConfig(containerId, containerName);
		if (this.providerByContainer[containerId] !== cfg.provider) {
			this.providerByContainer = { ...this.providerByContainer, [containerId]: cfg.provider };
		}

		if (cfg.provider !== 'local-folder' && !this.online) {
			this.statusByContainer = { ...this.statusByContainer, [containerId]: 'offline' };
			return null;
		}
		if (!this.isConnected(containerId)) {
			await this.restoreSession(containerId, containerName, vault);
		}
		const adapter = this.adapters.get(containerId);
		if (!adapter || !adapter.isConnected()) {
			const label = getSyncProviderLabel(cfg.provider);
			throw new Error(`Conectá ${label} primero para sincronizar este contenedor.`);
		}
		if (this.statusByContainer[containerId] === 'syncing') return null;

		this.statusByContainer = { ...this.statusByContainer, [containerId]: 'syncing' };
		this.errorByContainer = { ...this.errorByContainer, [containerId]: null };

		try {
			if (adapter instanceof GoogleDriveAdapter) {
				adapter.setFolderName(cfg.folderName);
				adapter.setSpace(cfg.googleDriveSpace);
			} else if (adapter instanceof LocalFolderAdapter) {
				if (cfg.localFolderPath) adapter.setFolderPath(cfg.localFolderPath);
			} else if (adapter instanceof WebDavAdapter) {
				adapter.updateConfig({
					baseUrl: cfg.webdavUrl,
					basePath: cfg.webdavBasePath,
					username: cfg.webdavUsername,
				});
			}

			const result = await vault.syncWithAdapter(adapter, cfg.syncedNodeRevs, cfg.syncedFileEtags, {
				rotationBaseline: options?.rotationBaseline,
				prevSyncedWriteIds: cfg.syncedNodeWriteIds,
				mergeDivergentRemoteDuringRotation: options?.mergeDivergentRemoteDuringRotation,
				oldPasswordForRotationMerge: options?.oldPasswordForRotationMerge,
			});

			this.updateConfig(containerId, containerName, {
				lastSyncAt: result.summary.timestamp,
				syncedNodeRevs: result.syncedNodeRevs,
				syncedNodeWriteIds: result.syncedNodeWriteIds,
				syncedFileEtags: result.syncedFileEtags,
			});

			this.summaryByContainer = { ...this.summaryByContainer, [containerId]: result.summary };
			this.statusByContainer = { ...this.statusByContainer, [containerId]: 'synced' };
			this.keyRotationRequiredByContainer = {
				...this.keyRotationRequiredByContainer,
				[containerId]: null,
			};
			this.rotationRecoveryRequiredByContainer = {
				...this.rotationRecoveryRequiredByContainer,
				[containerId]: null,
			};
			this.sessionExpiredByContainer = {
				...this.sessionExpiredByContainer,
				[containerId]: false,
			};
			return result.summary;
		} catch (err) {
			if (err instanceof VaultKeyRotatedRemotelyError) {
				this.keyRotationRequiredByContainer = {
					...this.keyRotationRequiredByContainer,
					[containerId]: {
						remoteKeyGen: err.remoteKeyGeneration,
						localKeyGen: err.localKeyGeneration,
					},
				};
			} else if (err instanceof RemoteChangedDuringRotationError) {
				this.rotationRecoveryRequiredByContainer = {
					...this.rotationRecoveryRequiredByContainer,
					[containerId]: {
						canAutoMerge: err.canAutoMerge,
						changedPaths: err.changedPaths,
					},
				};
			}
			const message = err instanceof Error ? err.message : 'Error de sincronización';
			this.errorByContainer = { ...this.errorByContainer, [containerId]: message };
			this.statusByContainer = { ...this.statusByContainer, [containerId]: 'error' };
			if (!adapter.isConnected()) {
				this.connectedByContainer = { ...this.connectedByContainer, [containerId]: false };
				if (/venci[óo]|expir[óo]|revocada|rechazada/i.test(message)) {
					this.sessionExpiredByContainer = {
						...this.sessionExpiredByContainer,
						[containerId]: true,
					};
				}
			}
			throw err;
		}
	}

	async rotateMasterPasswordWithSync(
		containerId: string,
		containerName: string,
		vault: VaultStore,
		currentPassword: string,
		newPassword: string,
		options?: { iterations?: number },
	): Promise<{
		keyGeneration: number;
		nodeCount: number;
		attachmentCount: number;
		revisionCount: number;
		calendarCount: number;
		synced: boolean;
	}> {
		if (!containerId) {
			const res = await vault.changeMasterPassword(currentPassword, newPassword, options);
			return { ...res, synced: false };
		}
		if (this.rotationInFlight.has(containerId)) {
			throw new Error('Ya hay un cambio de clave maestra en curso para este contenedor.');
		}
		if (this.statusByContainer[containerId] === 'syncing') {
			throw new Error('Esperá a que termine la sincronización en curso antes de cambiar la clave maestra.');
		}

		const cfg = this.getConfig(containerId, containerName);
		if (cfg.provider === 'none') {
			const res = await vault.changeMasterPassword(currentPassword, newPassword, {
				...options,
				keepPreviousKeyForSync: false,
			});
			return { ...res, synced: false };
		}

		if (vault.hasPendingKeyRotation) {
			throw new Error(
				'Tenés una rotación de clave maestra pendiente de publicar. Sincronizá para completarla antes de cambiar la clave nuevamente.',
			);
		}

		this.assertContainerUnlocked(containerId, vault);
		const label = getSyncProviderLabel(cfg.provider);
		if (this.requiresNetwork(containerId, containerName) && !this.online) {
			throw new Error(
				`Sin conexión: conectate antes de cambiar la clave maestra para no sobrescribir cambios en ${label}.`,
			);
		}
		if (!this.isConnected(containerId)) {
			await this.restoreSession(containerId, containerName, vault);
		}
		const adapter = this.adapters.get(containerId);
		if (!adapter || !adapter.isConnected()) {
			throw new Error(
				`Conectá ${label} antes de cambiar la clave maestra para sincronizar primero los cambios remotos.`,
			);
		}

		this.rotationInFlight.add(containerId);
		try {
			// 1. Mandatory pre-rotation sync so we have ALL remote edits/notes before re-encrypting.
			await this.syncNowInternal(containerId, containerName, vault);
			const postPreSyncCfg = this.getConfig(containerId, containerName);

			// 2. Snapshot remote file fingerprints right after the clean pre-rotation sync.
			const baseline = buildRemoteFilesFingerprintMap(await adapter.listFiles());

			// 3. Derive/re-encrypt locally (persisting pendingKeyRotation + wrapped previous key atomically);
			//    abort BEFORE committing if remote changed in the meantime.
			const res = await vault.changeMasterPassword(currentPassword, newPassword, {
				...options,
				rotationBaseline: baseline,
				preRotationNodeRevs: { ...postPreSyncCfg.syncedNodeRevs },
				keepPreviousKeyForSync: true,
				beforeCommit: async () => {
					const latest = buildRemoteFilesFingerprintMap(await adapter.listFiles());
					if (!remoteFingerprintMapsEqual(baseline, latest)) {
						throw new RemoteChangedDuringRotationError();
					}
				},
			});

			// 4. Re-publish all rotated envelopes with strict baseline verification.
			await this.syncNowInternal(containerId, containerName, vault, {
				rotationBaseline: baseline,
			});

			return { ...res, synced: true };
		} finally {
			this.rotationInFlight.delete(containerId);
		}
	}

	async mergeAndResumeKeyRotation(
		containerId: string,
		containerName: string,
		vault: VaultStore,
		oldPassword?: string,
	): Promise<SyncSummary | null> {
		if (this.rotationInFlight.has(containerId)) {
			throw new Error('Hay un cambio de clave maestra en curso. Esperá a que termine antes de reanudar.');
		}
		this.rotationInFlight.add(containerId);
		try {
			return await this.syncNowInternal(containerId, containerName, vault, {
				mergeDivergentRemoteDuringRotation: true,
				oldPasswordForRotationMerge: oldPassword,
			});
		} finally {
			this.rotationInFlight.delete(containerId);
		}
	}

	async relinkAfterRemoteKeyRotation(
		containerId: string,
		containerName: string,
		vault: VaultStore,
		oldPassword: string,
		newPassword: string,
	): Promise<{
		keyGeneration: number;
		nodeCount: number;
		attachmentCount: number;
		revisionCount: number;
		calendarCount: number;
	}> {
		const cfg = this.getConfig(containerId, containerName);
		const label = getSyncProviderLabel(cfg.provider);
		if (cfg.provider === 'none') {
			throw new Error('Este contenedor no tiene un proveedor de sincronización configurado.');
		}
		if (cfg.provider !== 'local-folder' && !this.online) {
			throw new Error(`Sin conexión: conectate para verificar la nueva clave en ${label}.`);
		}

		// Obtain existing connected adapter or create a temporary one (works even while locked!)
		let adapter = this.adapters.get(containerId) ?? null;
		let createdEphemeral = false;
		if (!adapter || !adapter.isConnected()) {
			if (cfg.provider === 'local-folder') {
				const folderPath = (cfg.localFolderPath ?? '').trim();
				if (!folderPath) throw new Error('No hay carpeta local configurada.');
				adapter = this.createLocalAdapter(folderPath, true);
				createdEphemeral = true;
			} else if (cfg.provider === 'webdav') {
				const url = (cfg.webdavUrl ?? '').trim();
				const username = (cfg.webdavUsername ?? '').trim();
				if (!url || !username) throw new Error('Falta configuración de WebDAV.');
				const hasCreds = await hasWebDavCredentials(containerId);
				if (!hasCreds) throw new Error('Reconectá WebDAV primero para obtener la bóveda remota.');
				adapter = this.createWebDavAdapter(
					containerId,
					{
						url,
						basePath: (cfg.webdavBasePath ?? `AoniKeep - ${containerName}`).trim(),
						username,
						password: null,
					},
					true,
				);
				createdEphemeral = true;
			} else {
				const hasSession = await hasStoredGoogleDriveSession(containerId);
				if (!hasSession) {
					throw new Error('Reconectá Google Drive primero para obtener la bóveda remota.');
				}
				const gAdapter = new GoogleDriveAdapter(cfg.folderName, null, cfg.googleDriveSpace);
				this.attachDesktopRefresher(gAdapter, containerId, containerName);
				adapter = gAdapter;
				createdEphemeral = true;
			}
		}

		let remoteMeta: VaultMeta;
		try {
			const rawMeta = await adapter.getText('vault.meta.json');
			remoteMeta = this.parseAndCheckRemoteMeta(
				rawMeta,
				`No se encontró vault.meta.json en ${label}.`,
			);
		} finally {
			if (createdEphemeral) {
				if (adapter instanceof GoogleDriveAdapter) {
					adapter.setTokenRefresher(null);
					adapter.setAccessToken(null, null);
				} else if (adapter instanceof WebDavAdapter) {
					adapter.wipeCredentials();
				} else if (adapter instanceof LocalFolderAdapter) {
					adapter.setConnected(false);
				}
			}
		}

		const res = await vault.relinkWithRotatedRemoteMeta(oldPassword, newPassword, remoteMeta);

		// Reset cached ETags and pre-rotation writeIds so rotated gen-2 envelopes do not look like
		// same-rev Syncthing conflicts, while keeping syncedNodeRevs intact!
		this.updateConfig(containerId, containerName, {
			syncedFileEtags: {},
			syncedNodeWriteIds: {},
		});
		this.keyRotationRequiredByContainer = {
			...this.keyRotationRequiredByContainer,
			[containerId]: null,
		};
		this.errorByContainer = { ...this.errorByContainer, [containerId]: null };
		this.stagedCountByContainer = { ...this.stagedCountByContainer, [containerId]: 0 };

		await this.restoreSession(containerId, containerName, vault);
		if (this.isConnected(containerId)) {
			await this.syncNowInternal(containerId, containerName, vault);
		}
		return res;
	}
}

export const syncManager = new SyncManager();
