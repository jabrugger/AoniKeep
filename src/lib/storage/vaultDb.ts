import { openDB, type DBSchema, type IDBPDatabase } from 'idb';
import { decryptBytes, decryptJson, encryptBytes, encryptJson } from '../crypto/vaultCrypto.js';
import type {
	AttachmentMeta,
	NodeBody,
	NodeMeta,
	StoredAttachmentRecord,
	StoredNodeBodyRecord,
	StoredNodeMetaRecord,
	VaultMeta,
} from '../types.js';

interface AoniKeepSchema extends DBSchema {
	vault_meta: {
		key: string;
		value: VaultMeta;
	};
	node_meta: {
		key: string;
		value: StoredNodeMetaRecord;
		indexes: { 'by-dirty': number };
	};
	node_body: {
		key: string;
		value: StoredNodeBodyRecord;
	};
	attachments: {
		key: string;
		value: StoredAttachmentRecord;
		indexes: { 'by-node': string };
	};
}

const DB_VERSION = 1;
const VAULT_META_KEY = 'default';

export class VaultDb {
	private dbPromise: Promise<IDBPDatabase<AoniKeepSchema>>;

	constructor(dbName = 'aonikeep-vault') {
		this.dbPromise = openDB<AoniKeepSchema>(dbName, DB_VERSION, {
			upgrade(db) {
				if (!db.objectStoreNames.contains('vault_meta')) {
					db.createObjectStore('vault_meta');
				}
				if (!db.objectStoreNames.contains('node_meta')) {
					const store = db.createObjectStore('node_meta', { keyPath: 'id' });
					store.createIndex('by-dirty', 'dirty');
				}
				if (!db.objectStoreNames.contains('node_body')) {
					db.createObjectStore('node_body', { keyPath: 'id' });
				}
				if (!db.objectStoreNames.contains('attachments')) {
					const store = db.createObjectStore('attachments', { keyPath: 'id' });
					store.createIndex('by-node', 'nodeId');
				}
			},
		});
	}

	async close(): Promise<void> {
		const db = await this.dbPromise;
		db.close();
	}

	async getVaultMeta(): Promise<VaultMeta | undefined> {
		const db = await this.dbPromise;
		return db.get('vault_meta', VAULT_META_KEY);
	}

	async putVaultMeta(meta: VaultMeta): Promise<void> {
		const db = await this.dbPromise;
		await db.put('vault_meta', meta, VAULT_META_KEY);
	}

	/**
	 * Loads and decrypts ONLY the lightweight tree metadata index in parallel.
	 * Note bodies stay untouched in IndexedDB until lazily requested.
	 */
	async getAllNodeMeta(key: CryptoKey): Promise<NodeMeta[]> {
		const db = await this.dbPromise;
		const records = await db.getAll('node_meta');
		const decrypted = await Promise.all(
			records.map((rec) => decryptJson<NodeMeta>(key, rec.envelope)),
		);
		return decrypted;
	}

	async saveNodeMeta(key: CryptoKey, meta: NodeMeta, dirty = true): Promise<void> {
		const envelope = await encryptJson(key, meta);
		const record: StoredNodeMetaRecord = {
			id: meta.id,
			envelope,
			updatedAt: meta.updatedAt,
			dirty,
			deleted: meta.deletedAt !== null,
		};
		const db = await this.dbPromise;
		await db.put('node_meta', record);
	}

	async saveNodeMetaBatch(key: CryptoKey, metas: NodeMeta[], dirty = true): Promise<void> {
		const records = await Promise.all(
			metas.map(async (meta): Promise<StoredNodeMetaRecord> => ({
				id: meta.id,
				envelope: await encryptJson(key, meta),
				updatedAt: meta.updatedAt,
				dirty,
				deleted: meta.deletedAt !== null,
			})),
		);
		const db = await this.dbPromise;
		const tx = db.transaction('node_meta', 'readwrite');
		await Promise.all([...records.map((rec) => tx.store.put(rec)), tx.done]);
	}

	async getNodeBody(key: CryptoKey, id: string): Promise<NodeBody | null> {
		const db = await this.dbPromise;
		const record = await db.get('node_body', id);
		if (!record) return null;
		return decryptJson<NodeBody>(key, record.envelope);
	}

	async saveNodeBody(key: CryptoKey, body: NodeBody, dirty = true): Promise<void> {
		const envelope = await encryptJson(key, body);
		const record: StoredNodeBodyRecord = {
			id: body.id,
			envelope,
			updatedAt: body.updatedAt,
			dirty,
		};
		const db = await this.dbPromise;
		await db.put('node_body', record);
	}

	async saveAttachment(
		key: CryptoKey,
		meta: AttachmentMeta,
		bytes: Uint8Array<ArrayBuffer>,
		dirty = true,
	): Promise<void> {
		const [metaEnvelope, encrypted] = await Promise.all([
			encryptJson(key, meta),
			encryptBytes(key, bytes),
		]);
		const record: StoredAttachmentRecord = {
			id: meta.id,
			nodeId: meta.nodeId,
			metaEnvelope,
			iv: encrypted.iv,
			ciphertext: encrypted.ciphertext,
			updatedAt: meta.createdAt,
			dirty,
		};
		const db = await this.dbPromise;
		await db.put('attachments', record);
	}

	async getAttachment(
		key: CryptoKey,
		id: string,
	): Promise<{ meta: AttachmentMeta; bytes: Uint8Array<ArrayBuffer> } | null> {
		const db = await this.dbPromise;
		const record = await db.get('attachments', id);
		if (!record) return null;
		const [meta, bytes] = await Promise.all([
			decryptJson<AttachmentMeta>(key, record.metaEnvelope),
			decryptBytes(key, record.iv, record.ciphertext),
		]);
		return { meta, bytes };
	}

	async getAttachmentMetasByNode(key: CryptoKey, nodeId: string): Promise<AttachmentMeta[]> {
		const db = await this.dbPromise;
		const records = await db.getAllFromIndex('attachments', 'by-node', nodeId);
		return Promise.all(records.map((rec) => decryptJson<AttachmentMeta>(key, rec.metaEnvelope)));
	}

	async deleteAttachment(id: string): Promise<void> {
		const db = await this.dbPromise;
		await db.delete('attachments', id);
	}

	async clearAll(): Promise<void> {
		const db = await this.dbPromise;
		const tx = db.transaction(['vault_meta', 'node_meta', 'node_body', 'attachments'], 'readwrite');
		await Promise.all([
			tx.objectStore('vault_meta').clear(),
			tx.objectStore('node_meta').clear(),
			tx.objectStore('node_body').clear(),
			tx.objectStore('attachments').clear(),
			tx.done,
		]);
	}
}
