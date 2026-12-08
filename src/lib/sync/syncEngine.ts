import { base64ToBytes, bytesToBase64, decryptJson, encryptJson } from '../crypto/vaultCrypto.js';
import type { VaultDb } from '../storage/vaultDb.js';
import type { NodeBody, NodeMeta, StoredAttachmentRecord, VaultMeta } from '../types.js';
import type {
	RemoteAttachmentBundle,
	RemoteFileMeta,
	RemoteNodeBundle,
	SyncAdapter,
	SyncSummary,
} from './types.js';

const VAULT_META_PATH = 'vault.meta.json';
const NODE_PREFIX = 'nodes/';
const NODE_SUFFIX = '.enc';
const BLOB_PREFIX = 'blobs/';
const BLOB_SUFFIX = '.enc';
const CONFLICTS_TITLE = 'Conflictos';

function nodePath(id: string): string {
	return `${NODE_PREFIX}${id}${NODE_SUFFIX}`;
}

function blobPath(id: string): string {
	return `${BLOB_PREFIX}${id}${BLOB_SUFFIX}`;
}

function parseIdFromPath(path: string, prefix: string, suffix: string): string | null {
	if (!path.startsWith(prefix) || !path.endsWith(suffix)) return null;
	return path.slice(prefix.length, path.length - suffix.length) || null;
}

async function ensureConflictsRoot(db: VaultDb, key: CryptoKey): Promise<NodeMeta> {
	const allMetas = await db.getAllNodeMeta(key);
	const existing = allMetas.find(
		(n) => n.deletedAt === null && n.parentId === null && n.title === CONFLICTS_TITLE,
	);
	if (existing) return existing;

	const now = Date.now();
	const roots = allMetas.filter((n) => n.deletedAt === null && n.parentId === null);
	const maxOrder = roots.reduce((max, n) => Math.max(max, n.order), -1);

	const conflictRoot: NodeMeta = {
		id: globalThis.crypto.randomUUID(),
		parentId: null,
		order: maxOrder + 1,
		title: CONFLICTS_TITLE,
		icon: '⚠️',
		color: '#fbbf24',
		isReadOnly: false,
		isProtected: false,
		attachmentIds: [],
		createdAt: now,
		updatedAt: now,
		deletedAt: null,
		rev: 1,
	};
	const body: NodeBody = {
		id: conflictRoot.id,
		content:
			'Esta rama guarda automáticamente copias de notas cuando se detectan ediciones simultáneas offline en distintos dispositivos, para que nunca pierdas información.',
		updatedAt: now,
		rev: 1,
	};

	await Promise.all([
		db.saveNodeMeta(key, conflictRoot, true),
		db.saveNodeBody(key, body, true),
	]);
	return conflictRoot;
}

export async function syncVault(
	db: VaultDb,
	key: CryptoKey,
	adapter: SyncAdapter,
	prevSyncedRevs: Record<string, number>,
): Promise<{ summary: SyncSummary; syncedNodeRevs: Record<string, number> }> {
	if (!adapter.isConnected()) {
		throw new Error('El servicio de sincronización no está conectado.');
	}

	const localVaultMeta = await db.getVaultMeta();
	if (!localVaultMeta) {
		throw new Error('No hay bóveda inicializada en este contenedor.');
	}

	const syncedNodeRevs: Record<string, number> = { ...prevSyncedRevs };
	const summary: SyncSummary = {
		pushedNodes: 0,
		pulledNodes: 0,
		conflicts: 0,
		pushedBlobs: 0,
		pulledBlobs: 0,
		timestamp: Date.now(),
	};

	// 1. Verify or upload vault.meta.json (NEVER upload local short PIN hash to cloud!)
	const remoteVaultRaw = await adapter.getText(VAULT_META_PATH);
	if (!remoteVaultRaw) {
		const sanitizedMeta: VaultMeta = {
			...localVaultMeta,
			protectedPinSalt: null,
			protectedPinHash: null,
		};
		await adapter.putText(VAULT_META_PATH, JSON.stringify(sanitizedMeta));
	} else {
		const remoteVault = JSON.parse(remoteVaultRaw) as VaultMeta;
		if (remoteVault.vaultId !== localVaultMeta.vaultId) {
			throw new Error(
				'La carpeta remota pertenece a otro contenedor (vaultId distinto). Usá una carpeta separada por contenedor.',
			);
		}
	}

	// 2. List remote files
	const remoteFiles = await adapter.listFiles();
	const remoteNodeFiles = new Map<string, RemoteFileMeta>();
	const remoteBlobFiles = new Map<string, RemoteFileMeta>();
	for (const file of remoteFiles) {
		const nid = parseIdFromPath(file.path, NODE_PREFIX, NODE_SUFFIX);
		if (nid) remoteNodeFiles.set(nid, file);
		const bid = parseIdFromPath(file.path, BLOB_PREFIX, BLOB_SUFFIX);
		if (bid) remoteBlobFiles.set(bid, file);
	}

	// 3. Load local raw encrypted node records
	const localMetaRecords = await db.getAllRawNodeMetaRecords();
	const localMetaMap = new Map(localMetaRecords.map((r) => [r.id, r]));

	const allNodeIds = new Set<string>([...localMetaMap.keys(), ...remoteNodeFiles.keys()]);

	const pushLocalNode = async (id: string, forceRev?: number): Promise<void> => {
		const metaRec = await db.getRawNodeMetaRecord(id);
		if (!metaRec) return;
		const bodyRec = metaRec.purged ? undefined : await db.getRawNodeBodyRecord(id);
		const snapshotMetaIv = metaRec.envelope.iv;
		const snapshotBodyIv = bodyRec?.envelope.iv ?? null;

		const metaObj = await decryptJson<NodeMeta>(key, metaRec.envelope);
		const bodyObj = bodyRec ? await decryptJson<NodeBody>(key, bodyRec.envelope) : null;

		const minNextRev = (syncedNodeRevs[id] ?? 0) + 1;
		const effectiveRev = forceRev ?? Math.max(metaObj.rev, bodyObj?.rev ?? 0, minNextRev);
		let metaEnvelope = metaRec.envelope;
		if (effectiveRev !== metaObj.rev) {
			metaObj.rev = effectiveRev;
			metaEnvelope = await encryptJson(key, metaObj);
		}

		const bundle: RemoteNodeBundle = {
			version: 1,
			id,
			rev: effectiveRev,
			updatedAt: Math.max(metaRec.updatedAt, bodyRec?.updatedAt ?? 0),
			deleted: metaRec.deleted,
			purged: Boolean(metaRec.purged),
			metaEnvelope,
			bodyEnvelope: metaRec.purged ? null : (bodyRec?.envelope ?? null),
		};
		await adapter.putText(nodePath(id), JSON.stringify(bundle));

		// Optimistic CAS: only clear dirty if user did NOT edit this node while upload was in flight!
		const latestMeta = await db.getRawNodeMetaRecord(id);
		const metaUnchanged = latestMeta && latestMeta.envelope.iv === snapshotMetaIv;
		if (metaUnchanged) {
			await db.putRawNodeMetaRecord({ ...latestMeta, envelope: metaEnvelope, dirty: false });
		}

		let bodyUnchanged = true;
		if (bodyRec && snapshotBodyIv) {
			const latestBody = await db.getRawNodeBodyRecord(id);
			bodyUnchanged = Boolean(latestBody && latestBody.envelope.iv === snapshotBodyIv);
			if (bodyUnchanged && latestBody) {
				await db.putRawNodeBodyRecord({ ...latestBody, dirty: false });
			}
		}

		// Record synced rev regardless; if user edited during upload, dirty stays true for next sync.
		syncedNodeRevs[id] = effectiveRev;
		summary.pushedNodes++;
	};

	const pullRemoteNode = async (bundle: RemoteNodeBundle): Promise<void> => {
		// Guard against overwriting concurrent local edits that happened during download.
		const latestMeta = await db.getRawNodeMetaRecord(bundle.id);
		const latestBody = await db.getRawNodeBodyRecord(bundle.id);
		if (latestMeta?.dirty || latestBody?.dirty) {
			return;
		}

		if (bundle.purged) {
			await db.putRawNodeMetaRecord({
				id: bundle.id,
				envelope: bundle.metaEnvelope,
				updatedAt: bundle.updatedAt,
				dirty: false,
				deleted: true,
				purged: true,
			});
			await db.purgeNodePermanently(bundle.id, false);
			syncedNodeRevs[bundle.id] = bundle.rev;
			summary.pulledNodes++;
			return;
		}

		await db.putRawNodeMetaRecord({
			id: bundle.id,
			envelope: bundle.metaEnvelope,
			updatedAt: bundle.updatedAt,
			dirty: false,
			deleted: bundle.deleted,
			purged: false,
		});
		if (bundle.bodyEnvelope) {
			await db.putRawNodeBodyRecord({
				id: bundle.id,
				envelope: bundle.bodyEnvelope,
				updatedAt: bundle.updatedAt,
				dirty: false,
			});
		}
		syncedNodeRevs[bundle.id] = bundle.rev;
		summary.pulledNodes++;
	};

	// 4. Reconcile every node
	for (const id of allNodeIds) {
		const localMetaRec = localMetaMap.get(id);
		const localBodyRec =
			localMetaRec && !localMetaRec.purged ? await db.getRawNodeBodyRecord(id) : undefined;
		const hasLocal = Boolean(localMetaRec);
		const hasRemote = remoteNodeFiles.has(id);

		if (hasLocal && !hasRemote) {
			await pushLocalNode(id);
			continue;
		}

		if (!hasLocal && hasRemote) {
			const raw = await adapter.getText(nodePath(id));
			if (raw) {
				const bundle = JSON.parse(raw) as RemoteNodeBundle;
				await pullRemoteNode(bundle);
			}
			continue;
		}

		if (hasLocal && hasRemote && localMetaRec) {
			const localDirty = Boolean(localMetaRec.dirty || localBodyRec?.dirty);
			const raw = await adapter.getText(nodePath(id));
			if (!raw) {
				await pushLocalNode(id);
				continue;
			}
			const remoteBundle = JSON.parse(raw) as RemoteNodeBundle;
			const lastSyncedRev = syncedNodeRevs[id] ?? 0;
			const remoteChanged = remoteBundle.rev !== lastSyncedRev;

			// Permanent purge wins cleanly without conflict copies
			if (localMetaRec.purged) {
				if (localDirty || !remoteBundle.purged) {
					await pushLocalNode(id, Math.max(remoteBundle.rev, lastSyncedRev) + 1);
				}
				continue;
			}
			if (remoteBundle.purged) {
				await pullRemoteNode(remoteBundle);
				continue;
			}

			if (!localDirty && !remoteChanged) {
				continue;
			}
			if (localDirty && !remoteChanged) {
				await pushLocalNode(id);
				continue;
			}
			if (!localDirty && remoteChanged) {
				await pullRemoteNode(remoteBundle);
				continue;
			}

			// Both sides changed offline since last sync -> Conflict resolution (zero data loss!)
			summary.conflicts++;
			const localUpdatedAt = Math.max(localMetaRec.updatedAt, localBodyRec?.updatedAt ?? 0);
			const localWins = localUpdatedAt >= remoteBundle.updatedAt;

			const conflictsRoot = await ensureConflictsRoot(db, key);
			const conflictDate = new Date(summary.timestamp).toLocaleString();

			const loserMeta = localWins
				? await decryptJson<NodeMeta>(key, remoteBundle.metaEnvelope)
				: await decryptJson<NodeMeta>(key, localMetaRec.envelope);
			const loserBody = localWins
				? remoteBundle.bodyEnvelope
					? await decryptJson<NodeBody>(key, remoteBundle.bodyEnvelope)
					: null
				: localBodyRec
					? await decryptJson<NodeBody>(key, localBodyRec.envelope)
					: null;

			const conflictCopyId = globalThis.crypto.randomUUID();
			const conflictCopyMeta: NodeMeta = {
				...loserMeta,
				id: conflictCopyId,
				parentId: conflictsRoot.id,
				title: `${loserMeta.title || 'Sin título'} (Conflicto ${conflictDate})`,
				deletedAt: null,
				updatedAt: summary.timestamp,
				rev: 1,
			};
			const conflictCopyBody: NodeBody = {
				id: conflictCopyId,
				content: loserBody?.content ?? '',
				updatedAt: summary.timestamp,
				rev: 1,
			};

			await Promise.all([
				db.saveNodeMeta(key, conflictCopyMeta, true),
				db.saveNodeBody(key, conflictCopyBody, true),
			]);

			await pushLocalNode(conflictsRoot.id);
			await pushLocalNode(conflictCopyId);

			if (localWins) {
				const nextRev = Math.max(remoteBundle.rev, lastSyncedRev) + 1;
				await pushLocalNode(id, nextRev);
			} else {
				// Force-pull winning remote version (clear dirty on winning overwrite after saving loser copy)
				await db.putRawNodeMetaRecord({
					id: remoteBundle.id,
					envelope: remoteBundle.metaEnvelope,
					updatedAt: remoteBundle.updatedAt,
					dirty: false,
					deleted: remoteBundle.deleted,
					purged: false,
				});
				if (remoteBundle.bodyEnvelope) {
					await db.putRawNodeBodyRecord({
						id: remoteBundle.id,
						envelope: remoteBundle.bodyEnvelope,
						updatedAt: remoteBundle.updatedAt,
						dirty: false,
					});
				}
				syncedNodeRevs[remoteBundle.id] = remoteBundle.rev;
				summary.pulledNodes++;
			}
		}
	}

	// 5. Reconcile encrypted attachment blobs using remote tombstones (so deletions propagate to all devices)
	const localBlobs = await db.getAllRawAttachmentRecords();
	const localBlobMap = new Map(localBlobs.map((b) => [b.id, b]));
	const allBlobIds = new Set<string>([...localBlobMap.keys(), ...remoteBlobFiles.keys()]);

	for (const blobId of allBlobIds) {
		const localRec = localBlobMap.get(blobId);
		const hasRemote = remoteBlobFiles.has(blobId);

		// Push local tombstone so other devices also delete this attachment instead of re-uploading it!
		if (localRec?.deleted) {
			if (localRec.dirty || !hasRemote) {
				const tombstone: RemoteAttachmentBundle = {
					version: 1,
					id: localRec.id,
					nodeId: localRec.nodeId,
					updatedAt: localRec.updatedAt,
					deleted: true,
					metaEnvelope: localRec.metaEnvelope,
					iv: '',
					ct: '',
				};
				await adapter.putText(blobPath(localRec.id), JSON.stringify(tombstone));
				await db.putRawAttachmentRecord({ ...localRec, dirty: false });
				summary.pushedBlobs++;
			}
			continue;
		}

		// Local active blob missing remotely -> push it
		if (localRec && !hasRemote) {
			const bundle: RemoteAttachmentBundle = {
				version: 1,
				id: localRec.id,
				nodeId: localRec.nodeId,
				updatedAt: localRec.updatedAt,
				deleted: false,
				metaEnvelope: localRec.metaEnvelope,
				iv: localRec.iv,
				ct: bytesToBase64(new Uint8Array(localRec.ciphertext)),
			};
			await adapter.putText(blobPath(localRec.id), JSON.stringify(bundle));
			await db.putRawAttachmentRecord({ ...localRec, dirty: false });
			summary.pushedBlobs++;
			continue;
		}

		// Remote blob exists -> inspect (check for remote deletion tombstone or missing local blob)
		if (hasRemote) {
			const raw = await adapter.getText(blobPath(blobId));
			if (!raw) continue;
			const bundle = JSON.parse(raw) as RemoteAttachmentBundle;

			if (bundle.deleted) {
				// Remote tombstone wins: mark deleted locally so this device never resurrects it!
				if (!localRec || !localRec.deleted) {
					await db.putRawAttachmentRecord({
						id: bundle.id,
						nodeId: bundle.nodeId,
						metaEnvelope: bundle.metaEnvelope,
						iv: '',
						ciphertext: new ArrayBuffer(0),
						updatedAt: bundle.updatedAt,
						dirty: false,
						deleted: true,
					});
					summary.pulledBlobs++;
				}
				continue;
			}

			if (!localRec) {
				const ctBytes = base64ToBytes(bundle.ct);
				const rec: StoredAttachmentRecord = {
					id: bundle.id,
					nodeId: bundle.nodeId,
					metaEnvelope: bundle.metaEnvelope,
					iv: bundle.iv,
					ciphertext: ctBytes.buffer,
					updatedAt: bundle.updatedAt,
					dirty: false,
					deleted: false,
				};
				await db.putRawAttachmentRecord(rec);
				summary.pulledBlobs++;
			} else if (localRec.dirty) {
				const pushBundle: RemoteAttachmentBundle = {
					version: 1,
					id: localRec.id,
					nodeId: localRec.nodeId,
					updatedAt: localRec.updatedAt,
					deleted: false,
					metaEnvelope: localRec.metaEnvelope,
					iv: localRec.iv,
					ct: bytesToBase64(new Uint8Array(localRec.ciphertext)),
				};
				await adapter.putText(blobPath(localRec.id), JSON.stringify(pushBundle));
				await db.putRawAttachmentRecord({ ...localRec, dirty: false });
				summary.pushedBlobs++;
			}
		}
	}

	return { summary, syncedNodeRevs };
}
