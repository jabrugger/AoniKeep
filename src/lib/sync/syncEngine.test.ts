import 'fake-indexeddb/auto';
import { describe, expect, it, vi } from 'vitest';
import { createVaultMeta, verifyAndUnlockVault } from '../crypto/vaultCrypto.js';
import { VaultDb } from '../storage/vaultDb.js';
import { VaultStore } from '../stores/vault.svelte.js';
import type { AttachmentMeta, NodeBody, NodeMeta } from '../types.js';
import { loadContainerSyncConfig } from './syncConfig.js';
import { repairConflictsHierarchy, syncVault } from './syncEngine.js';
import type { RemoteFileMeta, SyncAdapter } from './types.js';

class InMemorySyncAdapter implements SyncAdapter {
	readonly kind = 'memory' as const;
	private files = new Map<
		string,
		{ text?: string; bytes?: Uint8Array<ArrayBuffer>; updatedAt: number; etag: string }
	>();
	private etagSeq = 0;
	getTextCalls: string[] = [];
	onBeforePutText?: (path: string) => Promise<void>;

	isConnected(): boolean {
		return true;
	}

	async listFiles(): Promise<RemoteFileMeta[]> {
		return Array.from(this.files.entries()).map(([path, v]) => ({
			path,
			updatedAt: v.updatedAt,
			etag: v.etag,
		}));
	}

	async getText(path: string): Promise<string | null> {
		this.getTextCalls.push(path);
		return this.files.get(path)?.text ?? null;
	}

	async putText(path: string, content: string): Promise<void> {
		if (this.onBeforePutText) await this.onBeforePutText(path);
		this.files.set(path, {
			text: content,
			updatedAt: Date.now(),
			etag: `etag-${++this.etagSeq}`,
		});
	}

	async getBytes(path: string): Promise<Uint8Array<ArrayBuffer> | null> {
		return this.files.get(path)?.bytes ?? null;
	}

	async putBytes(path: string, data: Uint8Array<ArrayBuffer>): Promise<void> {
		this.files.set(path, {
			bytes: data,
			updatedAt: Date.now(),
			etag: `etag-${++this.etagSeq}`,
		});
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

	it('skips downloading unchanged nodes and attachments on subsequent syncs via ETags', async () => {
		const remote = new InMemorySyncAdapter();
		const dbA = new VaultDb(`etag-a-${crypto.randomUUID()}`);
		const { meta, key } = await createVaultMeta('etag-pass', { iterations: 1000 });
		await dbA.putVaultMeta(meta);

		const now = Date.now();
		await dbA.saveNodeMeta(
			key,
			{
				id: 'e1',
				parentId: null,
				order: 0,
				title: 'Sin cambios',
				icon: null,
				color: null,
				isReadOnly: false,
				isProtected: false,
				attachmentIds: ['eb1'],
				createdAt: now,
				updatedAt: now,
				deletedAt: null,
				rev: 1,
			},
			true,
		);
		await dbA.saveNodeBody(key, { id: 'e1', content: 'hola', updatedAt: now, rev: 1 }, true);
		const b = new Uint8Array(new ArrayBuffer(2));
		b.set([1, 2]);
		await dbA.saveAttachment(
			key,
			{ id: 'eb1', nodeId: 'e1', name: 'a.bin', mimeType: 'application/octet-stream', size: 2, sha256: 'a', createdAt: now },
			b,
			true,
		);

		const s1 = await syncVault(dbA, key, remote, {});
		// Second pass learns remote ETags for the newly pushed files
		const s2 = await syncVault(dbA, key, remote, s1.syncedNodeRevs, {
			prevSyncedEtags: s1.syncedFileEtags,
		});
		remote.getTextCalls = [];

		// Third sync with zero changes must NOT call getText on nodes/e1.enc or blobs/eb1.enc!
		await syncVault(dbA, key, remote, s2.syncedNodeRevs, { prevSyncedEtags: s2.syncedFileEtags });
		expect(remote.getTextCalls.filter((p) => p.startsWith('nodes/') || p.startsWith('blobs/'))).toEqual([]);
	});

	it('does NOT miss concurrent updates to other nodes made by device B while device A pushes', async () => {
		const remote = new InMemorySyncAdapter();
		const dbA = new VaultDb(`miss-a-${crypto.randomUUID()}`);
		const dbB = new VaultDb(`miss-b-${crypto.randomUUID()}`);
		const { meta, key: keyA } = await createVaultMeta('miss-pass', { iterations: 1000 });
		await dbA.putVaultMeta(meta);
		await dbB.putVaultMeta(meta);
		const keyB = await verifyAndUnlockVault(meta, 'miss-pass');

		const now = Date.now();
		for (const id of ['n1', 'n2']) {
			await dbA.saveNodeMeta(
				keyA,
				{
					id,
					parentId: null,
					order: 0,
					title: id,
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
			await dbA.saveNodeBody(keyA, { id, content: 'v1', updatedAt: now, rev: 1 }, true);
		}

		let sA = await syncVault(dbA, keyA, remote, {});
		let sB = await syncVault(dbB, keyB, remote, {});

		// A edits n1; while A is uploading n1, B edits and pushes n2 concurrently!
		await dbA.saveNodeBody(keyA, { id: 'n1', content: 'A-edit', updatedAt: now + 1000, rev: 2 }, true);
		let bPushed = false;
		remote.onBeforePutText = async (path) => {
			if (path === 'nodes/n1.enc' && !bPushed) {
				bPushed = true;
				await dbB.saveNodeBody(keyB, { id: 'n2', content: 'B-edit-must-not-be-lost', updatedAt: now + 1500, rev: 2 }, true);
				sB = await syncVault(dbB, keyB, remote, sB.syncedNodeRevs, { prevSyncedEtags: sB.syncedFileEtags });
			}
		};

		sA = await syncVault(dbA, keyA, remote, sA.syncedNodeRevs, { prevSyncedEtags: sA.syncedFileEtags });
		remote.onBeforePutText = undefined;

		// Next sync on A MUST pull B's update to n2!
		sA = await syncVault(dbA, keyA, remote, sA.syncedNodeRevs, { prevSyncedEtags: sA.syncedFileEtags });
		const aN2 = await dbA.getNodeBody(keyA, 'n2');
		expect(aN2?.content).toBe('B-edit-must-not-be-lost');
	});

	it('preserves B offline edit and new attachments in Conflictos when A permanently purges the same node', async () => {
		const remote = new InMemorySyncAdapter();
		const dbA = new VaultDb(`pe-a-${crypto.randomUUID()}`);
		const dbB = new VaultDb(`pe-b-${crypto.randomUUID()}`);
		const { meta, key: keyA } = await createVaultMeta('pe-pass', { iterations: 1000, protectedPin: '9999' });
		await dbA.putVaultMeta(meta);
		await dbB.putVaultMeta(meta);
		const keyB = await verifyAndUnlockVault(meta, 'pe-pass');

		// Simulate legacy remote vault.meta.json that still had a PIN hash
		await remote.putText('vault.meta.json', JSON.stringify(meta));

		const now = Date.now();
		await dbA.saveNodeMeta(
			keyA,
			{
				id: 'x1',
				parentId: null,
				order: 0,
				title: 'Nota compartida',
				icon: null,
				color: null,
				isReadOnly: false,
				isProtected: false,
				attachmentIds: ['attX'],
				createdAt: now,
				updatedAt: now,
				deletedAt: null,
				rev: 1,
			},
			true,
		);
		await dbA.saveNodeBody(keyA, { id: 'x1', content: 'inicial', updatedAt: now, rev: 1 }, true);
		const attB = new Uint8Array(new ArrayBuffer(2));
		attB.set([4, 5]);
		await dbA.saveAttachment(
			keyA,
			{ id: 'attX', nodeId: 'x1', name: 'x.png', mimeType: 'image/png', size: 2, sha256: 'x', createdAt: now },
			attB,
			true,
		);

		let sA = await syncVault(dbA, keyA, remote, {});
		let sB = await syncVault(dbB, keyB, remote, {});

		// Legacy PIN hash on Drive must have been automatically sanitized!
		const cleanedRemoteMeta = JSON.parse(remote.getRawText('vault.meta.json')!) as {
			protectedPinHash: string | null;
		};
		expect(cleanedRemoteMeta.protectedPinHash).toBeNull();

		// A permanently purges x1 (including its attachment attX); B edits x1 offline AND adds 4 attachments in non-lexical order!
		await dbA.purgeNodePermanently('x1', true);
		const newAttSpecs = [
			{ id: 'z-att-1', name: 'uno.png', byte: 11 },
			{ id: 'a-att-2', name: 'dos.png', byte: 22 },
			{ id: 'm-att-3', name: 'tres.png', byte: 33 },
			{ id: 'b-att-4', name: 'cuatro.png', byte: 44 },
		];
		for (const spec of newAttSpecs) {
			const buf = new Uint8Array(new ArrayBuffer(2));
			buf.set([spec.byte, spec.byte]);
			await dbB.saveAttachment(
				keyB,
				{ id: spec.id, nodeId: 'x1', name: spec.name, mimeType: 'image/png', size: 2, sha256: spec.id, createdAt: now + 2000 },
				buf,
				true,
			);
		}
		const bMetaX1 = (await dbB.getAllNodeMeta(keyB)).find((n) => n.id === 'x1')!;
		await dbB.saveNodeMeta(
			keyB,
			{ ...bMetaX1, attachmentIds: ['attX', ...newAttSpecs.map((s) => s.id)], updatedAt: now + 2000, rev: 2 },
			true,
		);
		await dbB.saveNodeBody(
			keyB,
			{
				id: 'x1',
				content: newAttSpecs.map((s) => `![${s.name}](aonikeep://attachment/${s.id})`).join('\n'),
				updatedAt: now + 2000,
				rev: 2,
			},
			true,
		);

		sA = await syncVault(dbA, keyA, remote, sA.syncedNodeRevs, { prevSyncedEtags: sA.syncedFileEtags });
		sB = await syncVault(dbB, keyB, remote, sB.syncedNodeRevs, { prevSyncedEtags: sB.syncedFileEtags });

		// Original x1 and attX are purged, AND every rescued link points to the EXACT matching attachment in B!
		expect(await dbB.getAttachment(keyB, 'attX')).toBeNull();
		const bMetas = await dbB.getAllNodeMeta(keyB);
		expect(bMetas.some((n) => n.id === 'x1')).toBe(false);
		const conflictCopy = bMetas.find((n) => n.title.includes('Editada tras eliminación'))!;
		expect(conflictCopy).toBeDefined();

		// Verify attachmentIds order matches insertion order and contains no purged IDs
		const oldIds = new Set(['attX', ...newAttSpecs.map((s) => s.id)]);
		for (const aid of conflictCopy.attachmentIds) {
			expect(oldIds.has(aid)).toBe(false);
		}
		const bAttNamesInOrder = await Promise.all(
			conflictCopy.attachmentIds.map(async (aid) => (await dbB.getAttachment(keyB, aid))?.meta.name),
		);
		expect(bAttNamesInOrder).toEqual(['x.png', 'uno.png', 'dos.png', 'tres.png', 'cuatro.png']);

		const verifyRescuedLinks = async (targetDb: VaultDb, targetKey: CryptoKey) => {
			const body = (await targetDb.getNodeBody(targetKey, conflictCopy.id))!.content;
			for (const spec of newAttSpecs) {
				const match = new RegExp(
					`!\\[${spec.name.replace('.', '\\.')}\\]\\(aonikeep://attachment/([^)]+)\\)`,
				).exec(body);
				expect(match).not.toBeNull();
				const linkedAtt = await targetDb.getAttachment(targetKey, match![1]);
				expect(linkedAtt?.meta.name).toBe(spec.name);
				expect(linkedAtt?.bytes[0]).toBe(spec.byte);
			}
		};

		await verifyRescuedLinks(dbB, keyB);

		// Sync A again and verify A also receives the exact conflict copy & matching attachments!
		sA = await syncVault(dbA, keyA, remote, sA.syncedNodeRevs, { prevSyncedEtags: sA.syncedFileEtags });
		await verifyRescuedLinks(dbA, keyA);
	});

	it('defaults fresh unconfigured syncConfig to provider none', () => {
		const cid = `fresh-${crypto.randomUUID()}`;
		const cfg = loadContainerSyncConfig(cid, 'Personal');
		expect(cfg.provider).toBe('none');
	});

	it('migrates legacy saved syncConfig without provider or googleDriveSpace to Google Drive visible folder', () => {
		const cid = `legacy-${crypto.randomUUID()}`;
		localStorage.setItem(
			`aonikeep-sync-cfg-${cid}`,
			JSON.stringify({ folderName: 'AoniKeep - Personal' }),
		);
		const cfg = loadContainerSyncConfig(cid, 'Personal');
		expect(cfg.provider).toBe('google-drive');
		expect(cfg.googleDriveSpace).toBe('drive');
	});

	it('migrates legacy saved syncConfig without googleDriveSpace to visible drive folder', () => {
		const cid = `legacy-${crypto.randomUUID()}`;
		localStorage.setItem(
			`aonikeep-sync-cfg-${cid}`,
			JSON.stringify({ provider: 'google-drive', folderName: 'AoniKeep - Personal' }),
		);
		const cfg = loadContainerSyncConfig(cid, 'Personal');
		expect(cfg.googleDriveSpace).toBe('drive');
	});

	it('detects simultaneous same-rev pushes from two devices and creates a Conflictos copy instead of overwriting', async () => {
		const remote = new InMemorySyncAdapter();
		const dbA = new VaultDb(`sim-a-${crypto.randomUUID()}`);
		const dbB = new VaultDb(`sim-b-${crypto.randomUUID()}`);
		const { meta, key: keyA } = await createVaultMeta('sim-pass', { iterations: 1000 });
		await dbA.putVaultMeta(meta);
		await dbB.putVaultMeta(meta);
		const keyB = await verifyAndUnlockVault(meta, 'sim-pass');

		const now = Date.now();
		await dbA.saveNodeMeta(
			keyA,
			{
				id: 's1',
				parentId: null,
				order: 0,
				title: 'Simultánea',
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
		await dbA.saveNodeBody(keyA, { id: 's1', content: 'v1', updatedAt: now, rev: 1 }, true);

		let sA = await syncVault(dbA, keyA, remote, {});
		let sB = await syncVault(dbB, keyB, remote, {});

		// Both A and B edit s1 offline
		await dbA.saveNodeBody(keyA, { id: 's1', content: 'edit-A', updatedAt: now + 3000, rev: 2 }, true);
		await dbB.saveNodeBody(keyB, { id: 's1', content: 'edit-B', updatedAt: now + 1000, rev: 2 }, true);

		// Intercept A's first read of nodes/s1.enc: right after A reads rev 1, B sneaks in and pushes rev 2!
		const origGetText = remote.getText.bind(remote);
		let sneaked = false;
		remote.getText = async (path: string) => {
			const res = await origGetText(path);
			if (path === 'nodes/s1.enc' && !sneaked) {
				sneaked = true;
				remote.getText = origGetText;
				sB = await syncVault(dbB, keyB, remote, sB.syncedNodeRevs);
			}
			return res;
		};

		// A finishes syncing -> pre-write check detects B's writeId, creates Conflictos copy, and pushes rev 3!
		sA = await syncVault(dbA, keyA, remote, sA.syncedNodeRevs);
		expect(sA.summary.conflicts).toBe(1);

		// B syncs again -> both converge on edit-A with edit-B preserved in Conflictos!
		sB = await syncVault(dbB, keyB, remote, sB.syncedNodeRevs);
		expect((await dbA.getNodeBody(keyA, 's1'))?.content).toBe('edit-A');
		expect((await dbB.getNodeBody(keyB, 's1'))?.content).toBe('edit-A');
		const bMetas = await dbB.getAllNodeMeta(keyB);
		const copy = bMetas.find((n) => n.parentId !== null && n.title.includes('Conflicto'));
		expect(copy).toBeDefined();
		expect((await dbB.getNodeBody(keyB, copy!.id))?.content).toBe('edit-B');
	});

	it('does NOT overwrite a newer remote node when Drive files.list is eventually consistent (stale list)', async () => {
		const remote = new InMemorySyncAdapter();
		const dbA = new VaultDb(`ec-a-${crypto.randomUUID()}`);
		const dbB = new VaultDb(`ec-b-${crypto.randomUUID()}`);
		const { meta, key: keyA } = await createVaultMeta('ec-pass', { iterations: 1000 });
		await dbA.putVaultMeta(meta);
		await dbB.putVaultMeta(meta);
		const keyB = await verifyAndUnlockVault(meta, 'ec-pass');

		const now = Date.now();
		const baseNode: NodeMeta = {
			id: 'ec1',
			parentId: null,
			order: 0,
			title: 'Nota EC',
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
		// B already uploaded a newer rev=3 to Drive
		await dbB.saveNodeMeta(keyB, { ...baseNode, rev: 3, updatedAt: now + 5000 }, true);
		await dbB.saveNodeBody(keyB, { id: 'ec1', content: 'version-nueva-en-Drive', updatedAt: now + 5000, rev: 3 }, true);
		await syncVault(dbB, keyB, remote, {});

		// A has an older rev=1 locally, AND Drive's files.list momentarily omits nodes/ec1.enc!
		await dbA.saveNodeMeta(keyA, { ...baseNode, rev: 1, updatedAt: now }, true);
		await dbA.saveNodeBody(keyA, { id: 'ec1', content: 'version-vieja-en-A', updatedAt: now, rev: 1 }, true);

		const origList = remote.listFiles.bind(remote);
		remote.listFiles = async () => (await origList()).filter((f) => f.path !== 'nodes/ec1.enc');

		const resA = await syncVault(dbA, keyA, remote, {});
		expect(resA.summary.conflicts).toBe(1);
		// Remote newer version must NOT have been silently overwritten with A's older version!
		expect((await dbA.getNodeBody(keyA, 'ec1'))?.content).toBe('version-nueva-en-Drive');
	});

	it('rejects remote bundles with forged purged/rev/id metadata (authenticated integrity check)', async () => {
		const remote = new InMemorySyncAdapter();
		const dbA = new VaultDb(`tamper-a-${crypto.randomUUID()}`);
		const dbB = new VaultDb(`tamper-b-${crypto.randomUUID()}`);
		const { meta, key: keyA } = await createVaultMeta('tamper-pass', { iterations: 1000 });
		await dbA.putVaultMeta(meta);
		await dbB.putVaultMeta(meta);
		const keyB = await verifyAndUnlockVault(meta, 'tamper-pass');

		const now = Date.now();
		await dbA.saveNodeMeta(
			keyA,
			{
				id: 't1',
				parentId: null,
				order: 0,
				title: 'Importante',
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
		await dbA.saveNodeBody(keyA, { id: 't1', content: 'secreto', updatedAt: now, rev: 1 }, true);
		await syncVault(dbA, keyA, remote, {});

		// Attacker with Drive access flips `purged: true` on the outer JSON without having the AES key
		const forged = JSON.parse(remote.getRawText('nodes/t1.enc')!) as Record<string, unknown>;
		forged.purged = true;
		await remote.putText('nodes/t1.enc', JSON.stringify(forged));

		await expect(syncVault(dbB, keyB, remote, {})).rejects.toThrow(/Integridad remota comprometida/);
	});

	it('Bug 2a: recreates Conflictos under a new ID after permanent purge (no orphans, no duplicates, even when A and B both conflict offline)', async () => {
		const remote = new InMemorySyncAdapter();
		const dbA = new VaultDb(`croot-purge-a-${crypto.randomUUID()}`);
		const dbB = new VaultDb(`croot-purge-b-${crypto.randomUUID()}`);
		const { meta, key: keyA } = await createVaultMeta('croot-pass', { iterations: 1000 });
		await dbA.putVaultMeta(meta);
		await dbB.putVaultMeta(meta);
		const keyB = await verifyAndUnlockVault(meta, 'croot-pass');

		const now = Date.now();
		for (const [id, title] of [
			['n1', 'Nota 1'],
			['n2', 'Nota 2'],
			['n3', 'Nota 3'],
		] as const) {
			await dbA.saveNodeMeta(
				keyA,
				{
					id,
					parentId: null,
					order: 0,
					title,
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
			await dbA.saveNodeBody(keyA, { id, content: 'base', updatedAt: now, rev: 1 }, true);
		}
		let sA = await syncVault(dbA, keyA, remote, {});
		let sB = await syncVault(dbB, keyB, remote, {});

		// Conflict #1 between A and B -> creates conflicts-root
		await dbA.saveNodeBody(keyA, { id: 'n1', content: 'n1-A', updatedAt: now + 2000, rev: 2 }, true);
		await dbB.saveNodeBody(keyB, { id: 'n1', content: 'n1-B', updatedAt: now + 1000, rev: 2 }, true);
		sA = await syncVault(dbA, keyA, remote, sA.syncedNodeRevs, { prevSyncedEtags: sA.syncedFileEtags });
		sB = await syncVault(dbB, keyB, remote, sB.syncedNodeRevs, { prevSyncedEtags: sB.syncedFileEtags });
		sA = await syncVault(dbA, keyA, remote, sA.syncedNodeRevs, { prevSyncedEtags: sA.syncedFileEtags });

		const firstRoot = (await dbB.getAllNodeMeta(keyB)).find((n) => n.title === 'Conflictos' && n.deletedAt === null);
		expect(firstRoot).toBeDefined();
		expect(firstRoot!.id).toBe('conflicts-root');

		// B deletes and permanently purges Conflictos + its children, then both sync
		const bMetas = await dbB.getAllNodeMeta(keyB);
		for (const n of bMetas) {
			if (n.id === firstRoot!.id || n.parentId === firstRoot!.id) {
				await dbB.purgeNodePermanently(n.id, true);
			}
		}
		sB = await syncVault(dbB, keyB, remote, sB.syncedNodeRevs, { prevSyncedEtags: sB.syncedFileEtags });
		sA = await syncVault(dbA, keyA, remote, sA.syncedNodeRevs, { prevSyncedEtags: sA.syncedFileEtags });

		expect((await dbA.getAllNodeMeta(keyA)).some((n) => n.title === 'Conflictos')).toBe(false);
		expect((await dbB.getAllNodeMeta(keyB)).some((n) => n.title === 'Conflictos')).toBe(false);

		// Conflict #2 on n2 -> both sync
		await dbA.saveNodeBody(keyA, { id: 'n2', content: 'n2-A', updatedAt: now + 5000, rev: 3 }, true);
		await dbB.saveNodeBody(keyB, { id: 'n2', content: 'n2-B', updatedAt: now + 4000, rev: 3 }, true);
		sB = await syncVault(dbB, keyB, remote, sB.syncedNodeRevs, { prevSyncedEtags: sB.syncedFileEtags });
		sA = await syncVault(dbA, keyA, remote, sA.syncedNodeRevs, { prevSyncedEtags: sA.syncedFileEtags });
		sB = await syncVault(dbB, keyB, remote, sB.syncedNodeRevs, { prevSyncedEtags: sB.syncedFileEtags });

		const checkSingleVisibleRoot = async (db: VaultDb, key: CryptoKey, expectedCopies: number) => {
			const all = await db.getAllNodeMeta(key);
			const activeRoots = all.filter((n) => n.deletedAt === null && n.parentId === null && n.title === 'Conflictos');
			expect(activeRoots).toHaveLength(1);
			expect(activeRoots[0].id).not.toBe('conflicts-root');
			const copies = all.filter(
				(n) => n.deletedAt === null && n.id !== activeRoots[0].id && n.title.includes('Conflicto'),
			);
			expect(copies.length).toBe(expectedCopies);
			for (const copy of copies) {
				expect(copy.parentId).toBe(activeRoots[0].id);
			}
		};

		await checkSingleVisibleRoot(dbA, keyA, 1);
		await checkSingleVisibleRoot(dbB, keyB, 1);

		// Now purge the new Conflictos root again, and make BOTH A and B hit offline conflicts independently
		const secondRootId = (await dbB.getAllNodeMeta(keyB)).find((n) => n.title === 'Conflictos' && n.deletedAt === null)!.id;
		for (const n of await dbB.getAllNodeMeta(keyB)) {
			if (n.id === secondRootId || n.parentId === secondRootId) {
				await dbB.purgeNodePermanently(n.id, true);
			}
		}
		sB = await syncVault(dbB, keyB, remote, sB.syncedNodeRevs, { prevSyncedEtags: sB.syncedFileEtags });
		sA = await syncVault(dbA, keyA, remote, sA.syncedNodeRevs, { prevSyncedEtags: sA.syncedFileEtags });

		// Simulate both A and B creating a conflict on n3 simultaneously
		await dbA.saveNodeBody(keyA, { id: 'n3', content: 'n3-A', updatedAt: now + 9000, rev: 4 }, true);
		await dbB.saveNodeBody(keyB, { id: 'n3', content: 'n3-B', updatedAt: now + 8000, rev: 4 }, true);
		sA = await syncVault(dbA, keyA, remote, sA.syncedNodeRevs, { prevSyncedEtags: sA.syncedFileEtags });
		sB = await syncVault(dbB, keyB, remote, sB.syncedNodeRevs, { prevSyncedEtags: sB.syncedFileEtags });
		sA = await syncVault(dbA, keyA, remote, sA.syncedNodeRevs, { prevSyncedEtags: sA.syncedFileEtags });

		await checkSingleVisibleRoot(dbA, keyA, 1);
		await checkSingleVisibleRoot(dbB, keyB, 1);
	});

	it('Bug 2b: restores a trashed Conflictos folder cleanly without duplicates on new conflict', async () => {
		const remote = new InMemorySyncAdapter();
		const dbA = new VaultDb(`croot-trash-a-${crypto.randomUUID()}`);
		const dbB = new VaultDb(`croot-trash-b-${crypto.randomUUID()}`);
		const { meta, key: keyA } = await createVaultMeta('croot-trash-pass', { iterations: 1000 });
		await dbA.putVaultMeta(meta);
		await dbB.putVaultMeta(meta);
		const keyB = await verifyAndUnlockVault(meta, 'croot-trash-pass');

		const now = Date.now();
		for (const id of ['t1', 't2']) {
			await dbA.saveNodeMeta(
				keyA,
				{
					id,
					parentId: null,
					order: 0,
					title: `Nota ${id}`,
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
			await dbA.saveNodeBody(keyA, { id, content: 'base', updatedAt: now, rev: 1 }, true);
		}
		let sA = await syncVault(dbA, keyA, remote, {});
		let sB = await syncVault(dbB, keyB, remote, {});

		// Conflict #1 creates Conflictos
		await dbA.saveNodeBody(keyA, { id: 't1', content: 't1-A', updatedAt: now + 2000, rev: 2 }, true);
		await dbB.saveNodeBody(keyB, { id: 't1', content: 't1-B', updatedAt: now + 1000, rev: 2 }, true);
		sA = await syncVault(dbA, keyA, remote, sA.syncedNodeRevs, { prevSyncedEtags: sA.syncedFileEtags });
		sB = await syncVault(dbB, keyB, remote, sB.syncedNodeRevs, { prevSyncedEtags: sB.syncedFileEtags });
		sA = await syncVault(dbA, keyA, remote, sA.syncedNodeRevs, { prevSyncedEtags: sA.syncedFileEtags });

		// Move Conflictos to trash in B (NOT purged) and sync both
		const rootB = (await dbB.getAllNodeMeta(keyB)).find((n) => n.title === 'Conflictos')!;
		await dbB.saveNodeMeta(keyB, { ...rootB, deletedAt: now + 3000, updatedAt: now + 3000, rev: rootB.rev + 1 }, true);
		sB = await syncVault(dbB, keyB, remote, sB.syncedNodeRevs, { prevSyncedEtags: sB.syncedFileEtags });
		sA = await syncVault(dbA, keyA, remote, sA.syncedNodeRevs, { prevSyncedEtags: sA.syncedFileEtags });

		// Conflict #2 on t2 -> Conflictos must be restored (deletedAt === null) with zero duplicates
		await dbA.saveNodeBody(keyA, { id: 't2', content: 't2-A', updatedAt: now + 5000, rev: 3 }, true);
		await dbB.saveNodeBody(keyB, { id: 't2', content: 't2-B', updatedAt: now + 4000, rev: 3 }, true);
		sB = await syncVault(dbB, keyB, remote, sB.syncedNodeRevs, { prevSyncedEtags: sB.syncedFileEtags });
		sA = await syncVault(dbA, keyA, remote, sA.syncedNodeRevs, { prevSyncedEtags: sA.syncedFileEtags });
		sB = await syncVault(dbB, keyB, remote, sB.syncedNodeRevs, { prevSyncedEtags: sB.syncedFileEtags });

		for (const [db, key] of [
			[dbA, keyA],
			[dbB, keyB],
		] as const) {
			const all = await db.getAllNodeMeta(key);
			const activeRoots = all.filter((n) => n.deletedAt === null && n.parentId === null && n.title === 'Conflictos');
			const trashedRoots = all.filter((n) => n.deletedAt !== null && n.title === 'Conflictos');
			expect(activeRoots).toHaveLength(1);
			expect(trashedRoots).toHaveLength(0);
			const t2Copy = all.find((n) => n.deletedAt === null && n.title.includes('t2') && n.title.includes('Conflicto'));
			expect(t2Copy).toBeDefined();
			expect(t2Copy!.parentId).toBe(activeRoots[0].id);
		}
	});

	it('Bug 2c: repairs already-orphaned conflict copies on VaultStore unlock and propagates on sync', async () => {
		const remote = new InMemorySyncAdapter();
		const dbA = new VaultDb(`croot-repair-a-${crypto.randomUUID()}`);
		const dbB = new VaultDb(`croot-repair-b-${crypto.randomUUID()}`);
		const { meta, key: keyA } = await createVaultMeta('croot-repair-pass', { iterations: 1000 });
		await dbA.putVaultMeta(meta);
		await dbB.putVaultMeta(meta);
		const keyB = await verifyAndUnlockVault(meta, 'croot-repair-pass');

		const now = Date.now();
		// Simulate broken state left by the old bug: conflicts-root is purged, orphan copy still points to it
		await dbA.saveNodeMeta(
			keyA,
			{
				id: 'conflicts-root',
				parentId: null,
				order: 0,
				title: 'Conflictos',
				icon: '⚠️',
				color: '#fbbf24',
				isReadOnly: false,
				isProtected: false,
				attachmentIds: [],
				createdAt: now,
				updatedAt: now,
				deletedAt: now,
				purged: true,
				rev: 2,
			},
			true,
		);
		await dbA.purgeNodePermanently('conflicts-root', true);
		await dbA.saveNodeMeta(
			keyA,
			{
				id: 'orphan-copy-1',
				parentId: 'conflicts-root',
				order: 0,
				title: 'Nota perdida (Conflicto 31/12/2026)',
				icon: null,
				color: null,
				isReadOnly: false,
				isProtected: false,
				attachmentIds: [],
				createdAt: now + 1000,
				updatedAt: now + 1000,
				deletedAt: null,
				rev: 1,
			},
			true,
		);
		await dbA.saveNodeBody(keyA, { id: 'orphan-copy-1', content: 'texto-rescatado', updatedAt: now + 1000, rev: 1 }, true);

		// Unlocking VaultStore must immediately repair the orphan into a new visible Conflictos root
		const storeA = new VaultStore(dbA);
		await storeA.init();
		await storeA.unlock('croot-repair-pass');

		const rootsA = storeA.nodes.filter((n) => n.parentId === null && n.title === 'Conflictos');
		expect(rootsA).toHaveLength(1);
		expect(rootsA[0].id).not.toBe('conflicts-root');
		const repairedA = storeA.nodes.find((n) => n.id === 'orphan-copy-1');
		expect(repairedA).toBeDefined();
		expect(repairedA!.parentId).toBe(rootsA[0].id);

		// Syncing propagates the repair to device B
		await storeA.syncWithAdapter(remote, {});
		await syncVault(dbB, keyB, remote, {});

		const allB = await dbB.getAllNodeMeta(keyB);
		const rootsB = allB.filter((n) => n.deletedAt === null && n.parentId === null && n.title === 'Conflictos');
		expect(rootsB).toHaveLength(1);
		expect(rootsB[0].id).toBe(rootsA[0].id);
		const repairedB = allB.find((n) => n.id === 'orphan-copy-1');
		expect(repairedB?.parentId).toBe(rootsB[0].id);
		expect((await dbB.getNodeBody(keyB, 'orphan-copy-1'))?.content).toBe('texto-rescatado');
	});

	it('never deletes or purges two user root notes titled "Conflictos" across lock/unlock and two-device sync', async () => {
		const origCreateObjectURL = URL.createObjectURL;
		const origRevokeObjectURL = URL.revokeObjectURL;
		URL.createObjectURL = vi.fn(() => `blob:mock-${crypto.randomUUID()}`);
		URL.revokeObjectURL = vi.fn();
		try {
			const remote = new InMemorySyncAdapter();
			const dbA = new VaultDb(`user-conf-a-${crypto.randomUUID()}`);
			const storeA = new VaultStore(dbA);
			await storeA.createVault('user-conf-pass');

			const noteA = await storeA.createNode(null, 'Nota A', { initialContent: 'texto-A' });
			const noteB = await storeA.createNode(null, 'Nota B', { initialContent: 'texto-B' });
			await storeA.selectNode(noteB.id);
			const attB = await storeA.addAttachment(
				noteB.id,
				new File(['bytes-adjunto-B'], 'notaB.txt', { type: 'text/plain' }),
			);
			await storeA.updateNodeMeta(noteB.id, { title: 'Conflictos' });
			await storeA.updateNodeMeta(noteA.id, { title: 'Conflictos' });
			await storeA.waitForPendingWrites();

			storeA.lock();
			await storeA.unlock('user-conf-pass');

			const rawA = await dbA.getRawNodeMetaRecord(noteA.id);
			const rawB = await dbA.getRawNodeMetaRecord(noteB.id);
			expect(rawA?.purged).toBeFalsy();
			expect(rawB?.purged).toBeFalsy();
			expect(storeA.nodes.some((n) => n.id === noteA.id)).toBe(true);
			expect(storeA.nodes.some((n) => n.id === noteB.id)).toBe(true);
			expect(await storeA.getNodeBodyText(noteA.id)).toBe('texto-A');
			expect(await storeA.getNodeBodyText(noteB.id)).toBe('texto-B');
			await storeA.selectNode(noteB.id);
			expect(storeA.selectedAttachments.map((a) => a.id)).toContain(attB.id);

			// Sync to a second device and confirm neither note is deleted/purged on either side
			const sA1 = await storeA.syncWithAdapter(remote, {});
			const dbB = new VaultDb(`user-conf-b-${crypto.randomUUID()}`);
			const storeB = new VaultStore(dbB);
			await storeB.importRemoteVaultMeta((await dbA.getVaultMeta())!);
			await storeB.unlock('user-conf-pass');
			await storeB.syncWithAdapter(remote, {});

			storeB.lock();
			await storeB.unlock('user-conf-pass');
			await storeB.syncWithAdapter(remote, {});
			await storeA.syncWithAdapter(remote, sA1.syncedNodeRevs, sA1.syncedFileEtags);

			for (const store of [storeA, storeB]) {
				expect(store.nodes.some((n) => n.id === noteA.id)).toBe(true);
				expect(store.nodes.some((n) => n.id === noteB.id)).toBe(true);
				expect(await store.getNodeBodyText(noteA.id)).toBe('texto-A');
				expect(await store.getNodeBodyText(noteB.id)).toBe('texto-B');
				await store.selectNode(noteB.id);
				expect(store.selectedAttachments.map((a) => a.id)).toContain(attB.id);
			}
		} finally {
			URL.createObjectURL = origCreateObjectURL;
			URL.revokeObjectURL = origRevokeObjectURL;
		}
	});

	it('ensureConflictsRoot never adopts an active or trashed user note titled "Conflictos"', async () => {
		const remote = new InMemorySyncAdapter();
		const dbA = new VaultDb(`adopt-a-${crypto.randomUUID()}`);
		const dbB = new VaultDb(`adopt-b-${crypto.randomUUID()}`);
		const { meta, key: keyA } = await createVaultMeta('adopt-pass', { iterations: 1000 });
		await dbA.putVaultMeta(meta);
		await dbB.putVaultMeta(meta);
		const keyB = await verifyAndUnlockVault(meta, 'adopt-pass');

		const now = Date.now();
		await dbA.saveNodeMeta(
			keyA,
			{
				id: 'user-active-conf',
				parentId: null,
				order: 0,
				title: 'Conflictos',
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
		await dbA.saveNodeBody(keyA, { id: 'user-active-conf', content: 'mi nota activa', updatedAt: now, rev: 1 }, true);

		await dbA.saveNodeMeta(
			keyA,
			{
				id: 'user-trashed-conf',
				parentId: null,
				order: 1,
				title: 'Conflictos',
				icon: null,
				color: null,
				isReadOnly: false,
				isProtected: false,
				attachmentIds: [],
				createdAt: now,
				updatedAt: now,
				deletedAt: now,
				rev: 2,
			},
			true,
		);
		await dbA.saveNodeBody(keyA, { id: 'user-trashed-conf', content: 'mi nota en papelera', updatedAt: now, rev: 2 }, true);

		await dbA.saveNodeMeta(
			keyA,
			{
				id: 'shared-note',
				parentId: null,
				order: 2,
				title: 'Compartida',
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
		await dbA.saveNodeBody(keyA, { id: 'shared-note', content: 'base', updatedAt: now, rev: 1 }, true);

		let sA = await syncVault(dbA, keyA, remote, {});
		let sB = await syncVault(dbB, keyB, remote, {});

		// Create a real conflict on shared-note
		await dbA.saveNodeBody(keyA, { id: 'shared-note', content: 'edit-A', updatedAt: now + 3000, rev: 2 }, true);
		await dbB.saveNodeBody(keyB, { id: 'shared-note', content: 'edit-B', updatedAt: now + 2000, rev: 2 }, true);
		sA = await syncVault(dbA, keyA, remote, sA.syncedNodeRevs, { prevSyncedEtags: sA.syncedFileEtags });
		sB = await syncVault(dbB, keyB, remote, sB.syncedNodeRevs, { prevSyncedEtags: sB.syncedFileEtags });

		const allB = await dbB.getAllNodeMeta(keyB);
		const conflictCopy = allB.find((n) => n.title.includes('Compartida') && n.title.includes('Conflicto'));
		expect(conflictCopy).toBeDefined();
		expect(conflictCopy!.parentId).toBe('conflicts-root');

		// User active and trashed notes must be completely untouched
		const userActive = allB.find((n) => n.id === 'user-active-conf');
		const userTrashed = allB.find((n) => n.id === 'user-trashed-conf');
		expect(userActive?.deletedAt).toBeNull();
		expect((await dbB.getNodeBody(keyB, 'user-active-conf'))?.content).toBe('mi nota activa');
		expect(userTrashed?.deletedAt).not.toBeNull();
		expect((await dbB.getNodeBody(keyB, 'user-trashed-conf'))?.content).toBe('mi nota en papelera');
	});

	it('repairConflictsHierarchy never purges duplicate system roots and preserves any with user text, attachments, or secrets', async () => {
		const defaultBody =
			'Esta rama guarda automáticamente copias de notas cuando se detectan ediciones simultáneas offline en distintos dispositivos, para que nunca pierdas información.';

		const makePair = async (prefix: string) => {
			const db = new VaultDb(`${prefix}-${crypto.randomUUID()}`);
			const { meta, key } = await createVaultMeta('dup-pass', { iterations: 1000 });
			await db.putVaultMeta(meta);
			const now = Date.now();
			const rootMeta = (id: string, order: number, attachmentIds: string[] = []): NodeMeta => ({
				id,
				parentId: null,
				order,
				title: 'Conflictos',
				icon: '⚠️',
				color: '#fbbf24',
				isReadOnly: false,
				isProtected: false,
				attachmentIds,
				createdAt: now,
				updatedAt: now,
				deletedAt: null,
				rev: 1,
			});
			await db.saveNodeMeta(key, rootMeta('conflicts-root-2', 1), true);
			await db.saveNodeBody(key, { id: 'conflicts-root-2', content: defaultBody, updatedAt: now, rev: 1 }, true);
			await db.saveNodeMeta(
				key,
				{
					id: 'child-1',
					parentId: 'conflicts-root',
					order: 0,
					title: 'Copia 1 (Conflicto 31/12/2026)',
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
			await db.saveNodeBody(key, { id: 'child-1', content: 'copia', updatedAt: now, rev: 1 }, true);
			return { db, key, now, rootMeta };
		};

		// i) Custom text on conflicts-root -> child moved, conflicts-root conserved active, 2nd run is no-op
		{
			const { db, key, now, rootMeta } = await makePair('dup-text');
			await db.saveNodeMeta(key, rootMeta('conflicts-root', 0), true);
			await db.saveNodeBody(key, { id: 'conflicts-root', content: 'notas propias', updatedAt: now, rev: 1 }, true);

			await repairConflictsHierarchy(db, key);
			expect((await db.getRawNodeMetaRecord('conflicts-root'))?.purged).toBeFalsy();
			const metas = await db.getAllNodeMeta(key);
			expect(metas.find((n) => n.id === 'child-1')?.parentId).toBe('conflicts-root-2');
			expect(metas.find((n) => n.id === 'conflicts-root')?.deletedAt).toBeNull();
			expect((await db.getNodeBody(key, 'conflicts-root'))?.content).toBe('notas propias');

			const second = await repairConflictsHierarchy(db, key);
			expect(second.repairedIds).toHaveLength(0);
			expect(second.touchedRoot).toBeNull();
		}

		// ii) Attachment on conflicts-root -> child moved, conflicts-root conserved active with attachment
		{
			const { db, key, now, rootMeta } = await makePair('dup-att');
			const attMeta: AttachmentMeta = {
				id: 'att-dup',
				nodeId: 'conflicts-root',
				name: 'evidencia.txt',
				mimeType: 'text/plain',
				size: 3,
				sha256: 'abc',
				createdAt: now,
			};
			await db.saveNodeMeta(key, rootMeta('conflicts-root', 0, ['att-dup']), true);
			await db.saveNodeBody(key, { id: 'conflicts-root', content: defaultBody, updatedAt: now, rev: 1 }, true);
			await db.saveAttachment(key, attMeta, new Uint8Array([1, 2, 3]), true);

			await repairConflictsHierarchy(db, key);
			expect((await db.getRawNodeMetaRecord('conflicts-root'))?.purged).toBeFalsy();
			const metas = await db.getAllNodeMeta(key);
			expect(metas.find((n) => n.id === 'child-1')?.parentId).toBe('conflicts-root-2');
			expect(metas.find((n) => n.id === 'conflicts-root')?.deletedAt).toBeNull();
			expect(await db.getAttachment(key, 'att-dup')).not.toBeNull();
		}

		// iii) Secret field on conflicts-root -> child moved, conflicts-root conserved active with secret
		{
			const { db, key, now, rootMeta } = await makePair('dup-sec');
			await db.saveNodeMeta(key, rootMeta('conflicts-root', 0), true);
			await db.saveNodeBody(
				key,
				{
					id: 'conflicts-root',
					content: defaultBody,
					secrets: [{ id: 's1', label: 'API', kind: 'password', value: 'shhh' }],
					updatedAt: now,
					rev: 1,
				},
				true,
			);

			await repairConflictsHierarchy(db, key);
			expect((await db.getRawNodeMetaRecord('conflicts-root'))?.purged).toBeFalsy();
			const metas = await db.getAllNodeMeta(key);
			expect(metas.find((n) => n.id === 'child-1')?.parentId).toBe('conflicts-root-2');
			expect(metas.find((n) => n.id === 'conflicts-root')?.deletedAt).toBeNull();
			expect((await db.getNodeBody(key, 'conflicts-root'))?.secrets?.[0].value).toBe('shhh');
		}

		// iv) Default unmodified body with no attachments/secrets -> child moved, conflicts-root soft-deleted (NEVER purged)
		{
			const { db, key, now, rootMeta } = await makePair('dup-empty');
			await db.saveNodeMeta(key, rootMeta('conflicts-root', 0), true);
			await db.saveNodeBody(key, { id: 'conflicts-root', content: defaultBody, updatedAt: now, rev: 1 }, true);

			await repairConflictsHierarchy(db, key);
			const rawDup = await db.getRawNodeMetaRecord('conflicts-root');
			expect(rawDup?.purged).toBeFalsy();
			expect(rawDup?.deleted).toBe(true);
			const metas = await db.getAllNodeMeta(key);
			expect(metas.find((n) => n.id === 'child-1')?.parentId).toBe('conflicts-root-2');
			expect(metas.find((n) => n.id === 'conflicts-root')?.deletedAt).not.toBeNull();
		}
	});
});
