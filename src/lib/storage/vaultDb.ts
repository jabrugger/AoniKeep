import { openDB, type DBSchema, type IDBPDatabase } from 'idb';
import { decryptBytes, decryptJson, encryptBytes, encryptJson } from '../crypto/vaultCrypto.js';
import type {
	AttachmentMeta,
	CalendarItem,
	NodeBody,
	NodeMeta,
	NodeRevision,
	StagedRemoteFile,
	StoredAttachmentRecord,
	StoredCalendarItemRecord,
	StoredNodeBodyRecord,
	StoredNodeMetaRecord,
	StoredNodeRevisionRecord,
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
	node_revisions: {
		key: string;
		value: StoredNodeRevisionRecord;
		indexes: { 'by-node': string; 'by-created': number };
	};
	calendar_items: {
		key: string;
		value: StoredCalendarItemRecord;
		indexes: { 'by-dirty': number };
	};
	sync_staging: {
		key: string;
		value: StagedRemoteFile;
	};
}

const DB_VERSION = 4;
const VAULT_META_KEY = 'default';

export class VaultDb {
	private dbPromise: Promise<IDBPDatabase<AoniKeepSchema>>;
	private dirtyListeners = new Set<() => void>();

	onDirtyStateChange(listener: () => void): () => void {
		this.dirtyListeners.add(listener);
		return () => {
			this.dirtyListeners.delete(listener);
		};
	}

	private notifyDirtyChanged(): void {
		for (const listener of this.dirtyListeners) {
			try {
				listener();
			} catch {
				// Ignore listener errors during dirty notifications
			}
		}
	}

	async countDirtyItems(): Promise<number> {
		const db = await this.dbPromise;
		const tx = db.transaction(
			['node_meta', 'node_body', 'attachments', 'calendar_items'],
			'readonly',
		);
		const [metas, bodies, atts, cals] = await Promise.all([
			tx.objectStore('node_meta').getAll(),
			tx.objectStore('node_body').getAll(),
			tx.objectStore('attachments').getAll(),
			tx.objectStore('calendar_items').getAll(),
			tx.done,
		]);
		const dirtyNodeIds = new Set<string>();
		for (const rec of metas) {
			if (rec.dirty) dirtyNodeIds.add(rec.id);
		}
		for (const rec of bodies) {
			if (rec.dirty) dirtyNodeIds.add(rec.id);
		}
		let dirtyAttachments = 0;
		for (const rec of atts) {
			if (rec.dirty) dirtyAttachments++;
		}
		let dirtyCalendar = 0;
		for (const rec of cals) {
			if (rec.dirty) dirtyCalendar++;
		}
		return dirtyNodeIds.size + dirtyAttachments + dirtyCalendar;
	}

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
				if (!db.objectStoreNames.contains('node_revisions')) {
					const store = db.createObjectStore('node_revisions', { keyPath: 'id' });
					store.createIndex('by-node', 'nodeId');
					store.createIndex('by-created', 'createdAt');
				}
				if (!db.objectStoreNames.contains('calendar_items')) {
					const store = db.createObjectStore('calendar_items', { keyPath: 'id' });
					store.createIndex('by-dirty', 'dirty');
				}
				if (!db.objectStoreNames.contains('sync_staging')) {
					db.createObjectStore('sync_staging', { keyPath: 'path' });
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
		const plain = JSON.parse(JSON.stringify(meta)) as VaultMeta;
		await db.put('vault_meta', plain, VAULT_META_KEY);
	}

	/**
	 * Loads and decrypts ONLY the lightweight tree metadata index in parallel.
	 * Note bodies stay untouched in IndexedDB until lazily requested.
	 */
	async getAllNodeMeta(key: CryptoKey): Promise<NodeMeta[]> {
		const db = await this.dbPromise;
		const records = await db.getAll('node_meta');
		const visible = records.filter((rec) => !rec.purged);
		// Quarantine any corrupted record instead of failing the entire vault unlock.
		const settled = await Promise.allSettled(
			visible.map((rec) => decryptJson<NodeMeta>(key, rec.envelope)),
		);
		const decrypted: NodeMeta[] = [];
		for (let i = 0; i < settled.length; i++) {
			const item = settled[i];
			if (item.status === 'fulfilled') {
				decrypted.push(item.value);
			} else {
				console.warn(`[AoniKeep] Nodo corrupto puesto en cuarentena: ${visible[i].id}`);
			}
		}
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
		this.notifyDirtyChanged();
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
		this.notifyDirtyChanged();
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
		this.notifyDirtyChanged();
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
		this.notifyDirtyChanged();
	}

	async getAttachment(
		key: CryptoKey,
		id: string,
	): Promise<{ meta: AttachmentMeta; bytes: Uint8Array<ArrayBuffer> } | null> {
		const db = await this.dbPromise;
		const record = await db.get('attachments', id);
		if (!record || record.deleted) return null;
		const [meta, bytes] = await Promise.all([
			decryptJson<AttachmentMeta>(key, record.metaEnvelope),
			decryptBytes(key, record.iv, record.ciphertext),
		]);
		return { meta, bytes };
	}

	async getAttachmentMetasByNode(key: CryptoKey, nodeId: string): Promise<AttachmentMeta[]> {
		const db = await this.dbPromise;
		const records = await db.getAllFromIndex('attachments', 'by-node', nodeId);
		const active = records.filter((rec) => !rec.deleted);
		return Promise.all(active.map((rec) => decryptJson<AttachmentMeta>(key, rec.metaEnvelope)));
	}

	async markAttachmentDeleted(id: string): Promise<void> {
		const db = await this.dbPromise;
		const existing = await db.get('attachments', id);
		if (!existing) return;
		await db.put('attachments', {
			...existing,
			ciphertext: new ArrayBuffer(0),
			updatedAt: Date.now(),
			dirty: true,
			deleted: true,
		});
		this.notifyDirtyChanged();
	}

	async deleteAttachment(id: string): Promise<void> {
		const db = await this.dbPromise;
		await db.delete('attachments', id);
		this.notifyDirtyChanged();
	}

	/** Raw encrypted record accessors used by SyncEngine (zero plaintext touched during push/pull). */
	async getAllRawNodeMetaRecords(): Promise<StoredNodeMetaRecord[]> {
		const db = await this.dbPromise;
		return db.getAll('node_meta');
	}

	async getRawNodeMetaRecord(id: string): Promise<StoredNodeMetaRecord | undefined> {
		const db = await this.dbPromise;
		return db.get('node_meta', id);
	}

	async getRawNodeBodyRecord(id: string): Promise<StoredNodeBodyRecord | undefined> {
		const db = await this.dbPromise;
		return db.get('node_body', id);
	}

	async putRawNodeMetaRecord(record: StoredNodeMetaRecord): Promise<void> {
		const db = await this.dbPromise;
		await db.put('node_meta', record);
		this.notifyDirtyChanged();
	}

	async putRawNodeBodyRecord(record: StoredNodeBodyRecord): Promise<void> {
		const db = await this.dbPromise;
		await db.put('node_body', record);
		this.notifyDirtyChanged();
	}

	async getAllRawAttachmentRecords(): Promise<StoredAttachmentRecord[]> {
		const db = await this.dbPromise;
		return db.getAll('attachments');
	}

	async getRawAttachmentRecord(id: string): Promise<StoredAttachmentRecord | undefined> {
		const db = await this.dbPromise;
		return db.get('attachments', id);
	}

	async putRawAttachmentRecord(record: StoredAttachmentRecord): Promise<void> {
		const db = await this.dbPromise;
		await db.put('attachments', record);
		this.notifyDirtyChanged();
	}

	async saveNodeRevision(key: CryptoKey, revision: NodeRevision): Promise<void> {
		const envelope = await encryptJson(key, revision);
		const record: StoredNodeRevisionRecord = {
			id: revision.id,
			nodeId: revision.nodeId,
			envelope,
			createdAt: revision.createdAt,
		};
		const db = await this.dbPromise;
		await db.put('node_revisions', record);
	}

	async getNodeRevisions(key: CryptoKey, nodeId: string): Promise<NodeRevision[]> {
		const db = await this.dbPromise;
		const records = await db.getAllFromIndex('node_revisions', 'by-node', nodeId);
		const decrypted = await Promise.all(
			records.map((rec) => decryptJson<NodeRevision>(key, rec.envelope)),
		);
		return decrypted.sort((a, b) => b.createdAt - a.createdAt);
	}

	async getRecentRevisions(key: CryptoKey, limit = 100): Promise<NodeRevision[]> {
		const db = await this.dbPromise;
		const records = await db.getAll('node_revisions');
		records.sort((a, b) => b.createdAt - a.createdAt);
		const slice = records.slice(0, limit);
		return Promise.all(slice.map((rec) => decryptJson<NodeRevision>(key, rec.envelope)));
	}

	async deleteNodeRevision(id: string): Promise<void> {
		const db = await this.dbPromise;
		await db.delete('node_revisions', id);
	}

	async purgeNodePermanently(nodeId: string, dirty = true): Promise<void> {
		const db = await this.dbPromise;
		const [existingMeta, atts, revs] = await Promise.all([
			db.get('node_meta', nodeId),
			db.getAllFromIndex('attachments', 'by-node', nodeId),
			db.getAllKeysFromIndex('node_revisions', 'by-node', nodeId),
		]);
		const now = Date.now();
		const tx = db.transaction(['node_meta', 'node_body', 'attachments', 'node_revisions'], 'readwrite');
		const ops: Promise<unknown>[] = [
			tx.objectStore('node_body').delete(nodeId),
			// Convert node's attachments into tombstones so SyncEngine removes them remotely too!
			...atts.map((att) =>
				tx.objectStore('attachments').put({
					...att,
					ciphertext: new ArrayBuffer(0),
					iv: '',
					updatedAt: now,
					dirty,
					deleted: true,
				}),
			),
			...revs.map((k) => tx.objectStore('node_revisions').delete(k)),
		];
		if (existingMeta) {
			ops.push(
				tx.objectStore('node_meta').put({
					...existingMeta,
					updatedAt: now,
					dirty,
					deleted: true,
					purged: true,
				}),
			);
		}
		await Promise.all([...ops, tx.done]);
		this.notifyDirtyChanged();
	}

	async getAllCalendarItems(key: CryptoKey): Promise<CalendarItem[]> {
		const db = await this.dbPromise;
		const records = await db.getAll('calendar_items');
		const settled = await Promise.allSettled(
			records.map((rec) => decryptJson<CalendarItem>(key, rec.envelope)),
		);
		const decrypted: CalendarItem[] = [];
		for (let i = 0; i < settled.length; i++) {
			const item = settled[i];
			if (item.status === 'fulfilled') {
				decrypted.push(item.value);
			} else {
				console.warn(`[AoniKeep] Evento de calendario corrupto omitido: ${records[i].id}`);
			}
		}
		return decrypted;
	}

	async saveCalendarItem(key: CryptoKey, item: CalendarItem, dirty = true): Promise<void> {
		const envelope = await encryptJson(key, item);
		const record: StoredCalendarItemRecord = {
			id: item.id,
			envelope,
			updatedAt: item.updatedAt,
			dirty,
			deleted: item.deletedAt !== null,
		};
		const db = await this.dbPromise;
		await db.put('calendar_items', record);
		this.notifyDirtyChanged();
	}

	async getAllRawCalendarRecords(): Promise<StoredCalendarItemRecord[]> {
		const db = await this.dbPromise;
		return db.getAll('calendar_items');
	}

	async putRawCalendarRecord(record: StoredCalendarItemRecord): Promise<void> {
		const db = await this.dbPromise;
		await db.put('calendar_items', record);
		this.notifyDirtyChanged();
	}

	async markCalendarClean(id: string): Promise<void> {
		const db = await this.dbPromise;
		const rec = await db.get('calendar_items', id);
		if (rec && rec.dirty) {
			await db.put('calendar_items', { ...rec, dirty: false });
			this.notifyDirtyChanged();
		}
	}

	/**
	 * Re-encrypts every encrypted record across all object stores from `oldKey` to `newKey`
	 * in memory first, then commits all stores + `nextMeta` in a SINGLE atomic IndexedDB transaction.
	 * If anything fails before commit, the local vault remains 100% untouched on `oldKey`.
	 */
	async reencryptAllRecords(
		oldKey: CryptoKey,
		newKey: CryptoKey,
		nextMeta: VaultMeta,
		options?: { preserveDirty?: boolean },
	): Promise<{
		nodeCount: number;
		attachmentCount: number;
		revisionCount: number;
		calendarCount: number;
	}> {
		const preserveDirty = Boolean(options?.preserveDirty);
		const nextDirty = (recDirty: boolean) => (preserveDirty ? recDirty : true);
		const db = await this.dbPromise;
		const [rawMetas, rawBodies, rawAtts, rawRevs, rawCal] = await Promise.all([
			db.getAll('node_meta'),
			db.getAll('node_body'),
			db.getAll('attachments'),
			db.getAll('node_revisions'),
			db.getAll('calendar_items'),
		]);

		const nextMetas: StoredNodeMetaRecord[] = [];
		for (const rec of rawMetas) {
			try {
				const plain = await decryptJson<NodeMeta>(oldKey, rec.envelope);
				const envelope = await encryptJson(newKey, plain);
				nextMetas.push({ ...rec, envelope, dirty: nextDirty(rec.dirty) });
			} catch {
				console.warn(`[AoniKeep] Nodo corrupto omitido durante rotación de llaves: ${rec.id}`);
			}
		}

		const nextBodies: StoredNodeBodyRecord[] = [];
		for (const rec of rawBodies) {
			try {
				const plain = await decryptJson<NodeBody>(oldKey, rec.envelope);
				const envelope = await encryptJson(newKey, plain);
				nextBodies.push({ ...rec, envelope, dirty: nextDirty(rec.dirty) });
			} catch {
				console.warn(`[AoniKeep] Cuerpo corrupto omitido durante rotación de llaves: ${rec.id}`);
			}
		}

		const nextAtts: StoredAttachmentRecord[] = [];
		for (const rec of rawAtts) {
			try {
				const plainMeta = await decryptJson<AttachmentMeta>(oldKey, rec.metaEnvelope);
				const metaEnvelope = await encryptJson(newKey, plainMeta);
				if (rec.deleted) {
					nextAtts.push({
						...rec,
						metaEnvelope,
						iv: '',
						ciphertext: new ArrayBuffer(0),
						dirty: nextDirty(rec.dirty),
					});
				} else {
					const plainBytes = await decryptBytes(oldKey, rec.iv, rec.ciphertext);
					const enc = await encryptBytes(newKey, plainBytes);
					nextAtts.push({
						...rec,
						metaEnvelope,
						iv: enc.iv,
						ciphertext: enc.ciphertext,
						dirty: nextDirty(rec.dirty),
					});
				}
			} catch {
				console.warn(`[AoniKeep] Adjunto corrupto omitido durante rotación de llaves: ${rec.id}`);
			}
		}

		const nextRevs: StoredNodeRevisionRecord[] = [];
		for (const rec of rawRevs) {
			try {
				const plain = await decryptJson<NodeRevision>(oldKey, rec.envelope);
				const envelope = await encryptJson(newKey, plain);
				nextRevs.push({ ...rec, envelope });
			} catch {
				console.warn(`[AoniKeep] Revisión corrupta omitida durante rotación de llaves: ${rec.id}`);
			}
		}

		const nextCal: StoredCalendarItemRecord[] = [];
		for (const rec of rawCal) {
			try {
				const plain = await decryptJson<CalendarItem>(oldKey, rec.envelope);
				const envelope = await encryptJson(newKey, plain);
				nextCal.push({ ...rec, envelope, dirty: nextDirty(rec.dirty) });
			} catch {
				console.warn(`[AoniKeep] Evento corrupto omitido durante rotación de llaves: ${rec.id}`);
			}
		}

		const plainMeta = JSON.parse(JSON.stringify(nextMeta)) as VaultMeta;
		const tx = db.transaction(
			['vault_meta', 'node_meta', 'node_body', 'attachments', 'node_revisions', 'calendar_items'],
			'readwrite',
		);

		const ops: Promise<unknown>[] = [
			tx.objectStore('vault_meta').put(plainMeta, VAULT_META_KEY),
			...nextMetas.map((r) => tx.objectStore('node_meta').put(r)),
			...nextBodies.map((r) => tx.objectStore('node_body').put(r)),
			...nextAtts.map((r) => tx.objectStore('attachments').put(r)),
			...nextRevs.map((r) => tx.objectStore('node_revisions').put(r)),
			...nextCal.map((r) => tx.objectStore('calendar_items').put(r)),
		];
		await Promise.all([...ops, tx.done]);
		this.notifyDirtyChanged();

		return {
			nodeCount: nextMetas.length,
			attachmentCount: nextAtts.length,
			revisionCount: nextRevs.length,
			calendarCount: nextCal.length,
		};
	}

	async putStagedRemoteFile(record: StagedRemoteFile): Promise<void> {
		const db = await this.dbPromise;
		await db.put('sync_staging', record);
	}

	async getAllStagedRemoteFiles(): Promise<StagedRemoteFile[]> {
		const db = await this.dbPromise;
		return db.getAll('sync_staging');
	}

	async deleteStagedRemoteFile(path: string): Promise<void> {
		const db = await this.dbPromise;
		await db.delete('sync_staging', path);
	}

	async clearStagedRemoteFiles(): Promise<void> {
		const db = await this.dbPromise;
		await db.clear('sync_staging');
	}

	async countStagedRemoteFiles(): Promise<number> {
		const db = await this.dbPromise;
		return db.count('sync_staging');
	}

	async clearAll(): Promise<void> {
		const db = await this.dbPromise;
		const tx = db.transaction(
			[
				'vault_meta',
				'node_meta',
				'node_body',
				'attachments',
				'node_revisions',
				'calendar_items',
				'sync_staging',
			],
			'readwrite',
		);
		await Promise.all([
			tx.objectStore('vault_meta').clear(),
			tx.objectStore('node_meta').clear(),
			tx.objectStore('node_body').clear(),
			tx.objectStore('attachments').clear(),
			tx.objectStore('node_revisions').clear(),
			tx.objectStore('calendar_items').clear(),
			tx.objectStore('sync_staging').clear(),
			tx.done,
		]);
		this.notifyDirtyChanged();
	}
}
