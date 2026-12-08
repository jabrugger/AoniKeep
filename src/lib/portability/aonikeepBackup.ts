import {
	base64ToBytes,
	bytesToBase64,
	DEFAULT_PBKDF2_ITERATIONS,
	decryptJson,
	deriveVaultKey,
	encryptJson,
	randomBytes,
} from '../crypto/vaultCrypto.js';
import type { VaultStore } from '../stores/vault.svelte.js';
import type { EncryptedEnvelope, NodeMeta } from '../types.js';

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

export interface AoniKeepBackupPayload {
	format: 'aonikeep-backup';
	version: 1;
	exportedAt: number;
	containerName: string;
	nodes: ExportedNodeRecord[];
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

export async function createAoniKeepBackup(
	nodes: readonly NodeMeta[],
	bodiesById: ReadonlyMap<string, string>,
	containerName: string,
	password?: string,
): Promise<string> {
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

	const payload: AoniKeepBackupPayload = {
		format: 'aonikeep-backup',
		version: 1,
		exportedAt: Date.now(),
		containerName,
		nodes: exportedNodes,
	};

	if (password && password.trim().length > 0) {
		const salt = randomBytes(16);
		const iterations = DEFAULT_PBKDF2_ITERATIONS;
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
	const key = await deriveVaultKey(
		password,
		base64ToBytes(file.salt),
		file.iterations ?? DEFAULT_PBKDF2_ITERATIONS,
	);
	try {
		return await decryptJson<AoniKeepBackupPayload>(key, file.envelope);
	} catch {
		throw new Error('Contraseña incorrecta para este archivo .aonikeep.');
	}
}

export interface ImportedTreeNode {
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

export async function insertImportedTreeIntoVault(
	vault: VaultStore,
	roots: readonly ImportedTreeNode[],
	parentId: string | null = null,
): Promise<number> {
	let count = 0;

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
			if (item.isReadOnly || item.isProtected) {
				await vault.updateNodeMeta(created.id, {
					isReadOnly: Boolean(item.isReadOnly),
					isProtected: Boolean(item.isProtected),
				});
			}
			count++;
			if (item.children.length > 0) {
				await insertRecursive(item.children, created.id);
			}
		}
	};

	await insertRecursive(roots, parentId);
	return count;
}
