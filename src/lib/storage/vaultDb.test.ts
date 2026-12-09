import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it } from 'vitest';
import { createVaultMeta } from '../crypto/vaultCrypto.js';
import type { AttachmentMeta, NodeBody, NodeMeta } from '../types.js';
import { VaultDb } from './vaultDb.js';

let dbsToClose: VaultDb[] = [];

afterEach(async () => {
	for (const db of dbsToClose) {
		await db.close();
	}
	dbsToClose = [];
});

function createTestDb(): VaultDb {
	const db = new VaultDb(`aonikeep-test-${crypto.randomUUID()}`);
	dbsToClose.push(db);
	return db;
}

describe('VaultDb', () => {
	it('stores and retrieves encrypted node metadata and lazy node bodies separately', async () => {
		const db = createTestDb();
		const { meta, key } = await createVaultMeta('test-master', { iterations: 1000 });
		await db.putVaultMeta(meta);

		const loadedVault = await db.getVaultMeta();
		expect(loadedVault?.vaultId).toBe(meta.vaultId);

		const now = Date.now();
		const nodeMeta: NodeMeta = {
			id: 'node-1',
			parentId: null,
			order: 0,
			title: 'Mi primera nota',
			icon: '📝',
			color: '#38bdf8',
			isReadOnly: false,
			isProtected: true,
			attachmentIds: [],
			createdAt: now,
			updatedAt: now,
			deletedAt: null,
			rev: 1,
		};
		const nodeBody: NodeBody = {
			id: 'node-1',
			content: '# Hola\n\nContenido confidencial.',
			updatedAt: now,
			rev: 1,
		};

		await db.saveNodeMeta(key, nodeMeta);
		await db.saveNodeBody(key, nodeBody);

		const allMetas = await db.getAllNodeMeta(key);
		expect(allMetas).toHaveLength(1);
		expect(allMetas[0]).toEqual(nodeMeta);

		const loadedBody = await db.getNodeBody(key, 'node-1');
		expect(loadedBody).toEqual(nodeBody);
		expect(await db.getNodeBody(key, 'missing')).toBeNull();
	});

	it('stores and decrypts binary attachments cleanly', async () => {
		const db = createTestDb();
		const { key } = await createVaultMeta('att-pass', { iterations: 1000 });

		const bytes = new Uint8Array(new ArrayBuffer(4));
		bytes.set([137, 80, 78, 71]);
		const attMeta: AttachmentMeta = {
			id: 'att-1',
			nodeId: 'node-1',
			name: 'diagrama.png',
			mimeType: 'image/png',
			size: 4,
			sha256: 'deadbeef',
			createdAt: Date.now(),
		};

		await db.saveAttachment(key, attMeta, bytes);
		const loaded = await db.getAttachment(key, 'att-1');
		expect(loaded?.meta).toEqual(attMeta);
		expect(Array.from(loaded!.bytes)).toEqual([137, 80, 78, 71]);

		const metas = await db.getAttachmentMetasByNode(key, 'node-1');
		expect(metas).toEqual([attMeta]);

		await db.deleteAttachment('att-1');
		expect(await db.getAttachment(key, 'att-1')).toBeNull();
	});

	it('quarantines a corrupted node_meta record without blocking unlock of healthy nodes', async () => {
		const db = createTestDb();
		const { key } = await createVaultMeta('quarantine-pass', { iterations: 1000 });
		const now = Date.now();
		await db.saveNodeMeta(key, {
			id: 'healthy',
			parentId: null,
			order: 0,
			title: 'Sana',
			icon: null,
			color: null,
			isReadOnly: false,
			isProtected: false,
			attachmentIds: [],
			createdAt: now,
			updatedAt: now,
			deletedAt: null,
			rev: 1,
		});
		// Inject a corrupted encrypted record directly
		await db.putRawNodeMetaRecord({
			id: 'corrupt',
			envelope: { v: 1, iv: 'AAAAAAAAAAAAAAAA', ct: 'BADDATA===' },
			updatedAt: now,
			dirty: false,
			deleted: false,
		});

		const loaded = await db.getAllNodeMeta(key);
		expect(loaded.map((n) => n.id)).toEqual(['healthy']);
	});
});
