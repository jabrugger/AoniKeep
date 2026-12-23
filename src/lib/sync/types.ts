import type { EncryptedEnvelope } from '../types.js';

export interface RemoteFileMeta {
	path: string;
	updatedAt: number;
	size?: number;
	etag?: string;
}

export type SyncProvider = 'none' | 'google-drive' | 'local-folder' | 'webdav';

export interface SyncAdapter {
	readonly kind: 'google-drive' | 'local-folder' | 'webdav' | 'memory';
	isConnected(): boolean;
	listFiles(): Promise<RemoteFileMeta[]>;
	getText(path: string): Promise<string | null>;
	putText(path: string, content: string): Promise<void>;
	getBytes(path: string): Promise<Uint8Array<ArrayBuffer> | null>;
	putBytes(path: string, data: Uint8Array<ArrayBuffer>): Promise<void>;
	deleteFile(path: string): Promise<void>;
}

/**
 * Encrypted node bundle stored as `nodes/<nodeId>.enc` on remote cloud storage.
 * Contains ZERO plaintext — only AES-256-GCM envelopes plus minimal sync metadata.
 */
export interface RemoteNodeBundle {
	version: 1;
	id: string;
	rev: number;
	writeId?: string;
	updatedAt: number;
	deleted: boolean;
	purged?: boolean;
	metaEnvelope: EncryptedEnvelope;
	bodyEnvelope: EncryptedEnvelope | null;
}

/**
 * Encrypted attachment bundle stored as `blobs/<attachmentId>.enc`.
 */
export interface RemoteAttachmentBundle {
	version: 1;
	id: string;
	nodeId: string;
	updatedAt: number;
	deleted?: boolean;
	metaEnvelope: EncryptedEnvelope;
	iv: string;
	ct: string; // base64 AES-256-GCM ciphertext
}

/**
 * Encrypted calendar event/task bundle stored as `calendar/<itemId>.enc`.
 */
export interface RemoteCalendarBundle {
	version: 1;
	id: string;
	rev: number;
	updatedAt: number;
	deleted: boolean;
	envelope: EncryptedEnvelope;
}

export interface SyncSummary {
	pushedNodes: number;
	pulledNodes: number;
	conflicts: number;
	pushedBlobs: number;
	pulledBlobs: number;
	pushedCalendar?: number;
	pulledCalendar?: number;
	skippedUnreadable?: number;
	skippedFiles?: string[];
	timestamp: number;
}

export type SyncStatus = 'idle' | 'syncing' | 'synced' | 'offline' | 'error';

export type GoogleDriveSpace = 'appDataFolder' | 'drive';

export interface ContainerSyncConfig {
	provider: SyncProvider;
	googleClientId: string;
	googleDriveSpace: GoogleDriveSpace;
	folderName: string;
	localFolderPath?: string;
	webdavUrl?: string;
	webdavUsername?: string;
	webdavBasePath?: string;
	autoSync: boolean;
	intervalMinutes: number;
	lastSyncAt: number | null;
	syncedNodeRevs: Record<string, number>;
	syncedNodeWriteIds?: Record<string, string>;
	syncedFileEtags?: Record<string, string>;
}
