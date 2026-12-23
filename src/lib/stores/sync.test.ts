import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VaultDb } from '../storage/vaultDb.js';
import * as googleAuth from '../sync/googleAuth.js';
import type { RemoteFileMeta, SyncAdapter } from '../sync/types.js';
import { ContainersStore } from './containers.svelte.js';
import { SyncManager } from './sync.svelte.js';
import { VaultStore } from './vault.svelte.js';

class MemoryAdapter implements SyncAdapter {
	readonly kind = 'memory' as const;
	private files = new Map<
		string,
		{ text?: string; bytes?: Uint8Array<ArrayBuffer>; updatedAt: number; etag: string }
	>();
	private seq = 0;

	isConnected(): boolean {
		return true;
	}
	async listFiles(): Promise<RemoteFileMeta[]> {
		const out: RemoteFileMeta[] = [];
		for (const [path, v] of this.files.entries()) {
			out.push({
				path,
				updatedAt: v.updatedAt,
				size: v.text?.length ?? v.bytes?.byteLength ?? 0,
				etag: v.etag,
			});
		}
		return out;
	}
	async getText(path: string): Promise<string | null> {
		return this.files.get(path)?.text ?? null;
	}
	async putText(path: string, content: string): Promise<void> {
		this.files.set(path, { text: content, updatedAt: Date.now(), etag: `e-${++this.seq}` });
	}
	async getBytes(path: string): Promise<Uint8Array<ArrayBuffer> | null> {
		return this.files.get(path)?.bytes ?? null;
	}
	async putBytes(path: string, bytes: Uint8Array<ArrayBuffer>): Promise<void> {
		this.files.set(path, { bytes, updatedAt: Date.now(), etag: `e-${++this.seq}` });
	}
	async deleteFile(path: string): Promise<void> {
		this.files.delete(path);
	}
}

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

	it('tracks pendingSyncCount accurately across edits, reopen, sync, and subsequent edits', async () => {
		const dbName = `pending-sync-${crypto.randomUUID()}`;
		const adapter = new MemoryAdapter();

		const db1 = new VaultDb(dbName);
		const v1 = new VaultStore(db1);
		await v1.createVault('clave-segura-123');
		expect(v1.pendingSyncCount).toBe(1);

		const noteId = v1.nodes[0].id;
		await v1.saveNodeContent(noteId, '# Hola\n\n- sigo probando');
		await v1.refreshPendingSyncCount();
		expect(v1.pendingSyncCount).toBe(1);

		// Simulate closing and reopening the app completely against the same IndexedDB
		v1.lock();
		expect(v1.pendingSyncCount).toBe(0);
		await db1.close();

		const db2 = new VaultDb(dbName);
		const v2 = new VaultStore(db2);
		await v2.init();
		await v2.unlock('clave-segura-123');
		expect(v2.pendingSyncCount).toBe(1);

		const res = await v2.syncWithAdapter(adapter, {}, {});
		expect(v2.pendingSyncCount).toBe(0);

		// Editing again immediately marks the vault dirty again
		await v2.saveNodeContent(noteId, '# Hola\n\n- sigo probando 2');
		await v2.refreshPendingSyncCount();
		expect(v2.pendingSyncCount).toBe(1);

		// Syncing again clears it back to 0
		await v2.syncWithAdapter(adapter, res.syncedNodeRevs, res.syncedFileEtags);
		expect(v2.pendingSyncCount).toBe(0);
		await db2.close();
	});

	it('shares a single in-flight restoreSession promise so concurrent callers both receive true', async () => {
		let resolveSession!: (val: boolean) => void;
		const sessionPromise = new Promise<boolean>((resolve) => {
			resolveSession = resolve;
		});
		const hasSessionSpy = vi
			.spyOn(googleAuth, 'hasStoredGoogleDriveSession')
			.mockReturnValue(sessionPromise);

		const sync = new SyncManager({ isDesktop: () => true });
		const vault = new VaultStore(new VaultDb(`restore-race-${crypto.randomUUID()}`));
		await vault.createVault('clave-segura-123');

		sync.updateConfig('race-c', 'Personal', { provider: 'google-drive' });

		const p1 = sync.restoreSession('race-c', 'Personal', vault);
		const p2 = sync.restoreSession('race-c', 'Personal', vault);

		resolveSession(true);
		const [r1, r2] = await Promise.all([p1, p2]);

		expect(r1).toBe(true);
		expect(r2).toBe(true);
		expect(sync.isConnected('race-c')).toBe(true);
		expect(hasSessionSpy).toHaveBeenCalledTimes(1);
	});
});
