import { defaultDesktopVaultKeyring } from '../storage/deviceKeyring.js';
import { VaultDb } from '../storage/vaultDb.js';
import type { VaultMeta } from '../types.js';
import { VaultStore } from './vault.svelte.js';

export interface ContainerEntry {
	id: string;
	name: string;
	icon: string;
	dbName: string;
	createdAt: number;
}

interface PersistedRegistry {
	containers: ContainerEntry[];
	openTabIds: string[];
	activeId: string | null;
}

const REGISTRY_KEY = 'aonikeep-containers-v1';

export class ContainersStore {
	ready = $state(false);
	containers = $state<ContainerEntry[]>([]);
	openTabIds = $state<string[]>([]);
	activeId = $state<string | null>(null);
	private storeVersion = $state(0);

	private storeMap = new Map<string, VaultStore>();
	private initializedIds = new Set<string>();
	private dbFactory: (dbName: string) => VaultDb;
	private lockListeners = new Set<(containerId: string) => void>();

	openTabs = $derived<ContainerEntry[]>(
		this.openTabIds
			.map((id) => this.containers.find((c) => c.id === id))
			.filter((c): c is ContainerEntry => Boolean(c)),
	);

	closedContainers = $derived<ContainerEntry[]>(
		this.containers.filter((c) => !this.openTabIds.includes(c.id)),
	);

	activeContainer = $derived<ContainerEntry | null>(
		this.activeId ? (this.containers.find((c) => c.id === this.activeId) ?? null) : null,
	);

	activeVault = $derived<VaultStore | null>(
		(void this.storeVersion, this.activeId ? (this.storeMap.get(this.activeId) ?? null) : null),
	);

	constructor(dbFactory?: (dbName: string) => VaultDb) {
		this.dbFactory = dbFactory ?? ((dbName) => new VaultDb(dbName));
	}

	private persist(): void {
		if (typeof localStorage === 'undefined') return;
		const payload: PersistedRegistry = {
			containers: this.containers,
			openTabIds: this.openTabIds,
			activeId: this.activeId,
		};
		localStorage.setItem(REGISTRY_KEY, JSON.stringify(payload));
	}

	onContainerLock(listener: (containerId: string) => void): () => void {
		this.lockListeners.add(listener);
		return () => {
			this.lockListeners.delete(listener);
		};
	}

	private getOrCreateStore(entry: ContainerEntry): VaultStore {
		let store = this.storeMap.get(entry.id);
		if (!store) {
			store = new VaultStore(this.dbFactory(entry.dbName));
			store.onLock(() => {
				for (const listener of this.lockListeners) {
					try {
						listener(entry.id);
					} catch {
						// Ignore listener errors during lock cleanup
					}
				}
			});
			this.storeMap.set(entry.id, store);
			this.storeVersion++;
		}
		return store;
	}

	getStore(id: string): VaultStore | undefined {
		return this.storeMap.get(id);
	}

	async init(): Promise<void> {
		let loaded: PersistedRegistry | null = null;
		if (typeof localStorage !== 'undefined') {
			try {
				const raw = localStorage.getItem(REGISTRY_KEY);
				if (raw) loaded = JSON.parse(raw) as PersistedRegistry;
			} catch {
				loaded = null;
			}
		}

		if (!loaded || !Array.isArray(loaded.containers) || loaded.containers.length === 0) {
			// Check if a legacy 'aonikeep-vault' already exists in IndexedDB; if not, stay empty so WelcomeWizard opens.
			const legacyDb = this.dbFactory('aonikeep-vault');
			const legacyMeta = await legacyDb.getVaultMeta();
			await legacyDb.close();

			if (legacyMeta) {
				const defaultEntry: ContainerEntry = {
					id: 'default',
					name: 'Personal',
					icon: '🌲',
					dbName: 'aonikeep-vault',
					createdAt: legacyMeta.createdAt || Date.now(),
				};
				this.containers = [defaultEntry];
				this.openTabIds = [defaultEntry.id];
				this.activeId = defaultEntry.id;
				this.persist();
			} else {
				this.containers = [];
				this.openTabIds = [];
				this.activeId = null;
			}
		} else {
			this.containers = loaded.containers;
			const validIds = new Set(loaded.containers.map((c) => c.id));
			this.openTabIds = loaded.openTabIds.filter((id) => validIds.has(id));
			if (this.openTabIds.length === 0) {
				this.openTabIds = [loaded.containers[0].id];
			}
			this.activeId =
				loaded.activeId && this.openTabIds.includes(loaded.activeId)
					? loaded.activeId
					: this.openTabIds[0];
		}

		for (const tab of this.openTabs) {
			this.getOrCreateStore(tab);
		}
		if (this.activeId) {
			await this.ensureInitialized(this.activeId);
		}

		// Auto-clean an orphaned uninitialized default 'Personal' tab left by an earlier pre-wizard version
		// so the user lands directly on the WelcomeWizard instead of an empty password form.
		if (
			this.containers.length === 1 &&
			this.containers[0].id === 'default' &&
			this.activeVault?.status === 'uninitialized'
		) {
			this.storeMap.clear();
			this.initializedIds.clear();
			this.storeVersion++;
			this.containers = [];
			this.openTabIds = [];
			this.activeId = null;
			this.persist();
		}

		this.ready = true;
	}

	private async ensureInitialized(id: string): Promise<void> {
		const entry = this.containers.find((c) => c.id === id);
		if (!entry) return;
		const store = this.getOrCreateStore(entry);
		if (!this.initializedIds.has(id)) {
			this.initializedIds.add(id);
			await store.init();
		}
	}

	async selectTab(id: string): Promise<void> {
		if (!this.containers.some((c) => c.id === id)) return;
		if (!this.openTabIds.includes(id)) {
			this.openTabIds = [...this.openTabIds, id];
		}
		this.activeId = id;
		this.persist();
		await this.ensureInitialized(id);
	}

	async createContainer(name: string, icon = '📁'): Promise<ContainerEntry> {
		const trimmed = name.trim() || 'Nuevo contenedor';
		const id = globalThis.crypto.randomUUID();
		const entry: ContainerEntry = {
			id,
			name: trimmed,
			icon,
			dbName: `aonikeep-vault-${id}`,
			createdAt: Date.now(),
		};
		this.containers = [...this.containers, entry];
		this.openTabIds = [...this.openTabIds, id];
		this.getOrCreateStore(entry);
		this.activeId = id;
		this.persist();
		await this.ensureInitialized(id);
		return entry;
	}

	/**
	 * Atomically creates, initializes and optionally populates a container BEFORE exposing it
	 * in `this.containers`, so WelcomeWizard never unmounts mid-operation or swallows errors.
	 */
	async createInitializedContainer(
		name: string,
		icon: string,
		masterPassword: string,
		options?: {
			protectedPin?: string;
			rememberOnDevice?: boolean;
			afterCreate?: (store: VaultStore) => Promise<void>;
		},
	): Promise<{ entry: ContainerEntry; store: VaultStore }> {
		const trimmed = name.trim() || 'Nuevo contenedor';
		const id = globalThis.crypto.randomUUID();
		const entry: ContainerEntry = {
			id,
			name: trimmed,
			icon: icon || '🌲',
			dbName: `aonikeep-vault-${id}`,
			createdAt: Date.now(),
		};
		const store = this.getOrCreateStore(entry);
		this.initializedIds.add(id);
		try {
			await store.createVault(masterPassword, {
				protectedPin: options?.protectedPin,
				rememberOnDevice: options?.rememberOnDevice,
			});
			if (options?.afterCreate) {
				await options.afterCreate(store);
			}
		} catch (err) {
			store.lock();
			const db = this.dbFactory(entry.dbName);
			await db.clearAll();
			await db.close();
			this.storeMap.delete(id);
			this.initializedIds.delete(id);
			this.storeVersion++;
			throw err;
		}

		this.containers = [...this.containers, entry];
		this.openTabIds = [...this.openTabIds, id];
		this.activeId = id;
		this.persist();
		return { entry, store };
	}

	async linkRemoteContainer(
		name: string,
		icon: string,
		remoteVaultMeta: VaultMeta,
		masterPassword: string,
	): Promise<{ entry: ContainerEntry; store: VaultStore }> {
		const trimmed = name.trim() || 'Contenedor sincronizado';
		const id = globalThis.crypto.randomUUID();
		const entry: ContainerEntry = {
			id,
			name: trimmed,
			icon: icon || '☁️',
			dbName: `aonikeep-vault-${id}`,
			createdAt: Date.now(),
		};
		const store = this.getOrCreateStore(entry);
		this.initializedIds.add(id);
		await store.importRemoteVaultMeta(remoteVaultMeta);
		await store.unlock(masterPassword);

		this.containers = [...this.containers, entry];
		this.openTabIds = [...this.openTabIds, id];
		this.activeId = id;
		this.persist();
		return { entry, store };
	}

	renameContainer(id: string, name: string, icon?: string): void {
		const trimmed = name.trim();
		if (!trimmed) return;
		this.containers = this.containers.map((c) =>
			c.id === id ? { ...c, name: trimmed, icon: icon ?? c.icon } : c,
		);
		this.persist();
	}

	async closeTab(id: string): Promise<void> {
		const store = this.storeMap.get(id);
		if (store) {
			store.lock();
		}
		const idx = this.openTabIds.indexOf(id);
		if (idx === -1) return;
		const nextTabs = this.openTabIds.filter((t) => t !== id);
		this.openTabIds = nextTabs;

		if (this.activeId === id) {
			const fallback = nextTabs[Math.min(idx, nextTabs.length - 1)] ?? null;
			this.activeId = fallback;
			if (fallback) {
				await this.ensureInitialized(fallback);
			}
		}
		this.persist();
	}

	async deleteContainer(id: string): Promise<void> {
		const entry = this.containers.find((c) => c.id === id);
		if (!entry) return;
		const store = this.storeMap.get(id);
		if (store) {
			store.disableDevicePin();
			store.disableDeviceBiometric();
			await store.disableRememberOnDevice();
			store.lock();
		}
		const db = this.dbFactory(entry.dbName);
		if (!store) {
			const meta = await db.getVaultMeta();
			if (meta?.vaultId) {
				await defaultDesktopVaultKeyring.remove(meta.vaultId).catch(() => {});
			}
		}
		await db.clearAll();
		await db.close();

		this.storeMap.delete(id);
		this.storeVersion++;
		this.initializedIds.delete(id);
		this.containers = this.containers.filter((c) => c.id !== id);
		this.openTabIds = this.openTabIds.filter((t) => t !== id);

		if (this.activeId === id) {
			this.activeId = this.openTabIds[0] ?? this.containers[0]?.id ?? null;
			if (this.activeId && !this.openTabIds.includes(this.activeId)) {
				this.openTabIds = [this.activeId];
			}
			if (this.activeId) {
				await this.ensureInitialized(this.activeId);
			}
		}
		this.persist();
	}

	lockAll(): void {
		for (const store of this.storeMap.values()) {
			store.lock();
		}
	}

	touchActiveActivity(): void {
		this.activeVault?.touchActivity();
	}
}

export const containers = new ContainersStore();
