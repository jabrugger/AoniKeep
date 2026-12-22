import {
	assertSafePbkdf2Iterations,
	base64ToBytes,
	bytesToBase64,
	DEFAULT_PBKDF2_ITERATIONS,
	decryptJson,
	deriveVaultKey,
	encryptJson,
	randomBytes,
} from '../crypto/vaultCrypto.js';
import {
	ATTACHMENT_LINK_PREFIX,
	NODE_LINK_PREFIX,
	makeAttachmentLink,
	makeNodeLink,
} from '../editor/links.js';
import type { VaultStore } from '../stores/vault.svelte.js';
import type { AttachmentMeta, EncryptedEnvelope, NodeMeta } from '../types.js';

export interface ExportedNodeRecord {
	id: string;
	parentId: string | null;
	order: number;
	title: string;
	content: string;
	icon: string | null;
	color: string | null;
	isReadOnly: boolean;
	isProtected: boolean;
	createdAt: number;
	updatedAt: number;
}

export interface ExportedAttachmentRecord {
	id: string;
	nodeId: string;
	name: string;
	mimeType: string;
	size: number;
	sha256: string;
	createdAt: number;
	dataBase64: string;
}

export interface AoniKeepBackupPayload {
	format: 'aonikeep-backup';
	version: 1;
	exportedAt: number;
	containerName: string;
	nodes: ExportedNodeRecord[];
	attachments?: ExportedAttachmentRecord[];
}

export interface AoniKeepBackupFile {
	format: 'aonikeep-backup';
	version: 1;
	encrypted: boolean;
	salt?: string;
	iterations?: number;
	envelope?: EncryptedEnvelope;
	payload?: AoniKeepBackupPayload;
}

function buildBackupPayload(
	nodes: readonly NodeMeta[],
	bodiesById: ReadonlyMap<string, string>,
	containerName: string,
	attachments: readonly { meta: AttachmentMeta; bytes: Uint8Array<ArrayBuffer> }[] = [],
): AoniKeepBackupPayload {
	const exportedNodes: ExportedNodeRecord[] = nodes
		.filter((n) => n.deletedAt === null)
		.map((n) => ({
			id: n.id,
			parentId: n.parentId,
			order: n.order,
			title: n.title,
			content: bodiesById.get(n.id) ?? '',
			icon: n.icon,
			color: n.color,
			isReadOnly: n.isReadOnly,
			isProtected: n.isProtected,
			createdAt: n.createdAt,
			updatedAt: n.updatedAt,
		}));

	const exportedAttachments: ExportedAttachmentRecord[] = attachments.map(({ meta, bytes }) => ({
		id: meta.id,
		nodeId: meta.nodeId,
		name: meta.name,
		mimeType: meta.mimeType,
		size: meta.size,
		sha256: meta.sha256,
		createdAt: meta.createdAt,
		dataBase64: bytesToBase64(bytes),
	}));

	return {
		format: 'aonikeep-backup',
		version: 1,
		exportedAt: Date.now(),
		containerName,
		nodes: exportedNodes,
		attachments: exportedAttachments,
	};
}

export async function createAoniKeepBackup(
	nodes: readonly NodeMeta[],
	bodiesById: ReadonlyMap<string, string>,
	containerName: string,
	password?: string,
	attachments: readonly { meta: AttachmentMeta; bytes: Uint8Array<ArrayBuffer> }[] = [],
	iterations = DEFAULT_PBKDF2_ITERATIONS,
): Promise<string> {
	const payload = buildBackupPayload(nodes, bodiesById, containerName, attachments);

	if (password && password.trim().length > 0) {
		const salt = randomBytes(16);
		const key = await deriveVaultKey(password, salt, iterations);
		const envelope = await encryptJson(key, payload);
		const file: AoniKeepBackupFile = {
			format: 'aonikeep-backup',
			version: 1,
			encrypted: true,
			salt: bytesToBase64(salt),
			iterations,
			envelope,
		};
		return JSON.stringify(file, null, 2);
	}

	const file: AoniKeepBackupFile = {
		format: 'aonikeep-backup',
		version: 1,
		encrypted: false,
		payload,
	};
	return JSON.stringify(file, null, 2);
}

/**
 * Creates an encrypted `.aonikeep` backup directly with an already-unlocked vault `CryptoKey`.
 * Never requires storing the master password on disk; the resulting file decrypts with the
 * container's master password via `parseAoniKeepBackup(raw, masterPassword)`.
 */
export async function createAoniKeepBackupWithKey(
	key: CryptoKey,
	salt: string,
	iterations: number,
	nodes: readonly NodeMeta[],
	bodiesById: ReadonlyMap<string, string>,
	containerName: string,
	attachments: readonly { meta: AttachmentMeta; bytes: Uint8Array<ArrayBuffer> }[] = [],
): Promise<string> {
	const payload = buildBackupPayload(nodes, bodiesById, containerName, attachments);
	const envelope = await encryptJson(key, payload);
	const file: AoniKeepBackupFile = {
		format: 'aonikeep-backup',
		version: 1,
		encrypted: true,
		salt,
		iterations,
		envelope,
	};
	return JSON.stringify(file, null, 2);
}

export async function parseAoniKeepBackup(
	rawJson: string,
	password?: string,
): Promise<AoniKeepBackupPayload> {
	const file = JSON.parse(rawJson) as AoniKeepBackupFile;
	if (file.format !== 'aonikeep-backup') {
		throw new Error('El archivo no es un backup válido de AoniKeep (.aonikeep).');
	}
	if (!file.encrypted) {
		if (!file.payload) throw new Error('Backup sin contenido.');
		return file.payload;
	}
	if (!password) {
		throw new Error('PASSWORD_REQUIRED');
	}
	if (!file.salt || !file.envelope) {
		throw new Error('Backup cifrado incompleto.');
	}
	const iterations = file.iterations ?? DEFAULT_PBKDF2_ITERATIONS;
	assertSafePbkdf2Iterations(iterations);
	const key = await deriveVaultKey(password, base64ToBytes(file.salt), iterations);
	try {
		return await decryptJson<AoniKeepBackupPayload>(key, file.envelope);
	} catch {
		throw new Error('Contraseña incorrecta para este archivo .aonikeep.');
	}
}

export interface ImportedTreeNode {
	originalId?: string;
	title: string;
	content: string;
	icon?: string | null;
	color?: string | null;
	isReadOnly?: boolean;
	isProtected?: boolean;
	children: ImportedTreeNode[];
}

export function flatBackupToImportedTree(nodes: readonly ExportedNodeRecord[]): ImportedTreeNode[] {
	const byId = new Map<string, ImportedTreeNode>();
	const roots: ImportedTreeNode[] = [];
	const sorted = [...nodes].sort((a, b) => a.order - b.order);

	for (const n of sorted) {
		byId.set(n.id, {
			originalId: n.id,
			title: n.title,
			content: n.content,
			icon: n.icon,
			color: n.color,
			isReadOnly: n.isReadOnly,
			isProtected: n.isProtected,
			children: [],
		});
	}

	for (const n of sorted) {
		const item = byId.get(n.id)!;
		if (n.parentId && byId.has(n.parentId)) {
			byId.get(n.parentId)!.children.push(item);
		} else {
			roots.push(item);
		}
	}

	return roots;
}

export function remapInternalLinks(
	content: string,
	nodeIdMap: ReadonlyMap<string, string>,
	attIdMap: ReadonlyMap<string, string>,
): string {
	let result = content;
	for (const [oldId, newId] of nodeIdMap.entries()) {
		const oldUri = makeNodeLink(oldId);
		const rawOldUri = `${NODE_LINK_PREFIX}${oldId}`;
		const newUri = makeNodeLink(newId);
		result = result.replaceAll(oldUri, newUri).replaceAll(rawOldUri, newUri);
	}
	for (const [oldId, newId] of attIdMap.entries()) {
		const oldUri = makeAttachmentLink(oldId);
		const rawOldUri = `${ATTACHMENT_LINK_PREFIX}${oldId}`;
		const newUri = makeAttachmentLink(newId);
		result = result.replaceAll(oldUri, newUri).replaceAll(rawOldUri, newUri);
	}
	return result;
}

export async function insertImportedTreeIntoVault(
	vault: VaultStore,
	roots: readonly ImportedTreeNode[],
	parentId: string | null = null,
	attachments: readonly ExportedAttachmentRecord[] = [],
): Promise<number> {
	let count = 0;
	const nodeIdMap = new Map<string, string>();
	const createdEntries: { newId: string; rawContent: string; isReadOnly: boolean; isProtected: boolean }[] = [];

	const insertRecursive = async (
		items: readonly ImportedTreeNode[],
		currentParentId: string | null,
	) => {
		for (const item of items) {
			const created = await vault.createNode(currentParentId, item.title || 'Sin título', {
				icon: item.icon ?? null,
				color: item.color ?? null,
				initialContent: item.content,
			});
			if (item.originalId) {
				nodeIdMap.set(item.originalId, created.id);
			}
			createdEntries.push({
				newId: created.id,
				rawContent: item.content,
				isReadOnly: Boolean(item.isReadOnly),
				isProtected: Boolean(item.isProtected),
			});
			count++;
			if (item.children.length > 0) {
				await insertRecursive(item.children, created.id);
			}
		}
	};

	await insertRecursive(roots, parentId);

	// Import attachments mapped to the new node IDs
	const attIdMap = new Map<string, string>();
	for (const att of attachments) {
		const mappedNodeId = nodeIdMap.get(att.nodeId);
		if (!mappedNodeId) continue;
		const bytes = base64ToBytes(att.dataBase64);
		const createdAtt = await vault.importAttachmentBytes(
			mappedNodeId,
			{
				name: att.name,
				mimeType: att.mimeType,
				size: att.size,
				sha256: att.sha256,
				createdAt: att.createdAt,
			},
			bytes,
		);
		attIdMap.set(att.id, createdAtt.id);
	}

	// Rewrite internal node & attachment links, then apply readOnly/protected flags
	for (const entry of createdEntries) {
		if (nodeIdMap.size > 0 || attIdMap.size > 0) {
			const remapped = remapInternalLinks(entry.rawContent, nodeIdMap, attIdMap);
			if (remapped !== entry.rawContent) {
				await vault.saveNodeContent(entry.newId, remapped);
			}
		}
		if (entry.isReadOnly || entry.isProtected) {
			await vault.updateNodeMeta(entry.newId, {
				isReadOnly: entry.isReadOnly,
				isProtected: entry.isProtected,
			});
		}
	}

	return count;
}
