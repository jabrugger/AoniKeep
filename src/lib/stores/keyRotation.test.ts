import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	InvalidPasswordError,
	VaultKeyRotatedRemotelyError,
} from '../crypto/vaultCrypto.js';
import { VaultDb } from '../storage/vaultDb.js';
import type { RemoteFileMeta, SyncAdapter } from '../sync/types.js';
import { VaultStore } from './vault.svelte.js';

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
});
