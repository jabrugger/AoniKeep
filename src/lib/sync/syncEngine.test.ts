import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import { createVaultMeta, verifyAndUnlockVault } from '../crypto/vaultCrypto.js';
import { VaultDb } from '../storage/vaultDb.js';
import type { AttachmentMeta, NodeBody, NodeMeta } from '../types.js';
import { syncVault } from './syncEngine.js';
import type { RemoteFileMeta, SyncAdapter } from './types.js';

class InMemorySyncAdapter implements SyncAdapter {
	readonly kind = 'memory' as const;
	private files = new Map<string, { text?: string; bytes?: Uint8Array<ArrayBuffer>; updatedAt: number }>();
	onBeforePutText?: (path: string) => Promise<void>;

	isConnected(): boolean {
		return true;
	}

	async listFiles(): Promise<RemoteFileMeta[]> {
		return Array.from(this.files.entries()).map(([path, v]) => ({
			path,
			updatedAt: v.updatedAt,
		}));
	}

	async getText(path: string): Promise<string | null> {
		return this.files.get(path)?.text ?? null;
	}

	async putText(path: string, content: string): Promise<void> {
		if (this.onBeforePutText) await this.onBeforePutText(path);
		this.files.set(path, { text: content, updatedAt: Date.now() });
	}

	async getBytes(path: string): Promise<Uint8Array<ArrayBuffer> | null> {
		return this.files.get(path)?.bytes ?? null;
	}

	async putBytes(path: string, data: Uint8Array<ArrayBuffer>): Promise<void> {
		this.files.set(path, { bytes: data, updatedAt: Date.now() });
	}

	async deleteFile(path: string): Promise<void> {
		this.files.delete(path);
	}

	getRawText(path: string): string | undefined {
		return this.files.get(path)?.text;
	}
}

describe('syncEngine (E2EE granular sync & conflict resolution)', () => {
	it('syncs encrypted nodes and attachments between two devices with zero plaintext on remote', async () => {
		const remote = new InMemorySyncAdapter();
		const dbA = new VaultDb(`sync-a-${crypto.randomUUID()}`);
		const dbB = new VaultDb(`sync-b-${crypto.randomUUID()}`);

		const { meta, key: keyA } = await createVaultMeta('sync-master-pass', { iterations: 1000 });
		await dbA.putVaultMeta(meta);
		await dbB.putVaultMeta(meta);
		const keyB = await verifyAndUnlockVault(meta, 'sync-master-pass');

		const now = Date.now();
		const nodeMeta: NodeMeta = {
			id: 'n1',
			parentId: null,
			order: 0,
			title: 'Plan Secreto',
			icon: '🌲',
			color: null,
			isReadOnly: false,
			isProtected: false,
			attachmentIds: ['att1'],
			createdAt: now,
			updatedAt: now,
			deletedAt: null,
			rev: 1,
		};
		const nodeBody: NodeBody = {
			id: 'n1',
			content: 'Contenido confidencial que Drive nunca debe leer',
			updatedAt: now,
			rev: 1,
		};
		await dbA.saveNodeMeta(keyA, nodeMeta, true);
		await dbA.saveNodeBody(keyA, nodeBody, true);

		const attBytes = new Uint8Array(new ArrayBuffer(3));
		attBytes.set([10, 20, 30]);
		const attMeta: AttachmentMeta = {
			id: 'att1',
			nodeId: 'n1',
			name: 'foto.png',
			mimeType: 'image/png',
			size: 3,
			sha256: 'abc',
			createdAt: now,
		};
		await dbA.saveAttachment(keyA, attMeta, attBytes, true);

		// Device A pushes
		const resA = await syncVault(dbA, keyA, remote, {});
		expect(resA.summary.pushedNodes).toBe(1);
		expect(resA.summary.pushedBlobs).toBe(1);

		// Verify remote has ZERO plaintext
		const rawRemoteNode = remote.getRawText('nodes/n1.enc')!;
		expect(rawRemoteNode).not.toContain('Plan Secreto');
		expect(rawRemoteNode).not.toContain('confidencial');

		// Device B pulls
		const resB = await syncVault(dbB, keyB, remote, {});
		expect(resB.summary.pulledNodes).toBe(1);
		expect(resB.summary.pulledBlobs).toBe(1);

		const bMetas = await dbB.getAllNodeMeta(keyB);
		expect(bMetas[0].title).toBe('Plan Secreto');
		const bBody = await dbB.getNodeBody(keyB, 'n1');
		expect(bBody?.content).toBe('Contenido confidencial que Drive nunca debe leer');
		const bAtt = await dbB.getAttachment(keyB, 'att1');
		expect(Array.from(bAtt!.bytes)).toEqual([10, 20, 30]);
	});

	it('resolves offline concurrent edits without data loss by creating a Conflictos branch', async () => {
		const remote = new InMemorySyncAdapter();
		const dbA = new VaultDb(`conf-a-${crypto.randomUUID()}`);
		const dbB = new VaultDb(`conf-b-${crypto.randomUUID()}`);

		const { meta, key: keyA } = await createVaultMeta('conf-pass', { iterations: 1000 });
		await dbA.putVaultMeta(meta);
		await dbB.putVaultMeta(meta);
		const keyB = await verifyAndUnlockVault(meta, 'conf-pass');

		const baseTime = 1_700_000_000_000;
		const baseMeta: NodeMeta = {
			id: 'shared',
			parentId: null,
			order: 0,
			title: 'Nota compartida',
			icon: null,
			color: null,
			isReadOnly: false,
			isProtected: false,
			attachmentIds: [],
			createdAt: baseTime,
			updatedAt: baseTime,
			deletedAt: null,
			rev: 1,
		};
		await dbA.saveNodeMeta(keyA, baseMeta, true);
		await dbA.saveNodeBody(keyA, { id: 'shared', content: 'v1', updatedAt: baseTime, rev: 1 }, true);

		// Initial sync A -> B
		let revsA = (await syncVault(dbA, keyA, remote, {})).syncedNodeRevs;
		let revsB = (await syncVault(dbB, keyB, remote, {})).syncedNodeRevs;

		// Offline edit on A (older)
		await dbA.saveNodeBody(
			keyA,
			{ id: 'shared', content: 'Edición offline de A', updatedAt: baseTime + 1000, rev: 2 },
			true,
		);
		// Offline edit on B (newer)
		await dbB.saveNodeBody(
			keyB,
			{ id: 'shared', content: 'Edición offline de B', updatedAt: baseTime + 5000, rev: 2 },
			true,
		);

		// A pushes first
		revsA = (await syncVault(dbA, keyA, remote, revsA)).syncedNodeRevs;

		// B syncs -> detects conflict! B is newer, so B wins on 'shared' and A's copy goes to 'Conflictos'
		const syncB = await syncVault(dbB, keyB, remote, revsB);
		expect(syncB.summary.conflicts).toBe(1);

		const bBody = await dbB.getNodeBody(keyB, 'shared');
		expect(bBody?.content).toBe('Edición offline de B');

		const bMetas = await dbB.getAllNodeMeta(keyB);
		const conflictsRoot = bMetas.find((n) => n.title === 'Conflictos');
		expect(conflictsRoot).toBeDefined();

		const conflictCopy = bMetas.find((n) => n.parentId === conflictsRoot!.id);
		expect(conflictCopy).toBeDefined();
		const conflictBody = await dbB.getNodeBody(keyB, conflictCopy!.id);
		expect(conflictBody?.content).toBe('Edición offline de A');
	});

	it('propagates metadata-only edits even when body.rev was higher than meta.rev', async () => {
		const remote = new InMemorySyncAdapter();
		const dbA = new VaultDb(`rev-a-${crypto.randomUUID()}`);
		const dbB = new VaultDb(`rev-b-${crypto.randomUUID()}`);

		const { meta, key: keyA } = await createVaultMeta('rev-pass', { iterations: 1000 });
		await dbA.putVaultMeta(meta);
		await dbB.putVaultMeta(meta);
		const keyB = await verifyAndUnlockVault(meta, 'rev-pass');

		const now = Date.now();
		const baseMeta: NodeMeta = {
			id: 'n1',
			parentId: null,
			order: 0,
			title: 'Título original',
			icon: null,
			color: null,
			isReadOnly: false,
			isProtected: false,
			attachmentIds: [],
			createdAt: now,
			updatedAt: now,
			deletedAt: null,
			rev: 1,
		};
		await dbA.saveNodeMeta(keyA, baseMeta, true);
		await dbA.saveNodeBody(keyA, { id: 'n1', content: 'v5', updatedAt: now, rev: 5 }, true);

		let revsA = (await syncVault(dbA, keyA, remote, {})).syncedNodeRevs;
		let revsB = (await syncVault(dbB, keyB, remote, {})).syncedNodeRevs;
		expect(revsA['n1']).toBe(5);

		// Simulate metadata-only edit whose meta.rev was lower than body.rev (2 < 5)
		await dbA.saveNodeMeta(keyA, { ...baseMeta, title: 'Título renombrado', rev: 2, updatedAt: now + 1000 }, true);
		revsA = (await syncVault(dbA, keyA, remote, revsA)).syncedNodeRevs;
		expect(revsA['n1']).toBeGreaterThan(5);

		const pullB = await syncVault(dbB, keyB, remote, revsB);
		expect(pullB.summary.pulledNodes).toBe(1);
		const bMetas = await dbB.getAllNodeMeta(keyB);
		expect(bMetas[0].title).toBe('Título renombrado');
	});

	it('propagates attachment deletion to remote and never re-downloads deleted blobs', async () => {
		const remote = new InMemorySyncAdapter();
		const dbA = new VaultDb(`del-att-${crypto.randomUUID()}`);
		const { meta, key } = await createVaultMeta('att-del-pass', { iterations: 1000 });
		await dbA.putVaultMeta(meta);

		const bytes = new Uint8Array(new ArrayBuffer(3));
		bytes.set([1, 2, 3]);
		await dbA.saveAttachment(
			key,
			{
				id: 'att-del',
				nodeId: 'n1',
				name: 'temp.bin',
				mimeType: 'application/octet-stream',
				size: 3,
				sha256: 'xyz',
				createdAt: Date.now(),
			},
			bytes,
			true,
		);

		// Push attachment to remote
		await syncVault(dbA, key, remote, {});
		expect(remote.getRawText('blobs/att-del.enc')).toBeDefined();

		// Mark deleted locally (tombstone) and sync again
		await dbA.markAttachmentDeleted('att-del');
		expect(await dbA.getAttachment(key, 'att-del')).toBeNull();

		await syncVault(dbA, key, remote, {});
		const tombstone = JSON.parse(remote.getRawText('blobs/att-del.enc')!) as { deleted?: boolean };
		expect(tombstone.deleted).toBe(true);

		// Subsequent sync must NOT resurrect it
		const res2 = await syncVault(dbA, key, remote, {});
		expect(res2.summary.pulledBlobs).toBe(0);
		expect(await dbA.getAttachment(key, 'att-del')).toBeNull();
	});

	it('does NOT lose edits written locally while a node upload is in flight (Bug 1)', async () => {
		const remote = new InMemorySyncAdapter();
		const dbA = new VaultDb(`race-a-${crypto.randomUUID()}`);
		const { meta, key } = await createVaultMeta('race-pass', { iterations: 1000 });
		await dbA.putVaultMeta(meta);

		const now = Date.now();
		await dbA.saveNodeMeta(
			key,
			{
				id: 'n1',
				parentId: null,
				order: 0,
				title: 'Nota',
				icon: null,
				color: null,
				isReadOnly: false,
				isProtected: false,
				attachmentIds: [],
				createdAt: now,
				updatedAt: now,
				deletedAt: null,
				rev: 1,
			},
			true,
		);
		await dbA.saveNodeBody(key, { id: 'n1', content: 'versión antes del sync', updatedAt: now, rev: 1 }, true);

		// Simulate user typing a newer edit WHILE nodes/n1.enc is uploading
		let simulated = false;
		remote.onBeforePutText = async (path) => {
			if (path === 'nodes/n1.enc' && !simulated) {
				simulated = true;
				await dbA.saveNodeBody(
					key,
					{ id: 'n1', content: 'versión escrita DURANTE el sync', updatedAt: now + 500, rev: 2 },
					true,
				);
			}
		};

		const first = await syncVault(dbA, key, remote, {});
		// Local must still hold the edit typed during sync AND remain dirty
		const bodyAfterFirst = await dbA.getNodeBody(key, 'n1');
		expect(bodyAfterFirst?.content).toBe('versión escrita DURANTE el sync');
		const rawBodyAfterFirst = await dbA.getRawNodeBodyRecord('n1');
		expect(rawBodyAfterFirst?.dirty).toBe(true);

		// Second sync uploads the concurrent edit cleanly
		await syncVault(dbA, key, remote, first.syncedNodeRevs);
		const rawBodyAfterSecond = await dbA.getRawNodeBodyRecord('n1');
		expect(rawBodyAfterSecond?.dirty).toBe(false);
	});

	it('propagates attachment deletion from device A to device B without B re-uploading it (Bug 2)', async () => {
		const remote = new InMemorySyncAdapter();
		const dbA = new VaultDb(`att2-a-${crypto.randomUUID()}`);
		const dbB = new VaultDb(`att2-b-${crypto.randomUUID()}`);
		const { meta, key: keyA } = await createVaultMeta('att2-pass', { iterations: 1000 });
		await dbA.putVaultMeta(meta);
		await dbB.putVaultMeta(meta);
		const keyB = await verifyAndUnlockVault(meta, 'att2-pass');

		const bytes = new Uint8Array(new ArrayBuffer(2));
		bytes.set([7, 8]);
		await dbA.saveAttachment(
			keyA,
			{ id: 'a1', nodeId: 'n1', name: 'img.png', mimeType: 'image/png', size: 2, sha256: 'x', createdAt: Date.now() },
			bytes,
			true,
		);

		// A pushes -> B pulls
		let revsA = (await syncVault(dbA, keyA, remote, {})).syncedNodeRevs;
		let revsB = (await syncVault(dbB, keyB, remote, {})).syncedNodeRevs;
		expect(await dbB.getAttachment(keyB, 'a1')).not.toBeNull();

		// A deletes attachment -> pushes tombstone -> B syncs
		await dbA.markAttachmentDeleted('a1');
		revsA = (await syncVault(dbA, keyA, remote, revsA)).syncedNodeRevs;
		revsB = (await syncVault(dbB, keyB, remote, revsB)).syncedNodeRevs;

		// B must have deleted it and NOT re-uploaded it
		expect(await dbB.getAttachment(keyB, 'a1')).toBeNull();
		const remoteTomb = JSON.parse(remote.getRawText('blobs/a1.enc')!) as { deleted?: boolean };
		expect(remoteTomb.deleted).toBe(true);
	});

	it('propagates permanent purge so deleted notes never return to trash (Bug 3)', async () => {
		const remote = new InMemorySyncAdapter();
		const dbA = new VaultDb(`purge-a-${crypto.randomUUID()}`);
		const dbB = new VaultDb(`purge-b-${crypto.randomUUID()}`);
		const { meta, key: keyA } = await createVaultMeta('purge-pass', { iterations: 1000, protectedPin: '1234' });
		await dbA.putVaultMeta(meta);
		await dbB.putVaultMeta(meta);
		const keyB = await verifyAndUnlockVault(meta, 'purge-pass');

		const now = Date.now();
		await dbA.saveNodeMeta(
			keyA,
			{
				id: 'p1',
				parentId: null,
				order: 0,
				title: 'A purgar',
				icon: null,
				color: null,
				isReadOnly: false,
				isProtected: false,
				attachmentIds: [],
				createdAt: now,
				updatedAt: now,
				deletedAt: now,
				rev: 1,
			},
			true,
		);

		let revsA = (await syncVault(dbA, keyA, remote, {})).syncedNodeRevs;
		let revsB = (await syncVault(dbB, keyB, remote, {})).syncedNodeRevs;

		// Verify PIN hash was stripped from remote vault.meta.json
		const remoteVaultMeta = JSON.parse(remote.getRawText('vault.meta.json')!) as {
			protectedPinHash: string | null;
			protectedPinSalt: string | null;
		};
		expect(remoteVaultMeta.protectedPinHash).toBeNull();
		expect(remoteVaultMeta.protectedPinSalt).toBeNull();

		// A permanently purges p1 -> syncs -> B syncs -> p1 is gone from both forever
		await dbA.purgeNodePermanently('p1', true);
		revsA = (await syncVault(dbA, keyA, remote, revsA)).syncedNodeRevs;
		revsB = (await syncVault(dbB, keyB, remote, revsB)).syncedNodeRevs;

		expect(await dbA.getAllNodeMeta(keyA)).toHaveLength(0);
		expect(await dbB.getAllNodeMeta(keyB)).toHaveLength(0);

		// Another sync must NOT bring p1 back
		await syncVault(dbA, keyA, remote, revsA);
		expect(await dbA.getAllNodeMeta(keyA)).toHaveLength(0);
	});
});
