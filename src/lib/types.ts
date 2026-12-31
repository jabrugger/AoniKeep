export interface EncryptedEnvelope {
	v: 1;
	iv: string;
	ct: string;
}

export interface PendingKeyRotationState {
	fromKeyGeneration: number;
	toKeyGeneration: number;
	startedAt: number;
	baselineFingerprints?: Record<string, string>;
	preRotationNodeRevs?: Record<string, number>;
	previousKeyEnvelope?: EncryptedEnvelope;
	publishedPaths: Record<string, { writeId?: string; updatedAt: number }>;
}

export interface VaultMeta {
	version: 1;
	/** Monotonic container data/metadata format version. Older apps refuse to open/sync newer formats. */
	formatVersion?: number;
	/** Monotonic master-key rotation counter (starts at 1; incremented on each master password change). */
	keyGeneration?: number;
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
	/** Local-only resumable rotation state (NEVER uploaded to remote vault.meta.json). */
	pendingKeyRotation?: PendingKeyRotationState;
}

export type NoteKind = 'note' | 'checklist' | 'sheet';

export interface NodeMeta {
	id: string;
	parentId: string | null;
	order: number;
	title: string;
	icon: string | null;
	color: string | null;
	isReadOnly: boolean;
	isProtected: boolean;
	isPinned?: boolean;
	isArchived?: boolean;
	noteKind?: NoteKind;
	tags?: string[];
	attachmentIds: string[];
	createdAt: number;
	updatedAt: number;
	deletedAt: number | null;
	purged?: boolean;
	rev: number;
}

export type SecretFieldKind = 'text' | 'password' | 'totp';

export interface SecretField {
	id: string;
	label: string;
	kind: SecretFieldKind;
	value: string;
}

export interface NodeBody {
	id: string;
	content: string;
	secrets?: SecretField[];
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
	/** Logical series ID grouping all versions of an attachment (defaults to `id` for v1) */
	seriesId?: string;
	/** Monotonic version number (defaults to 1) */
	version?: number;
	/** ID of the immediately preceding version */
	previousVersionId?: string | null;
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

export type CalendarItemKind = 'event' | 'task';

export interface CalendarItem {
	id: string;
	kind: CalendarItemKind;
	title: string;
	description: string;
	/** Local calendar date in YYYY-MM-DD format */
	date: string;
	allDay: boolean;
	/** Local start time in HH:mm format when allDay is false */
	startTime: string | null;
	/** Optional local end time in HH:mm format when allDay is false */
	endTime: string | null;
	completed: boolean;
	color: string | null;
	/** Optional link to a note node in the same container */
	linkedNodeId: string | null;
	/** Minutes before start to fire reminder; null disables reminder */
	reminderMinutesBefore: number | null;
	/** Precomputed epoch ms when the reminder should fire; null if disabled */
	reminderAt: number | null;
	createdAt: number;
	updatedAt: number;
	deletedAt: number | null;
	rev: number;
}

export interface StoredCalendarItemRecord {
	id: string;
	envelope: EncryptedEnvelope;
	updatedAt: number;
	dirty: boolean;
	deleted: boolean;
}

export interface StagedRemoteFile {
	path: string;
	rawJson: string;
	etag?: string;
	fetchedAt: number;
}

export type SortMode = 'manual' | 'alpha-asc' | 'alpha-desc';
export type ThemeMode = 'system' | 'light' | 'dark';
