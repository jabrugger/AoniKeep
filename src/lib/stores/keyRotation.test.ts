import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	InvalidPasswordError,
	VaultKeyRotatedRemotelyError,
} from '../crypto/vaultCrypto.js';
import { VaultDb } from '../storage/vaultDb.js';
import type { LocalFolderBackend } from '../sync/localFolderAdapter.js';
import type { RemoteFileMeta, SyncAdapter } from '../sync/types.js';
import { SyncManager } from './sync.svelte.js';
import { VaultStore } from './vault.svelte.js';

function createLocalBackend(): { backend: LocalFolderBackend; files: Map<string, string> } {
	const files = new Map<string, string>();
	const etags = new Map<string, string>();
	let counter = 0;
	const k = (folder: string, rel: string) => `${folder}::${rel}`;
	const backend: LocalFolderBackend = {
		async list(folder) {
			const prefix = `${folder}::`;
			const out: RemoteFileMeta[] = [];
			for (const [key, content] of files.entries()) {
				if (!key.startsWith(prefix)) continue;
				const path = key.slice(prefix.length);
				out.push({ path, updatedAt: Date.now(), size: content.length, etag: etags.get(key) });
			}
			return out;
		},
		async getText(folder, rel) {
			return files.get(k(folder, rel)) ?? null;
		},
		async putText(folder, rel, content) {
			files.set(k(folder, rel), content);
			etags.set(k(folder, rel), `l-etag-${++counter}`);
		},
		async deleteFile(folder, rel) {
			files.delete(k(folder, rel));
			etags.delete(k(folder, rel));
		},
	};
	return { backend, files };
}

function createMemoryAdapter(): SyncAdapter & { files: Map<string, string> } {
	const files = new Map<string, string>();
	const etags = new Map<string, string>();
	let counter = 0;

	return {
		kind: 'memory',
		files,
		isConnected: () => true,
		async listFiles(): Promise<RemoteFileMeta[]> {
			return Array.from(files.entries()).map(([path, content]) => ({
				path,
				updatedAt: Date.now(),
				size: content.length,
				etag: etags.get(path),
			}));
		},
		async getText(path: string): Promise<string | null> {
			return files.get(path) ?? null;
		},
		async putText(path: string, content: string): Promise<void> {
			files.set(path, content);
			etags.set(path, `etag-${++counter}`);
		},
		async getBytes(): Promise<Uint8Array<ArrayBuffer> | null> {
			return null;
		},
		async putBytes(): Promise<void> {},
		async deleteFile(path: string): Promise<void> {
			files.delete(path);
			etags.delete(path);
		},
	};
}

beforeEach(() => {
	localStorage.clear();
	sessionStorage.clear();
	vi.stubGlobal('URL', {
		createObjectURL: vi.fn(() => `blob:mock-${crypto.randomUUID()}`),
		revokeObjectURL: vi.fn(),
	});
});

afterEach(() => {
	vi.restoreAllMocks();
});

describe('Master password change & atomic key rotation (Issue #8)', () => {
	it('re-encrypts nodes, secrets, attachments, revisions, and calendar atomically and invalidates device PIN', async () => {
		const db = new VaultDb(`rot-local-${crypto.randomUUID()}`);
		const vault = new VaultStore(db);
		await vault.createVault('clave-vieja-123');
		const oldSalt = vault.vaultMeta!.salt;
		expect(vault.vaultMeta!.keyGeneration).toBe(1);

		const note = await vault.createNode(null, 'Credenciales VPS', {
			initialContent: 'IP 10.0.0.10',
		});
		await vault.selectNode(note.id);
		await vault.saveNodeSecrets(note.id, [
			{ id: 'sec-1', label: 'Root', kind: 'password', value: 'S3cr3t!Root' },
		]);
		await vault.createNodeSnapshot(note.id, 'manual');
		const att = await vault.addAttachment(
			note.id,
			new File(['contenido-adjunto'], 'notas.txt', { type: 'text/plain' }),
		);
		await vault.createCalendarItem({
			kind: 'task',
			title: 'Renovar certificado SSL',
			date: '2026-12-30',
		});

		await vault.enableDevicePin('clave-vieja-123', '4829');
		expect(vault.hasDevicePin).toBe(true);

		// Reject wrong current password, too-short new password, and identical new password
		await expect(
			vault.changeMasterPassword('incorrecta-999', 'clave-nueva-456', { iterations: 100_000 }),
		).rejects.toThrow(InvalidPasswordError);
		await expect(
			vault.changeMasterPassword('clave-vieja-123', 'corta', { iterations: 100_000 }),
		).rejects.toThrow(/8 caracteres/i);
		await expect(
			vault.changeMasterPassword('clave-vieja-123', 'clave-vieja-123', { iterations: 100_000 }),
		).rejects.toThrow(/distinta/i);

		// Rotate master password
		const res = await vault.changeMasterPassword('clave-vieja-123', 'clave-nueva-456', {
			iterations: 100_000,
		});
		expect(res.keyGeneration).toBe(2);
		expect(vault.vaultMeta!.keyGeneration).toBe(2);
		expect(vault.vaultMeta!.salt).not.toBe(oldSalt);
		expect(vault.hasDevicePin).toBe(false);

		// Lock: old password fails, new password decrypts every single record intact
		vault.lock();
		await expect(vault.unlock('clave-vieja-123')).rejects.toThrow(InvalidPasswordError);

		await vault.unlock('clave-nueva-456');
		await vault.selectNode(note.id);
		expect(vault.selectedBody?.content).toBe('IP 10.0.0.10');
		expect(vault.selectedBody?.secrets?.[0].value).toBe('S3cr3t!Root');
		expect(vault.selectedAttachments.map((a) => a.id)).toContain(att.id);
		const url = await vault.getAttachmentObjectUrl(att.id);
		expect(url).toBeTruthy();
		const revs = await vault.getNodeRevisions(note.id);
		expect(revs.length).toBeGreaterThanOrEqual(1);
		expect(vault.calendarItems.map((c) => c.title)).toContain('Renovar certificado SSL');
	});

	it('re-pushes all rotated envelopes to Drive, syncs cleanly to a new device, and blocks stale devices', async () => {
		const adapter = createMemoryAdapter();

		// Device A creates vault and syncs with password v1
		const dbA = new VaultDb(`rot-devA-${crypto.randomUUID()}`);
		const devA = new VaultStore(dbA);
		await devA.createVault('clave-generacion-1');
		const note = await devA.createNode(null, 'Hoja de ruta', {
			initialContent: 'Plan Q1',
		});
		await devA.selectNode(note.id);
		const att = await devA.addAttachment(
			note.id,
			new File(['adjunto-sync'], 'plan.txt', { type: 'text/plain' }),
		);
		await devA.createCalendarItem({
			kind: 'event',
			title: 'Kickoff',
			date: '2026-12-28',
		});

		const sync1 = await devA.syncWithAdapter(adapter, {});
		expect(JSON.parse(adapter.files.get('vault.meta.json')!).keyGeneration).toBe(1);

		// Device C joins BEFORE rotation (stays on keyGeneration 1)
		const dbC = new VaultDb(`rot-devC-${crypto.randomUUID()}`);
		const devC = new VaultStore(dbC);
		await devC.importRemoteVaultMeta(JSON.parse(adapter.files.get('vault.meta.json')!));
		await devC.unlock('clave-generacion-1');
		const syncC1 = await devC.syncWithAdapter(adapter, {});
		expect(devC.nodes.some((n) => n.title === 'Hoja de ruta')).toBe(true);

		// Device A rotates master password to generation 2 and syncs
		await devA.changeMasterPassword('clave-generacion-1', 'clave-generacion-2', {
			iterations: 100_000,
		});
		const sync2 = await devA.syncWithAdapter(adapter, sync1.syncedNodeRevs, sync1.syncedFileEtags);
		expect(sync2.summary.pushedNodes).toBeGreaterThanOrEqual(2); // Welcome + Hoja de ruta
		expect(sync2.summary.pushedBlobs).toBe(1);
		expect(sync2.summary.pushedCalendar).toBe(1);
		const rotatedRemoteMeta = JSON.parse(adapter.files.get('vault.meta.json')!);
		expect(rotatedRemoteMeta.keyGeneration).toBe(2);

		// Device C (stale keyGeneration 1) is cleanly blocked from syncing without corrupting remote
		await expect(
			devC.syncWithAdapter(adapter, syncC1.syncedNodeRevs, syncC1.syncedFileEtags),
		).rejects.toThrow(VaultKeyRotatedRemotelyError);
		expect(JSON.parse(adapter.files.get('vault.meta.json')!).keyGeneration).toBe(2);

		// Device B links freshly using rotated remote meta + new password -> decrypts everything
		const dbB = new VaultDb(`rot-devB-${crypto.randomUUID()}`);
		const devB = new VaultStore(dbB);
		await devB.importRemoteVaultMeta(rotatedRemoteMeta);
		await expect(devB.unlock('clave-generacion-1')).rejects.toThrow(InvalidPasswordError);
		await devB.unlock('clave-generacion-2');
		await devB.syncWithAdapter(adapter, {});

		const pulledNote = devB.nodes.find((n) => n.title === 'Hoja de ruta');
		expect(pulledNote).toBeDefined();
		expect(await devB.getNodeBodyText(pulledNote!.id)).toBe('Plan Q1');
		await devB.selectNode(pulledNote!.id);
		expect(devB.selectedAttachments.map((a) => a.id)).toContain(att.id);
		expect(devB.calendarItems.map((c) => c.title)).toContain('Kickoff');
	});

	it('Bug 1a: aborts rotation re-push without overwriting remote when another device edited N and created M', async () => {
		const adapter = createMemoryAdapter();

		const dbA = new VaultDb(`rot1a-a-${crypto.randomUUID()}`);
		const devA = new VaultStore(dbA);
		await devA.createVault('clave-gen-1');
		const noteN = await devA.createNode(null, 'Nota N', { initialContent: 'v1' });
		const aSync1 = await devA.syncWithAdapter(adapter, {});

		// B links and syncs
		const dbB = new VaultDb(`rot1a-b-${crypto.randomUUID()}`);
		const devB = new VaultStore(dbB);
		await devB.importRemoteVaultMeta(JSON.parse(adapter.files.get('vault.meta.json')!));
		await devB.unlock('clave-gen-1');
		const bSync1 = await devB.syncWithAdapter(adapter, {});

		// B edits N and creates M, then syncs to remote
		await devB.saveNodeContent(noteN.id, 'editada-por-B');
		const noteM = await devB.createNode(null, 'Nota M', { initialContent: 'creada-por-B' });
		await devB.syncWithAdapter(adapter, bSync1.syncedNodeRevs, bSync1.syncedFileEtags);
		const remoteNBefore = adapter.files.get(`nodes/${noteN.id}.enc`);
		const remoteMBefore = adapter.files.get(`nodes/${noteM.id}.enc`);

		// A rotates locally WITHOUT syncing first, then tries to push -> MUST abort without overwriting remote!
		await devA.changeMasterPassword('clave-gen-1', 'clave-gen-2', { iterations: 100_000 });
		await expect(
			devA.syncWithAdapter(adapter, aSync1.syncedNodeRevs, aSync1.syncedFileEtags),
		).rejects.toThrow(/cambi[oó]|remoto/i);

		expect(JSON.parse(adapter.files.get('vault.meta.json')!).keyGeneration).toBe(1);
		expect(adapter.files.get(`nodes/${noteN.id}.enc`)).toBe(remoteNBefore);
		expect(adapter.files.get(`nodes/${noteM.id}.enc`)).toBe(remoteMBefore);
	});

	it('Bug 1b: SyncManager.rotateMasterPasswordWithSync enforces online/connected, pre-syncs B changes before rotating, and blocks concurrent sync', async () => {
		const { backend } = createLocalBackend();
		const sync = new SyncManager({ localBackend: backend, isDesktop: () => true });
		const folder = 'C:\\MockRotate';

		const dbA = new VaultDb(`rot1b-a-${crypto.randomUUID()}`);
		const devA = new VaultStore(dbA);
		await devA.createVault('clave-gen-1');
		const noteN = await devA.createNode(null, 'Nota N', { initialContent: 'v1' });
		await sync.connectLocalFolder('c-a', 'Personal', folder, devA);
		await sync.syncNow('c-a', 'Personal', devA);

		// B links, edits N, creates M, and syncs
		const dbB = new VaultDb(`rot1b-b-${crypto.randomUUID()}`);
		const devB = new VaultStore(dbB);
		await devB.importRemoteVaultMeta(JSON.parse((await backend.getText(folder, 'vault.meta.json'))!));
		await devB.unlock('clave-gen-1');
		await sync.connectLocalFolder('c-b', 'Personal', folder, devB);
		await sync.syncNow('c-b', 'Personal', devB);
		await devB.saveNodeContent(noteN.id, 'editada-por-B');
		const noteM = await devB.createNode(null, 'Nota M', { initialContent: 'creada-por-B' });
		await sync.syncNow('c-b', 'Personal', devB);

		// Reject when offline for network provider
		sync.updateConfig('c-net', 'Net', { provider: 'webdav', webdavUrl: 'https://x.test', webdavUsername: 'u' });
		sync.online = false;
		const dbNet = new VaultDb(`rot1b-net-${crypto.randomUUID()}`);
		const devNet = new VaultStore(dbNet);
		await devNet.createVault('clave-net-1');
		await expect(
			sync.rotateMasterPasswordWithSync('c-net', 'Net', devNet, 'clave-net-1', 'clave-net-2', {
				iterations: 100_000,
			}),
		).rejects.toThrow();
		sync.online = true;

		// Reject when another sync is currently in progress
		sync.statusByContainer = { ...sync.statusByContainer, 'c-a': 'syncing' };
		await expect(
			sync.rotateMasterPasswordWithSync('c-a', 'Personal', devA, 'clave-gen-1', 'clave-gen-2', {
				iterations: 100_000,
			}),
		).rejects.toThrow();
		sync.statusByContainer = { ...sync.statusByContainer, 'c-a': 'synced' };

		// A rotates via rotateMasterPasswordWithSync -> pre-syncs B's edit on N and M, then rotates and publishes all under gen 2
		await sync.rotateMasterPasswordWithSync('c-a', 'Personal', devA, 'clave-gen-1', 'clave-gen-2', {
			iterations: 100_000,
		});

		// Fresh device C joins with gen 2 password and decrypts BOTH N (B's edit) and M cleanly!
		const dbC = new VaultDb(`rot1b-c-${crypto.randomUUID()}`);
		const devC = new VaultStore(dbC);
		await devC.importRemoteVaultMeta(JSON.parse((await backend.getText(folder, 'vault.meta.json'))!));
		await devC.unlock('clave-gen-2');
		await sync.connectLocalFolder('c-c', 'Personal', folder, devC);
		await sync.syncNow('c-c', 'Personal', devC);

		expect(await devC.getNodeBodyText(noteN.id)).toBe('editada-por-B');
		expect(await devC.getNodeBodyText(noteM.id)).toBe('creada-por-B');
	});

	it('Bug 1c: skips undecryptable remote files without failing the rest of the sync', async () => {
		const adapter = createMemoryAdapter();

		// Valid vault A pushes healthy note H
		const dbA = new VaultDb(`rot1c-a-${crypto.randomUUID()}`);
		const devA = new VaultStore(dbA);
		await devA.createVault('clave-correcta-1');
		const noteH = await devA.createNode(null, 'Nota sana', { initialContent: 'ok' });
		await devA.syncWithAdapter(adapter, {});

		// Foreign vault X drops an envelope encrypted with a DIFFERENT key into the same remote folder
		const dbX = new VaultDb(`rot1c-x-${crypto.randomUUID()}`);
		const devX = new VaultStore(dbX);
		await devX.createVault('clave-ajena-999');
		const noteX = await devX.createNode(null, 'Ajena', { initialContent: 'ilegible' });
		const foreignAdapter = createMemoryAdapter();
		await devX.syncWithAdapter(foreignAdapter, {});
		adapter.files.set(`nodes/${noteX.id}.enc`, foreignAdapter.files.get(`nodes/${noteX.id}.enc`)!);

		// Fresh device B syncs -> pulls note H cleanly and reports 1 skipped unreadable file!
		const dbB = new VaultDb(`rot1c-b-${crypto.randomUUID()}`);
		const devB = new VaultStore(dbB);
		await devB.importRemoteVaultMeta(JSON.parse(adapter.files.get('vault.meta.json')!));
		await devB.unlock('clave-correcta-1');
		const res = await devB.syncWithAdapter(adapter, {});

		expect(await devB.getNodeBodyText(noteH.id)).toBe('ok');
		expect(res.summary.skippedUnreadable).toBe(1);
	});

	it('Bug 2: relinks stale device with old+new passwords, preserves dirty edits without conflicts, and clears PIN/biometrics', async () => {
		const { backend } = createLocalBackend();
		const sync = new SyncManager({ localBackend: backend, isDesktop: () => true });
		const folder = 'C:\\MockRelink';

		// A creates vault with Q1, Q2, P and syncs
		const dbA = new VaultDb(`rot2-a-${crypto.randomUUID()}`);
		const devA = new VaultStore(dbA);
		await devA.createVault('clave-gen-1');
		const q1 = await devA.createNode(null, 'Q1', { initialContent: 'q1-orig' });
		const q2 = await devA.createNode(null, 'Q2', { initialContent: 'q2-orig' });
		const noteP = await devA.createNode(null, 'P', { initialContent: 'p-orig' });
		await sync.connectLocalFolder('c-a', 'Personal', folder, devA);
		await sync.syncNow('c-a', 'Personal', devA);

		// B links on gen 1, syncs, sets local PIN
		const dbB = new VaultDb(`rot2-b-${crypto.randomUUID()}`);
		const devB = new VaultStore(dbB);
		await devB.importRemoteVaultMeta(JSON.parse((await backend.getText(folder, 'vault.meta.json'))!));
		await devB.unlock('clave-gen-1');
		await devB.enableDevicePin('clave-gen-1', '1234');
		expect(devB.hasDevicePin).toBe(true);
		await sync.connectLocalFolder('c-b', 'Personal', folder, devB);
		await sync.syncNow('c-b', 'Personal', devB);

		// B goes offline and edits P ONLY (Q1 and Q2 stay clean!)
		await devB.saveNodeContent(noteP.id, 'p-editada-por-B-offline');
		await devB.waitForPendingWrites();

		// A edits Q2, syncs, rotates to gen 2, and publishes
		await devA.saveNodeContent(q2.id, 'q2-editada-por-A');
		await sync.rotateMasterPasswordWithSync('c-a', 'Personal', devA, 'clave-gen-1', 'clave-gen-2', {
			iterations: 100_000,
		});

		// B tries to sync -> VaultKeyRotatedRemotelyError and keyRotationRequiredByContainer flagged!
		await expect(sync.syncNow('c-b', 'Personal', devB)).rejects.toThrow(VaultKeyRotatedRemotelyError);
		expect(sync.keyRotationRequiredByContainer['c-b']).toBeTruthy();

		// Reject wrong old password and wrong new password without corrupting B
		await expect(
			sync.relinkAfterRemoteKeyRotation('c-b', 'Personal', devB, 'mala-vieja-999', 'clave-gen-2'),
		).rejects.toThrow(InvalidPasswordError);
		await expect(
			sync.relinkAfterRemoteKeyRotation('c-b', 'Personal', devB, 'clave-gen-1', 'mala-nueva-999'),
		).rejects.toThrow(InvalidPasswordError);

		// Successful relink with (oldPassword, newPassword)
		await sync.relinkAfterRemoteKeyRotation('c-b', 'Personal', devB, 'clave-gen-1', 'clave-gen-2');

		// Local PIN must be cleared
		expect(devB.hasDevicePin).toBe(false);
		expect(devB.vaultMeta?.keyGeneration).toBe(2);

		// B must have A's Q2 edit AND its own pending P edit with ZERO conflicts!
		expect(await devB.getNodeBodyText(q1.id)).toBe('q1-orig');
		expect(await devB.getNodeBodyText(q2.id)).toBe('q2-editada-por-A');
		expect(await devB.getNodeBodyText(noteP.id)).toBe('p-editada-por-B-offline');
		expect(devB.nodes.some((n) => n.title === 'Conflictos')).toBe(false);
		expect(sync.summaryByContainer['c-b']?.conflicts ?? 0).toBe(0);

		// Verify clean notes remained clean and P was pushed encrypted with gen 2 so A sees it!
		await sync.syncNow('c-a', 'Personal', devA);
		expect(await devA.getNodeBodyText(noteP.id)).toBe('p-editada-por-B-offline');
		expect(devA.nodes.some((n) => n.title === 'Conflictos')).toBe(false);
	});
});
