import {
	clearDeviceBiometricRecord,
	enrollBiometricUnlock,
	loadDeviceBiometricRecord,
	saveDeviceBiometricRecord,
	unlockVaultWithBiometric,
} from '../crypto/biometricUnlock.js';
import { clearClipboardSecret } from '../crypto/secretsCrypto.js';
import {
	assertSafePbkdf2Iterations,
	assertVaultFormatCompatible,
	createDevicePinRecord,
	createVaultMeta,
	CURRENT_VAULT_FORMAT_VERSION,
	exportRememberedKeyPayload,
	InvalidPasswordError,
	rotateVaultMeta,
	sha256Hex,
	unlockVaultWithDevicePin,
	unlockVaultWithRememberedKeyPayload,
	verifyAndUnlockVault,
	verifyPin,
	wrapPreviousVaultKey,
} from '../crypto/vaultCrypto.js';
import { defaultDesktopVaultKeyring, type VaultKeyringBackend } from '../storage/deviceKeyring.js';
import {
	clearDevicePinRecord,
	loadDevicePinRecord,
	recordFailedDevicePinAttempt,
	resetDevicePinFailedAttempts,
	saveDevicePinRecord,
} from '../storage/devicePinStorage.js';
import { createAoniKeepBackupWithKey } from '../portability/aonikeepBackup.js';
import { VaultDb } from '../storage/vaultDb.js';
import {
	applyStagedSync as applyStagedSyncEngine,
	blindSyncLockedVault,
	repairConflictsHierarchy,
	syncVault,
	type BlindSyncResult,
	type SyncResult,
} from '../sync/syncEngine.js';
import type { SyncAdapter, SyncSummary } from '../sync/types.js';
import {
	canMoveNode,
	computeMoveUpdates,
	flattenVisibleTree,
	getBreadcrumb,
	getSubtreeIds,
	type FlatTreeItem,
} from '../tree/treeUtils.js';
import { computeReminderAt } from '../calendar/calendarUtils.js';
import { findBacklinks, type BacklinkHit } from '../editor/outlineAndBacklinks.js';
import {
	expandTemplateVariables,
	formatQuickCaptureEntry,
	INBOX_NOTE_TITLE,
	TEMPLATE_TAG,
} from '../editor/templates.js';
import type {
	AttachmentMeta,
	CalendarItem,
	CalendarItemKind,
	NodeBody,
	NodeMeta,
	NodeRevision,
	RevisionReason,
	SecretField,
	SortMode,
	VaultMeta,
} from '../types.js';

export type VaultStatus = 'loading' | 'uninitialized' | 'locked' | 'unlocked';

const MAX_BODY_CACHE = 100;
const AUTO_SNAPSHOT_INTERVAL_MS = 60_000;

export class VaultStore {
	status = $state<VaultStatus>('loading');
	vaultMeta = $state<VaultMeta | null>(null);
	nodes = $state<NodeMeta[]>([]);
	deletedNodes = $state<NodeMeta[]>([]);
	calendarItems = $state<CalendarItem[]>([]);
	selectedNodeId = $state<string | null>(null);
	selectedBody = $state<NodeBody | null>(null);
	selectedAttachments = $state<AttachmentMeta[]>([]);
	loadingBody = $state(false);
	expandedIds = $state<Set<string>>(new Set());
	sortMode = $state<SortMode>('manual');
	unlockedProtectedIds = $state<Set<string>>(new Set());
	hasDevicePin = $state(false);
	devicePinRequirePasswordOnRestart = $state(false);
	hasDeviceBiometric = $state(false);
	hasRememberedKey = $state(false);
	upgradeRequiredError = $state<string | null>(null);
	error = $state<string | null>(null);
	pendingSyncCount = $state(0);
	lastDirtyAt = $state(0);

	private db: VaultDb;
	private keyring: VaultKeyringBackend;
	private manualLockRequested = false;
	private key: CryptoKey | null = null;
	private bodyCache = new Map<string, NodeBody>();
	private objectUrlCache = new Map<string, string>();
	private lastSnapshotAt = new Map<string, number>();
	private inFlightWrites = new Set<Promise<unknown>>();
	private pinFailedAttempts = 0;
	private pinLockedUntil = 0;
	private autoLockTimer: ReturnType<typeof setTimeout> | null = null;
	private lockListeners = new Set<() => void>();
	private dirtyRefreshPromise: Promise<number> | null = null;
	private dirtyRefreshQueued = false;
	private dirtyRefreshBumpTimestamp = false;

	visibleTree = $derived<FlatTreeItem[]>(
		flattenVisibleTree(
			this.nodes.filter((n) => !n.isArchived),
			this.expandedIds,
			this.sortMode,
		),
	);

	archivedNodes = $derived<NodeMeta[]>(
		this.nodes
			.filter((n) => n.deletedAt === null && Boolean(n.isArchived))
			.sort((a, b) => b.updatedAt - a.updatedAt),
	);

	templateNodes = $derived<NodeMeta[]>(
		this.nodes
			.filter(
				(n) =>
					n.deletedAt === null &&
					!n.isArchived &&
					Boolean(n.tags?.some((t) => t === TEMPLATE_TAG || t === 'template')),
			)
			.sort((a, b) => a.title.localeCompare(b.title)),
	);

	selectedNode = $derived<NodeMeta | null>(
		this.selectedNodeId
			? (this.nodes.find((n) => n.id === this.selectedNodeId && n.deletedAt === null) ?? null)
			: null,
	);

	selectedBreadcrumb = $derived<NodeMeta[]>(
		this.selectedNodeId ? getBreadcrumb(this.nodes, this.selectedNodeId) : [],
	);

	isSelectedProtectedLocked = $derived<boolean>(
		Boolean(
			this.selectedNode &&
				this.selectedNode.isProtected &&
				!this.unlockedProtectedIds.has(this.selectedNode.id),
		),
	);

	pinnedNodes = $derived<NodeMeta[]>(
		this.nodes
			.filter((n) => n.deletedAt === null && !n.isArchived && Boolean(n.isPinned))
			.sort((a, b) => a.title.localeCompare(b.title)),
	);

	allTags = $derived<Array<{ tag: string; count: number }>>(
		(() => {
			const counts = new Map<string, number>();
			for (const n of this.nodes) {
				if (n.deletedAt !== null || !n.tags?.length) continue;
				for (const t of n.tags) {
					counts.set(t, (counts.get(t) ?? 0) + 1);
				}
			}
			return Array.from(counts.entries())
				.map(([tag, count]) => ({ tag, count }))
				.sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag));
		})(),
	);

	get supportsRememberOnDevice(): boolean {
		return this.keyring.isSupported();
	}

	constructor(db?: VaultDb, keyring: VaultKeyringBackend = defaultDesktopVaultKeyring) {
		this.db = db ?? new VaultDb();
		this.keyring = keyring;
		this.db.onDirtyStateChange(() => {
			if (this.status === 'unlocked') {
				void this.refreshPendingSyncCount(true);
			}
		});
	}

	async refreshPendingSyncCount(bumpTimestamp = false): Promise<number> {
		if (bumpTimestamp) this.dirtyRefreshBumpTimestamp = true;
		if (this.dirtyRefreshPromise) {
			this.dirtyRefreshQueued = true;
			return this.dirtyRefreshPromise;
		}
		const task = (async () => {
			let lastCount = 0;
			do {
				this.dirtyRefreshQueued = false;
				const shouldBump = this.dirtyRefreshBumpTimestamp;
				this.dirtyRefreshBumpTimestamp = false;
				try {
					lastCount = await this.db.countDirtyItems();
				} catch {
					return this.pendingSyncCount;
				}
				if (this.status === 'unlocked') {
					if (lastCount > 0 && (shouldBump || lastCount !== this.pendingSyncCount)) {
						this.lastDirtyAt = Date.now();
					} else if (lastCount === 0) {
						this.lastDirtyAt = 0;
					}
					this.pendingSyncCount = lastCount;
				}
			} while (this.dirtyRefreshQueued);
			return lastCount;
		})();
		this.dirtyRefreshPromise = task;
		try {
			return await task;
		} finally {
			if (this.dirtyRefreshPromise === task) {
				this.dirtyRefreshPromise = null;
			}
		}
	}

	async init(): Promise<void> {
		this.status = 'loading';
		this.error = null;
		const meta = await this.db.getVaultMeta();
		if (!meta) {
			this.vaultMeta = null;
			this.hasDevicePin = false;
			this.devicePinRequirePasswordOnRestart = false;
			this.hasDeviceBiometric = false;
			this.hasRememberedKey = false;
			this.upgradeRequiredError = null;
			this.status = 'uninitialized';
			return;
		}
		this.vaultMeta = meta;
		try {
			assertVaultFormatCompatible(meta);
			this.upgradeRequiredError = null;
		} catch (err) {
			this.upgradeRequiredError =
				err instanceof Error ? err.message : 'Actualizá AoniKeep para abrir este contenedor.';
		}
		this.refreshDevicePinState();
		this.hasRememberedKey = this.keyring.isSupported()
			? await this.keyring.has(meta.vaultId)
			: false;
		this.status = 'locked';
		if (this.hasRememberedKey && !this.manualLockRequested && !this.upgradeRequiredError) {
			await this.tryAutoUnlockFromKeyring();
		}
	}

	private async tryAutoUnlockFromKeyring(): Promise<void> {
		if (!this.vaultMeta || !this.keyring.isSupported()) return;
		try {
			await this.unlockWithRememberedKey();
		} catch {
			// Invalid/stale keyring entry already cleaned up; keep locked cleanly.
			this.status = 'locked';
		}
	}

	refreshDevicePinState(): void {
		if (!this.vaultMeta) {
			this.hasDevicePin = false;
			this.devicePinRequirePasswordOnRestart = false;
			this.hasDeviceBiometric = false;
			return;
		}
		const rec = loadDevicePinRecord(this.vaultMeta.vaultId);
		this.hasDevicePin = Boolean(rec);
		this.devicePinRequirePasswordOnRestart = Boolean(rec?.requirePasswordOnRestart);
		this.hasDeviceBiometric = Boolean(loadDeviceBiometricRecord(this.vaultMeta.vaultId));
	}

	async importRemoteVaultMeta(meta: VaultMeta): Promise<void> {
		assertVaultFormatCompatible(meta);
		assertSafePbkdf2Iterations(meta.iterations);
		await this.db.putVaultMeta(meta);
		this.vaultMeta = meta;
		this.upgradeRequiredError = null;
		this.status = 'locked';
	}

	async createVault(
		password: string,
		options?: { protectedPin?: string; autoLockMinutes?: number; rememberOnDevice?: boolean },
	): Promise<void> {
		this.error = null;
		this.manualLockRequested = false;
		const { meta, key } = await createVaultMeta(password, options);
		await this.db.putVaultMeta(meta);
		this.vaultMeta = meta;
		this.key = key;
		this.nodes = [];
		this.deletedNodes = [];
		this.calendarItems = [];
		this.bodyCache.clear();
		this.lastSnapshotAt.clear();
		this.unlockedProtectedIds = new Set();
		this.status = 'unlocked';
		if (options?.rememberOnDevice && this.keyring.isSupported()) {
			const payload = await exportRememberedKeyPayload(meta, password);
			await this.keyring.save(meta.vaultId, payload);
			this.hasRememberedKey = true;
		} else {
			this.hasRememberedKey = false;
		}
		this.resetAutoLock();

		// Create a welcoming root node so the user starts with something immediately usable.
		const welcome = await this.createNode(null, 'Bienvenido a AoniKeep', {
			icon: '🌲',
			initialContent:
				'# Bienvenido a AoniKeep\n\nTu bóveda cifrada de extremo a extremo está lista.\n\n- Creá sub-notas anidadas sin límite desde el árbol lateral.\n- Marcá notas sensibles como **Protegidas** para bloquear su vista previa.\n- Todo se cifra localmente antes de guardarse.',
		});
		await this.selectNode(welcome.id);
		await this.refreshPendingSyncCount();
	}

	async unlock(password: string, options?: { rememberOnDevice?: boolean }): Promise<void> {
		if (!this.vaultMeta) throw new Error('No hay bóveda inicializada');
		assertVaultFormatCompatible(this.vaultMeta);
		this.error = null;
		this.manualLockRequested = false;
		const key = await verifyAndUnlockVault(this.vaultMeta, password);
		resetDevicePinFailedAttempts(this.vaultMeta.vaultId);
		if (options?.rememberOnDevice && this.keyring.isSupported()) {
			const payload = await exportRememberedKeyPayload(this.vaultMeta, password);
			await this.keyring.save(this.vaultMeta.vaultId, payload);
			this.hasRememberedKey = true;
		}
		await this.finishUnlock(key);
	}

	async unlockWithRememberedKey(): Promise<void> {
		if (!this.vaultMeta) throw new Error('No hay bóveda inicializada');
		assertVaultFormatCompatible(this.vaultMeta);
		this.error = null;
		const payload = await this.keyring.load(this.vaultMeta.vaultId);
		if (!payload) {
			this.hasRememberedKey = false;
			throw new Error('No hay llave guardada en este equipo. Usá tu clave maestra.');
		}
		try {
			const key = await unlockVaultWithRememberedKeyPayload(this.vaultMeta, payload);
			this.manualLockRequested = false;
			resetDevicePinFailedAttempts(this.vaultMeta.vaultId);
			await this.finishUnlock(key);
		} catch (err) {
			await this.keyring.remove(this.vaultMeta.vaultId).catch(() => {});
			this.hasRememberedKey = false;
			throw err instanceof Error
				? err
				: new Error('La llave guardada en este equipo ya no es válida. Usá tu clave maestra.');
		}
	}

	async enableRememberOnDevice(masterPassword: string): Promise<void> {
		if (!this.vaultMeta || this.status !== 'unlocked') {
			throw new Error('Desbloqueá el contenedor para recordar la llave en este equipo.');
		}
		if (!this.keyring.isSupported()) {
			throw new Error('Recordar en este equipo solo está disponible en la app de escritorio.');
		}
		const payload = await exportRememberedKeyPayload(this.vaultMeta, masterPassword);
		await this.keyring.save(this.vaultMeta.vaultId, payload);
		this.hasRememberedKey = true;
	}

	async disableRememberOnDevice(): Promise<void> {
		if (!this.vaultMeta) {
			this.hasRememberedKey = false;
			return;
		}
		await this.keyring.remove(this.vaultMeta.vaultId).catch(() => {});
		this.hasRememberedKey = false;
	}

	async unlockWithPin(pin: string): Promise<void> {
		if (!this.vaultMeta) throw new Error('No hay bóveda inicializada');
		assertVaultFormatCompatible(this.vaultMeta);
		this.error = null;
		const record = loadDevicePinRecord(this.vaultMeta.vaultId);
		if (!record) {
			this.refreshDevicePinState();
			throw new Error('No hay un PIN configurado en este dispositivo. Usá tu clave maestra.');
		}
		try {
			const key = await unlockVaultWithDevicePin(this.vaultMeta, record, pin);
			resetDevicePinFailedAttempts(this.vaultMeta.vaultId);
			await this.finishUnlock(key);
		} catch {
			const { remainingAttempts, wiped } = recordFailedDevicePinAttempt(this.vaultMeta.vaultId);
			this.refreshDevicePinState();
			if (wiped) {
				throw new Error(
					'Demasiados intentos fallidos. Se borró el PIN de este dispositivo; ingresá tu clave maestra.',
				);
			}
			throw new Error(
				`PIN incorrecto. Quedan ${remainingAttempts} intento${remainingAttempts === 1 ? '' : 's'} antes de pedir la clave maestra.`,
			);
		}
	}

	async enableDevicePin(
		masterPassword: string,
		pin: string,
		options?: { requirePasswordOnRestart?: boolean },
	): Promise<void> {
		if (!this.vaultMeta || this.status !== 'unlocked') {
			throw new Error('Desbloqueá el contenedor para configurar el PIN local.');
		}
		const record = await createDevicePinRecord(this.vaultMeta, masterPassword, pin, options);
		saveDevicePinRecord(record);
		this.refreshDevicePinState();
	}

	disableDevicePin(): void {
		if (!this.vaultMeta) return;
		clearDevicePinRecord(this.vaultMeta.vaultId);
		this.refreshDevicePinState();
	}

	async enableDeviceBiometric(masterPassword: string, containerName: string): Promise<void> {
		if (!this.vaultMeta || this.status !== 'unlocked') {
			throw new Error('Desbloqueá el contenedor para activar el desbloqueo por huella/biometría.');
		}
		const record = await enrollBiometricUnlock(this.vaultMeta, containerName, masterPassword);
		saveDeviceBiometricRecord(record);
		this.refreshDevicePinState();
	}

	disableDeviceBiometric(): void {
		if (!this.vaultMeta) return;
		clearDeviceBiometricRecord(this.vaultMeta.vaultId);
		this.refreshDevicePinState();
	}

	async unlockWithBiometric(): Promise<void> {
		if (!this.vaultMeta) throw new Error('No hay bóveda inicializada');
		assertVaultFormatCompatible(this.vaultMeta);
		this.error = null;
		const record = loadDeviceBiometricRecord(this.vaultMeta.vaultId);
		if (!record) {
			this.refreshDevicePinState();
			throw new Error('No hay huella/biometría configurada en este dispositivo.');
		}
		const key = await unlockVaultWithBiometric(this.vaultMeta, record);
		resetDevicePinFailedAttempts(this.vaultMeta.vaultId);
		await this.finishUnlock(key);
	}

	get hasPendingKeyRotation(): boolean {
		return Boolean(this.vaultMeta?.pendingKeyRotation);
	}

	get hasWrappedPreviousKey(): boolean {
		return Boolean(this.vaultMeta?.pendingKeyRotation?.previousKeyEnvelope);
	}

	async changeMasterPassword(
		currentPassword: string,
		newPassword: string,
		options?: {
			iterations?: number;
			beforeCommit?: () => Promise<void>;
			keepPreviousKeyForSync?: boolean;
			rotationBaseline?: Record<string, string>;
			preRotationNodeRevs?: Record<string, number>;
		},
	): Promise<{
		keyGeneration: number;
		nodeCount: number;
		attachmentCount: number;
		revisionCount: number;
		calendarCount: number;
	}> {
		if (!this.vaultMeta || !this.key || this.status !== 'unlocked') {
			throw new Error('Desbloqueá el contenedor para cambiar la clave maestra.');
		}
		if (newPassword.length < 8) {
			throw new Error('La nueva clave maestra debe tener al menos 8 caracteres.');
		}
		if (newPassword === currentPassword) {
			throw new Error('La nueva clave maestra debe ser distinta a la actual.');
		}

		// Verify current master password before touching any record
		await verifyAndUnlockVault(this.vaultMeta, currentPassword);
		await this.waitForPendingWrites();

		const { meta: rotatedMeta, key: newKey } = await rotateVaultMeta(
			this.vaultMeta,
			newPassword,
			options,
		);
		let nextMeta: VaultMeta = rotatedMeta;
		if (options?.keepPreviousKeyForSync !== false) {
			const previousKeyEnvelope = await wrapPreviousVaultKey(
				this.vaultMeta,
				currentPassword,
				newKey,
			);
			nextMeta = {
				...rotatedMeta,
				pendingKeyRotation: {
					fromKeyGeneration: this.vaultMeta.keyGeneration ?? 1,
					toKeyGeneration: rotatedMeta.keyGeneration ?? 2,
					startedAt: Date.now(),
					...(options?.rotationBaseline
						? { baselineFingerprints: { ...options.rotationBaseline } }
						: {}),
					...(options?.preRotationNodeRevs
						? { preRotationNodeRevs: { ...options.preRotationNodeRevs } }
						: {}),
					previousKeyEnvelope,
					publishedPaths: {},
				},
			};
		} else if (nextMeta.pendingKeyRotation) {
			delete nextMeta.pendingKeyRotation;
		}
		if (options?.beforeCommit) {
			await options.beforeCommit();
		}
		const counts = await this.db.reencryptAllRecords(this.key, newKey, nextMeta);

		this.key = newKey;
		this.vaultMeta = nextMeta;
		this.disableDevicePin();
		this.disableDeviceBiometric();
		await this.disableRememberOnDevice();
		this.resetAutoLock();

		return {
			keyGeneration: nextMeta.keyGeneration ?? 2,
			...counts,
		};
	}

	async relinkWithRotatedRemoteMeta(
		oldPassword: string,
		newPassword: string,
		remoteMeta: VaultMeta,
	): Promise<{
		keyGeneration: number;
		nodeCount: number;
		attachmentCount: number;
		revisionCount: number;
		calendarCount: number;
	}> {
		if (!this.vaultMeta) {
			throw new Error('No hay bóveda inicializada en este contenedor.');
		}
		if (remoteMeta.vaultId !== this.vaultMeta.vaultId) {
			throw new Error('La metadata remota pertenece a otro contenedor (vaultId distinto).');
		}
		assertVaultFormatCompatible(remoteMeta);
		assertSafePbkdf2Iterations(remoteMeta.iterations);

		const localKeyGen = this.vaultMeta.keyGeneration ?? 1;
		const remoteKeyGen = remoteMeta.keyGeneration ?? 1;
		if (remoteKeyGen <= localKeyGen) {
			throw new Error('La clave maestra remota no es más nueva que la local.');
		}

		let oldKey: CryptoKey;
		try {
			oldKey = await verifyAndUnlockVault(this.vaultMeta, oldPassword);
		} catch {
			throw new InvalidPasswordError('Clave maestra anterior incorrecta.');
		}

		let newKey: CryptoKey;
		try {
			newKey = await verifyAndUnlockVault(remoteMeta, newPassword);
		} catch {
			throw new InvalidPasswordError('La clave maestra nueva no coincide con la bóveda remota.');
		}

		await this.waitForPendingWrites();

		const mergedMeta: VaultMeta = {
			...this.vaultMeta,
			formatVersion: Math.max(
				this.vaultMeta.formatVersion ?? 1,
				remoteMeta.formatVersion ?? 1,
				CURRENT_VAULT_FORMAT_VERSION,
			),
			keyGeneration: remoteKeyGen,
			salt: remoteMeta.salt,
			iterations: remoteMeta.iterations,
			verifier: remoteMeta.verifier,
			updatedAt: remoteMeta.updatedAt || Date.now(),
		};

		const counts = await this.db.reencryptAllRecords(oldKey, newKey, mergedMeta, {
			preserveDirty: true,
		});
		await this.db.clearStagedRemoteFiles();

		this.vaultMeta = mergedMeta;
		this.disableDevicePin();
		this.disableDeviceBiometric();
		await this.disableRememberOnDevice();
		await this.finishUnlock(newKey);

		return {
			keyGeneration: remoteKeyGen,
			...counts,
		};
	}

	private async finishUnlock(key: CryptoKey): Promise<void> {
		if (this.vaultMeta && (this.vaultMeta.formatVersion ?? 1) < CURRENT_VAULT_FORMAT_VERSION) {
			const upgradedMeta: VaultMeta = {
				...this.vaultMeta,
				formatVersion: CURRENT_VAULT_FORMAT_VERSION,
				updatedAt: Date.now(),
			};
			await this.db.putVaultMeta(upgradedMeta);
			this.vaultMeta = upgradedMeta;
		}
		this.upgradeRequiredError = null;
		await repairConflictsHierarchy(this.db, key);
		const [allMetas, allCalendar] = await Promise.all([
			this.db.getAllNodeMeta(key),
			this.db.getAllCalendarItems(key),
		]);
		this.key = key;
		this.nodes = allMetas.filter((n) => n.deletedAt === null);
		this.deletedNodes = allMetas
			.filter((n) => n.deletedAt !== null)
			.sort((a, b) => (b.deletedAt ?? 0) - (a.deletedAt ?? 0));
		this.calendarItems = allCalendar.filter((c) => c.deletedAt === null);
		this.bodyCache.clear();
		this.lastSnapshotAt.clear();
		this.unlockedProtectedIds = new Set();
		this.refreshDevicePinState();
		this.status = 'unlocked';
		this.resetAutoLock();

		if (this.nodes.length > 0) {
			const first = this.visibleTree[0]?.node;
			if (first) {
				await this.selectNode(first.id);
			}
		} else {
			this.selectedNodeId = null;
			this.selectedBody = null;
		}
		await this.refreshPendingSyncCount();
	}

	private trackWrite<T>(promise: Promise<T>): Promise<T> {
		this.inFlightWrites.add(promise);
		void promise.finally(() => this.inFlightWrites.delete(promise));
		return promise;
	}

	async waitForPendingWrites(): Promise<void> {
		while (this.inFlightWrites.size > 0) {
			await Promise.allSettled(Array.from(this.inFlightWrites));
		}
	}

	onLock(listener: () => void): () => void {
		this.lockListeners.add(listener);
		return () => {
			this.lockListeners.delete(listener);
		};
	}

	lock(): void {
		this.manualLockRequested = true;
		this.clearAutoLock();
		this.revokeAllObjectUrls();
		void clearClipboardSecret();
		this.key = null;
		this.nodes = [];
		this.deletedNodes = [];
		this.calendarItems = [];
		this.selectedNodeId = null;
		this.selectedBody = null;
		this.selectedAttachments = [];
		this.bodyCache.clear();
		this.lastSnapshotAt.clear();
		this.unlockedProtectedIds = new Set();
		this.pendingSyncCount = 0;
		this.lastDirtyAt = 0;
		this.status = this.vaultMeta ? 'locked' : 'uninitialized';
		for (const listener of this.lockListeners) {
			try {
				listener();
			} catch {
				// Ignore listener errors during lock cleanup
			}
		}
	}

	private revokeAllObjectUrls(): void {
		for (const url of this.objectUrlCache.values()) {
			URL.revokeObjectURL(url);
		}
		this.objectUrlCache.clear();
	}

	touchActivity(): void {
		if (this.status === 'unlocked') {
			this.resetAutoLock();
		}
	}

	private clearAutoLock(): void {
		if (this.autoLockTimer) {
			clearTimeout(this.autoLockTimer);
			this.autoLockTimer = null;
		}
	}

	async setAutoLockMinutes(minutes: number): Promise<void> {
		if (!this.vaultMeta || this.status !== 'unlocked') {
			throw new Error('Desbloqueá el contenedor para cambiar el tiempo de auto-bloqueo.');
		}
		const normalized = Number.isFinite(minutes) ? Math.max(0, Math.floor(minutes)) : 15;
		const updated: VaultMeta = {
			...this.vaultMeta,
			autoLockMinutes: normalized,
			updatedAt: Date.now(),
		};
		await this.db.putVaultMeta(updated);
		this.vaultMeta = updated;
		this.resetAutoLock();
	}

	private resetAutoLock(): void {
		this.clearAutoLock();
		const mins = this.vaultMeta?.autoLockMinutes ?? 15;
		if (mins <= 0) return;
		this.autoLockTimer = setTimeout(() => {
			this.lock();
		}, mins * 60_000);
	}

	toggleExpand(id: string): void {
		const next = new Set(this.expandedIds);
		if (next.has(id)) next.delete(id);
		else next.add(id);
		this.expandedIds = next;
	}

	expandNode(id: string): void {
		if (this.expandedIds.has(id)) return;
		const next = new Set(this.expandedIds);
		next.add(id);
		this.expandedIds = next;
	}

	async selectNode(id: string | null): Promise<void> {
		this.selectedNodeId = id;
		if (!id || !this.key) {
			this.selectedBody = null;
			this.selectedAttachments = [];
			return;
		}
		const node = this.nodes.find((n) => n.id === id);
		if (!node) {
			this.selectedBody = null;
			this.selectedAttachments = [];
			return;
		}
		// Never decrypt or expose body/attachments of a locked protected node until explicitly unlocked.
		if (node.isProtected && !this.unlockedProtectedIds.has(id)) {
			this.selectedBody = null;
			this.selectedAttachments = [];
			return;
		}
		await Promise.all([this.loadSelectedBody(id), this.loadSelectedAttachments(id)]);
	}

	private async loadSelectedAttachments(id: string): Promise<void> {
		const key = this.key;
		if (!key) return;
		const metas = await this.db.getAttachmentMetasByNode(key, id);
		if (this.key !== key) return;
		const node = this.nodes.find((n) => n.id === id);
		if (node?.isProtected && !this.unlockedProtectedIds.has(id)) return;
		if (this.selectedNodeId === id) {
			this.selectedAttachments = metas.sort((a, b) => a.createdAt - b.createdAt);
		}
	}

	private async loadSelectedBody(id: string): Promise<void> {
		const key = this.key;
		if (!key) return;
		const cached = this.bodyCache.get(id);
		if (cached) {
			this.selectedBody = cached;
			return;
		}
		this.loadingBody = true;
		try {
			const loaded = await this.db.getNodeBody(key, id);
			// Re-verify vault key and protected-node unlock state after async decrypt
			if (this.key !== key) return;
			const node = this.nodes.find((n) => n.id === id);
			if (node?.isProtected && !this.unlockedProtectedIds.has(id)) return;
			const body: NodeBody = loaded ?? { id, content: '', updatedAt: Date.now(), rev: 1 };
			this.putBodyCache(body);
			if (this.selectedNodeId === id) {
				this.selectedBody = body;
			}
		} finally {
			this.loadingBody = false;
		}
	}

	private putBodyCache(body: NodeBody): void {
		if (this.bodyCache.has(body.id)) {
			this.bodyCache.delete(body.id);
		} else if (this.bodyCache.size >= MAX_BODY_CACHE) {
			const oldest = this.bodyCache.keys().next().value;
			if (oldest) this.bodyCache.delete(oldest);
		}
		this.bodyCache.set(body.id, body);
	}

	async createNode(
		parentId: string | null,
		title = 'Nueva nota',
		options?: { icon?: string | null; color?: string | null; initialContent?: string },
	): Promise<NodeMeta> {
		if (!this.key) throw new Error('Bóveda bloqueada');
		const now = Date.now();
		const siblings = this.nodes.filter((n) => n.parentId === parentId && n.deletedAt === null);
		const maxOrder = siblings.reduce((max, n) => Math.max(max, n.order), -1);

		const meta: NodeMeta = {
			id: globalThis.crypto.randomUUID(),
			parentId,
			order: maxOrder + 1,
			title,
			icon: options?.icon ?? null,
			color: options?.color ?? null,
			isReadOnly: false,
			isProtected: false,
			attachmentIds: [],
			createdAt: now,
			updatedAt: now,
			deletedAt: null,
			rev: 1,
		};
		const body: NodeBody = {
			id: meta.id,
			content: options?.initialContent ?? '',
			updatedAt: now,
			rev: 1,
		};

		await Promise.all([
			this.db.saveNodeMeta(this.key, meta),
			this.db.saveNodeBody(this.key, body),
		]);

		this.nodes = [...this.nodes, meta];
		this.putBodyCache(body);
		if (parentId) this.expandNode(parentId);
		return meta;
	}

	async updateNodeMeta(
		id: string,
		patch: Partial<
			Pick<
				NodeMeta,
				| 'title'
				| 'icon'
				| 'color'
				| 'isReadOnly'
				| 'isProtected'
				| 'isPinned'
				| 'isArchived'
				| 'noteKind'
				| 'tags'
			>
		>,
	): Promise<void> {
		const key = this.key;
		if (!key) return;
		const idx = this.nodes.findIndex((n) => n.id === id);
		if (idx === -1) return;
		const current = this.nodes[idx];
		// Never allow unprotecting or modifying a protected node while it is still locked.
		if (current.isProtected && !this.unlockedProtectedIds.has(id)) {
			return;
		}
		const cachedBodyRev = this.bodyCache.get(id)?.rev ?? 0;
		const nextRev = Math.max(current.rev, cachedBodyRev) + 1;
		const updated: NodeMeta = {
			...current,
			...patch,
			updatedAt: Date.now(),
			rev: nextRev,
		};
		await this.trackWrite(this.db.saveNodeMeta(key, updated));
		if (this.key !== key) return;
		const copy = [...this.nodes];
		copy[idx] = updated;
		this.nodes = copy;

		if (patch.isProtected === true) {
			// Newly protected node starts unlocked in current session so user doesn't get kicked out immediately,
			// or can be re-locked with one click.
			const next = new Set(this.unlockedProtectedIds);
			next.add(id);
			this.unlockedProtectedIds = next;
		}
	}

	async togglePinNode(id: string): Promise<void> {
		const node = this.nodes.find((n) => n.id === id);
		if (!node) return;
		await this.updateNodeMeta(id, { isPinned: !node.isPinned });
	}

	async toggleArchiveNode(id: string): Promise<void> {
		const node = this.nodes.find((n) => n.id === id);
		if (!node) return;
		await this.updateNodeMeta(id, { isArchived: !node.isArchived });
	}

	async addTagToNode(id: string, rawTag: string): Promise<void> {
		const node = this.nodes.find((n) => n.id === id);
		if (!node) return;
		const normalized = rawTag
			.trim()
			.replace(/^#+/, '')
			.toLowerCase()
			.replace(/\s+/g, '-');
		if (!normalized) return;
		const existing = node.tags ?? [];
		if (existing.includes(normalized)) return;
		await this.updateNodeMeta(id, { tags: [...existing, normalized] });
	}

	async removeTagFromNode(id: string, tag: string): Promise<void> {
		const node = this.nodes.find((n) => n.id === id);
		if (!node || !node.tags?.length) return;
		await this.updateNodeMeta(id, { tags: node.tags.filter((t) => t !== tag) });
	}

	async saveNodeSecrets(id: string, secrets: SecretField[]): Promise<void> {
		const key = this.key;
		if (!key) return;
		const node = this.nodes.find((n) => n.id === id);
		if (!node || node.isReadOnly) return;
		if (node.isProtected && !this.unlockedProtectedIds.has(id)) return;

		const run = async () => {
			const now = Date.now();
			const prevBody = this.bodyCache.get(id) ?? (await this.db.getNodeBody(key, id));
			const nextRev = Math.max(node.rev, prevBody?.rev ?? 0) + 1;
			const nextBody: NodeBody = {
				...(prevBody ?? {}),
				id,
				content: prevBody?.content ?? '',
				secrets: secrets.map((s) => ({ ...s })),
				updatedAt: now,
				rev: nextRev,
			};
			await this.db.saveNodeBody(key, nextBody);

			const idx = this.nodes.findIndex((n) => n.id === id);
			if (idx !== -1) {
				const updatedMeta: NodeMeta = {
					...this.nodes[idx],
					updatedAt: now,
					rev: nextRev,
				};
				await this.db.saveNodeMeta(key, updatedMeta);
				if (this.key === key) {
					const copy = [...this.nodes];
					copy[idx] = updatedMeta;
					this.nodes = copy;
				}
			}

			if (this.key !== key) return;
			this.putBodyCache(nextBody);
			if (this.selectedNodeId === id) {
				this.selectedBody = nextBody;
			}
		};

		await this.trackWrite(run());
	}

	async saveNodeContent(id: string, content: string): Promise<void> {
		const key = this.key;
		if (!key) return;
		const node = this.nodes.find((n) => n.id === id);
		if (!node || node.isReadOnly) return;

		const run = async () => {
			const now = Date.now();
			const prevBody = this.bodyCache.get(id) ?? (await this.db.getNodeBody(key, id));
			// Skip no-op writes so switching/re-seeding nodes never inflates rev or rewrites IndexedDB.
			if (prevBody && prevBody.content === content) {
				return;
			}

			// Auto-snapshot previous state (throttled to at most once per minute per node)
			// so the user can always rewind changes without bloating IndexedDB.
			if (prevBody && prevBody.content !== content) {
				const lastAt = this.lastSnapshotAt.get(id) ?? 0;
				if (now - lastAt >= AUTO_SNAPSHOT_INTERVAL_MS) {
					this.lastSnapshotAt.set(id, now);
					const rev: NodeRevision = {
						id: globalThis.crypto.randomUUID(),
						nodeId: id,
						title: node.title,
						content: prevBody.content,
						createdAt: prevBody.updatedAt || now,
						rev: prevBody.rev,
						reason: 'autosave',
					};
					await this.db.saveNodeRevision(key, rev);
				}
			}

			const nextRev = Math.max(node.rev, prevBody?.rev ?? 0) + 1;
			const nextBody: NodeBody = {
				...(prevBody ?? {}),
				id,
				content,
				updatedAt: now,
				rev: nextRev,
			};
			if (this.key === key) {
				this.putBodyCache(nextBody);
				if (this.selectedNodeId === id) {
					this.selectedBody = nextBody;
				}
			}
			await this.db.saveNodeBody(key, nextBody);
		};

		await this.trackWrite(run());
	}

	async deleteNode(id: string): Promise<void> {
		if (!this.key) return;
		const target = this.nodes.find((n) => n.id === id);
		if (target?.isProtected && !this.unlockedProtectedIds.has(id)) return;
		const subtreeIds = getSubtreeIds(this.nodes, id);
		const now = Date.now();
		const tombstones: NodeMeta[] = [];
		const remaining: NodeMeta[] = [];

		for (const node of this.nodes) {
			if (subtreeIds.has(node.id)) {
				const existingBody =
					this.bodyCache.get(node.id) ?? (await this.db.getNodeBody(this.key, node.id));
				if (existingBody) {
					await this.db.saveNodeRevision(this.key, {
						id: globalThis.crypto.randomUUID(),
						nodeId: node.id,
						title: node.title,
						content: existingBody.content,
						createdAt: now,
						rev: existingBody.rev,
						reason: 'pre-delete',
					});
				}
				tombstones.push({ ...node, deletedAt: now, updatedAt: now, rev: node.rev + 1 });
				this.bodyCache.delete(node.id);
			} else {
				remaining.push(node);
			}
		}

		await this.db.saveNodeMetaBatch(this.key, tombstones);
		this.nodes = remaining;
		this.deletedNodes = [...tombstones, ...this.deletedNodes].sort(
			(a, b) => (b.deletedAt ?? 0) - (a.deletedAt ?? 0),
		);

		if (this.selectedNodeId && subtreeIds.has(this.selectedNodeId)) {
			const fallback = this.visibleTree[0]?.node.id ?? null;
			await this.selectNode(fallback);
		}
	}

	async moveNode(nodeId: string, targetParentId: string | null, targetIndex: number): Promise<boolean> {
		if (!this.key) return false;
		if (!canMoveNode(this.nodes, nodeId, targetParentId)) return false;
		const updates = computeMoveUpdates(this.nodes, nodeId, targetParentId, targetIndex);
		if (updates.length === 0) return false;

		await this.db.saveNodeMetaBatch(this.key, updates);
		const updateMap = new Map(updates.map((u) => [u.id, u]));
		this.nodes = this.nodes.map((n) => updateMap.get(n.id) ?? n);
		if (targetParentId) this.expandNode(targetParentId);
		this.sortMode = 'manual';
		return true;
	}

	async unlockProtectedNode(id: string, secret: string): Promise<boolean> {
		if (!this.vaultMeta) return false;
		const now = Date.now();
		if (now < this.pinLockedUntil) {
			const secs = Math.ceil((this.pinLockedUntil - now) / 1000);
			throw new Error(`Demasiados intentos fallidos. Esperá ${secs}s antes de reintentar.`);
		}

		let ok = false;
		if (this.vaultMeta.protectedPinSalt && this.vaultMeta.protectedPinHash) {
			ok = await verifyPin(
				secret,
				this.vaultMeta.protectedPinSalt,
				this.vaultMeta.protectedPinHash,
				this.vaultMeta.protectedPinIterations,
			);
		}
		if (!ok) {
			try {
				await verifyAndUnlockVault(this.vaultMeta, secret);
				ok = true;
			} catch {
				ok = false;
			}
		}
		if (!ok) {
			this.pinFailedAttempts++;
			if (this.pinFailedAttempts >= 3) {
				const delays = [2_000, 5_000, 15_000, 30_000];
				const delay = delays[Math.min(this.pinFailedAttempts - 3, delays.length - 1)];
				this.pinLockedUntil = Date.now() + delay;
			}
			return false;
		}

		this.pinFailedAttempts = 0;
		this.pinLockedUntil = 0;
		const next = new Set(this.unlockedProtectedIds);
		next.add(id);
		this.unlockedProtectedIds = next;
		if (this.selectedNodeId === id) {
			await Promise.all([this.loadSelectedBody(id), this.loadSelectedAttachments(id)]);
		}
		return true;
	}

	relockProtectedNode(id: string): void {
		const next = new Set(this.unlockedProtectedIds);
		next.delete(id);
		this.unlockedProtectedIds = next;
		this.bodyCache.delete(id);
		const node = this.nodes.find((n) => n.id === id);
		if (node) {
			for (const attId of node.attachmentIds) {
				const url = this.objectUrlCache.get(attId);
				if (url) {
					URL.revokeObjectURL(url);
					this.objectUrlCache.delete(attId);
				}
			}
		}
		if (this.selectedNodeId === id) {
			this.selectedBody = null;
			this.selectedAttachments = [];
		}
	}

	async addAttachment(nodeId: string, file: File): Promise<AttachmentMeta> {
		if (!this.key) throw new Error('Bóveda bloqueada');
		const idx = this.nodes.findIndex((n) => n.id === nodeId);
		if (idx === -1) throw new Error('Nodo no encontrado');
		const node = this.nodes[idx];
		if (node.isReadOnly) throw new Error('El nodo es de solo lectura');

		const rawBuffer = await file.arrayBuffer();
		const copyBuf = new ArrayBuffer(rawBuffer.byteLength);
		const bytes = new Uint8Array(copyBuf);
		bytes.set(new Uint8Array(rawBuffer));
		const hash = await sha256Hex(copyBuf);

		const attMeta: AttachmentMeta = {
			id: globalThis.crypto.randomUUID(),
			nodeId,
			name: file.name || 'adjunto',
			mimeType: file.type || 'application/octet-stream',
			size: bytes.byteLength,
			sha256: hash,
			createdAt: Date.now(),
		};
		attMeta.seriesId = attMeta.id;
		attMeta.version = 1;
		attMeta.previousVersionId = null;

		await this.db.saveAttachment(this.key, attMeta, bytes);

		// Warm Object URL cache immediately so embedded images appear with zero extra decrypt.
		const blob = new Blob([bytes], { type: attMeta.mimeType });
		this.objectUrlCache.set(attMeta.id, URL.createObjectURL(blob));

		const updatedNode: NodeMeta = {
			...node,
			attachmentIds: [...node.attachmentIds, attMeta.id],
			updatedAt: Date.now(),
			rev: node.rev + 1,
		};
		await this.db.saveNodeMeta(this.key, updatedNode);
		const copy = [...this.nodes];
		copy[idx] = updatedNode;
		this.nodes = copy;

		if (this.selectedNodeId === nodeId) {
			this.selectedAttachments = [...this.selectedAttachments, attMeta];
		}
		return attMeta;
	}

	/**
	 * Uploads a new immutable encrypted version of an existing attachment,
	 * preserving the previous version in history and updating inline `aonikeep://attachment/` links.
	 */
	async replaceAttachmentVersion(
		nodeId: string,
		existingAttachmentId: string,
		file: File,
	): Promise<AttachmentMeta> {
		if (!this.key) throw new Error('Bóveda bloqueada');
		const idx = this.nodes.findIndex((n) => n.id === nodeId);
		if (idx === -1) throw new Error('Nodo no encontrado');
		const node = this.nodes[idx];
		if (node.isReadOnly) throw new Error('El nodo es de solo lectura');

		const nodeAttachments = await this.db.getAttachmentMetasByNode(this.key, nodeId);
		const existing = nodeAttachments.find((a) => a.id === existingAttachmentId);
		if (!existing) throw new Error('Adjunto original no encontrado');

		const seriesId = existing.seriesId ?? existing.id;
		const seriesVersions = nodeAttachments.filter((a) => (a.seriesId ?? a.id) === seriesId);
		const maxVersion = seriesVersions.reduce((max, a) => Math.max(max, a.version ?? 1), 1);

		const rawBuffer = await file.arrayBuffer();
		const copyBuf = new ArrayBuffer(rawBuffer.byteLength);
		const bytes = new Uint8Array(copyBuf);
		bytes.set(new Uint8Array(rawBuffer));
		const hash = await sha256Hex(copyBuf);

		const newMeta: AttachmentMeta = {
			id: globalThis.crypto.randomUUID(),
			nodeId,
			name: file.name || existing.name,
			mimeType: file.type || existing.mimeType || 'application/octet-stream',
			size: bytes.byteLength,
			sha256: hash,
			createdAt: Date.now(),
			seriesId,
			version: maxVersion + 1,
			previousVersionId: existing.id,
		};

		await this.db.saveAttachment(this.key, newMeta, bytes);
		const blob = new Blob([bytes], { type: newMeta.mimeType });
		this.objectUrlCache.set(newMeta.id, URL.createObjectURL(blob));

		const updatedNode: NodeMeta = {
			...node,
			attachmentIds: [...node.attachmentIds, newMeta.id],
			updatedAt: Date.now(),
			rev: node.rev + 1,
		};
		await this.db.saveNodeMeta(this.key, updatedNode);
		const copy = [...this.nodes];
		copy[idx] = updatedNode;
		this.nodes = copy;

		// Update inline `aonikeep://attachment/<oldId>` links in the note body to point to the new version.
		await this.rewriteAttachmentLinkInBody(nodeId, existing.id, newMeta.id);

		if (this.selectedNodeId === nodeId) {
			this.selectedAttachments = [...this.selectedAttachments, newMeta];
		}
		return newMeta;
	}

	/**
	 * Restores an older attachment version as a brand-new latest version (non-destructive).
	 */
	async restoreAttachmentVersion(
		nodeId: string,
		targetVersionId: string,
	): Promise<AttachmentMeta> {
		if (!this.key) throw new Error('Bóveda bloqueada');
		const idx = this.nodes.findIndex((n) => n.id === nodeId);
		if (idx === -1) throw new Error('Nodo no encontrado');
		const node = this.nodes[idx];
		if (node.isReadOnly) throw new Error('El nodo es de solo lectura');

		const loaded = await this.db.getAttachment(this.key, targetVersionId);
		if (!loaded) throw new Error('Versión de adjunto no encontrada');

		const nodeAttachments = await this.db.getAttachmentMetasByNode(this.key, nodeId);
		const seriesId = loaded.meta.seriesId ?? loaded.meta.id;
		const seriesVersions = nodeAttachments
			.filter((a) => (a.seriesId ?? a.id) === seriesId)
			.sort((a, b) => (b.version ?? 1) - (a.version ?? 1) || b.createdAt - a.createdAt);
		const currentHead = seriesVersions[0];
		const maxVersion = currentHead?.version ?? 1;

		const restoredMeta: AttachmentMeta = {
			id: globalThis.crypto.randomUUID(),
			nodeId,
			name: loaded.meta.name,
			mimeType: loaded.meta.mimeType,
			size: loaded.bytes.byteLength,
			sha256: loaded.meta.sha256,
			createdAt: Date.now(),
			seriesId,
			version: maxVersion + 1,
			previousVersionId: currentHead?.id ?? targetVersionId,
		};

		await this.db.saveAttachment(this.key, restoredMeta, loaded.bytes);
		const blob = new Blob([loaded.bytes], { type: restoredMeta.mimeType });
		this.objectUrlCache.set(restoredMeta.id, URL.createObjectURL(blob));

		const updatedNode: NodeMeta = {
			...node,
			attachmentIds: [...node.attachmentIds, restoredMeta.id],
			updatedAt: Date.now(),
			rev: node.rev + 1,
		};
		await this.db.saveNodeMeta(this.key, updatedNode);
		const copy = [...this.nodes];
		copy[idx] = updatedNode;
		this.nodes = copy;

		if (currentHead) {
			await this.rewriteAttachmentLinkInBody(nodeId, currentHead.id, restoredMeta.id);
		}

		if (this.selectedNodeId === nodeId) {
			this.selectedAttachments = [...this.selectedAttachments, restoredMeta];
		}
		return restoredMeta;
	}

	/**
	 * Deletes all versions belonging to an attachment series.
	 */
	async removeAttachmentSeries(nodeId: string, seriesId: string): Promise<void> {
		if (!this.key) return;
		const idx = this.nodes.findIndex((n) => n.id === nodeId);
		if (idx === -1) return;
		const node = this.nodes[idx];
		if (node.isReadOnly) return;

		const nodeAttachments = await this.db.getAttachmentMetasByNode(this.key, nodeId);
		const toDelete = nodeAttachments.filter((a) => (a.seriesId ?? a.id) === seriesId);
		if (toDelete.length === 0) return;

		const toDeleteIds = new Set(toDelete.map((a) => a.id));
		for (const att of toDelete) {
			await this.db.markAttachmentDeleted(att.id);
			const cachedUrl = this.objectUrlCache.get(att.id);
			if (cachedUrl) {
				URL.revokeObjectURL(cachedUrl);
				this.objectUrlCache.delete(att.id);
			}
		}

		const updatedNode: NodeMeta = {
			...node,
			attachmentIds: node.attachmentIds.filter((id) => !toDeleteIds.has(id)),
			updatedAt: Date.now(),
			rev: node.rev + 1,
		};
		await this.db.saveNodeMeta(this.key, updatedNode);
		const copy = [...this.nodes];
		copy[idx] = updatedNode;
		this.nodes = copy;

		if (this.selectedNodeId === nodeId) {
			this.selectedAttachments = this.selectedAttachments.filter((a) => !toDeleteIds.has(a.id));
		}
	}

	private async rewriteAttachmentLinkInBody(
		nodeId: string,
		oldAttachmentId: string,
		newAttachmentId: string,
	): Promise<void> {
		if (!this.key) return;
		const body = await this.db.getNodeBody(this.key, nodeId);
		if (!body) return;
		const oldRef = `aonikeep://attachment/${oldAttachmentId}`;
		if (!body.content.includes(oldRef)) return;
		const newRef = `aonikeep://attachment/${newAttachmentId}`;
		await this.saveNodeContent(nodeId, body.content.replaceAll(oldRef, newRef));
	}

	async getAttachmentObjectUrl(attachmentId: string): Promise<string | null> {
		const key = this.key;
		if (!key) return null;
		const owningNode = this.nodes.find((n) => n.attachmentIds.includes(attachmentId));
		if (owningNode?.isProtected && !this.unlockedProtectedIds.has(owningNode.id)) {
			return null;
		}
		const cached = this.objectUrlCache.get(attachmentId);
		if (cached) return cached;
		const loaded = await this.db.getAttachment(key, attachmentId);
		if (!loaded || this.key !== key) return null;
		const metaOwner = this.nodes.find((n) => n.id === loaded.meta.nodeId);
		if (metaOwner?.isProtected && !this.unlockedProtectedIds.has(metaOwner.id)) {
			return null;
		}
		const blob = new Blob([loaded.bytes], { type: loaded.meta.mimeType });
		const url = URL.createObjectURL(blob);
		this.objectUrlCache.set(attachmentId, url);
		return url;
	}

	async removeAttachment(nodeId: string, attachmentId: string): Promise<void> {
		if (!this.key) return;
		const idx = this.nodes.findIndex((n) => n.id === nodeId);
		if (idx === -1) return;
		const node = this.nodes[idx];
		if (node.isReadOnly) return;

		// Tombstone instead of hard-delete so SyncEngine propagates removal to remote storage.
		await this.db.markAttachmentDeleted(attachmentId);
		const cachedUrl = this.objectUrlCache.get(attachmentId);
		if (cachedUrl) {
			URL.revokeObjectURL(cachedUrl);
			this.objectUrlCache.delete(attachmentId);
		}

		const updatedNode: NodeMeta = {
			...node,
			attachmentIds: node.attachmentIds.filter((id) => id !== attachmentId),
			updatedAt: Date.now(),
			rev: node.rev + 1,
		};
		await this.db.saveNodeMeta(this.key, updatedNode);
		const copy = [...this.nodes];
		copy[idx] = updatedNode;
		this.nodes = copy;

		if (this.selectedNodeId === nodeId) {
			this.selectedAttachments = this.selectedAttachments.filter((a) => a.id !== attachmentId);
		}
	}

	/**
	 * Loads decrypted bodies for all non-protected and unlocked-protected nodes,
	 * reusing the in-memory cache so repeated global searches are instant.
	 */
	async getSearchableBodies(): Promise<Map<string, string>> {
		const map = new Map<string, string>();
		if (!this.key) return map;

		const missingIds: string[] = [];
		for (const node of this.nodes) {
			if (node.deletedAt !== null) continue;
			if (node.isProtected && !this.unlockedProtectedIds.has(node.id)) continue;
			const cached = this.bodyCache.get(node.id);
			if (cached) {
				map.set(node.id, cached.content);
			} else {
				missingIds.push(node.id);
			}
		}

		if (missingIds.length > 0) {
			const loaded = await Promise.all(
				missingIds.map(async (id) => ({ id, body: await this.db.getNodeBody(this.key!, id) })),
			);
			for (const { id, body } of loaded) {
				const content = body?.content ?? '';
				if (body) this.putBodyCache(body);
				map.set(id, content);
			}
		}

		return map;
	}

	async createNodeFromTemplate(options: {
		parentId: string | null;
		titleTemplate: string;
		bodyTemplate: string;
		icon?: string | null;
		tags?: string[];
		now?: Date;
	}): Promise<NodeMeta> {
		const now = options.now ?? new Date();
		const title = expandTemplateVariables(options.titleTemplate, now).trim() || 'Nueva nota';
		const content = expandTemplateVariables(options.bodyTemplate, now);
		const created = await this.createNode(options.parentId, title, {
			icon: options.icon ?? '📄',
			initialContent: content,
		});
		const cleanTags = (options.tags ?? []).filter((t) => t !== TEMPLATE_TAG && t !== 'template');
		for (const tag of cleanTags) {
			await this.addTagToNode(created.id, tag);
		}
		return this.nodes.find((n) => n.id === created.id) ?? created;
	}

	async getNodeBodyText(nodeId: string): Promise<string> {
		if (!this.key) return '';
		const node = this.nodes.find((n) => n.id === nodeId);
		if (!node || (node.isProtected && !this.unlockedProtectedIds.has(nodeId))) return '';
		const cached = this.bodyCache.get(nodeId);
		if (cached) return cached.content;
		const loaded = await this.db.getNodeBody(this.key, nodeId);
		return loaded?.content ?? '';
	}

	/**
	 * Quickly captures a text snippet / URL into a dedicated "Bandeja de entrada" root note
	 * (or creates a new child note under it if `asNewNote` is true).
	 */
	async quickCapture(input: {
		text: string;
		url?: string;
		title?: string;
		asNewNote?: boolean;
		now?: Date;
	}): Promise<NodeMeta> {
		if (!this.key) throw new Error('Bóveda bloqueada');
		const now = input.now ?? new Date();

		let inbox = this.nodes.find(
			(n) => n.deletedAt === null && n.parentId === null && n.title === INBOX_NOTE_TITLE,
		);
		if (!inbox) {
			inbox = await this.createNode(null, INBOX_NOTE_TITLE, {
				icon: '📥',
				initialContent: '# Bandeja de entrada\n\nRecortes y capturas rápidas.',
			});
		}

		const entryMd = formatQuickCaptureEntry({ text: input.text, url: input.url, now });
		if (input.asNewNote) {
			const noteTitle =
				input.title?.trim() ||
				expandTemplateVariables('Captura — {{fecha}} {{hora}}', now);
			return this.createNode(inbox.id, noteTitle, {
				icon: '📌',
				initialContent: entryMd,
			});
		}

		const prevContent = await this.getNodeBodyText(inbox.id);
		const nextContent = prevContent.trim()
			? `${prevContent.trimEnd()}\n\n---\n\n${entryMd}`
			: entryMd;
		await this.saveNodeContent(inbox.id, nextContent);
		return inbox;
	}

	async getBacklinks(targetNodeId: string): Promise<BacklinkHit[]> {
		if (!this.key || !targetNodeId) return [];
		const bodies = await this.getSearchableBodies();
		return findBacklinks(targetNodeId, this.nodes, bodies);
	}

	/**
	 * Loads active node bodies and attachments for explicit user-triggered backup.
	 * Locked protected nodes are excluded unless `includeLockedProtected` is true.
	 */
	async getAllDecryptedDataForBackup(includeLockedProtected = false): Promise<{
		nodes: NodeMeta[];
		bodies: Map<string, string>;
		attachments: { meta: AttachmentMeta; bytes: Uint8Array<ArrayBuffer> }[];
		skippedProtectedCount: number;
	}> {
		const bodies = new Map<string, string>();
		const attachments: { meta: AttachmentMeta; bytes: Uint8Array<ArrayBuffer> }[] = [];
		if (!this.key) return { nodes: [], bodies, attachments, skippedProtectedCount: 0 };

		let skippedProtectedCount = 0;
		const eligibleNodes = this.nodes.filter((n) => {
			if (n.deletedAt !== null) return false;
			if (!includeLockedProtected && n.isProtected && !this.unlockedProtectedIds.has(n.id)) {
				skippedProtectedCount++;
				return false;
			}
			return true;
		});

		const loadedBodies = await Promise.all(
			eligibleNodes.map(async (n) => {
				const cached = this.bodyCache.get(n.id);
				if (cached) return { id: n.id, content: cached.content };
				const body = await this.db.getNodeBody(this.key!, n.id);
				return { id: n.id, content: body?.content ?? '' };
			}),
		);
		for (const item of loadedBodies) bodies.set(item.id, item.content);

		const activeNodeIds = new Set(eligibleNodes.map((n) => n.id));
		const rawAtts = await this.db.getAllRawAttachmentRecords();
		for (const rec of rawAtts) {
			if (rec.deleted || !activeNodeIds.has(rec.nodeId)) continue;
			const dec = await this.db.getAttachment(this.key, rec.id);
			if (dec) attachments.push(dec);
		}
		return { nodes: eligibleNodes, bodies, attachments, skippedProtectedCount };
	}

	async createEncryptedBackupWithVaultKey(
		containerName: string,
		includeLockedProtected = true,
	): Promise<{
		content: string;
		nodeCount: number;
		attachmentCount: number;
		skippedProtectedCount: number;
	}> {
		if (!this.key || !this.vaultMeta || this.status !== 'unlocked') {
			throw new Error('Desbloqueá el contenedor para generar un backup cifrado.');
		}
		await this.waitForPendingWrites();
		const { nodes, bodies, attachments, skippedProtectedCount } =
			await this.getAllDecryptedDataForBackup(includeLockedProtected);
		const content = await createAoniKeepBackupWithKey(
			this.key,
			this.vaultMeta.salt,
			this.vaultMeta.iterations,
			nodes,
			bodies,
			containerName,
			attachments,
		);
		return {
			content,
			nodeCount: nodes.length,
			attachmentCount: attachments.length,
			skippedProtectedCount,
		};
	}

	async importAttachmentBytes(
		nodeId: string,
		meta: Omit<AttachmentMeta, 'id' | 'nodeId'>,
		bytes: Uint8Array<ArrayBuffer>,
	): Promise<AttachmentMeta> {
		if (!this.key) throw new Error('Bóveda bloqueada');
		const idx = this.nodes.findIndex((n) => n.id === nodeId);
		if (idx === -1) throw new Error('Nodo no encontrado');

		const attMeta: AttachmentMeta = {
			...meta,
			id: globalThis.crypto.randomUUID(),
			nodeId,
		};
		await this.db.saveAttachment(this.key, attMeta, bytes);

		const current = this.nodes[idx];
		const updatedNode: NodeMeta = {
			...current,
			attachmentIds: [...current.attachmentIds, attMeta.id],
			updatedAt: Date.now(),
			rev: current.rev + 1,
		};
		await this.db.saveNodeMeta(this.key, updatedNode);
		const copy = [...this.nodes];
		copy[idx] = updatedNode;
		this.nodes = copy;
		return attMeta;
	}

	async createNodeSnapshot(
		nodeId: string,
		reason: RevisionReason = 'manual',
	): Promise<NodeRevision | null> {
		if (!this.key) return null;
		const node =
			this.nodes.find((n) => n.id === nodeId) ??
			this.deletedNodes.find((n) => n.id === nodeId);
		if (!node) return null;
		const body = this.bodyCache.get(nodeId) ?? (await this.db.getNodeBody(this.key, nodeId));
		const now = Date.now();
		const revision: NodeRevision = {
			id: globalThis.crypto.randomUUID(),
			nodeId,
			title: node.title,
			content: body?.content ?? '',
			createdAt: now,
			rev: body?.rev ?? node.rev,
			reason,
		};
		await this.db.saveNodeRevision(this.key, revision);
		this.lastSnapshotAt.set(nodeId, now);
		return revision;
	}

	async getNodeRevisions(nodeId: string): Promise<NodeRevision[]> {
		if (!this.key) return [];
		const node =
			this.nodes.find((n) => n.id === nodeId) ??
			this.deletedNodes.find((n) => n.id === nodeId);
		if (node?.isProtected && !this.unlockedProtectedIds.has(nodeId)) {
			return [];
		}
		return this.db.getNodeRevisions(this.key, nodeId);
	}

	async getContainerRecentRevisions(limit = 80): Promise<NodeRevision[]> {
		if (!this.key) return [];
		const lockedProtected = new Set<string>();
		for (const n of [...this.nodes, ...this.deletedNodes]) {
			if (n.isProtected && !this.unlockedProtectedIds.has(n.id)) {
				lockedProtected.add(n.id);
			}
		}
		const all = await this.db.getRecentRevisions(this.key, limit);
		return all.filter((r) => !lockedProtected.has(r.nodeId));
	}

	async restoreNodeRevision(revision: NodeRevision): Promise<void> {
		if (!this.key) return;
		const deletedMatch = this.deletedNodes.find((n) => n.id === revision.nodeId);
		if (deletedMatch) {
			await this.restoreDeletedNode(deletedMatch.id);
		}

		const idx = this.nodes.findIndex((n) => n.id === revision.nodeId);
		if (idx === -1) return;

		// Save current state before rewinding so even a rewind can be undone.
		await this.createNodeSnapshot(revision.nodeId, 'restore');

		const now = Date.now();
		const current = this.nodes[idx];
		const updatedMeta: NodeMeta = {
			...current,
			title: revision.title,
			updatedAt: now,
			rev: current.rev + 1,
		};
		const prevBody = this.bodyCache.get(revision.nodeId);
		const updatedBody: NodeBody = {
			id: revision.nodeId,
			content: revision.content,
			updatedAt: now,
			rev: (prevBody?.rev ?? current.rev) + 1,
		};

		await Promise.all([
			this.db.saveNodeMeta(this.key, updatedMeta),
			this.db.saveNodeBody(this.key, updatedBody),
		]);

		const copy = [...this.nodes];
		copy[idx] = updatedMeta;
		this.nodes = copy;
		this.putBodyCache(updatedBody);
		if (this.selectedNodeId === revision.nodeId) {
			this.selectedBody = updatedBody;
		}
	}

	async getDeletedNodeBody(nodeId: string): Promise<string | null> {
		if (!this.key) return null;
		const node = this.deletedNodes.find((n) => n.id === nodeId);
		if (!node) return null;
		if (node.isProtected && !this.unlockedProtectedIds.has(nodeId)) return null;
		const body = await this.db.getNodeBody(this.key, nodeId);
		return body?.content ?? '';
	}

	async restoreDeletedNode(id: string): Promise<void> {
		if (!this.key) return;
		const target = this.deletedNodes.find((n) => n.id === id);
		if (!target) return;

		// Collect target plus any deleted descendants that belonged to it.
		const toRestoreIds = new Set<string>([id]);
		let added = true;
		while (added) {
			added = false;
			for (const d of this.deletedNodes) {
				if (!toRestoreIds.has(d.id) && d.parentId && toRestoreIds.has(d.parentId)) {
					toRestoreIds.add(d.id);
					added = true;
				}
			}
		}

		const activeIds = new Set(this.nodes.map((n) => n.id));
		const now = Date.now();
		const restored: NodeMeta[] = [];
		const stillDeleted: NodeMeta[] = [];

		for (const d of this.deletedNodes) {
			if (toRestoreIds.has(d.id)) {
				const parentValid =
					d.parentId === null || activeIds.has(d.parentId) || toRestoreIds.has(d.parentId);
				restored.push({
					...d,
					parentId: parentValid ? d.parentId : null,
					deletedAt: null,
					updatedAt: now,
					rev: d.rev + 1,
				});
			} else {
				stillDeleted.push(d);
			}
		}

		await this.db.saveNodeMetaBatch(this.key, restored);
		this.nodes = [...this.nodes, ...restored];
		this.deletedNodes = stillDeleted;
	}

	async purgeDeletedNode(id: string): Promise<void> {
		if (!this.key) return;
		await this.db.purgeNodePermanently(id);
		this.deletedNodes = this.deletedNodes.filter((n) => n.id !== id);
	}

	// --- Encrypted Calendar Events & Tasks ---

	async createCalendarItem(input: {
		kind: CalendarItemKind;
		title: string;
		description?: string;
		date: string;
		allDay?: boolean;
		startTime?: string | null;
		endTime?: string | null;
		color?: string | null;
		linkedNodeId?: string | null;
		reminderMinutesBefore?: number | null;
	}): Promise<CalendarItem> {
		if (!this.key) throw new Error('La bóveda está bloqueada.');
		const now = Date.now();
		const allDay = input.allDay ?? true;
		const startTime = allDay ? null : (input.startTime?.trim() || '09:00');
		const endTime = allDay ? null : (input.endTime?.trim() || null);
		const reminderMinutesBefore = input.reminderMinutesBefore ?? null;
		const reminderAt = computeReminderAt(input.date, allDay, startTime, reminderMinutesBefore);

		const item: CalendarItem = {
			id: globalThis.crypto.randomUUID(),
			kind: input.kind,
			title: input.title.trim() || (input.kind === 'task' ? 'Nueva tarea' : 'Nuevo evento'),
			description: input.description ?? '',
			date: input.date,
			allDay,
			startTime,
			endTime,
			completed: false,
			color: input.color ?? (input.kind === 'task' ? '#10b981' : '#3b82f6'),
			linkedNodeId: input.linkedNodeId ?? null,
			reminderMinutesBefore,
			reminderAt,
			createdAt: now,
			updatedAt: now,
			deletedAt: null,
			rev: 1,
		};
		await this.trackWrite(this.db.saveCalendarItem(this.key, item, true));
		this.calendarItems = [...this.calendarItems, item];
		return item;
	}

	async updateCalendarItem(
		id: string,
		patch: Partial<
			Pick<
				CalendarItem,
				| 'kind'
				| 'title'
				| 'description'
				| 'date'
				| 'allDay'
				| 'startTime'
				| 'endTime'
				| 'completed'
				| 'color'
				| 'linkedNodeId'
				| 'reminderMinutesBefore'
			>
		>,
	): Promise<CalendarItem | null> {
		if (!this.key) return null;
		const existing = this.calendarItems.find((c) => c.id === id);
		if (!existing) return null;

		const nextDate = patch.date ?? existing.date;
		const nextAllDay = patch.allDay ?? existing.allDay;
		const nextStartTime = nextAllDay
			? null
			: (patch.startTime !== undefined ? patch.startTime : existing.startTime) || '09:00';
		const nextEndTime = nextAllDay
			? null
			: patch.endTime !== undefined
				? patch.endTime
				: existing.endTime;
		const nextReminderMinutes =
			patch.reminderMinutesBefore !== undefined
				? patch.reminderMinutesBefore
				: existing.reminderMinutesBefore;
		const nextCompleted = patch.completed ?? existing.completed;
		const nextReminderAt = nextCompleted
			? null
			: computeReminderAt(nextDate, nextAllDay, nextStartTime, nextReminderMinutes);

		const updated: CalendarItem = {
			...existing,
			...patch,
			title:
				patch.title !== undefined
					? patch.title.trim() || existing.title
					: existing.title,
			date: nextDate,
			allDay: nextAllDay,
			startTime: nextStartTime,
			endTime: nextEndTime,
			completed: nextCompleted,
			reminderMinutesBefore: nextReminderMinutes,
			reminderAt: nextReminderAt,
			updatedAt: Date.now(),
			rev: existing.rev + 1,
		};
		await this.trackWrite(this.db.saveCalendarItem(this.key, updated, true));
		this.calendarItems = this.calendarItems.map((c) => (c.id === id ? updated : c));
		return updated;
	}

	async toggleCalendarTask(id: string): Promise<void> {
		const existing = this.calendarItems.find((c) => c.id === id);
		if (!existing) return;
		await this.updateCalendarItem(id, { completed: !existing.completed });
	}

	async deleteCalendarItem(id: string): Promise<void> {
		if (!this.key) return;
		const existing = this.calendarItems.find((c) => c.id === id);
		if (!existing) return;
		const now = Date.now();
		const tombstone: CalendarItem = {
			...existing,
			reminderAt: null,
			deletedAt: now,
			updatedAt: now,
			rev: existing.rev + 1,
		};
		await this.trackWrite(this.db.saveCalendarItem(this.key, tombstone, true));
		this.calendarItems = this.calendarItems.filter((c) => c.id !== id);
	}

	async blindSyncWithAdapter(
		adapter: SyncAdapter,
		prevSyncedEtags?: Record<string, string>,
	): Promise<BlindSyncResult> {
		return blindSyncLockedVault(this.db, adapter, prevSyncedEtags);
	}

	async getStagedSyncCount(): Promise<number> {
		return this.db.countStagedRemoteFiles();
	}

	async applyStagedSync(
		prevSyncedRevs: Record<string, number>,
		prevSyncedEtags?: Record<string, string>,
		prevSyncedWriteIds?: Record<string, string>,
	): Promise<SyncResult | null> {
		if (!this.key) return null;
		const result = await applyStagedSyncEngine(this.db, this.key, prevSyncedRevs, prevSyncedEtags, {
			prevSyncedWriteIds,
			onNodePulled: (pulledId) => {
				this.bodyCache.delete(pulledId);
				if (this.selectedNodeId === pulledId) {
					void this.loadSelectedBody(pulledId);
				}
			},
		});
		if (
			result &&
			(result.summary.pulledNodes > 0 ||
				result.summary.conflicts > 0 ||
				result.summary.pulledBlobs > 0 ||
				(result.summary.pulledCalendar ?? 0) > 0)
		) {
			await this.reloadFromDb();
		} else if (result) {
			await this.refreshPendingSyncCount();
		}
		return result;
	}

	async syncWithAdapter(
		adapter: SyncAdapter,
		prevSyncedRevs: Record<string, number>,
		prevSyncedEtags?: Record<string, string>,
		options?: {
			rotationBaseline?: Record<string, string>;
			prevSyncedWriteIds?: Record<string, string>;
			mergeDivergentRemoteDuringRotation?: boolean;
			oldPasswordForRotationMerge?: string;
		},
	): Promise<{
		summary: SyncSummary;
		syncedNodeRevs: Record<string, number>;
		syncedNodeWriteIds: Record<string, string>;
		syncedFileEtags: Record<string, string>;
	}> {
		if (!this.key) throw new Error('Desbloqueá este contenedor antes de sincronizar.');
		let result: SyncResult | null = null;
		try {
			result = await syncVault(this.db, this.key, adapter, prevSyncedRevs, {
				prevSyncedEtags,
				prevSyncedWriteIds: options?.prevSyncedWriteIds,
				rotationBaseline: options?.rotationBaseline,
				mergeDivergentRemoteDuringRotation: options?.mergeDivergentRemoteDuringRotation,
				oldPasswordForRotationMerge: options?.oldPasswordForRotationMerge,
				onNodePulled: (pulledId) => {
					this.bodyCache.delete(pulledId);
					if (this.selectedNodeId === pulledId) {
						void this.loadSelectedBody(pulledId);
					}
				},
			});
			if (
				result.summary.pulledNodes > 0 ||
				result.summary.conflicts > 0 ||
				result.summary.pulledBlobs > 0 ||
				(result.summary.pulledCalendar ?? 0) > 0
			) {
				await this.reloadFromDb();
			}
			return result;
		} finally {
			if (this.status === 'unlocked') {
				const freshMeta = await this.db.getVaultMeta();
				if (freshMeta) this.vaultMeta = freshMeta;
				await this.refreshPendingSyncCount();
			}
		}
	}

	async mergeAndResumeKeyRotation(
		adapter: SyncAdapter,
		prevSyncedRevs: Record<string, number>,
		prevSyncedEtags?: Record<string, string>,
		options?: {
			prevSyncedWriteIds?: Record<string, string>;
			oldPassword?: string;
		},
	): Promise<{
		summary: SyncSummary;
		syncedNodeRevs: Record<string, number>;
		syncedNodeWriteIds: Record<string, string>;
		syncedFileEtags: Record<string, string>;
	}> {
		return this.syncWithAdapter(adapter, prevSyncedRevs, prevSyncedEtags, {
			prevSyncedWriteIds: options?.prevSyncedWriteIds,
			mergeDivergentRemoteDuringRotation: true,
			oldPasswordForRotationMerge: options?.oldPassword,
		});
	}

	private async reloadFromDb(): Promise<void> {
		if (!this.key) return;
		const [allMetas, allCalendar] = await Promise.all([
			this.db.getAllNodeMeta(this.key),
			this.db.getAllCalendarItems(this.key),
		]);
		this.nodes = allMetas.filter((n) => n.deletedAt === null);
		this.deletedNodes = allMetas
			.filter((n) => n.deletedAt !== null)
			.sort((a, b) => (b.deletedAt ?? 0) - (a.deletedAt ?? 0));
		this.calendarItems = allCalendar.filter((c) => c.deletedAt === null);
		this.bodyCache.clear();
		if (this.selectedNodeId) {
			const stillActive = this.nodes.some((n) => n.id === this.selectedNodeId);
			await this.selectNode(stillActive ? this.selectedNodeId : (this.visibleTree[0]?.node.id ?? null));
		}
		await this.refreshPendingSyncCount();
	}
}

export const vault = new VaultStore();
