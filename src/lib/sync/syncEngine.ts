import {
	assertVaultFormatCompatible,
	base64ToBytes,
	bytesToBase64,
	CURRENT_VAULT_FORMAT_VERSION,
	decryptBytes,
	decryptJson,
	encryptJson,
	RemoteChangedDuringRotationError,
	RemoteIntegrityError,
	sha256Hex,
	unwrapPreviousVaultKey,
	VaultKeyRotatedRemotelyError,
	VaultVersionMismatchError,
	verifyAndUnlockVault,
} from '../crypto/vaultCrypto.js';
import type { VaultDb } from '../storage/vaultDb.js';
import type {
	AttachmentMeta,
	CalendarItem,
	NodeBody,
	NodeMeta,
	StoredAttachmentRecord,
	StoredCalendarItemRecord,
	VaultMeta,
} from '../types.js';
import type {
	RemoteAttachmentBundle,
	RemoteCalendarBundle,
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
const CALENDAR_PREFIX = 'calendar/';
const CALENDAR_SUFFIX = '.enc';
const CONFLICTS_TITLE = 'Conflictos';
const CONFLICTS_DEFAULT_BODY =
	'Esta rama guarda automáticamente copias de notas cuando se detectan ediciones simultáneas offline en distintos dispositivos, para que nunca pierdas información.';
const CONFLICTS_ROOT_ID = 'conflicts-root';
const CONFLICTS_ROOT_ID_RE = /^conflicts-root(?:-(\d+))?$/;
const SYNCTHING_CONFLICT_RE = /^(nodes|blobs|calendar)\/([A-Za-z0-9_-]+)\.sync-conflict-[A-Za-z0-9_-]+\.enc$/;

export function isConflictsRootId(id: string | null | undefined): boolean {
	return typeof id === 'string' && CONFLICTS_ROOT_ID_RE.test(id);
}

function getConflictsRootGeneration(id: string): number {
	const m = CONFLICTS_ROOT_ID_RE.exec(id);
	if (!m) return 0;
	return m[1] ? Number(m[1]) : 1;
}

function conflictsRootIdForGeneration(gen: number): string {
	return gen <= 1 ? CONFLICTS_ROOT_ID : `${CONFLICTS_ROOT_ID}-${gen}`;
}

function pickCanonicalConflictsRoot(roots: NodeMeta[]): NodeMeta {
	return [...roots].sort((a, b) => {
		const genDiff = getConflictsRootGeneration(b.id) - getConflictsRootGeneration(a.id);
		if (genDiff !== 0) return genDiff;
		return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
	})[0];
}

function isLikelyConflictCopy(node: NodeMeta): boolean {
	return (
		isConflictsRootId(node.parentId) ||
		node.id.startsWith('syncthing-conflict-') ||
		/\((?:Conflicto |Editada tras eliminaci[oó]n|Remoto )/.test(node.title)
	);
}

export function parseSyncthingConflictPath(
	path: string,
): { subdir: 'nodes' | 'blobs' | 'calendar'; baseId: string } | null {
	const match = SYNCTHING_CONFLICT_RE.exec(path);
	if (!match) return null;
	return {
		subdir: match[1] as 'nodes' | 'blobs' | 'calendar',
		baseId: match[2],
	};
}

async function computeDeterministicConflictId(prefix: string, seed: string): Promise<string> {
	const encoded = new TextEncoder().encode(seed);
	const buf = new ArrayBuffer(encoded.byteLength);
	new Uint8Array(buf).set(encoded);
	const hash = await sha256Hex(buf);
	return `${prefix}-${hash.slice(0, 24)}`;
}

function areNodeSnapshotsEquivalent(
	localMeta: NodeMeta,
	localBody: NodeBody | null,
	remoteMeta: NodeMeta,
	remoteBody: NodeBody | null,
): boolean {
	return (
		localMeta.title === remoteMeta.title &&
		localMeta.parentId === remoteMeta.parentId &&
		Boolean(localMeta.deletedAt !== null) === Boolean(remoteMeta.deletedAt !== null) &&
		Boolean(localMeta.purged) === Boolean(remoteMeta.purged) &&
		(localBody?.content ?? '') === (remoteBody?.content ?? '') &&
		JSON.stringify(localMeta.attachmentIds ?? []) === JSON.stringify(remoteMeta.attachmentIds ?? []) &&
		JSON.stringify(localMeta.tags ?? []) === JSON.stringify(remoteMeta.tags ?? []) &&
		JSON.stringify(localBody?.secrets ?? []) === JSON.stringify(remoteBody?.secrets ?? [])
	);
}

function nodePath(id: string): string {
	return `${NODE_PREFIX}${id}${NODE_SUFFIX}`;
}

function blobPath(id: string): string {
	return `${BLOB_PREFIX}${id}${BLOB_SUFFIX}`;
}

function calendarPath(id: string): string {
	return `${CALENDAR_PREFIX}${id}${CALENDAR_SUFFIX}`;
}

function parseIdFromPath(path: string, prefix: string, suffix: string): string | null {
	if (!path.startsWith(prefix) || !path.endsWith(suffix)) return null;
	return path.slice(prefix.length, path.length - suffix.length) || null;
}

/**
 * Verifies that plaintext routing/sync fields (`id`, `rev`, `purged`) on a remote bundle
 * match the authenticated AES-256-GCM encrypted `NodeMeta` inside `metaEnvelope`.
 * Prevents a compromised Drive folder from forging permanent purges, rollbacks or node swaps.
 */
function isFatalSyncError(err: unknown): boolean {
	return (
		err instanceof RemoteIntegrityError ||
		err instanceof VaultVersionMismatchError ||
		err instanceof VaultKeyRotatedRemotelyError ||
		err instanceof RemoteChangedDuringRotationError
	);
}

function isSyncableRemotePath(path: string): boolean {
	return (
		path === VAULT_META_PATH ||
		(path.startsWith(NODE_PREFIX) && path.endsWith(NODE_SUFFIX)) ||
		(path.startsWith(BLOB_PREFIX) && path.endsWith(BLOB_SUFFIX)) ||
		(path.startsWith(CALENDAR_PREFIX) && path.endsWith(CALENDAR_SUFFIX))
	);
}

function sanitizeVaultMetaForRemote(meta: VaultMeta, formatVersion: number): VaultMeta {
	const cleaned: VaultMeta = {
		...meta,
		formatVersion,
		protectedPinSalt: null,
		protectedPinHash: null,
	};
	delete cleaned.pendingKeyRotation;
	return cleaned;
}

async function tryVerifyRemoteFileWithKey(
	key: CryptoKey,
	path: string,
	rawJson: string,
): Promise<boolean> {
	const conflict = parseSyncthingConflictPath(path);
	const nodeId =
		conflict?.subdir === 'nodes'
			? conflict.baseId
			: parseIdFromPath(path, NODE_PREFIX, NODE_SUFFIX);
	if (nodeId) {
		try {
			await parseAndVerifyRemoteBundle(key, nodeId, rawJson);
			return true;
		} catch (err) {
			if (err instanceof RemoteIntegrityError) throw err;
			return false;
		}
	}
	const blobId =
		conflict?.subdir === 'blobs'
			? conflict.baseId
			: parseIdFromPath(path, BLOB_PREFIX, BLOB_SUFFIX);
	if (blobId) {
		try {
			const bundle = JSON.parse(rawJson) as RemoteAttachmentBundle;
			const meta = await decryptJson<AttachmentMeta>(key, bundle.metaEnvelope);
			if (bundle.id !== blobId || meta.id !== blobId || meta.nodeId !== bundle.nodeId) {
				throw new RemoteIntegrityError(`Integridad remota comprometida en adjunto ${blobId}.`);
			}
			return true;
		} catch (err) {
			if (err instanceof RemoteIntegrityError) throw err;
			return false;
		}
	}
	const calId =
		conflict?.subdir === 'calendar'
			? conflict.baseId
			: parseIdFromPath(path, CALENDAR_PREFIX, CALENDAR_SUFFIX);
	if (calId) {
		try {
			const bundle = JSON.parse(rawJson) as RemoteCalendarBundle;
			const item = await decryptJson<CalendarItem>(key, bundle.envelope);
			if (item.id !== calId || item.rev !== bundle.rev) {
				throw new RemoteIntegrityError(
					`Integridad remota comprometida en evento de calendario ${calId}.`,
				);
			}
			return true;
		} catch (err) {
			if (err instanceof RemoteIntegrityError) throw err;
			return false;
		}
	}
	return false;
}

export function buildRemoteFilesFingerprintMap(files: RemoteFileMeta[]): Record<string, string> {
	const map: Record<string, string> = {};
	for (const file of files) {
		if (!isSyncableRemotePath(file.path)) continue;
		map[file.path] = file.etag ?? `${file.updatedAt}:${file.size ?? ''}`;
	}
	return map;
}

export function remoteFingerprintMapsEqual(
	a: Record<string, string>,
	b: Record<string, string>,
): boolean {
	const aKeys = Object.keys(a);
	const bKeys = Object.keys(b);
	if (aKeys.length !== bKeys.length) return false;
	for (const key of aKeys) {
		if (a[key] !== b[key]) return false;
	}
	return true;
}

async function parseAndVerifyRemoteBundle(
	key: CryptoKey,
	expectedNodeId: string,
	rawJson: string,
): Promise<RemoteNodeBundle> {
	const bundle = JSON.parse(rawJson) as RemoteNodeBundle;
	const meta = await decryptJson<NodeMeta>(key, bundle.metaEnvelope);
	if (meta.id !== expectedNodeId || bundle.id !== expectedNodeId) {
		throw new RemoteIntegrityError(`Integridad remota comprometida: id manipulado en nodo ${expectedNodeId}.`);
	}
	if (meta.rev !== bundle.rev) {
		throw new RemoteIntegrityError(`Integridad remota comprometida: rev manipulado en nodo ${expectedNodeId}.`);
	}
	if (Boolean(meta.purged) !== Boolean(bundle.purged)) {
		throw new RemoteIntegrityError(`Integridad remota comprometida: bandera purged manipulada en nodo ${expectedNodeId}.`);
	}
	if (Boolean(meta.deletedAt !== null || meta.purged) !== Boolean(bundle.deleted)) {
		throw new RemoteIntegrityError(`Integridad remota comprometida: bandera deleted manipulada en nodo ${expectedNodeId}.`);
	}
	return bundle;
}

type ConflictsRootAction = 'existing' | 'restored' | 'created';

async function ensureConflictsRoot(
	db: VaultDb,
	key: CryptoKey,
	options?: { syncedNodeRevs?: Record<string, number> },
): Promise<{ root: NodeMeta; action: ConflictsRootAction }> {
	const [allRaw, allMetas] = await Promise.all([
		db.getAllRawNodeMetaRecords(),
		db.getAllNodeMeta(key),
	]);
	const existingActive = allMetas.filter(
		(n) => n.deletedAt === null && isConflictsRootId(n.id),
	);
	if (existingActive.length > 0) {
		return { root: pickCanonicalConflictsRoot(existingActive), action: 'existing' };
	}

	const activeById = new Set(allMetas.filter((n) => n.deletedAt === null).map((n) => n.id));
	const now = Date.now();
	const existingTrashed = allMetas.filter(
		(n) => n.deletedAt !== null && isConflictsRootId(n.id),
	);
	if (existingTrashed.length > 0) {
		const target = pickCanonicalConflictsRoot(existingTrashed);
		const restored: NodeMeta = {
			...target,
			parentId: target.parentId && activeById.has(target.parentId) ? target.parentId : null,
			deletedAt: null,
			updatedAt: now,
			rev: Math.max(target.rev, options?.syncedNodeRevs?.[target.id] ?? 0) + 1,
		};
		await db.saveNodeMeta(key, restored, true);
		return { root: restored, action: 'restored' };
	}

	const usedIds = new Set(allRaw.map((r) => r.id));
	let gen = 1;
	let nextId = conflictsRootIdForGeneration(gen);
	while (usedIds.has(nextId)) {
		gen++;
		nextId = conflictsRootIdForGeneration(gen);
	}

	const roots = allMetas.filter((n) => n.deletedAt === null && n.parentId === null);
	const maxOrder = roots.reduce((max, n) => Math.max(max, n.order), -1);

	const conflictRoot: NodeMeta = {
		id: nextId,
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
		content: CONFLICTS_DEFAULT_BODY,
		updatedAt: now,
		rev: 1,
	};

	await Promise.all([
		db.saveNodeMeta(key, conflictRoot, true),
		db.saveNodeBody(key, body, true),
	]);
	return { root: conflictRoot, action: 'created' };
}

export async function repairConflictsHierarchy(
	db: VaultDb,
	key: CryptoKey,
	options?: { syncedNodeRevs?: Record<string, number> },
): Promise<{
	touchedRoot: { id: string; action: ConflictsRootAction } | null;
	repairedIds: string[];
}> {
	const allMetas = await db.getAllNodeMeta(key);
	const activeById = new Map<string, NodeMeta>();
	for (const n of allMetas) {
		if (n.deletedAt === null) activeById.set(n.id, n);
	}

	const activeConflictRoots = allMetas.filter(
		(n) => n.deletedAt === null && isConflictsRootId(n.id),
	);
	const duplicateRoots: NodeMeta[] = [];
	const duplicateRootIds = new Set<string>();
	let canonical: NodeMeta | null = null;
	let touchedRoot: { id: string; action: ConflictsRootAction } | null = null;
	const repairedIds: string[] = [];

	if (activeConflictRoots.length > 1) {
		canonical = pickCanonicalConflictsRoot(activeConflictRoots);
		for (const root of activeConflictRoots) {
			if (root.id !== canonical.id) {
				duplicateRoots.push(root);
				duplicateRootIds.add(root.id);
			}
		}
	}

	const orphans = allMetas.filter(
		(n) =>
			n.deletedAt === null &&
			n.parentId !== null &&
			!duplicateRootIds.has(n.parentId) &&
			!activeById.has(n.parentId) &&
			isLikelyConflictCopy(n),
	);

	if (duplicateRootIds.size === 0 && orphans.length === 0) {
		return { touchedRoot: null, repairedIds: [] };
	}

	if (!canonical) {
		const ensured = await ensureConflictsRoot(db, key, options);
		canonical = ensured.root;
		touchedRoot = { id: ensured.root.id, action: ensured.action };
	}

	const now = Date.now();
	const updates: NodeMeta[] = [];
	for (const n of allMetas) {
		if (n.id === canonical.id || duplicateRootIds.has(n.id)) continue;
		const underDuplicate = n.parentId !== null && duplicateRootIds.has(n.parentId);
		const isOrphan = orphans.some((o) => o.id === n.id);
		if (underDuplicate || isOrphan) {
			updates.push({
				...n,
				parentId: canonical.id,
				updatedAt: now,
				rev: Math.max(n.rev, options?.syncedNodeRevs?.[n.id] ?? 0) + 1,
			});
			repairedIds.push(n.id);
		}
	}

	// Never purge duplicate system roots: conserve any with user text, attachments, or secrets,
	// and only soft-delete unmodified empty default ones.
	for (const dup of duplicateRoots) {
		const [dupBody, activeAtts] = await Promise.all([
			db.getNodeBody(key, dup.id),
			db.getAttachmentMetasByNode(key, dup.id),
		]);
		const trimmed = (dupBody?.content ?? '').trim();
		const hasCustomText = trimmed.length > 0 && trimmed !== CONFLICTS_DEFAULT_BODY;
		const hasSecrets = Boolean(dupBody?.secrets && dupBody.secrets.length > 0);
		const hasAttachments = (dup.attachmentIds?.length ?? 0) > 0 || activeAtts.length > 0;
		if (hasCustomText || hasSecrets || hasAttachments) {
			continue;
		}
		updates.push({
			...dup,
			deletedAt: now,
			updatedAt: now,
			rev: Math.max(dup.rev, options?.syncedNodeRevs?.[dup.id] ?? 0) + 1,
		});
		repairedIds.push(dup.id);
	}

	if (updates.length > 0) {
		await db.saveNodeMetaBatch(key, updates, true);
	}

	return { touchedRoot, repairedIds };
}

export interface SyncVaultOptions {
	prevSyncedEtags?: Record<string, string>;
	prevSyncedWriteIds?: Record<string, string>;
	rotationBaseline?: Record<string, string>;
	mergeDivergentRemoteDuringRotation?: boolean;
	oldPasswordForRotationMerge?: string;
	onNodePulled?: (nodeId: string) => void;
}

export interface SyncResult {
	summary: SyncSummary;
	syncedNodeRevs: Record<string, number>;
	syncedNodeWriteIds: Record<string, string>;
	syncedFileEtags: Record<string, string>;
}

export interface BlindSyncResult {
	downloaded: number;
	stagedTotal: number;
	keyRotatedRemotely: boolean;
	remoteKeyGeneration?: number;
	localKeyGeneration?: number;
	timestamp: number;
}

async function createConflictCopyInDb(
	db: VaultDb,
	key: CryptoKey,
	timestamp: number,
	loserMeta: NodeMeta,
	loserBody: NodeBody | null,
	suffixLabel: string,
	rescueLocalAttachmentsFromNodeId?: string,
	onCreated?: (
		id: string,
		writeId?: string,
		meta?: { isRoot: boolean; rootAction?: ConflictsRootAction },
	) => Promise<void>,
	deterministicId?: string,
	deterministicWriteId?: string,
	syncedNodeRevs?: Record<string, number>,
): Promise<boolean> {
	const { root: conflictsRoot, action: rootAction } = await ensureConflictsRoot(db, key, {
		syncedNodeRevs,
	});
	const conflictCopyId = deterministicId ?? globalThis.crypto.randomUUID();
	if (deterministicId && (await db.getRawNodeMetaRecord(deterministicId))) {
		return false;
	}
	const rescuedAttIdMap = new Map<string, string>();

	// When rescuing a locally edited node whose original was purged remotely,
	// re-attach its active local attachments to the conflict copy BEFORE purging originalId.
	if (rescueLocalAttachmentsFromNodeId) {
		const allRawAtts = await db.getAllRawAttachmentRecords();
		for (const attRec of allRawAtts) {
			if (!attRec.deleted && attRec.nodeId === rescueLocalAttachmentsFromNodeId) {
				const newAttId = globalThis.crypto.randomUUID();
				const dec = await db.getAttachment(key, attRec.id);
				if (dec) {
					const clonedMeta = { ...dec.meta, id: newAttId, nodeId: conflictCopyId };
					await db.saveAttachment(key, clonedMeta, dec.bytes, true);
					rescuedAttIdMap.set(attRec.id, newAttId);
				}
			}
		}
	}

	let rescuedContent = loserBody?.content ?? '';
	for (const [oldId, newId] of rescuedAttIdMap.entries()) {
		rescuedContent = rescuedContent.replaceAll(
			`aonikeep://attachment/${oldId}`,
			`aonikeep://attachment/${newId}`,
		);
	}

	let copyAttachmentIds: string[];
	if (rescueLocalAttachmentsFromNodeId) {
		const ordered: string[] = [];
		const seen = new Set<string>();
		for (const oldId of loserMeta.attachmentIds ?? []) {
			const mapped = rescuedAttIdMap.get(oldId);
			if (mapped && !seen.has(mapped)) {
				ordered.push(mapped);
				seen.add(mapped);
			}
		}
		for (const mapped of rescuedAttIdMap.values()) {
			if (!seen.has(mapped)) {
				ordered.push(mapped);
				seen.add(mapped);
			}
		}
		copyAttachmentIds = ordered;
	} else {
		copyAttachmentIds = loserMeta.attachmentIds;
	}

	const conflictCopyMeta: NodeMeta = {
		...loserMeta,
		id: conflictCopyId,
		parentId: conflictsRoot.id,
		title: `${loserMeta.title || 'Sin título'} (${suffixLabel})`,
		attachmentIds: copyAttachmentIds,
		deletedAt: null,
		updatedAt: timestamp,
		rev: 1,
	};
	const conflictCopyBody: NodeBody = {
		id: conflictCopyId,
		content: rescuedContent,
		updatedAt: timestamp,
		rev: 1,
	};

	await Promise.all([
		db.saveNodeMeta(key, conflictCopyMeta, true),
		db.saveNodeBody(key, conflictCopyBody, true),
	]);
	if (onCreated) {
		await onCreated(
			conflictsRoot.id,
			isConflictsRootId(conflictsRoot.id) ? `root:${conflictsRoot.id}` : undefined,
			{ isRoot: true, rootAction },
		);
		await onCreated(conflictCopyId, deterministicWriteId, { isRoot: false });
	}
	return true;
}

export async function syncVault(
	db: VaultDb,
	key: CryptoKey,
	adapter: SyncAdapter,
	prevSyncedRevs: Record<string, number>,
	options?: SyncVaultOptions,
): Promise<SyncResult> {
	if (!adapter.isConnected()) {
		throw new Error('El servicio de sincronización no está conectado.');
	}

	const syncStartedAt = Date.now();
	const clearStagedUpTo = async (cutoffMs: number): Promise<void> => {
		const staged = await db.getAllStagedRemoteFiles();
		for (const item of staged) {
			if (item.fetchedAt <= cutoffMs) {
				await db.deleteStagedRemoteFile(item.path);
			}
		}
	};

	const localVaultMeta = await db.getVaultMeta();
	if (!localVaultMeta) {
		throw new Error('No hay bóveda inicializada en este contenedor.');
	}
	assertVaultFormatCompatible(localVaultMeta);

	const syncedNodeRevs: Record<string, number> = { ...prevSyncedRevs };
	const syncedNodeWriteIds: Record<string, string> = { ...(options?.prevSyncedWriteIds ?? {}) };
	const syncedFileEtags: Record<string, string> = { ...(options?.prevSyncedEtags ?? {}) };
	const summary: SyncSummary = {
		pushedNodes: 0,
		pulledNodes: 0,
		conflicts: 0,
		pushedBlobs: 0,
		pulledBlobs: 0,
		timestamp: Date.now(),
	};

	// 1. Verify or upload vault.meta.json (NEVER leave PIN hash or pendingKeyRotation on cloud!)
	const remoteVaultRaw = await adapter.getText(VAULT_META_PATH);
	if (!remoteVaultRaw) {
		const sanitizedMeta = sanitizeVaultMetaForRemote(
			localVaultMeta,
			Math.max(localVaultMeta.formatVersion ?? 1, CURRENT_VAULT_FORMAT_VERSION),
		);
		await adapter.putText(VAULT_META_PATH, JSON.stringify(sanitizedMeta));
	} else {
		const remoteVault = JSON.parse(remoteVaultRaw) as VaultMeta;
		assertVaultFormatCompatible(remoteVault);
		if (remoteVault.vaultId !== localVaultMeta.vaultId) {
			throw new Error(
				'La carpeta remota pertenece a otro contenedor (vaultId distinto). Usá una carpeta separada por contenedor.',
			);
		}
		const localKeyGen = localVaultMeta.keyGeneration ?? 1;
		const remoteKeyGen = remoteVault.keyGeneration ?? 1;

		// Case A: Remote key was rotated on another device -> refuse immediately without touching remote files.
		if (remoteKeyGen > localKeyGen) {
			throw new VaultKeyRotatedRemotelyError(remoteKeyGen, localKeyGen);
		}

		// Clean up leftover pendingKeyRotation if vault.meta.json already made it to remote before a crash.
		if (localKeyGen === remoteKeyGen && localVaultMeta.pendingKeyRotation) {
			const cleanedLocal: VaultMeta = { ...localVaultMeta };
			delete cleanedLocal.pendingKeyRotation;
			await db.putVaultMeta(cleanedLocal);
		}

		// Case B: Local key was rotated -> resume safely if prior publish was interrupted,
		// and abort (or merge with previous key) if another device actually changed remote files!
		if (localKeyGen > remoteKeyGen) {
			let [currentRemoteFiles, localMetaRecords, localBlobs, localCalRecords] = await Promise.all([
				adapter.listFiles(),
				db.getAllRawNodeMetaRecords(),
				db.getAllRawAttachmentRecords(),
				db.getAllRawCalendarRecords(),
			]);
			const localNodeIds = new Set(localMetaRecords.map((r) => r.id));
			const localBlobIds = new Set(localBlobs.map((r) => r.id));
			const localCalIds = new Set(localCalRecords.map((r) => r.id));
			const currentFingerprints = buildRemoteFilesFingerprintMap(currentRemoteFiles);
			const pending = localVaultMeta.pendingKeyRotation;
			const baseline = options?.rotationBaseline ?? pending?.baselineFingerprints;
			const preRotationNodeRevs = pending?.preRotationNodeRevs ?? prevSyncedRevs;

			const alreadyPublishedWithNewKey = new Set<string>();
			const divergentRemoteFiles: Array<{ file: RemoteFileMeta; raw: string }> = [];

			for (const rf of currentRemoteFiles) {
				if (rf.path === VAULT_META_PATH) continue;
				const conflict = parseSyncthingConflictPath(rf.path);
				const nid = conflict ? null : parseIdFromPath(rf.path, NODE_PREFIX, NODE_SUFFIX);
				const bid = conflict ? null : parseIdFromPath(rf.path, BLOB_PREFIX, BLOB_SUFFIX);
				const cid = conflict ? null : parseIdFromPath(rf.path, CALENDAR_PREFIX, CALENDAR_SUFFIX);
				if (!conflict && !nid && !bid && !cid) continue;

				const inPublished = Boolean(pending?.publishedPaths?.[rf.path]);
				const fingerprintDiffers = Boolean(
					baseline && currentFingerprints[rf.path] !== baseline[rf.path],
				);
				const missingLocally =
					Boolean(conflict) ||
					Boolean(nid && !localNodeIds.has(nid)) ||
					Boolean(bid && !localBlobIds.has(bid)) ||
					Boolean(cid && !localCalIds.has(cid));
				const etagDiffers = Boolean(
					rf.etag && syncedFileEtags[rf.path] && rf.etag !== syncedFileEtags[rf.path],
				);
				const noCachedEtag = !syncedFileEtags[rf.path];

				const shouldInspect = baseline
					? inPublished || fingerprintDiffers || missingLocally
					: inPublished || missingLocally || etagDiffers || noCachedEtag;

				if (!shouldInspect) continue;

				const raw = await adapter.getText(rf.path);
				if (!raw) continue;

				const validWithNewKey = await tryVerifyRemoteFileWithKey(key, rf.path, raw);
				if (validWithNewKey) {
					alreadyPublishedWithNewKey.add(rf.path);
					continue;
				}

				let diverged = false;
				if (baseline) {
					diverged = Boolean(conflict) || currentFingerprints[rf.path] !== baseline[rf.path];
				} else if (missingLocally || etagDiffers) {
					diverged = true;
				} else if (nid) {
					try {
						const parsed = JSON.parse(raw) as RemoteNodeBundle;
						const lastSyncedRev = prevSyncedRevs[nid] ?? 0;
						const lastSyncedWriteId = syncedNodeWriteIds[nid];
						if (lastSyncedRev > 0 && parsed.rev > lastSyncedRev) {
							diverged = true;
						} else if (lastSyncedWriteId && parsed.writeId && parsed.writeId !== lastSyncedWriteId) {
							diverged = true;
						}
					} catch {
						diverged = true;
					}
				} else if (cid) {
					try {
						const parsed = JSON.parse(raw) as RemoteCalendarBundle;
						if (rf.etag && syncedFileEtags[rf.path] && rf.etag !== syncedFileEtags[rf.path]) {
							diverged = true;
						} else if (typeof parsed.rev !== 'number') {
							diverged = true;
						}
					} catch {
						diverged = true;
					}
				}

				if (diverged) {
					divergentRemoteFiles.push({ file: rf, raw });
				}
			}

			let workingPending = pending ? { ...pending, publishedPaths: { ...pending.publishedPaths } } : undefined;
			const persistPending = async () => {
				if (!workingPending) return;
				await db.putVaultMeta({
					...localVaultMeta,
					pendingKeyRotation: workingPending,
				});
			};

			if (divergentRemoteFiles.length > 0) {
				const changedPaths = divergentRemoteFiles.map((d) => d.file.path);
				const canAutoMerge = Boolean(pending?.previousKeyEnvelope);
				if (!options?.mergeDivergentRemoteDuringRotation) {
					throw new RemoteChangedDuringRotationError(undefined, {
						canAutoMerge,
						changedPaths,
					});
				}

				let oldKey: CryptoKey;
				if (pending?.previousKeyEnvelope) {
					oldKey = await unwrapPreviousVaultKey(key, pending.previousKeyEnvelope, remoteVault);
				} else if (options.oldPasswordForRotationMerge) {
					oldKey = await verifyAndUnlockVault(remoteVault, options.oldPasswordForRotationMerge);
				} else {
					throw new RemoteChangedDuringRotationError(
						'Ingresá la clave maestra anterior para descifrar y fusionar los cambios remotos pendientes.',
						{ canAutoMerge: false, changedPaths },
					);
				}

				const updatedBaseline = { ...(workingPending?.baselineFingerprints ?? currentFingerprints) };
				const conflictDate = new Date(summary.timestamp).toLocaleString();

				for (const item of divergentRemoteFiles) {
					const path = item.file.path;
					const conflictInfo = parseSyncthingConflictPath(path);
					const nid = conflictInfo?.subdir === 'nodes' ? conflictInfo.baseId : parseIdFromPath(path, NODE_PREFIX, NODE_SUFFIX);
					const bid = conflictInfo?.subdir === 'blobs' ? conflictInfo.baseId : parseIdFromPath(path, BLOB_PREFIX, BLOB_SUFFIX);
					const cid = conflictInfo?.subdir === 'calendar' ? conflictInfo.baseId : parseIdFromPath(path, CALENDAR_PREFIX, CALENDAR_SUFFIX);

					try {
						if (nid) {
							const remoteBundle = await parseAndVerifyRemoteBundle(oldKey, nid, item.raw);
							const remoteMetaObj = await decryptJson<NodeMeta>(oldKey, remoteBundle.metaEnvelope);
							const remoteBodyObj = remoteBundle.bodyEnvelope
								? await decryptJson<NodeBody>(oldKey, remoteBundle.bodyEnvelope)
								: null;

							if (conflictInfo) {
								const detId = await computeDeterministicConflictId(
									'syncthing-conflict',
									`${nid}:${remoteBundle.writeId ?? remoteBundle.metaEnvelope.iv}`,
								);
								if (!remoteBundle.purged && !(await db.getRawNodeMetaRecord(detId))) {
									const created = await createConflictCopyInDb(
										db,
										key,
										summary.timestamp,
										remoteMetaObj,
										remoteBodyObj,
										`Conflicto ${conflictDate}`,
										undefined,
										undefined,
										detId,
										`syncthing:${detId}`,
									);
									if (created) summary.conflicts++;
								}
								await adapter.deleteFile(path).catch(() => {});
								continue;
							}

							const localMetaRec = await db.getRawNodeMetaRecord(nid);
							const localBodyRec =
								localMetaRec && !localMetaRec.purged ? await db.getRawNodeBodyRecord(nid) : undefined;
							const baseRev = preRotationNodeRevs[nid] ?? 0;

							if (!localMetaRec) {
								if (!remoteBundle.purged) {
									await db.saveNodeMeta(key, remoteMetaObj, true);
									if (remoteBodyObj) await db.saveNodeBody(key, remoteBodyObj, true);
								} else {
									const purgedEnv = await encryptJson(key, { ...remoteMetaObj, purged: true });
									await db.putRawNodeMetaRecord({
										id: nid,
										envelope: purgedEnv,
										updatedAt: remoteBundle.updatedAt,
										dirty: true,
										deleted: true,
										purged: true,
									});
								}
								syncedNodeRevs[nid] = remoteBundle.rev;
								summary.pulledNodes++;
								options?.onNodePulled?.(nid);
							} else if (localMetaRec.purged) {
								if (!remoteBundle.purged && remoteBundle.rev > baseRev) {
									await createConflictCopyInDb(
										db,
										key,
										summary.timestamp,
										remoteMetaObj,
										remoteBodyObj,
										'Editada tras eliminación',
									);
									summary.conflicts++;
								}
							} else {
								const localMetaObj = await decryptJson<NodeMeta>(key, localMetaRec.envelope);
								const localBodyObj = localBodyRec
									? await decryptJson<NodeBody>(key, localBodyRec.envelope)
									: null;
								const localEffectiveRev = Math.max(localMetaObj.rev, localBodyObj?.rev ?? 0);

								if (remoteBundle.purged) {
									if (localEffectiveRev > baseRev) {
										await createConflictCopyInDb(
											db,
											key,
											summary.timestamp,
											localMetaObj,
											localBodyObj,
											'Editada tras eliminación',
											nid,
										);
										summary.conflicts++;
									}
									const purgedMeta = { ...remoteMetaObj, purged: true };
									await db.putRawNodeMetaRecord({
										id: nid,
										envelope: await encryptJson(key, purgedMeta),
										updatedAt: remoteBundle.updatedAt,
										dirty: true,
										deleted: true,
										purged: true,
									});
									await db.purgeNodePermanently(nid, true);
									syncedNodeRevs[nid] = remoteBundle.rev;
									summary.pulledNodes++;
									options?.onNodePulled?.(nid);
								} else if (areNodeSnapshotsEquivalent(localMetaObj, localBodyObj, remoteMetaObj, remoteBodyObj)) {
									syncedNodeRevs[nid] = Math.max(localEffectiveRev, remoteBundle.rev);
								} else if (localEffectiveRev <= baseRev) {
									const nextRev = Math.max(localEffectiveRev, remoteBundle.rev);
									await db.saveNodeMeta(key, { ...remoteMetaObj, rev: nextRev }, true);
									if (remoteBodyObj) {
										await db.saveNodeBody(key, { ...remoteBodyObj, rev: nextRev }, true);
									}
									syncedNodeRevs[nid] = nextRev;
									summary.pulledNodes++;
									options?.onNodePulled?.(nid);
								} else {
									const localUpdatedAt = Math.max(localMetaRec.updatedAt, localBodyRec?.updatedAt ?? 0);
									const localWins = localUpdatedAt >= remoteBundle.updatedAt;
									const loserMeta = localWins ? remoteMetaObj : localMetaObj;
									const loserBody = localWins ? remoteBodyObj : localBodyObj;
									await createConflictCopyInDb(
										db,
										key,
										summary.timestamp,
										loserMeta,
										loserBody,
										`Conflicto ${conflictDate}`,
									);
									summary.conflicts++;
									const nextRev = Math.max(localEffectiveRev, remoteBundle.rev) + 1;
									if (localWins) {
										await db.saveNodeMeta(key, { ...localMetaObj, rev: nextRev }, true);
										if (localBodyObj) {
											await db.saveNodeBody(key, { ...localBodyObj, rev: nextRev }, true);
										}
									} else {
										await db.saveNodeMeta(key, { ...remoteMetaObj, rev: nextRev }, true);
										if (remoteBodyObj) {
											await db.saveNodeBody(key, { ...remoteBodyObj, rev: nextRev }, true);
										}
										summary.pulledNodes++;
										options?.onNodePulled?.(nid);
									}
									syncedNodeRevs[nid] = nextRev;
								}
							}
						} else if (bid) {
							const bundle = JSON.parse(item.raw) as RemoteAttachmentBundle;
							const attMeta = await decryptJson<AttachmentMeta>(oldKey, bundle.metaEnvelope);
							if (bundle.id !== bid || attMeta.id !== bid || attMeta.nodeId !== bundle.nodeId) {
								throw new RemoteIntegrityError(`Integridad remota comprometida en adjunto ${bid}.`);
							}
							const localRec = await db.getRawAttachmentRecord(bid);
							if (bundle.deleted) {
								if (!localRec || !localRec.deleted) {
									await db.putRawAttachmentRecord({
										id: bid,
										nodeId: bundle.nodeId,
										metaEnvelope: await encryptJson(key, attMeta),
										iv: '',
										ciphertext: new ArrayBuffer(0),
										updatedAt: bundle.updatedAt,
										dirty: true,
										deleted: true,
									});
									summary.pulledBlobs++;
								}
							} else if (!localRec || (!conflictInfo && bundle.updatedAt > localRec.updatedAt)) {
								const plainBytes = await decryptBytes(oldKey, bundle.iv, base64ToBytes(bundle.ct).buffer);
								await db.saveAttachment(key, attMeta, plainBytes, true);
								summary.pulledBlobs++;
							}
							if (conflictInfo) {
								await adapter.deleteFile(path).catch(() => {});
								continue;
							}
						} else if (cid) {
							const remoteBundle = JSON.parse(item.raw) as RemoteCalendarBundle;
							const remoteItem = await decryptJson<CalendarItem>(oldKey, remoteBundle.envelope);
							if (remoteItem.id !== cid || remoteItem.rev !== remoteBundle.rev) {
								throw new RemoteIntegrityError(
									`Integridad remota comprometida en evento de calendario ${cid}.`,
								);
							}
							const localRec = await db.getAllRawCalendarRecords().then((list) => list.find((r) => r.id === cid));
							if (!localRec) {
								await db.saveCalendarItem(key, remoteItem, true);
								summary.pulledCalendar = (summary.pulledCalendar ?? 0) + 1;
							} else {
								const localItem = await decryptJson<CalendarItem>(key, localRec.envelope);
								if (
									remoteItem.rev > localItem.rev ||
									(remoteItem.rev === localItem.rev && remoteItem.updatedAt > localItem.updatedAt)
								) {
									await db.saveCalendarItem(key, remoteItem, true);
									summary.pulledCalendar = (summary.pulledCalendar ?? 0) + 1;
								}
							}
							if (conflictInfo) {
								await adapter.deleteFile(path).catch(() => {});
								continue;
							}
						}

						if (!conflictInfo) {
							updatedBaseline[path] = currentFingerprints[path];
						}
					} catch (err) {
						if (isFatalSyncError(err)) throw err;
						summary.skippedUnreadable = (summary.skippedUnreadable ?? 0) + 1;
						summary.skippedFiles = [...(summary.skippedFiles ?? []), path];
					}
				}

				if (workingPending) {
					workingPending.baselineFingerprints = updatedBaseline;
					await persistPending();
				}

				// Reload local records so merged remote items and any Conflictos copies are published under newKey!
				[localMetaRecords, localBlobs, localCalRecords] = await Promise.all([
					db.getAllRawNodeMetaRecords(),
					db.getAllRawAttachmentRecords(),
					db.getAllRawCalendarRecords(),
				]);
			}

			const rotatedEtags: Record<string, string> = {};
			for (const metaRec of localMetaRecords) {
				const path = nodePath(metaRec.id);
				const bodyRec = metaRec.purged ? undefined : await db.getRawNodeBodyRecord(metaRec.id);
				const metaObj = await decryptJson<NodeMeta>(key, metaRec.envelope);
				const bodyObj = bodyRec ? await decryptJson<NodeBody>(key, bodyRec.envelope) : null;
				const effectiveRev = Math.max(metaObj.rev, bodyObj?.rev ?? 0);

				if (alreadyPublishedWithNewKey.has(path) && !metaRec.dirty && !bodyRec?.dirty) {
					syncedNodeRevs[metaRec.id] = effectiveRev;
					continue;
				}

				let metaEnvelope = metaRec.envelope;
				const wantPurged = Boolean(metaRec.purged);
				if (effectiveRev !== metaObj.rev || Boolean(metaObj.purged) !== wantPurged) {
					metaObj.rev = effectiveRev;
					metaObj.purged = wantPurged;
					metaEnvelope = await encryptJson(key, metaObj);
				}
				const writeId = globalThis.crypto.randomUUID();
				const bundle: RemoteNodeBundle = {
					version: 1,
					id: metaRec.id,
					rev: effectiveRev,
					writeId,
					updatedAt: Math.max(metaRec.updatedAt, bodyRec?.updatedAt ?? 0),
					deleted: metaRec.deleted,
					purged: wantPurged,
					metaEnvelope,
					bodyEnvelope: wantPurged ? null : (bodyRec?.envelope ?? null),
				};
				await adapter.putText(path, JSON.stringify(bundle));
				if (metaRec.dirty) {
					await db.putRawNodeMetaRecord({ ...metaRec, envelope: metaEnvelope, dirty: false });
				}
				if (bodyRec?.dirty) {
					await db.putRawNodeBodyRecord({ ...bodyRec, dirty: false });
				}
				syncedNodeRevs[metaRec.id] = effectiveRev;
				syncedNodeWriteIds[metaRec.id] = writeId;
				if (workingPending) {
					workingPending.publishedPaths[path] = { writeId, updatedAt: bundle.updatedAt };
					await persistPending();
				}
				summary.pushedNodes++;
			}

			for (const localRec of localBlobs) {
				const path = blobPath(localRec.id);
				if (alreadyPublishedWithNewKey.has(path) && !localRec.dirty) {
					continue;
				}
				const bundle: RemoteAttachmentBundle = localRec.deleted
					? {
							version: 1,
							id: localRec.id,
							nodeId: localRec.nodeId,
							updatedAt: localRec.updatedAt,
							deleted: true,
							metaEnvelope: localRec.metaEnvelope,
							iv: '',
							ct: '',
						}
					: {
							version: 1,
							id: localRec.id,
							nodeId: localRec.nodeId,
							updatedAt: localRec.updatedAt,
							deleted: false,
							metaEnvelope: localRec.metaEnvelope,
							iv: localRec.iv,
							ct: bytesToBase64(new Uint8Array(localRec.ciphertext)),
						};
				await adapter.putText(path, JSON.stringify(bundle));
				if (localRec.dirty) {
					await db.putRawAttachmentRecord({ ...localRec, dirty: false });
				}
				if (workingPending) {
					workingPending.publishedPaths[path] = { updatedAt: localRec.updatedAt };
					await persistPending();
				}
				summary.pushedBlobs++;
			}

			let pushedCalendar = 0;
			for (const localRec of localCalRecords) {
				const path = calendarPath(localRec.id);
				if (alreadyPublishedWithNewKey.has(path) && !localRec.dirty) {
					continue;
				}
				const localItem = await decryptJson<CalendarItem>(key, localRec.envelope);
				const bundle: RemoteCalendarBundle = {
					version: 1,
					id: localItem.id,
					rev: localItem.rev,
					updatedAt: localItem.updatedAt,
					deleted: localItem.deletedAt !== null,
					envelope: localRec.envelope,
				};
				await adapter.putText(path, JSON.stringify(bundle));
				if (localRec.dirty) {
					await db.markCalendarClean(localRec.id);
				}
				if (workingPending) {
					workingPending.publishedPaths[path] = { updatedAt: localItem.updatedAt };
					await persistPending();
				}
				pushedCalendar++;
			}
			if (pushedCalendar > 0) summary.pushedCalendar = pushedCalendar;

			// Publish sanitized new vault.meta.json LAST so interrupted rotations safely resume on the next sync.
			const rotatedRemoteMeta = sanitizeVaultMetaForRemote(
				{ ...localVaultMeta, keyGeneration: localKeyGen },
				Math.max(
					localVaultMeta.formatVersion ?? 1,
					remoteVault.formatVersion ?? 1,
					CURRENT_VAULT_FORMAT_VERSION,
				),
			);
			await adapter.putText(VAULT_META_PATH, JSON.stringify(rotatedRemoteMeta));

			// Clear local pendingKeyRotation (including previousKeyEnvelope) only after vault.meta.json is published!
			if (localVaultMeta.pendingKeyRotation) {
				const finalizedLocal: VaultMeta = { ...localVaultMeta };
				delete finalizedLocal.pendingKeyRotation;
				await db.putVaultMeta(finalizedLocal);
			}

			await clearStagedUpTo(syncStartedAt);
			return { summary, syncedNodeRevs, syncedNodeWriteIds, syncedFileEtags: rotatedEtags };
		}

		const targetFormatVersion = Math.max(
			localVaultMeta.formatVersion ?? 1,
			remoteVault.formatVersion ?? 1,
			CURRENT_VAULT_FORMAT_VERSION,
		);
		const needsRemoteUpdate =
			Boolean(remoteVault.protectedPinHash || remoteVault.protectedPinSalt) ||
			(remoteVault.formatVersion ?? 1) < targetFormatVersion;
		if (needsRemoteUpdate) {
			const cleaned: VaultMeta = {
				...remoteVault,
				formatVersion: targetFormatVersion,
				protectedPinSalt: null,
				protectedPinHash: null,
			};
			await adapter.putText(VAULT_META_PATH, JSON.stringify(cleaned));
		}
		if ((localVaultMeta.formatVersion ?? 1) < targetFormatVersion) {
			await db.putVaultMeta({
				...localVaultMeta,
				formatVersion: targetFormatVersion,
				updatedAt: Date.now(),
			});
		}
	}

	// 2. List remote files (separating Syncthing .sync-conflict-* artifacts from primary files)
	const remoteFiles = await adapter.listFiles();
	const remoteNodeFiles = new Map<string, RemoteFileMeta>();
	const remoteBlobFiles = new Map<string, RemoteFileMeta>();
	const syncthingConflictFiles: Array<{
		file: RemoteFileMeta;
		subdir: 'nodes' | 'blobs' | 'calendar';
		baseId: string;
	}> = [];
	for (const file of remoteFiles) {
		const conflict = parseSyncthingConflictPath(file.path);
		if (conflict) {
			syncthingConflictFiles.push({ file, ...conflict });
			continue;
		}
		const nid = parseIdFromPath(file.path, NODE_PREFIX, NODE_SUFFIX);
		if (nid) remoteNodeFiles.set(nid, file);
		const bid = parseIdFromPath(file.path, BLOB_PREFIX, BLOB_SUFFIX);
		if (bid) remoteBlobFiles.set(bid, file);
	}

	// 3. Load local raw encrypted node records
	const localMetaRecords = await db.getAllRawNodeMetaRecords();
	const localMetaMap = new Map(localMetaRecords.map((r) => [r.id, r]));

	const allNodeIds = new Set<string>([...localMetaMap.keys(), ...remoteNodeFiles.keys()]);

	const pushLocalNode = async (
		id: string,
		forceRev?: number,
		expectedRemoteWriteId?: string | null,
		customWriteId?: string,
	): Promise<'pushed' | 'remote-changed'> => {
		const metaRec = await db.getRawNodeMetaRecord(id);
		if (!metaRec) return 'pushed';
		const bodyRec = metaRec.purged ? undefined : await db.getRawNodeBodyRecord(id);
		const snapshotMetaIv = metaRec.envelope.iv;
		const snapshotBodyIv = bodyRec?.envelope.iv ?? null;

		const metaObj = await decryptJson<NodeMeta>(key, metaRec.envelope);
		const bodyObj = bodyRec ? await decryptJson<NodeBody>(key, bodyRec.envelope) : null;

		const path = nodePath(id);

		// Pre-write remote check: prevent two devices from silently overwriting each other with the same rev!
		if (expectedRemoteWriteId !== undefined) {
			const currentRemoteRaw = await adapter.getText(path);
			const currentRemote = currentRemoteRaw
				? (JSON.parse(currentRemoteRaw) as RemoteNodeBundle)
				: null;
			const actualWriteId = currentRemote?.writeId ?? (currentRemote ? `rev:${currentRemote.rev}` : null);
			if (actualWriteId !== expectedRemoteWriteId) {
				return 'remote-changed';
			}
		}

		const minNextRev = (syncedNodeRevs[id] ?? 0) + 1;
		const effectiveRev = forceRev ?? Math.max(metaObj.rev, bodyObj?.rev ?? 0, minNextRev);
		let metaEnvelope = metaRec.envelope;
		const wantPurged = Boolean(metaRec.purged);
		if (effectiveRev !== metaObj.rev || Boolean(metaObj.purged) !== wantPurged) {
			metaObj.rev = effectiveRev;
			metaObj.purged = wantPurged;
			metaEnvelope = await encryptJson(key, metaObj);
		}

		const bundle: RemoteNodeBundle = {
			version: 1,
			id,
			rev: effectiveRev,
			writeId: customWriteId ?? globalThis.crypto.randomUUID(),
			updatedAt: Math.max(metaRec.updatedAt, bodyRec?.updatedAt ?? 0),
			deleted: metaRec.deleted,
			purged: Boolean(metaRec.purged),
			metaEnvelope,
			bodyEnvelope: metaRec.purged ? null : (bodyRec?.envelope ?? null),
		};
		await adapter.putText(path, JSON.stringify(bundle));
		// Invalidate old cached etag since we just wrote a new remote version
		delete syncedFileEtags[path];

		// Optimistic CAS: only clear dirty if user did NOT edit this node while upload was in flight!
		const latestMeta = await db.getRawNodeMetaRecord(id);
		if (latestMeta && latestMeta.envelope.iv === snapshotMetaIv) {
			await db.putRawNodeMetaRecord({ ...latestMeta, envelope: metaEnvelope, dirty: false });
		}

		if (bodyRec && snapshotBodyIv) {
			const latestBody = await db.getRawNodeBodyRecord(id);
			if (latestBody && latestBody.envelope.iv === snapshotBodyIv) {
				await db.putRawNodeBodyRecord({ ...latestBody, dirty: false });
			}
		}

		syncedNodeRevs[id] = effectiveRev;
		if (bundle.writeId) syncedNodeWriteIds[id] = bundle.writeId;
		summary.pushedNodes++;
		return 'pushed';
	};

	const pullRemoteNode = async (bundle: RemoteNodeBundle, remoteEtag?: string): Promise<void> => {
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
			if (bundle.writeId) syncedNodeWriteIds[bundle.id] = bundle.writeId;
			if (remoteEtag) syncedFileEtags[nodePath(bundle.id)] = remoteEtag;
			summary.pulledNodes++;
			options?.onNodePulled?.(bundle.id);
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
		if (bundle.writeId) syncedNodeWriteIds[bundle.id] = bundle.writeId;
		if (remoteEtag) syncedFileEtags[nodePath(bundle.id)] = remoteEtag;
		summary.pulledNodes++;
		options?.onNodePulled?.(bundle.id);
	};

	const pushConflictsRoot = async (
		rootId: string,
		action: ConflictsRootAction,
		writeId?: string,
	): Promise<void> => {
		if (action === 'restored') {
			await pushLocalNode(rootId, undefined, undefined, writeId);
			remoteNodeFiles.set(rootId, { path: nodePath(rootId), updatedAt: Date.now() });
			return;
		}
		if (action === 'created') {
			const outcome = await pushLocalNode(rootId, undefined, null, writeId);
			if (outcome === 'pushed') {
				remoteNodeFiles.set(rootId, { path: nodePath(rootId), updatedAt: Date.now() });
				return;
			}
			const existingRaw = await adapter.getText(nodePath(rootId));
			if (existingRaw) {
				const existingBundle = await parseAndVerifyRemoteBundle(key, rootId, existingRaw);
				if (existingBundle.purged || existingBundle.deleted) {
					await pushLocalNode(
						rootId,
						Math.max(existingBundle.rev, syncedNodeRevs[rootId] ?? 0) + 1,
						undefined,
						writeId,
					);
				} else {
					syncedNodeRevs[rootId] = Math.max(syncedNodeRevs[rootId] ?? 0, existingBundle.rev);
					if (existingBundle.writeId) syncedNodeWriteIds[rootId] = existingBundle.writeId;
				}
				remoteNodeFiles.set(rootId, { path: nodePath(rootId), updatedAt: existingBundle.updatedAt });
			}
			return;
		}
		if (!remoteNodeFiles.has(rootId)) {
			const outcome = await pushLocalNode(rootId, undefined, null, writeId);
			if (outcome === 'pushed') {
				remoteNodeFiles.set(rootId, { path: nodePath(rootId), updatedAt: Date.now() });
			}
		}
	};

	const createConflictCopy = async (
		loserMeta: NodeMeta,
		loserBody: NodeBody | null,
		suffixLabel: string,
		rescueLocalAttachmentsFromNodeId?: string,
		deterministicId?: string,
		deterministicWriteId?: string,
	): Promise<boolean> => {
		return createConflictCopyInDb(
			db,
			key,
			summary.timestamp,
			loserMeta,
			loserBody,
			suffixLabel,
			rescueLocalAttachmentsFromNodeId,
			async (createdId, writeId, meta) => {
				if (meta?.isRoot && meta.rootAction) {
					await pushConflictsRoot(createdId, meta.rootAction, writeId);
					return;
				}
				if (deterministicId && createdId === deterministicId) {
					if (remoteNodeFiles.has(deterministicId)) return;
					await pushLocalNode(createdId, undefined, null, writeId);
					return;
				}
				await pushLocalNode(createdId, undefined, undefined, writeId);
			},
			deterministicId,
			deterministicWriteId,
			syncedNodeRevs,
		);
	};

	const recordSkippedUnreadable = (path: string, err: unknown) => {
		console.warn(`[AoniKeep] Archivo remoto ilegible omitido (${path}):`, err);
		summary.skippedUnreadable = (summary.skippedUnreadable ?? 0) + 1;
		summary.skippedFiles = [...(summary.skippedFiles ?? []), path];
	};

	// Reconcile conflicts-root* nodes FIRST so remote purges/trashes take effect before creating new copies!
	const orderedNodeIds = Array.from(allNodeIds).sort((a, b) => {
		const aRoot = isConflictsRootId(a) ? 0 : 1;
		const bRoot = isConflictsRootId(b) ? 0 : 1;
		return aRoot - bRoot;
	});

	// 4. Reconcile every node
	for (const id of orderedNodeIds) {
		const localMetaRec = localMetaMap.get(id);
		const localBodyRec =
			localMetaRec && !localMetaRec.purged ? await db.getRawNodeBodyRecord(id) : undefined;
		const hasLocal = Boolean(localMetaRec);
		const remoteFile = remoteNodeFiles.get(id);
		const hasRemote = Boolean(remoteFile);
		const path = nodePath(id);

		try {
		if (hasLocal && !hasRemote) {
			// Guard against Drive files.list eventual consistency: verify remote does not already exist!
			const outcome = await pushLocalNode(id, undefined, null);
			if (outcome === 'pushed') continue;
			// File actually existed remotely despite missing from listFiles() -> fetch and reconcile below!
			const freshRaw = await adapter.getText(path);
			if (!freshRaw) continue;
			const remoteBundle = await parseAndVerifyRemoteBundle(key, id, freshRaw);
			const localDirty = Boolean(localMetaRec!.dirty || localBodyRec?.dirty);
			if (!localDirty) {
				await pullRemoteNode(remoteBundle);
			} else {
				summary.conflicts++;
				const localUpdatedAt = Math.max(localMetaRec!.updatedAt, localBodyRec?.updatedAt ?? 0);
				const localWins = localUpdatedAt >= remoteBundle.updatedAt;
				const conflictDate = new Date(summary.timestamp).toLocaleString();
				const loserMeta = localWins
					? await decryptJson<NodeMeta>(key, remoteBundle.metaEnvelope)
					: await decryptJson<NodeMeta>(key, localMetaRec!.envelope);
				const loserBody = localWins
					? remoteBundle.bodyEnvelope
						? await decryptJson<NodeBody>(key, remoteBundle.bodyEnvelope)
						: null
					: localBodyRec
						? await decryptJson<NodeBody>(key, localBodyRec.envelope)
						: null;
				await createConflictCopy(loserMeta, loserBody, `Conflicto ${conflictDate}`);
				if (localWins) {
					await pushLocalNode(id, Math.max(remoteBundle.rev, syncedNodeRevs[id] ?? 0) + 1);
				} else {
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
					options?.onNodePulled?.(remoteBundle.id);
				}
			}
			continue;
		}

		if (!hasLocal && hasRemote) {
			const raw = await adapter.getText(path);
			if (raw) {
				const bundle = await parseAndVerifyRemoteBundle(key, id, raw);
				await pullRemoteNode(bundle, remoteFile?.etag);
			}
			continue;
		}

		if (hasLocal && hasRemote && localMetaRec && remoteFile) {
			const localDirty = Boolean(localMetaRec.dirty || localBodyRec?.dirty);
			const lastSyncedRev = syncedNodeRevs[id] ?? 0;

			// Fast ETag delta skip: unchanged locally AND unchanged remotely -> 0 downloads!
			if (!localDirty && lastSyncedRev > 0 && remoteFile.etag && syncedFileEtags[path] === remoteFile.etag) {
				continue;
			}

			const snapshotMetaIv = localMetaRec.envelope.iv;
			const snapshotBodyIv = localBodyRec?.envelope.iv ?? null;

			const raw = await adapter.getText(path);
			if (!raw) {
				await pushLocalNode(id);
				continue;
			}
			const remoteBundle = await parseAndVerifyRemoteBundle(key, id, raw);
			const lastSyncedWriteId = syncedNodeWriteIds[id];
			const writeIdDiffers = Boolean(
				remoteBundle.writeId && lastSyncedWriteId && remoteBundle.writeId !== lastSyncedWriteId,
			);
			const sameRevDivergence =
				!localDirty && writeIdDiffers && remoteBundle.rev <= lastSyncedRev;
			const remoteChanged = remoteBundle.rev !== lastSyncedRev || writeIdDiffers;

			// Permanent purge handling
			if (localMetaRec.purged) {
				if (localDirty || !remoteBundle.purged) {
					await pushLocalNode(id, Math.max(remoteBundle.rev, lastSyncedRev) + 1);
				} else if (remoteFile.etag) {
					syncedFileEtags[path] = remoteFile.etag;
				}
				continue;
			}
			if (remoteBundle.purged) {
				if (localDirty) {
					// Device A purged permanently while Device B edited offline -> save B's work in Conflictos, then honor purge!
					summary.conflicts++;
					const localMetaObj = await decryptJson<NodeMeta>(key, localMetaRec.envelope);
					const localBodyObj = localBodyRec
						? await decryptJson<NodeBody>(key, localBodyRec.envelope)
						: null;
					await createConflictCopy(
						localMetaObj,
						localBodyObj,
						'Editada tras eliminación',
						remoteBundle.id,
					);
					await db.putRawNodeMetaRecord({
						id: remoteBundle.id,
						envelope: remoteBundle.metaEnvelope,
						updatedAt: remoteBundle.updatedAt,
						dirty: false,
						deleted: true,
						purged: true,
					});
					await db.purgeNodePermanently(remoteBundle.id, false);
					syncedNodeRevs[remoteBundle.id] = remoteBundle.rev;
					if (remoteBundle.writeId) syncedNodeWriteIds[remoteBundle.id] = remoteBundle.writeId;
					if (remoteFile.etag) syncedFileEtags[path] = remoteFile.etag;
					summary.pulledNodes++;
					options?.onNodePulled?.(remoteBundle.id);
				} else {
					await pullRemoteNode(remoteBundle, remoteFile.etag);
				}
				continue;
			}

			if (!localDirty && !remoteChanged) {
				if (remoteBundle.writeId) syncedNodeWriteIds[remoteBundle.id] = remoteBundle.writeId;
				if (remoteFile.etag) syncedFileEtags[path] = remoteFile.etag;
				continue;
			}
			if (localDirty && !remoteChanged) {
				const expectedWriteId = remoteBundle.writeId ?? `rev:${remoteBundle.rev}`;
				const outcome = await pushLocalNode(id, undefined, expectedWriteId);
				if (outcome === 'pushed') continue;
				// Another device pushed concurrently before our write! Re-read remote and resolve as conflict below.
				const freshRaw = await adapter.getText(path);
				if (!freshRaw) continue;
				Object.assign(remoteBundle, await parseAndVerifyRemoteBundle(key, id, freshRaw));
			}
			if (!localDirty && remoteChanged && !sameRevDivergence) {
				await pullRemoteNode(remoteBundle, remoteFile.etag);
				continue;
			}

			// Both sides changed offline (or Syncthing replaced a same-rev file with a different writeId)
			const localMetaObj = await decryptJson<NodeMeta>(key, localMetaRec.envelope);
			const localBodyObj = localBodyRec
				? await decryptJson<NodeBody>(key, localBodyRec.envelope)
				: null;
			const remoteMetaObj = await decryptJson<NodeMeta>(key, remoteBundle.metaEnvelope);
			const remoteBodyObj = remoteBundle.bodyEnvelope
				? await decryptJson<NodeBody>(key, remoteBundle.bodyEnvelope)
				: null;

			if (areNodeSnapshotsEquivalent(localMetaObj, localBodyObj, remoteMetaObj, remoteBodyObj)) {
				syncedNodeRevs[remoteBundle.id] = Math.max(remoteBundle.rev, lastSyncedRev);
				if (remoteBundle.writeId) syncedNodeWriteIds[remoteBundle.id] = remoteBundle.writeId;
				if (remoteFile.etag) syncedFileEtags[path] = remoteFile.etag;
				continue;
			}

			const localUpdatedAt = Math.max(localMetaRec.updatedAt, localBodyRec?.updatedAt ?? 0);
			const localWins =
				localUpdatedAt !== remoteBundle.updatedAt
					? localUpdatedAt > remoteBundle.updatedAt
					: (lastSyncedWriteId ?? '') >= (remoteBundle.writeId ?? '');
			const conflictDate = new Date(summary.timestamp).toLocaleString();

			const loserMeta = localWins ? remoteMetaObj : localMetaObj;
			const loserBody = localWins ? remoteBodyObj : localBodyObj;
			const loserWriteId = localWins ? remoteBundle.writeId : lastSyncedWriteId;
			const deterministicConflictId =
				sameRevDivergence && loserWriteId
					? await computeDeterministicConflictId('syncthing-conflict', `${id}:${loserWriteId}`)
					: undefined;
			const deterministicConflictWriteId = deterministicConflictId
				? `syncthing:${deterministicConflictId}`
				: undefined;

			const created = await createConflictCopy(
				loserMeta,
				loserBody,
				`Conflicto ${conflictDate}`,
				undefined,
				deterministicConflictId,
				deterministicConflictWriteId,
			);
			if (created) summary.conflicts++;

			if (localWins) {
				const nextRev = Math.max(remoteBundle.rev, lastSyncedRev) + 1;
				await pushLocalNode(id, nextRev);
			} else {
				// CAS check: did the user type NEW edits while we were resolving this conflict?
				const latestMeta = await db.getRawNodeMetaRecord(id);
				const latestBody = await db.getRawNodeBodyRecord(id);
				const userEditedDuringConflict =
					(latestMeta && latestMeta.envelope.iv !== snapshotMetaIv) ||
					(snapshotBodyIv && latestBody && latestBody.envelope.iv !== snapshotBodyIv);

				if (userEditedDuringConflict) {
					// Preserve user's brand-new edit by keeping it local & dirty; save remote copy under Conflictos too!
					await createConflictCopy(remoteMetaObj, remoteBodyObj, `Remoto ${conflictDate}`);
					syncedNodeRevs[remoteBundle.id] = remoteBundle.rev;
					if (remoteBundle.writeId) syncedNodeWriteIds[remoteBundle.id] = remoteBundle.writeId;
				} else {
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
					if (remoteBundle.writeId) syncedNodeWriteIds[remoteBundle.id] = remoteBundle.writeId;
					if (remoteFile.etag) syncedFileEtags[path] = remoteFile.etag;
					summary.pulledNodes++;
					options?.onNodePulled?.(remoteBundle.id);
				}
			}
		}
		} catch (err) {
			if (isFatalSyncError(err)) throw err;
			recordSkippedUnreadable(path, err);
		}
	}

	// 5. Reconcile encrypted attachment blobs with ETag delta skip + remote tombstones
	const localBlobs = await db.getAllRawAttachmentRecords();
	const localBlobMap = new Map(localBlobs.map((b) => [b.id, b]));
	const allBlobIds = new Set<string>([...localBlobMap.keys(), ...remoteBlobFiles.keys()]);

	for (const blobId of allBlobIds) {
		const localRec = localBlobMap.get(blobId);
		const remoteFile = remoteBlobFiles.get(blobId);
		const hasRemote = Boolean(remoteFile);
		const path = blobPath(blobId);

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
				await adapter.putText(path, JSON.stringify(tombstone));
				delete syncedFileEtags[path];
				await db.putRawAttachmentRecord({ ...localRec, dirty: false });
				summary.pushedBlobs++;
			} else if (remoteFile?.etag) {
				syncedFileEtags[path] = remoteFile.etag;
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
			await adapter.putText(path, JSON.stringify(bundle));
			delete syncedFileEtags[path];
			await db.putRawAttachmentRecord({ ...localRec, dirty: false });
			summary.pushedBlobs++;
			continue;
		}

		// Remote blob exists
		if (hasRemote && remoteFile) {
			// Fast ETag skip: already have this exact blob locally and clean -> 0 downloads!
			if (localRec && !localRec.dirty && remoteFile.etag && syncedFileEtags[path] === remoteFile.etag) {
				continue;
			}

			const raw = await adapter.getText(path);
			if (!raw) continue;
			let bundle: RemoteAttachmentBundle;
			try {
				bundle = JSON.parse(raw) as RemoteAttachmentBundle;
				const verifiedAttMeta = await decryptJson<AttachmentMeta>(key, bundle.metaEnvelope);
				if (
					bundle.id !== blobId ||
					verifiedAttMeta.id !== blobId ||
					verifiedAttMeta.nodeId !== bundle.nodeId
				) {
					throw new RemoteIntegrityError(`Integridad remota comprometida en adjunto ${blobId}.`);
				}
			} catch (err) {
				if (isFatalSyncError(err)) throw err;
				recordSkippedUnreadable(path, err);
				continue;
			}

			if (bundle.deleted) {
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
				if (remoteFile.etag) syncedFileEtags[path] = remoteFile.etag;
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
				if (remoteFile.etag) syncedFileEtags[path] = remoteFile.etag;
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
				await adapter.putText(path, JSON.stringify(pushBundle));
				delete syncedFileEtags[path];
				await db.putRawAttachmentRecord({ ...localRec, dirty: false });
				summary.pushedBlobs++;
			} else if (remoteFile.etag) {
				syncedFileEtags[path] = remoteFile.etag;
			}
		}
	}

	// 5. Sync encrypted calendar items (`calendar/<id>.enc`) with LWW by rev/updatedAt
	const localCalRecords = await db.getAllRawCalendarRecords();
	const localCalMap = new Map<string, StoredCalendarItemRecord>();
	for (const rec of localCalRecords) {
		localCalMap.set(rec.id, rec);
	}
	const remoteCalFiles = new Map<string, RemoteFileMeta>();
	for (const rf of remoteFiles) {
		const cid = parseIdFromPath(rf.path, CALENDAR_PREFIX, CALENDAR_SUFFIX);
		if (cid) remoteCalFiles.set(cid, rf);
	}

	const allCalIds = new Set<string>([...localCalMap.keys(), ...remoteCalFiles.keys()]);
	let pushedCalendar = 0;
	let pulledCalendar = 0;

	for (const id of allCalIds) {
		const path = calendarPath(id);
		const localRec = localCalMap.get(id);
		const remoteFile = remoteCalFiles.get(id);

		if (localRec && !remoteFile) {
			const localItem = await decryptJson<CalendarItem>(key, localRec.envelope);
			const bundle: RemoteCalendarBundle = {
				version: 1,
				id: localItem.id,
				rev: localItem.rev,
				updatedAt: localItem.updatedAt,
				deleted: localItem.deletedAt !== null,
				envelope: localRec.envelope,
			};
			await adapter.putText(path, JSON.stringify(bundle));
			delete syncedFileEtags[path];
			await db.markCalendarClean(id);
			pushedCalendar++;
			continue;
		}

		if (remoteFile) {
			if (localRec && !localRec.dirty && remoteFile.etag && syncedFileEtags[path] === remoteFile.etag) {
				continue;
			}
			const raw = await adapter.getText(path);
			if (!raw) continue;
			let remoteBundle: RemoteCalendarBundle;
			let remoteItem: CalendarItem;
			try {
				remoteBundle = JSON.parse(raw) as RemoteCalendarBundle;
				remoteItem = await decryptJson<CalendarItem>(key, remoteBundle.envelope);
				if (remoteItem.id !== id || remoteItem.rev !== remoteBundle.rev) {
					throw new RemoteIntegrityError(`Integridad remota comprometida en evento de calendario ${id}.`);
				}
			} catch (err) {
				if (isFatalSyncError(err)) throw err;
				recordSkippedUnreadable(path, err);
				continue;
			}

			if (!localRec) {
				await db.putRawCalendarRecord({
					id,
					envelope: remoteBundle.envelope,
					updatedAt: remoteItem.updatedAt,
					dirty: false,
					deleted: remoteItem.deletedAt !== null,
				});
				if (remoteFile.etag) syncedFileEtags[path] = remoteFile.etag;
				pulledCalendar++;
				continue;
			}

			const localItem = await decryptJson<CalendarItem>(key, localRec.envelope);
			const remoteWins =
				remoteItem.rev > localItem.rev ||
				(remoteItem.rev === localItem.rev && remoteItem.updatedAt > localItem.updatedAt);

			if (remoteWins) {
				await db.putRawCalendarRecord({
					id,
					envelope: remoteBundle.envelope,
					updatedAt: remoteItem.updatedAt,
					dirty: false,
					deleted: remoteItem.deletedAt !== null,
				});
				if (remoteFile.etag) syncedFileEtags[path] = remoteFile.etag;
				pulledCalendar++;
			} else if (
				localRec.dirty ||
				localItem.rev > remoteItem.rev ||
				localItem.updatedAt > remoteItem.updatedAt
			) {
				const pushBundle: RemoteCalendarBundle = {
					version: 1,
					id: localItem.id,
					rev: localItem.rev,
					updatedAt: localItem.updatedAt,
					deleted: localItem.deletedAt !== null,
					envelope: localRec.envelope,
				};
				await adapter.putText(path, JSON.stringify(pushBundle));
				delete syncedFileEtags[path];
				await db.markCalendarClean(id);
				pushedCalendar++;
			} else if (remoteFile.etag) {
				syncedFileEtags[path] = remoteFile.etag;
			}
		}
	}

	if (pushedCalendar > 0) summary.pushedCalendar = pushedCalendar;
	if (pulledCalendar > 0) summary.pulledCalendar = pulledCalendar;

	// 6. Process Syncthing .sync-conflict-* files deterministically without duplicating copies
	for (const sc of syncthingConflictFiles) {
		try {
			const raw = await adapter.getText(sc.file.path);
			if (!raw) continue;

			if (sc.subdir === 'nodes') {
				const conflictBundle = await parseAndVerifyRemoteBundle(key, sc.baseId, raw);
				const conflictMeta = await decryptJson<NodeMeta>(key, conflictBundle.metaEnvelope);
				const conflictBody = conflictBundle.bodyEnvelope
					? await decryptJson<NodeBody>(key, conflictBundle.bodyEnvelope)
					: null;

				const localMetaRec = await db.getRawNodeMetaRecord(sc.baseId);
				const localBodyRec =
					localMetaRec && !localMetaRec.purged
						? await db.getRawNodeBodyRecord(sc.baseId)
						: undefined;
				let matchesCurrent = false;
				if (conflictBundle.writeId && syncedNodeWriteIds[sc.baseId] === conflictBundle.writeId) {
					matchesCurrent = true;
				} else if (localMetaRec && !localMetaRec.purged) {
					const localMetaObj = await decryptJson<NodeMeta>(key, localMetaRec.envelope);
					const localBodyObj = localBodyRec
						? await decryptJson<NodeBody>(key, localBodyRec.envelope)
						: null;
					matchesCurrent = areNodeSnapshotsEquivalent(
						localMetaObj,
						localBodyObj,
						conflictMeta,
						conflictBody,
					);
				}

				if (!matchesCurrent && !conflictBundle.purged) {
					const deterministicId = await computeDeterministicConflictId(
						'syncthing-conflict',
						`${sc.baseId}:${conflictBundle.writeId ?? conflictBundle.metaEnvelope.iv}`,
					);
					const deterministicWriteId = `syncthing:${deterministicId}`;
					const existsLocally = Boolean(await db.getRawNodeMetaRecord(deterministicId));
					const existsRemotely =
						remoteNodeFiles.has(deterministicId) ||
						Boolean(await adapter.getText(nodePath(deterministicId)));
					if (!existsLocally && !existsRemotely) {
						const conflictDate = new Date(summary.timestamp).toLocaleString();
						const created = await createConflictCopy(
							conflictMeta,
							conflictBody,
							`Conflicto ${conflictDate}`,
							undefined,
							deterministicId,
							deterministicWriteId,
						);
						if (created) summary.conflicts++;
					}
				}
			} else if (sc.subdir === 'calendar') {
				const remoteBundle = JSON.parse(raw) as RemoteCalendarBundle;
				const remoteItem = await decryptJson<CalendarItem>(key, remoteBundle.envelope);
				if (remoteItem.id === sc.baseId && remoteItem.rev === remoteBundle.rev) {
					const localRec = await db
						.getAllRawCalendarRecords()
						.then((list) => list.find((r) => r.id === sc.baseId));
					const localItem = localRec ? await decryptJson<CalendarItem>(key, localRec.envelope) : null;
					if (
						!localItem ||
						remoteItem.rev > localItem.rev ||
						(remoteItem.rev === localItem.rev && remoteItem.updatedAt > localItem.updatedAt)
					) {
						await db.putRawCalendarRecord({
							id: sc.baseId,
							envelope: remoteBundle.envelope,
							updatedAt: remoteItem.updatedAt,
							dirty: true,
							deleted: remoteItem.deletedAt !== null,
						});
						await adapter.putText(calendarPath(sc.baseId), JSON.stringify(remoteBundle));
						await db.markCalendarClean(sc.baseId);
						pulledCalendar++;
						summary.pulledCalendar = pulledCalendar;
					}
				}
			} else if (sc.subdir === 'blobs') {
				const bundle = JSON.parse(raw) as RemoteAttachmentBundle;
				const verifiedAttMeta = await decryptJson<AttachmentMeta>(key, bundle.metaEnvelope);
				if (bundle.id === sc.baseId && verifiedAttMeta.id === sc.baseId && !bundle.deleted) {
					const existing = await db.getRawAttachmentRecord(sc.baseId);
					if (!existing) {
						const ctBytes = base64ToBytes(bundle.ct);
						await db.putRawAttachmentRecord({
							id: bundle.id,
							nodeId: bundle.nodeId,
							metaEnvelope: bundle.metaEnvelope,
							iv: bundle.iv,
							ciphertext: ctBytes.buffer,
							updatedAt: bundle.updatedAt,
							dirty: false,
							deleted: false,
						});
						summary.pulledBlobs++;
					}
				}
			}

			await adapter.deleteFile(sc.file.path).catch(() => {});
		} catch (err) {
			if (isFatalSyncError(err)) throw err;
			recordSkippedUnreadable(sc.file.path, err);
		}
	}

	// Repair any orphaned conflict copies or duplicate Conflictos folders and push repairs immediately
	const hierarchyRepair = await repairConflictsHierarchy(db, key, { syncedNodeRevs });
	if (hierarchyRepair.touchedRoot) {
		const { id, action } = hierarchyRepair.touchedRoot;
		await pushConflictsRoot(id, action, isConflictsRootId(id) ? `root:${id}` : undefined);
	}
	for (const repairedId of hierarchyRepair.repairedIds) {
		await pushLocalNode(repairedId);
	}

	// Do NOT blindly overwrite syncedFileEtags via a trailing listFiles() call:
	// another device could have modified a different file concurrently, and recording
	// its new ETag without downloading it would cause us to skip that change forever.

	await clearStagedUpTo(syncStartedAt);
	return { summary, syncedNodeRevs, syncedNodeWriteIds, syncedFileEtags };
}

/**
 * Downloads new or modified encrypted remote envelopes into IndexedDB `sync_staging`
 * WITHOUT needing the vault's master CryptoKey (safe while locked).
 * Never touches live records or executes remote purge/delete flags until unlocked and verified.
 */
export async function blindSyncLockedVault(
	db: VaultDb,
	adapter: SyncAdapter,
	prevSyncedEtags?: Record<string, string>,
): Promise<BlindSyncResult> {
	const timestamp = Date.now();
	const localVaultMeta = await db.getVaultMeta();
	if (!localVaultMeta || !adapter.isConnected()) {
		return {
			downloaded: 0,
			stagedTotal: await db.countStagedRemoteFiles(),
			keyRotatedRemotely: false,
			timestamp,
		};
	}
	assertVaultFormatCompatible(localVaultMeta);

	let downloaded = 0;

	const remoteVaultRaw = await adapter.getText(VAULT_META_PATH);
	if (remoteVaultRaw) {
		const remoteVault = JSON.parse(remoteVaultRaw) as VaultMeta;
		assertVaultFormatCompatible(remoteVault);
		if (remoteVault.vaultId !== localVaultMeta.vaultId) {
			throw new Error(
				'La carpeta remota pertenece a otro contenedor (vaultId distinto). Usá una carpeta separada por contenedor.',
			);
		}
		const localKeyGen = localVaultMeta.keyGeneration ?? 1;
		const remoteKeyGen = remoteVault.keyGeneration ?? 1;
		if (remoteKeyGen > localKeyGen) {
			await db.putStagedRemoteFile({
				path: VAULT_META_PATH,
				rawJson: remoteVaultRaw,
				fetchedAt: timestamp,
			});
			return {
				downloaded: 1,
				stagedTotal: await db.countStagedRemoteFiles(),
				keyRotatedRemotely: true,
				remoteKeyGeneration: remoteKeyGen,
				localKeyGeneration: localKeyGen,
				timestamp,
			};
		}
	}

	const existingStaged = await db.getAllStagedRemoteFiles();
	const stagedByPath = new Map(existingStaged.map((s) => [s.path, s]));

	const remoteFiles = await adapter.listFiles();
	for (const remoteFile of remoteFiles) {
		const path = remoteFile.path;
		const isSyncableEnvelope =
			(path.startsWith(NODE_PREFIX) && path.endsWith(NODE_SUFFIX)) ||
			(path.startsWith(BLOB_PREFIX) && path.endsWith(BLOB_SUFFIX)) ||
			(path.startsWith(CALENDAR_PREFIX) && path.endsWith(CALENDAR_SUFFIX));
		if (!isSyncableEnvelope) continue;

		if (
			remoteFile.etag &&
			(prevSyncedEtags?.[path] === remoteFile.etag || stagedByPath.get(path)?.etag === remoteFile.etag)
		) {
			continue;
		}

		const rawJson = await adapter.getText(path);
		if (!rawJson) continue;
		await db.putStagedRemoteFile({
			path,
			rawJson,
			etag: remoteFile.etag,
			fetchedAt: timestamp,
		});
		downloaded++;
	}

	return {
		downloaded,
		stagedTotal: await db.countStagedRemoteFiles(),
		keyRotatedRemotely: false,
		timestamp,
	};
}

/**
 * Verifies and reconciles encrypted bundles previously downloaded by `blindSyncLockedVault`
 * once the vault is unlocked with its CryptoKey (works even if currently offline).
 */
export async function applyStagedSync(
	db: VaultDb,
	key: CryptoKey,
	prevSyncedRevs: Record<string, number>,
	prevSyncedEtags?: Record<string, string>,
	options?: {
		onNodePulled?: (nodeId: string) => void;
		prevSyncedWriteIds?: Record<string, string>;
	},
): Promise<SyncResult | null> {
	const staged = await db.getAllStagedRemoteFiles();
	if (staged.length === 0) return null;

	const localVaultMeta = await db.getVaultMeta();
	if (!localVaultMeta) {
		await db.clearStagedRemoteFiles();
		return null;
	}

	// Check staged vault.meta.json for remote key rotation first
	const stagedMeta = staged.find((s) => s.path === VAULT_META_PATH);
	if (stagedMeta) {
		try {
			const remoteVault = JSON.parse(stagedMeta.rawJson) as VaultMeta;
			const localKeyGen = localVaultMeta.keyGeneration ?? 1;
			const remoteKeyGen = remoteVault.keyGeneration ?? 1;
			if (remoteKeyGen > localKeyGen) {
				await db.clearStagedRemoteFiles();
				throw new VaultKeyRotatedRemotelyError(remoteKeyGen, localKeyGen);
			}
		} catch (err) {
			if (err instanceof VaultKeyRotatedRemotelyError) throw err;
		}
		await db.deleteStagedRemoteFile(VAULT_META_PATH);
	}

	const syncedNodeRevs: Record<string, number> = { ...prevSyncedRevs };
	const syncedNodeWriteIds: Record<string, string> = { ...(options?.prevSyncedWriteIds ?? {}) };
	const syncedFileEtags: Record<string, string> = { ...(prevSyncedEtags ?? {}) };
	const summary: SyncSummary = {
		pushedNodes: 0,
		pulledNodes: 0,
		conflicts: 0,
		pushedBlobs: 0,
		pulledBlobs: 0,
		timestamp: Date.now(),
	};

	const stagedNodes = staged
		.filter((s) => s.path.startsWith(NODE_PREFIX) && s.path.endsWith(NODE_SUFFIX))
		.sort((a, b) => {
			const aId = parseIdFromPath(a.path, NODE_PREFIX, NODE_SUFFIX);
			const bId = parseIdFromPath(b.path, NODE_PREFIX, NODE_SUFFIX);
			const aRoot = isConflictsRootId(aId) ? 0 : 1;
			const bRoot = isConflictsRootId(bId) ? 0 : 1;
			return aRoot - bRoot;
		});
	const stagedBlobs = staged.filter((s) => s.path.startsWith(BLOB_PREFIX) && s.path.endsWith(BLOB_SUFFIX));
	const stagedCal = staged.filter((s) => s.path.startsWith(CALENDAR_PREFIX) && s.path.endsWith(CALENDAR_SUFFIX));

	// 1. Apply staged nodes (with strict AES-256-GCM integrity verification!)
	for (const rec of stagedNodes) {
		const id = parseIdFromPath(rec.path, NODE_PREFIX, NODE_SUFFIX);
		if (!id) {
			await db.deleteStagedRemoteFile(rec.path);
			continue;
		}

		let bundle: RemoteNodeBundle;
		try {
			bundle = await parseAndVerifyRemoteBundle(key, id, rec.rawJson);
		} catch (err) {
			console.warn(`[AoniKeep] Sobres en staging rechazado por integridad inválida (${id}):`, err);
			await db.deleteStagedRemoteFile(rec.path);
			continue;
		}

		const localMetaRec = await db.getRawNodeMetaRecord(id);
		const localBodyRec =
			localMetaRec && !localMetaRec.purged ? await db.getRawNodeBodyRecord(id) : undefined;
		const localDirty = Boolean(localMetaRec?.dirty || localBodyRec?.dirty);
		const lastSyncedRev = syncedNodeRevs[id] ?? 0;
		const lastSyncedWriteId = syncedNodeWriteIds[id];
		const writeIdDiffers = Boolean(
			bundle.writeId && lastSyncedWriteId && bundle.writeId !== lastSyncedWriteId,
		);

		// Reject stale staging snapshots that are older than or already reflected in our sync baseline
		if (
			bundle.rev < lastSyncedRev ||
			(rec.etag && syncedFileEtags[rec.path] === rec.etag) ||
			(bundle.writeId && lastSyncedWriteId && bundle.writeId === lastSyncedWriteId)
		) {
			await db.deleteStagedRemoteFile(rec.path);
			continue;
		}

		if (!localMetaRec) {
			if (!bundle.purged) {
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
				summary.pulledNodes++;
				options?.onNodePulled?.(bundle.id);
			}
			syncedNodeRevs[bundle.id] = bundle.rev;
			if (bundle.writeId) syncedNodeWriteIds[bundle.id] = bundle.writeId;
			if (rec.etag) syncedFileEtags[rec.path] = rec.etag;
			await db.deleteStagedRemoteFile(rec.path);
			continue;
		}

		if (localMetaRec.purged) {
			if (bundle.purged && rec.etag) {
				syncedFileEtags[rec.path] = rec.etag;
			}
			await db.deleteStagedRemoteFile(rec.path);
			continue;
		}

		if (!localDirty) {
			if (bundle.rev === lastSyncedRev && !writeIdDiffers) {
				await db.deleteStagedRemoteFile(rec.path);
				continue;
			}
			const localMetaObj = await decryptJson<NodeMeta>(key, localMetaRec.envelope);
			const localBodyObj = localBodyRec
				? await decryptJson<NodeBody>(key, localBodyRec.envelope)
				: null;
			const localEffectiveRev = Math.max(localMetaObj.rev, localBodyObj?.rev ?? 0);
			if (bundle.rev < localEffectiveRev) {
				await db.deleteStagedRemoteFile(rec.path);
				continue;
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
			} else {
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
			}
			syncedNodeRevs[bundle.id] = bundle.rev;
			if (bundle.writeId) syncedNodeWriteIds[bundle.id] = bundle.writeId;
			if (rec.etag) syncedFileEtags[rec.path] = rec.etag;
			summary.pulledNodes++;
			options?.onNodePulled?.(bundle.id);
			await db.deleteStagedRemoteFile(rec.path);
			continue;
		}

		// Local node IS dirty
		if (bundle.rev === lastSyncedRev && !writeIdDiffers) {
			// Remote didn't change relative to our base; leave local dirty for the next online push.
			if (rec.etag) syncedFileEtags[rec.path] = rec.etag;
			await db.deleteStagedRemoteFile(rec.path);
			continue;
		}

		if (bundle.purged) {
			summary.conflicts++;
			const localMetaObj = await decryptJson<NodeMeta>(key, localMetaRec.envelope);
			const localBodyObj = localBodyRec
				? await decryptJson<NodeBody>(key, localBodyRec.envelope)
				: null;
			await createConflictCopyInDb(
				db,
				key,
				summary.timestamp,
				localMetaObj,
				localBodyObj,
				'Editada tras eliminación',
				bundle.id,
			);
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
			if (bundle.writeId) syncedNodeWriteIds[bundle.id] = bundle.writeId;
			if (rec.etag) syncedFileEtags[rec.path] = rec.etag;
			summary.pulledNodes++;
			options?.onNodePulled?.(bundle.id);
			await db.deleteStagedRemoteFile(rec.path);
			continue;
		}

		// Both local and remote changed -> LWW winner, loser preserved in Conflictos
		summary.conflicts++;
		const localUpdatedAt = Math.max(localMetaRec.updatedAt, localBodyRec?.updatedAt ?? 0);
		const localWins = localUpdatedAt >= bundle.updatedAt;
		const conflictDate = new Date(summary.timestamp).toLocaleString();
		const loserMeta = localWins
			? await decryptJson<NodeMeta>(key, bundle.metaEnvelope)
			: await decryptJson<NodeMeta>(key, localMetaRec.envelope);
		const loserBody = localWins
			? bundle.bodyEnvelope
				? await decryptJson<NodeBody>(key, bundle.bodyEnvelope)
				: null
			: localBodyRec
				? await decryptJson<NodeBody>(key, localBodyRec.envelope)
				: null;
		await createConflictCopyInDb(
			db,
			key,
			summary.timestamp,
			loserMeta,
			loserBody,
			`Conflicto ${conflictDate}`,
		);
		if (!localWins) {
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
			if (bundle.writeId) syncedNodeWriteIds[bundle.id] = bundle.writeId;
			if (rec.etag) syncedFileEtags[rec.path] = rec.etag;
			summary.pulledNodes++;
			options?.onNodePulled?.(bundle.id);
		} else {
			// Record the staged remote version as our new base so the next live sync pushes cleanly without duplicating the conflict copy!
			syncedNodeRevs[bundle.id] = bundle.rev;
			if (bundle.writeId) syncedNodeWriteIds[bundle.id] = bundle.writeId;
			if (rec.etag) syncedFileEtags[rec.path] = rec.etag;
		}
		await db.deleteStagedRemoteFile(rec.path);
	}

	await repairConflictsHierarchy(db, key, { syncedNodeRevs });

	// 2. Apply staged attachment blobs
	for (const rec of stagedBlobs) {
		const id = parseIdFromPath(rec.path, BLOB_PREFIX, BLOB_SUFFIX);
		if (!id) {
			await db.deleteStagedRemoteFile(rec.path);
			continue;
		}
		if (rec.etag && syncedFileEtags[rec.path] === rec.etag) {
			await db.deleteStagedRemoteFile(rec.path);
			continue;
		}
		try {
			const bundle = JSON.parse(rec.rawJson) as RemoteAttachmentBundle;
			const localRec = await db.getRawAttachmentRecord(id);
			if (localRec && bundle.updatedAt < localRec.updatedAt) {
				await db.deleteStagedRemoteFile(rec.path);
				continue;
			}
			if (bundle.deleted) {
				if (localRec && !localRec.dirty) {
					await db.putRawAttachmentRecord({
						...localRec,
						deleted: true,
						updatedAt: bundle.updatedAt,
						ciphertext: new ArrayBuffer(0),
						iv: '',
						dirty: false,
					});
					summary.pulledBlobs++;
				}
				if (rec.etag) syncedFileEtags[rec.path] = rec.etag;
			} else if (!localRec || !localRec.dirty) {
				const bytes = base64ToBytes(bundle.ct);
				const buf = new ArrayBuffer(bytes.byteLength);
				new Uint8Array(buf).set(bytes);
				await db.putRawAttachmentRecord({
					id: bundle.id,
					nodeId: bundle.nodeId,
					metaEnvelope: bundle.metaEnvelope,
					iv: bundle.iv,
					ciphertext: buf,
					updatedAt: bundle.updatedAt,
					dirty: false,
					deleted: false,
				});
				if (rec.etag) syncedFileEtags[rec.path] = rec.etag;
				summary.pulledBlobs++;
			}
		} catch (err) {
			console.warn(`[AoniKeep] Adjunto en staging omitido (${id}):`, err);
		}
		await db.deleteStagedRemoteFile(rec.path);
	}

	// 3. Apply staged calendar items (with integrity check!)
	let pulledCalendar = 0;
	const localCalMap = new Map((await db.getAllRawCalendarRecords()).map((r) => [r.id, r]));
	for (const rec of stagedCal) {
		const id = parseIdFromPath(rec.path, CALENDAR_PREFIX, CALENDAR_SUFFIX);
		if (!id) {
			await db.deleteStagedRemoteFile(rec.path);
			continue;
		}
		if (rec.etag && syncedFileEtags[rec.path] === rec.etag) {
			await db.deleteStagedRemoteFile(rec.path);
			continue;
		}
		try {
			const remoteBundle = JSON.parse(rec.rawJson) as RemoteCalendarBundle;
			const remoteItem = await decryptJson<CalendarItem>(key, remoteBundle.envelope);
			if (remoteItem.id !== id || remoteItem.rev !== remoteBundle.rev) {
				console.warn(`[AoniKeep] Evento de calendario en staging rechazado (${id}).`);
				await db.deleteStagedRemoteFile(rec.path);
				continue;
			}
			const localRec = localCalMap.get(id);
			if (!localRec) {
				await db.putRawCalendarRecord({
					id,
					envelope: remoteBundle.envelope,
					updatedAt: remoteItem.updatedAt,
					dirty: false,
					deleted: remoteItem.deletedAt !== null,
				});
				if (rec.etag) syncedFileEtags[rec.path] = rec.etag;
				pulledCalendar++;
			} else {
				const localItem = await decryptJson<CalendarItem>(key, localRec.envelope);
				if (remoteItem.rev < localItem.rev) {
					await db.deleteStagedRemoteFile(rec.path);
					continue;
				}
				const remoteWins =
					(!localRec.dirty && remoteItem.rev > localItem.rev) ||
					(!localRec.dirty &&
						remoteItem.rev === localItem.rev &&
						remoteItem.updatedAt > localItem.updatedAt) ||
					remoteItem.rev > localItem.rev ||
					(remoteItem.rev === localItem.rev && remoteItem.updatedAt > localItem.updatedAt);
				if (remoteWins) {
					await db.putRawCalendarRecord({
						id,
						envelope: remoteBundle.envelope,
						updatedAt: remoteItem.updatedAt,
						dirty: false,
						deleted: remoteItem.deletedAt !== null,
					});
					if (rec.etag) syncedFileEtags[rec.path] = rec.etag;
					pulledCalendar++;
				}
			}
		} catch (err) {
			console.warn(`[AoniKeep] Evento de calendario en staging omitido (${id}):`, err);
		}
		await db.deleteStagedRemoteFile(rec.path);
	}
	if (pulledCalendar > 0) summary.pulledCalendar = pulledCalendar;

	return { summary, syncedNodeRevs, syncedNodeWriteIds, syncedFileEtags };
}
