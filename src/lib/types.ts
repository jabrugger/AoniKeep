export interface EncryptedEnvelope {
	v: 1;
	iv: string;
	ct: string;
}

export interface VaultMeta {
	version: 1;
	vaultId: string;
	salt: string;
	iterations: number;
	verifier: EncryptedEnvelope;
	protectedPinSalt: string | null;
	protectedPinHash: string | null;
	protectedPinIterations?: number;
	autoLockMinutes: number;
	createdAt: number;
	updatedAt: number;
}

export interface NodeMeta {
	id: string;
	parentId: string | null;
	order: number;
	title: string;
	icon: string | null;
	color: string | null;
	isReadOnly: boolean;
	isProtected: boolean;
	attachmentIds: string[];
	createdAt: number;
	updatedAt: number;
	deletedAt: number | null;
	purged?: boolean;
	rev: number;
}

export interface NodeBody {
	id: string;
	content: string;
	updatedAt: number;
	rev: number;
}

export interface AttachmentMeta {
	id: string;
	nodeId: string;
	name: string;
	mimeType: string;
	size: number;
	sha256: string;
	createdAt: number;
}

export interface StoredNodeMetaRecord {
	id: string;
	envelope: EncryptedEnvelope;
	updatedAt: number;
	dirty: boolean;
	deleted: boolean;
	purged?: boolean;
}

export interface StoredNodeBodyRecord {
	id: string;
	envelope: EncryptedEnvelope;
	updatedAt: number;
	dirty: boolean;
}

export interface StoredAttachmentRecord {
	id: string;
	nodeId: string;
	metaEnvelope: EncryptedEnvelope;
	iv: string;
	ciphertext: ArrayBuffer;
	updatedAt: number;
	dirty: boolean;
	deleted?: boolean;
}

export type RevisionReason = 'autosave' | 'manual' | 'restore' | 'pre-delete';

export interface NodeRevision {
	id: string;
	nodeId: string;
	title: string;
	content: string;
	createdAt: number;
	rev: number;
	reason: RevisionReason;
}

export interface StoredNodeRevisionRecord {
	id: string;
	nodeId: string;
	envelope: EncryptedEnvelope;
	createdAt: number;
}

export type SortMode = 'manual' | 'alpha-asc' | 'alpha-desc';
export type ThemeMode = 'system' | 'light' | 'dark';
