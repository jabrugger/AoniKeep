import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VaultDb } from '../storage/vaultDb.js';
import { ContainersStore } from './containers.svelte.js';
import { SyncManager } from './sync.svelte.js';
import { VaultStore } from './vault.svelte.js';

beforeEach(() => {
	localStorage.clear();
});

afterEach(() => {
	vi.restoreAllMocks();
});

describe('SyncManager container-lock isolation', () => {
	it('blocks Google Drive operations when the container is locked or missing', async () => {
		const sync = new SyncManager();
		const vault = new VaultStore(new VaultDb(`sync-lock-${crypto.randomUUID()}`));
		await vault.createVault('clave-segura-123');
		vault.lock();
		expect(vault.status).toBe('locked');

		expect(() => sync.setManualToken('c1', 'Personal', 'ya29.fake-token', vault)).toThrow(
			/Desbloqueá el contenedor/i,
		);
		await expect(sync.connectGoogleDrive('c1', 'Personal', vault)).rejects.toThrow(
			/Desbloqueá el contenedor/i,
		);
		await expect(sync.syncNow('c1', 'Personal', vault)).rejects.toThrow(
			/Desbloqueá el contenedor/i,
		);
		await expect(
			sync.attachLinkedSession(
				'c1',
				'Personal',
				{ accessToken: 'ya29.fake', expiresAt: Date.now() + 60_000, hasRefreshToken: false },
				vault,
			),
		).rejects.toThrow(/Desbloqueá el contenedor/i);

		const restored = await sync.restoreSession('c1', 'Personal', vault);
		expect(restored).toBe(false);
		expect(sync.isConnected('c1')).toBe(false);
	});

	it('allows Google link while unlocked and immediately suspends and revokes it on lock or tab close', async () => {
		const fetchSpy = vi
			.spyOn(globalThis, 'fetch')
			.mockResolvedValue(new Response('', { status: 200 }));

		const prefix = `sync-iso-${crypto.randomUUID()}-`;
		const manager = new ContainersStore((dbName) => new VaultDb(prefix + dbName));
		const sync = new SyncManager();
		manager.onContainerLock((id) => sync.suspendSession(id));

		await manager.init();
		const { entry: c1, store: v1 } = await manager.createInitializedContainer(
			'Personal',
			'🌲',
			'clave-personal-123',
		);
		const { entry: c2, store: v2 } = await manager.createInitializedContainer(
			'Trabajo',
			'💼',
			'clave-trabajo-456',
		);

		sync.setManualToken(c1.id, c1.name, 'ya29.token-personal', v1);
		sync.setManualToken(c2.id, c2.name, 'ya29.token-trabajo', v2);
		expect(sync.isConnected(c1.id)).toBe(true);
		expect(sync.isConnected(c2.id)).toBe(true);

		// Locking Trabajo suspends ONLY Trabajo's Google session and revokes its Web token
		v2.lock();
		expect(sync.isConnected(c2.id)).toBe(false);
		expect(sync.isConnected(c1.id)).toBe(true);
		expect(fetchSpy).toHaveBeenCalledWith(
			'https://oauth2.googleapis.com/revoke',
			expect.objectContaining({ method: 'POST', keepalive: true }),
		);

		// Closing Personal's tab locks it and suspends its Google session too
		await manager.closeTab(c1.id);
		expect(v1.status).toBe('locked');
		expect(sync.isConnected(c1.id)).toBe(false);

		// Neither container can sync while locked
		await expect(sync.syncNow(c1.id, c1.name, v1)).rejects.toThrow(/Desbloqueá el contenedor/i);
		await expect(sync.syncNow(c2.id, c2.name, v2)).rejects.toThrow(/Desbloqueá el contenedor/i);
	});

	it('suspends all active Google sessions on lockAll()', async () => {
		vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('', { status: 200 }));

		const prefix = `sync-all-${crypto.randomUUID()}-`;
		const manager = new ContainersStore((dbName) => new VaultDb(prefix + dbName));
		const sync = new SyncManager();
		manager.onContainerLock((id) => sync.suspendSession(id));

		await manager.init();
		const { entry: c1, store: v1 } = await manager.createInitializedContainer(
			'A',
			'🌲',
			'pass-aaa-123',
		);
		const { entry: c2, store: v2 } = await manager.createInitializedContainer(
			'B',
			'💼',
			'pass-bbb-123',
		);

		sync.setManualToken(c1.id, c1.name, 'ya29.a', v1);
		sync.setManualToken(c2.id, c2.name, 'ya29.b', v2);
		expect(sync.isConnected(c1.id)).toBe(true);
		expect(sync.isConnected(c2.id)).toBe(true);

		manager.lockAll();
		expect(sync.isConnected(c1.id)).toBe(false);
		expect(sync.isConnected(c2.id)).toBe(false);
	});

	it('reports requiresNetwork accurately across all sync providers', () => {
		const sync = new SyncManager();
		expect(sync.getProvider('', '')).toBe('none');
		expect(sync.requiresNetwork('', '')).toBe(false);

		expect(sync.getProvider('unconfigured-c', 'Personal')).toBe('none');
		expect(sync.requiresNetwork('unconfigured-c', 'Personal')).toBe(false);

		sync.updateConfig('local-c', 'Local', { provider: 'local-folder' });
		expect(sync.requiresNetwork('local-c', 'Local')).toBe(false);

		sync.updateConfig('drive-c', 'Drive', { provider: 'google-drive' });
		expect(sync.requiresNetwork('drive-c', 'Drive')).toBe(true);

		sync.updateConfig('dav-c', 'WebDAV', { provider: 'webdav' });
		expect(sync.requiresNetwork('dav-c', 'WebDAV')).toBe(true);
	});
});
