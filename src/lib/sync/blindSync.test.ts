import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VaultDb } from '../storage/vaultDb.js';
import { SyncManager } from '../stores/sync.svelte.js';
import { VaultStore } from '../stores/vault.svelte.js';
import type { LocalFolderBackend } from './localFolderAdapter.js';
import { blindSyncLockedVault, syncVault } from './syncEngine.js';
import type { RemoteFileMeta, RemoteNodeBundle, SyncAdapter } from './types.js';

class InMemorySyncAdapter implements SyncAdapter {
	readonly kind = 'google-drive' as const;
	private connected = true;
	private files = new Map<string, { content: string; updatedAt: number; etag: string }>();
	private counter = 0;

	isConnected(): boolean {
		return this.connected;
	}

	async listFiles(): Promise<RemoteFileMeta[]> {
		return [...this.files.entries()].map(([path, entry]) => ({
			path,
			updatedAt: entry.updatedAt,
			size: entry.content.length,
			etag: entry.etag,
		}));
	}

	async getText(path: string): Promise<string | null> {
		return this.files.get(path)?.content ?? null;
	}

	async putText(path: string, content: string): Promise<void> {
		this.counter++;
		this.files.set(path, { content, updatedAt: Date.now(), etag: `etag-${this.counter}` });
	}

	async getBytes(path: string): Promise<Uint8Array<ArrayBuffer> | null> {
		const raw = await this.getText(path);
		if (!raw) return null;
		const bytes = new TextEncoder().encode(raw);
		const buf = new ArrayBuffer(bytes.byteLength);
		new Uint8Array(buf).set(bytes);
		return new Uint8Array(buf);
	}

	async putBytes(path: string, data: Uint8Array<ArrayBuffer>): Promise<void> {
		await this.putText(path, new TextDecoder().decode(data));
	}

	async deleteFile(path: string): Promise<void> {
		this.files.delete(path);
	}

	tamper(path: string, mutator: (raw: string) => string): void {
		const entry = this.files.get(path);
		if (!entry) throw new Error(`Missing remote file ${path}`);
		this.counter++;
		this.files.set(path, {
			content: mutator(entry.content),
			updatedAt: Date.now(),
			etag: `etag-${this.counter}`,
		});
	}
}

function createInMemoryLocalBackend(): LocalFolderBackend {
	const files = new Map<string, { content: string; updatedAt: number; etag: string }>();
	let counter = 0;
	return {
		list: async (_folder) =>
			[...files.entries()].map(([path, v]) => ({
				path,
				updatedAt: v.updatedAt,
				size: v.content.length,
				etag: v.etag,
			})),
		getText: async (_folder, path) => files.get(path)?.content ?? null,
		putText: async (_folder, path, content) => {
			counter++;
			files.set(path, { content, updatedAt: Date.now(), etag: `l-${counter}` });
		},
		deleteFile: async (_folder, path) => {
			files.delete(path);
		},
	};
}

beforeEach(() => {
	localStorage.clear();
	vi.stubGlobal('URL', {
		createObjectURL: vi.fn(() => `blob:mock-${crypto.randomUUID()}`),
		revokeObjectURL: vi.fn(),
	});
});

afterEach(() => {
	vi.unstubAllGlobals();
});

describe('Blind startup sync & encrypted staging', () => {
	it('stages encrypted notes, attachments and calendar items while locked and applies them offline on unlock', async () => {
		const remote = new InMemorySyncAdapter();
		const dbA = new VaultDb(`blind-a-${crypto.randomUUID()}`);
		const vaultA = new VaultStore(dbA);
		await vaultA.createVault('shared-pass-1234');

		const note = await vaultA.createNode(null, 'Nota remota');
		await vaultA.saveNodeContent(note.id, 'Contenido cifrado desde A');
		const bytes = new Uint8Array([1, 2, 3, 4, 5]);
		const attFile = new File([bytes], 'dato.bin', { type: 'application/octet-stream' });
		const att = await vaultA.addAttachment(note.id, attFile);
		await vaultA.createCalendarItem({
			kind: 'event',
			title: 'Turno médico',
			date: '2027-01-10',
			allDay: false,
			startTime: '09:30',
			reminderMinutesBefore: 15,
		});
		const syncResA = await vaultA.syncWithAdapter(remote, {});

		// Device B links the same vaultMeta (cloned) and immediately locks
		const remoteMetaRaw = await remote.getText('vault.meta.json');
		expect(remoteMetaRaw).toBeTruthy();
		const dbB = new VaultDb(`blind-b-${crypto.randomUUID()}`);
		const vaultB = new VaultStore(dbB);
		await vaultB.importRemoteVaultMeta(JSON.parse(remoteMetaRaw!));
		expect(vaultB.status).toBe('locked');

		// Run blind sync while B is LOCKED (no CryptoKey!)
		const blindRes = await blindSyncLockedVault(dbB, remote, {});
		expect(blindRes.downloaded).toBeGreaterThanOrEqual(4); // welcome + note + att + cal
		expect(blindRes.keyRotatedRemotely).toBe(false);
		expect(await dbB.countStagedRemoteFiles()).toBe(blindRes.stagedTotal);

		// Live tables remain untouched while locked
		expect((await dbB.getAllRawNodeMetaRecords()).length).toBe(0);
		expect((await dbB.getAllRawAttachmentRecords()).length).toBe(0);
		expect((await dbB.getAllRawCalendarRecords()).length).toBe(0);

		// Now B unlocks OFFLINE and applies staged encrypted envelopes
		await vaultB.unlock('shared-pass-1234');
		const applied = await vaultB.applyStagedSync({}, {});
		expect(applied).not.toBeNull();
		expect(applied!.summary.pulledNodes).toBeGreaterThanOrEqual(2);
		expect(applied!.summary.pulledBlobs).toBe(1);
		expect(applied!.summary.pulledCalendar).toBe(1);
		expect(await dbB.countStagedRemoteFiles()).toBe(0);

		const pulledNote = vaultB.nodes.find((n) => n.id === note.id);
		expect(pulledNote?.title).toBe('Nota remota');
		await vaultB.selectNode(note.id);
		expect(vaultB.selectedBody?.content).toBe('Contenido cifrado desde A');
		expect(vaultB.selectedAttachments.map((a) => a.id)).toContain(att.id);
		expect(vaultB.calendarItems.some((c) => c.title === 'Turno médico')).toBe(true);
		expect(syncResA.summary.pushedNodes).toBeGreaterThan(0);
	});

	it('never purges locked nodes and rejects tampered purged flags when applying staged sync', async () => {
		const remote = new InMemorySyncAdapter();
		const dbA = new VaultDb(`blind-tamper-a-${crypto.randomUUID()}`);
		const vaultA = new VaultStore(dbA);
		await vaultA.createVault('tamper-pass-1234');
		const note = await vaultA.createNode(null, 'Nota protegida');
		await vaultA.saveNodeContent(note.id, 'Texto intacto');
		const initSync = await vaultA.syncWithAdapter(remote, {});

		// Device B syncs initially then locks
		const remoteMetaRaw = await remote.getText('vault.meta.json');
		const dbB = new VaultDb(`blind-tamper-b-${crypto.randomUUID()}`);
		const vaultB = new VaultStore(dbB);
		await vaultB.importRemoteVaultMeta(JSON.parse(remoteMetaRaw!));
		await vaultB.unlock('tamper-pass-1234');
		const bInit = await vaultB.syncWithAdapter(remote, {});
		vaultB.lock();

		// Attacker tampers remote JSON setting purged=true without re-encrypting metaEnvelope
		remote.tamper(`nodes/${note.id}.enc`, (raw) => {
			const parsed = JSON.parse(raw) as RemoteNodeBundle;
			parsed.purged = true;
			parsed.deleted = true;
			return JSON.stringify(parsed);
		});

		const blindRes = await blindSyncLockedVault(dbB, remote, bInit.syncedFileEtags);
		expect(blindRes.downloaded).toBe(1);
		// Live local record is still NOT purged while locked
		const rawBefore = await dbB.getRawNodeMetaRecord(note.id);
		expect(rawBefore?.purged).toBe(false);

		// Unlock and apply staged -> tampered envelope MUST be rejected and discarded
		await vaultB.unlock('tamper-pass-1234');
		await vaultB.applyStagedSync(bInit.syncedNodeRevs, bInit.syncedFileEtags);
		expect(await dbB.countStagedRemoteFiles()).toBe(0);
		expect(vaultB.nodes.some((n) => n.id === note.id)).toBe(true);
		expect(initSync.summary.pushedNodes).toBeGreaterThan(0);
	});

	it('resolves local dirty edit vs newer staged remote update into Conflictos on unlock', async () => {
		const remote = new InMemorySyncAdapter();
		const dbA = new VaultDb(`blind-conf-a-${crypto.randomUUID()}`);
		const vaultA = new VaultStore(dbA);
		await vaultA.createVault('conflict-pass-123');
		const note = await vaultA.createNode(null, 'Nota compartida');
		await vaultA.saveNodeContent(note.id, 'Versión inicial');
		const aInit = await vaultA.syncWithAdapter(remote, {});

		const remoteMetaRaw = await remote.getText('vault.meta.json');
		const dbB = new VaultDb(`blind-conf-b-${crypto.randomUUID()}`);
		const vaultB = new VaultStore(dbB);
		await vaultB.importRemoteVaultMeta(JSON.parse(remoteMetaRaw!));
		await vaultB.unlock('conflict-pass-123');
		const bInit = await vaultB.syncWithAdapter(remote, {});

		// B edits offline (dirty), then locks
		await vaultB.saveNodeContent(note.id, 'Edición local en B');
		await vaultB.waitForPendingWrites();
		vaultB.lock();

		// A edits later and pushes
		await new Promise((r) => setTimeout(r, 15));
		await vaultA.saveNodeContent(note.id, 'Edición más nueva en A');
		await vaultA.waitForPendingWrites();
		await syncVault(dbA, (vaultA as unknown as { key: CryptoKey }).key, remote, aInit.syncedNodeRevs);

		// B runs blind sync while locked
		const blindRes = await blindSyncLockedVault(dbB, remote, bInit.syncedFileEtags);
		expect(blindRes.downloaded).toBe(1);

		// B unlocks and applies staged -> conflict preserved!
		await vaultB.unlock('conflict-pass-123');
		const applied = await vaultB.applyStagedSync(bInit.syncedNodeRevs, bInit.syncedFileEtags);
		expect(applied?.summary.conflicts).toBe(1);
		expect(vaultB.nodes.some((n) => n.title === 'Conflictos')).toBe(true);
		await vaultB.selectNode(note.id);
		expect(vaultB.selectedBody?.content).toBe('Edición más nueva en A');
		const conflictChild = vaultB.nodes.find((n) => n.title.includes('(Conflicto'));
		expect(conflictChild).toBeDefined();
		await vaultB.selectNode(conflictChild!.id);
		expect(vaultB.selectedBody?.content).toBe('Edición local en B');
	});

	it('SyncManager.blindSyncAtStartup stages locked local-folder updates without exposing connected session', async () => {
		const backend = createInMemoryLocalBackend();
		const sync = new SyncManager({ localBackend: backend, isDesktop: () => true });

		const dbA = new VaultDb(`sm-blind-a-${crypto.randomUUID()}`);
		const vaultA = new VaultStore(dbA);
		await vaultA.createVault('local-pass-1234');
		const note = await vaultA.createNode(null, 'Desde carpeta local');
		await vaultA.saveNodeContent(note.id, 'Hola Syncthing');
		sync.updateConfig('c-a', 'Personal', {
			provider: 'local-folder',
			localFolderPath: 'C:\\MockSync',
			autoSync: true,
		});
		await sync.connectLocalFolder('c-a', 'Personal', 'C:\\MockSync', vaultA);
		await sync.syncNow('c-a', 'Personal', vaultA);

		const remoteMetaRaw = await backend.getText('C:\\MockSync', 'vault.meta.json');
		const dbB = new VaultDb(`sm-blind-b-${crypto.randomUUID()}`);
		const vaultB = new VaultStore(dbB);
		await vaultB.importRemoteVaultMeta(JSON.parse(remoteMetaRaw!));
		sync.updateConfig('c-b', 'Personal', {
			provider: 'local-folder',
			localFolderPath: 'C:\\MockSync',
			autoSync: true,
		});

		const blindRes = await sync.blindSyncAtStartup('c-b', 'Personal', vaultB);
		expect(blindRes).not.toBeNull();
		expect(blindRes!.stagedTotal).toBeGreaterThanOrEqual(2);
		expect(sync.stagedCountByContainer['c-b']).toBe(blindRes!.stagedTotal);
		// Session remains strictly NOT connected while locked
		expect(sync.isConnected('c-b')).toBe(false);

		await vaultB.unlock('local-pass-1234');
		const summary = await sync.applyStagedIfAny('c-b', 'Personal', vaultB);
		expect(summary?.pulledNodes).toBeGreaterThanOrEqual(2);
		expect(sync.stagedCountByContainer['c-b']).toBe(0);
		expect(vaultB.nodes.some((n) => n.title === 'Desde carpeta local')).toBe(true);
	});

	it('Bug 4a: localWins staged conflict creates EXACTLY 1 conflict copy after subsequent live sync', async () => {
		const remote = new InMemorySyncAdapter();
		const dbA = new VaultDb(`b4a-a-${crypto.randomUUID()}`);
		const vaultA = new VaultStore(dbA);
		await vaultA.createVault('conflict-pass-123');
		const note = await vaultA.createNode(null, 'Nota compartida');
		await vaultA.saveNodeContent(note.id, 'Versión inicial');
		const aInit = await vaultA.syncWithAdapter(remote, {});

		const remoteMetaRaw = await remote.getText('vault.meta.json');
		const dbB = new VaultDb(`b4a-b-${crypto.randomUUID()}`);
		const vaultB = new VaultStore(dbB);
		await vaultB.importRemoteVaultMeta(JSON.parse(remoteMetaRaw!));
		await vaultB.unlock('conflict-pass-123');
		const bInit = await vaultB.syncWithAdapter(remote, {});

		// A edits FIRST and pushes (rev=2)
		await new Promise((r) => setTimeout(r, 15));
		await vaultA.saveNodeContent(note.id, 'Edición anterior en A');
		await vaultA.waitForPendingWrites();
		const aAfter = await vaultA.syncWithAdapter(remote, aInit.syncedNodeRevs, aInit.syncedFileEtags, {
			prevSyncedWriteIds: aInit.syncedNodeWriteIds,
		});

		// B edits LATER (so B WINS LWW!), locks, runs blind sync, unlocks, applies staging, then syncs live!
		await new Promise((r) => setTimeout(r, 25));
		await vaultB.saveNodeContent(note.id, 'Edición más nueva en B');
		await vaultB.waitForPendingWrites();
		vaultB.lock();

		const blindRes = await blindSyncLockedVault(dbB, remote, bInit.syncedFileEtags);
		expect(blindRes.downloaded).toBe(1);

		await vaultB.unlock('conflict-pass-123');
		const applied = await vaultB.applyStagedSync(bInit.syncedNodeRevs, bInit.syncedFileEtags);
		expect(applied?.summary.conflicts).toBe(1);

		const bAfter = await vaultB.syncWithAdapter(
			remote,
			applied!.syncedNodeRevs,
			applied!.syncedFileEtags,
			{ prevSyncedWriteIds: applied!.syncedNodeWriteIds },
		);
		expect(bAfter.summary.conflicts).toBe(0);

		const bConflictCopies = vaultB.nodes.filter((n) => n.title.includes('(Conflicto'));
		expect(bConflictCopies).toHaveLength(1);
		expect(await vaultB.getNodeBodyText(note.id)).toBe('Edición más nueva en B');
		expect(await vaultB.getNodeBodyText(bConflictCopies[0].id)).toBe('Edición anterior en A');

		// A syncs and receives B's winning edit + EXACTLY 1 conflict copy
		await vaultA.syncWithAdapter(remote, aAfter.syncedNodeRevs, aAfter.syncedFileEtags, {
			prevSyncedWriteIds: aAfter.syncedNodeWriteIds,
		});
		const aConflictCopies = vaultA.nodes.filter((n) => n.title.includes('(Conflicto'));
		expect(aConflictCopies).toHaveLength(1);
		expect(await vaultA.getNodeBodyText(note.id)).toBe('Edición más nueva en B');
		expect(await vaultA.getNodeBodyText(aConflictCopies[0].id)).toBe('Edición anterior en A');
	});

	it('Bug 4b: live syncVault clears stale staging and applyStagedSync rejects older staged revisions', async () => {
		const remote = new InMemorySyncAdapter();
		const dbA = new VaultDb(`b4b-a-${crypto.randomUUID()}`);
		const vaultA = new VaultStore(dbA);
		await vaultA.createVault('stale-pass-1234');
		const note = await vaultA.createNode(null, 'Nota evolutiva');
		await vaultA.saveNodeContent(note.id, 'v1');
		const cal = await vaultA.createCalendarItem({
			kind: 'event',
			title: 'Evento v1',
			date: '2026-12-25',
		});
		const a1 = await vaultA.syncWithAdapter(remote, {});

		const remoteMetaRaw = await remote.getText('vault.meta.json');
		const dbB = new VaultDb(`b4b-b-${crypto.randomUUID()}`);
		const vaultB = new VaultStore(dbB);
		await vaultB.importRemoteVaultMeta(JSON.parse(remoteMetaRaw!));
		await vaultB.unlock('stale-pass-1234');
		const b1 = await vaultB.syncWithAdapter(remote, {});

		// A publishes rev=2
		await new Promise((r) => setTimeout(r, 15));
		await vaultA.saveNodeContent(note.id, 'v2-vieja-en-staging');
		await vaultA.updateCalendarItem(cal.id, { title: 'Evento v2' });
		const a2 = await vaultA.syncWithAdapter(remote, a1.syncedNodeRevs, a1.syncedFileEtags);

		// Snapshot rev=2 bundles while B is locked (simulates stale staging)
		vaultB.lock();
		await blindSyncLockedVault(dbB, remote, b1.syncedFileEtags);
		const staleNodeEntry = (await dbB.getAllStagedRemoteFiles()).find(
			(s) => s.path === `nodes/${note.id}.enc`,
		)!;
		const staleCalEntry = (await dbB.getAllStagedRemoteFiles()).find(
			(s) => s.path === `calendar/${cal.id}.enc`,
		)!;
		expect(staleNodeEntry).toBeDefined();
		expect(staleCalEntry).toBeDefined();

		// A advances to rev=3!
		await new Promise((r) => setTimeout(r, 15));
		await vaultA.saveNodeContent(note.id, 'v3-actual-ganadora');
		await vaultA.updateCalendarItem(cal.id, { title: 'Evento v3' });
		await vaultA.syncWithAdapter(remote, a2.syncedNodeRevs, a2.syncedFileEtags);

		// B unlocks and runs a live sync FIRST -> advances to v3 AND must clear stale staging!
		await vaultB.unlock('stale-pass-1234');
		const bLive = await vaultB.syncWithAdapter(remote, b1.syncedNodeRevs, b1.syncedFileEtags);
		expect(await vaultB.getNodeBodyText(note.id)).toBe('v3-actual-ganadora');
		expect(vaultB.calendarItems.find((c) => c.id === cal.id)?.title).toBe('Evento v3');
		expect(await dbB.countStagedRemoteFiles()).toBe(0);

		// Even if stale rev=2 entries are re-inserted directly into sync_staging, applyStagedSync MUST ignore them (both clean and dirty)!
		await dbB.putStagedRemoteFile(staleNodeEntry);
		await dbB.putStagedRemoteFile(staleCalEntry);
		const cleanRes = await vaultB.applyStagedSync(bLive.syncedNodeRevs, bLive.syncedFileEtags);
		expect(cleanRes?.summary.pulledNodes ?? 0).toBe(0);
		expect(cleanRes?.summary.conflicts ?? 0).toBe(0);
		expect(await vaultB.getNodeBodyText(note.id)).toBe('v3-actual-ganadora');
		expect(vaultB.calendarItems.find((c) => c.id === cal.id)?.title).toBe('Evento v3');
		expect(await dbB.countStagedRemoteFiles()).toBe(0);

		// Dirty local at v4 vs stale rev=2 staged entry -> 0 conflicts, v4 preserved!
		await vaultB.saveNodeContent(note.id, 'v4-local-dirty');
		await dbB.putStagedRemoteFile(staleNodeEntry);
		const dirtyRes = await vaultB.applyStagedSync(bLive.syncedNodeRevs, bLive.syncedFileEtags);
		expect(dirtyRes?.summary.conflicts ?? 0).toBe(0);
		expect(await vaultB.getNodeBodyText(note.id)).toBe('v4-local-dirty');
		expect(await dbB.countStagedRemoteFiles()).toBe(0);
	});
});
