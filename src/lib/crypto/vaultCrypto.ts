import type { EncryptedEnvelope, VaultMeta } from '../types.js';

export const DEFAULT_PBKDF2_ITERATIONS = 600_000;
export const MIN_REMOTE_PBKDF2_ITERATIONS = 100_000;
export const MAX_REMOTE_PBKDF2_ITERATIONS = 2_000_000;
export const SUPPORTED_VAULT_VERSION = 1;
/**
 * Bump this integer whenever a release introduces new container metadata/structures
 * that older app versions would miss or fail to display.
 */
export const CURRENT_VAULT_FORMAT_VERSION = 6;
const LEGACY_PIN_PBKDF2_ITERATIONS = 100_000;
const PIN_PBKDF2_ITERATIONS = 600_000;
const VERIFIER_SENTINEL = 'AONIKEEP_VAULT_V1';

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export class InvalidPasswordError extends Error {
	constructor(message = 'Clave maestra incorrecta') {
		super(message);
		this.name = 'InvalidPasswordError';
	}
}

export class VaultVersionMismatchError extends Error {
	readonly requiredVersion: number;
	readonly supportedVersion: number;

	constructor(requiredVersion: number, supportedVersion: number, message?: string) {
		super(
			message ??
				`Este contenedor requiere un formato más nuevo (v${requiredVersion}) que esta versión de AoniKeep (soporta hasta v${supportedVersion}). Actualizá AoniKeep en este equipo para abrirlo y sincronizarlo sin perder información.`,
		);
		this.name = 'VaultVersionMismatchError';
		this.requiredVersion = requiredVersion;
		this.supportedVersion = supportedVersion;
	}
}

export class VaultKeyRotatedRemotelyError extends Error {
	readonly remoteKeyGeneration: number;
	readonly localKeyGeneration: number;

	constructor(remoteKeyGeneration: number, localKeyGeneration: number) {
		super(
			`La clave maestra de este contenedor fue rotada en otro dispositivo (generación #${remoteKeyGeneration}, local #${localKeyGeneration}). Volvé a vincular el contenedor con la nueva clave maestra para sincronizar.`,
		);
		this.name = 'VaultKeyRotatedRemotelyError';
		this.remoteKeyGeneration = remoteKeyGeneration;
		this.localKeyGeneration = localKeyGeneration;
	}
}

export class RemoteChangedDuringRotationError extends Error {
	readonly canAutoMerge: boolean;
	readonly changedPaths: string[];

	constructor(
		message = 'El remoto cambió mientras rotabas la clave maestra. Se abortó la publicación para no sobrescribir datos; sincronizá o fusioná los cambios remotos antes de completar la rotación.',
		options?: { canAutoMerge?: boolean; changedPaths?: string[] },
	) {
		super(message);
		this.name = 'RemoteChangedDuringRotationError';
		this.canAutoMerge = Boolean(options?.canAutoMerge);
		this.changedPaths = options?.changedPaths ?? [];
	}
}

export class RemoteIntegrityError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'RemoteIntegrityError';
	}
}

export function assertVaultFormatCompatible(meta: Pick<VaultMeta, 'version' | 'formatVersion'>): void {
	if (typeof meta.version === 'number' && meta.version > SUPPORTED_VAULT_VERSION) {
		throw new VaultVersionMismatchError(meta.version, SUPPORTED_VAULT_VERSION);
	}
	const fmt = meta.formatVersion ?? 1;
	if (typeof fmt === 'number' && fmt > CURRENT_VAULT_FORMAT_VERSION) {
		throw new VaultVersionMismatchError(fmt, CURRENT_VAULT_FORMAT_VERSION);
	}
}

export function assertSafePbkdf2Iterations(iterations: number): void {
	if (
		!Number.isInteger(iterations) ||
		iterations < MIN_REMOTE_PBKDF2_ITERATIONS ||
		iterations > MAX_REMOTE_PBKDF2_ITERATIONS
	) {
		throw new Error(
			`Número de iteraciones PBKDF2 fuera de rango seguro (${MIN_REMOTE_PBKDF2_ITERATIONS}–${MAX_REMOTE_PBKDF2_ITERATIONS}).`,
		);
	}
}

export function randomBytes(length: number): Uint8Array<ArrayBuffer> {
	const buf = new ArrayBuffer(length);
	const out = new Uint8Array(buf);
	globalThis.crypto.getRandomValues(out);
	return out;
}

export function bytesToBase64(bytes: Uint8Array): string {
	let binary = '';
	const chunkSize = 0x8000;
	for (let i = 0; i < bytes.length; i += chunkSize) {
		const slice = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
		binary += String.fromCharCode(...slice);
	}
	return btoa(binary);
}

export function base64ToBytes(base64: string): Uint8Array<ArrayBuffer> {
	const binary = atob(base64);
	const buf = new ArrayBuffer(binary.length);
	const bytes = new Uint8Array(buf);
	for (let i = 0; i < binary.length; i++) {
		bytes[i] = binary.charCodeAt(i);
	}
	return bytes;
}

export async function deriveVaultKey(
	password: string,
	salt: Uint8Array<ArrayBuffer>,
	iterations = DEFAULT_PBKDF2_ITERATIONS,
): Promise<CryptoKey> {
	if (salt.byteLength < 16) {
		throw new Error('Salt de longitud inválida para derivación de clave.');
	}
	const subtle = globalThis.crypto.subtle;
	const baseKey = await subtle.importKey('raw', textEncoder.encode(password), 'PBKDF2', false, [
		'deriveKey',
	]);
	return subtle.deriveKey(
		{
			name: 'PBKDF2',
			salt,
			iterations,
			hash: 'SHA-256',
		},
		baseKey,
		{ name: 'AES-GCM', length: 256 },
		false,
		['encrypt', 'decrypt'],
	);
}

export async function encryptBytes(
	key: CryptoKey,
	plaintext: Uint8Array<ArrayBuffer>,
): Promise<{ iv: string; ciphertext: ArrayBuffer }> {
	const iv = randomBytes(12);
	const ciphertext = await globalThis.crypto.subtle.encrypt(
		{ name: 'AES-GCM', iv },
		key,
		plaintext,
	);
	return { iv: bytesToBase64(iv), ciphertext };
}

export async function decryptBytes(
	key: CryptoKey,
	ivBase64: string,
	ciphertext: ArrayBuffer,
): Promise<Uint8Array<ArrayBuffer>> {
	const iv = base64ToBytes(ivBase64);
	const plaintext = await globalThis.crypto.subtle.decrypt(
		{ name: 'AES-GCM', iv },
		key,
		ciphertext,
	);
	return new Uint8Array(plaintext);
}

export async function encryptJson<T>(key: CryptoKey, data: T): Promise<EncryptedEnvelope> {
	const encoded = textEncoder.encode(JSON.stringify(data));
	const buf = new ArrayBuffer(encoded.byteLength);
	new Uint8Array(buf).set(encoded);
	const { iv, ciphertext } = await encryptBytes(key, new Uint8Array(buf));
	return {
		v: 1,
		iv,
		ct: bytesToBase64(new Uint8Array(ciphertext)),
	};
}

export async function decryptJson<T>(key: CryptoKey, envelope: EncryptedEnvelope): Promise<T> {
	const ctBytes = base64ToBytes(envelope.ct);
	const plainBytes = await decryptBytes(key, envelope.iv, ctBytes.buffer);
	return JSON.parse(textDecoder.decode(plainBytes)) as T;
}

export async function sha256Hex(data: ArrayBuffer): Promise<string> {
	const digest = await globalThis.crypto.subtle.digest('SHA-256', data);
	const bytes = new Uint8Array(digest);
	let hex = '';
	for (let i = 0; i < bytes.length; i++) {
		hex += bytes[i].toString(16).padStart(2, '0');
	}
	return hex;
}

export async function hashPin(
	pin: string,
	saltBase64: string,
	iterations = PIN_PBKDF2_ITERATIONS,
): Promise<string> {
	const subtle = globalThis.crypto.subtle;
	const baseKey = await subtle.importKey('raw', textEncoder.encode(pin), 'PBKDF2', false, [
		'deriveBits',
	]);
	const bits = await subtle.deriveBits(
		{
			name: 'PBKDF2',
			salt: base64ToBytes(saltBase64),
			iterations,
			hash: 'SHA-256',
		},
		baseKey,
		256,
	);
	return bytesToBase64(new Uint8Array(bits));
}

export async function verifyPin(
	pin: string,
	saltBase64: string,
	expectedHash: string,
	iterations = LEGACY_PIN_PBKDF2_ITERATIONS,
): Promise<boolean> {
	const actual = await hashPin(pin, saltBase64, iterations);
	if (actual.length !== expectedHash.length) return false;
	let diff = 0;
	for (let i = 0; i < actual.length; i++) {
		diff |= actual.charCodeAt(i) ^ expectedHash.charCodeAt(i);
	}
	return diff === 0;
}

export async function createVaultMeta(
	password: string,
	options?: { iterations?: number; autoLockMinutes?: number; protectedPin?: string },
): Promise<{ meta: VaultMeta; key: CryptoKey }> {
	const iterations = options?.iterations ?? DEFAULT_PBKDF2_ITERATIONS;
	const salt = randomBytes(16);
	const vaultId = globalThis.crypto.randomUUID();
	const key = await deriveVaultKey(password, salt, iterations);
	const verifier = await encryptJson(key, { sentinel: VERIFIER_SENTINEL, vaultId });

	let protectedPinSalt: string | null = null;
	let protectedPinHash: string | null = null;
	let protectedPinIterations: number | undefined;
	if (options?.protectedPin && options.protectedPin.trim().length > 0) {
		protectedPinSalt = bytesToBase64(randomBytes(16));
		protectedPinIterations = options?.iterations ?? PIN_PBKDF2_ITERATIONS;
		protectedPinHash = await hashPin(options.protectedPin, protectedPinSalt, protectedPinIterations);
	}

	const now = Date.now();
	const meta: VaultMeta = {
		version: 1,
		formatVersion: CURRENT_VAULT_FORMAT_VERSION,
		keyGeneration: 1,
		vaultId,
		salt: bytesToBase64(salt),
		iterations,
		verifier,
		protectedPinSalt,
		protectedPinHash,
		protectedPinIterations,
		autoLockMinutes: options?.autoLockMinutes ?? 15,
		createdAt: now,
		updatedAt: now,
	};

	return { meta, key };
}

export async function verifyAndUnlockVault(meta: VaultMeta, password: string): Promise<CryptoKey> {
	const salt = base64ToBytes(meta.salt);
	const key = await deriveVaultKey(password, salt, meta.iterations);
	try {
		const payload = await decryptJson<{ sentinel: string; vaultId: string }>(key, meta.verifier);
		if (payload.sentinel !== VERIFIER_SENTINEL || payload.vaultId !== meta.vaultId) {
			throw new InvalidPasswordError();
		}
		return key;
	} catch (err) {
		if (err instanceof InvalidPasswordError) throw err;
		throw new InvalidPasswordError();
	}
}

/**
 * Derives a fresh vault key with a new random 16-byte salt and builds an updated VaultMeta
 * with an incremented `keyGeneration` counter for atomic key rotation.
 */
export async function rotateVaultMeta(
	currentMeta: VaultMeta,
	newPassword: string,
	options?: { iterations?: number },
): Promise<{ meta: VaultMeta; key: CryptoKey }> {
	if (newPassword.length < 8) {
		throw new Error('La nueva clave maestra debe tener al menos 8 caracteres.');
	}
	const iterations = options?.iterations ?? DEFAULT_PBKDF2_ITERATIONS;
	const salt = randomBytes(16);
	const key = await deriveVaultKey(newPassword, salt, iterations);
	const verifier = await encryptJson(key, {
		sentinel: VERIFIER_SENTINEL,
		vaultId: currentMeta.vaultId,
	});
	const nextMeta: VaultMeta = {
		...currentMeta,
		formatVersion: Math.max(currentMeta.formatVersion ?? 1, CURRENT_VAULT_FORMAT_VERSION),
		keyGeneration: (currentMeta.keyGeneration ?? 1) + 1,
		salt: bytesToBase64(salt),
		iterations,
		verifier,
		updatedAt: Date.now(),
	};
	return { meta: nextMeta, key };
}

export interface DevicePinRecord {
	v: 1;
	vaultId: string;
	salt: string;
	iterations: number;
	wrappedKey: EncryptedEnvelope;
	requirePasswordOnRestart: boolean;
	failedAttempts: number;
	createdAt: number;
}

export const MAX_DEVICE_PIN_ATTEMPTS = 5;

export async function deriveExtractableVaultKeyBytes(
	password: string,
	salt: Uint8Array<ArrayBuffer>,
	iterations: number,
): Promise<Uint8Array<ArrayBuffer>> {
	const subtle = globalThis.crypto.subtle;
	const baseKey = await subtle.importKey('raw', textEncoder.encode(password), 'PBKDF2', false, [
		'deriveBits',
	]);
	const bits = await subtle.deriveBits(
		{
			name: 'PBKDF2',
			salt,
			iterations,
			hash: 'SHA-256',
		},
		baseKey,
		256,
	);
	return new Uint8Array(bits);
}

/**
 * Verifies the master password and wraps the derived 256-bit vault key with a device-local PIN.
 * The resulting record is intended for local-only storage (never synced to cloud).
 */
export async function createDevicePinRecord(
	meta: VaultMeta,
	masterPassword: string,
	pin: string,
	options?: { requirePasswordOnRestart?: boolean; pinIterations?: number },
): Promise<DevicePinRecord> {
	const trimmedPin = pin.trim();
	if (trimmedPin.length < 4) {
		throw new Error('El PIN debe tener al menos 4 caracteres.');
	}

	const rawVaultKey = await deriveExtractableVaultKeyBytes(
		masterPassword,
		base64ToBytes(meta.salt),
		meta.iterations,
	);
	const vaultKey = await globalThis.crypto.subtle.importKey(
		'raw',
		rawVaultKey,
		{ name: 'AES-GCM' },
		false,
		['encrypt', 'decrypt'],
	);
	try {
		const payload = await decryptJson<{ sentinel: string; vaultId: string }>(
			vaultKey,
			meta.verifier,
		);
		if (payload.sentinel !== VERIFIER_SENTINEL || payload.vaultId !== meta.vaultId) {
			throw new InvalidPasswordError();
		}
	} catch (err) {
		rawVaultKey.fill(0);
		if (err instanceof InvalidPasswordError) throw err;
		throw new InvalidPasswordError();
	}

	const pinSalt = randomBytes(16);
	const pinIterations = options?.pinIterations ?? PIN_PBKDF2_ITERATIONS;
	const pinKey = await deriveVaultKey(trimmedPin, pinSalt, pinIterations);
	const wrappedKey = await encryptJson(pinKey, {
		k: bytesToBase64(rawVaultKey),
		vaultId: meta.vaultId,
	});
	rawVaultKey.fill(0);

	return {
		v: 1,
		vaultId: meta.vaultId,
		salt: bytesToBase64(pinSalt),
		iterations: pinIterations,
		wrappedKey,
		requirePasswordOnRestart: Boolean(options?.requirePasswordOnRestart),
		failedAttempts: 0,
		createdAt: Date.now(),
	};
}

/**
 * Unwraps the local vault key using the device PIN and verifies it against `meta.verifier`.
 * Returns a non-extractable AES-GCM CryptoKey.
 */
export async function unlockVaultWithDevicePin(
	meta: VaultMeta,
	record: DevicePinRecord,
	pin: string,
): Promise<CryptoKey> {
	if (record.vaultId !== meta.vaultId) {
		throw new InvalidPasswordError('El PIN local no corresponde a este contenedor.');
	}
	const pinKey = await deriveVaultKey(pin.trim(), base64ToBytes(record.salt), record.iterations);
	try {
		const unwrapped = await decryptJson<{ k: string; vaultId: string }>(pinKey, record.wrappedKey);
		if (unwrapped.vaultId !== meta.vaultId || !unwrapped.k) {
			throw new InvalidPasswordError('PIN incorrecto.');
		}
		const rawVaultKey = base64ToBytes(unwrapped.k);
		const vaultKey = await globalThis.crypto.subtle.importKey(
			'raw',
			rawVaultKey,
			{ name: 'AES-GCM' },
			false,
			['encrypt', 'decrypt'],
		);
		rawVaultKey.fill(0);
		const verifierPayload = await decryptJson<{ sentinel: string; vaultId: string }>(
			vaultKey,
			meta.verifier,
		);
		if (verifierPayload.sentinel !== VERIFIER_SENTINEL || verifierPayload.vaultId !== meta.vaultId) {
			throw new InvalidPasswordError('PIN incorrecto.');
		}
		return vaultKey;
	} catch (err) {
		if (err instanceof InvalidPasswordError) throw err;
		throw new InvalidPasswordError('PIN incorrecto.');
	}
}

export interface RememberedKeyPayload {
	v: 1;
	vaultId: string;
	keyGeneration: number;
	k: string;
}

/**
 * Verifies the master password and exports the derived 256-bit vault key (NEVER the raw password)
 * as a JSON payload suitable strictly for OS-native secure storage (e.g. Windows Credential Manager).
 */
export async function exportRememberedKeyPayload(
	meta: VaultMeta,
	masterPassword: string,
): Promise<string> {
	const rawVaultKey = await deriveExtractableVaultKeyBytes(
		masterPassword,
		base64ToBytes(meta.salt),
		meta.iterations,
	);
	try {
		const vaultKey = await globalThis.crypto.subtle.importKey(
			'raw',
			rawVaultKey,
			{ name: 'AES-GCM' },
			false,
			['encrypt', 'decrypt'],
		);
		const payload = await decryptJson<{ sentinel: string; vaultId: string }>(
			vaultKey,
			meta.verifier,
		);
		if (payload.sentinel !== VERIFIER_SENTINEL || payload.vaultId !== meta.vaultId) {
			throw new InvalidPasswordError();
		}
		const record: RememberedKeyPayload = {
			v: 1,
			vaultId: meta.vaultId,
			keyGeneration: meta.keyGeneration ?? 1,
			k: bytesToBase64(rawVaultKey),
		};
		return JSON.stringify(record);
	} catch (err) {
		if (err instanceof InvalidPasswordError) throw err;
		throw new InvalidPasswordError();
	} finally {
		rawVaultKey.fill(0);
	}
}

/**
 * Restores a non-extractable AES-256-GCM CryptoKey from an OS keyring payload,
 * strictly verifying `vaultId`, `keyGeneration`, and `meta.verifier`.
 */
export async function unlockVaultWithRememberedKeyPayload(
	meta: VaultMeta,
	payloadJson: string,
): Promise<CryptoKey> {
	let parsed: RememberedKeyPayload;
	try {
		parsed = JSON.parse(payloadJson) as RememberedKeyPayload;
	} catch {
		throw new InvalidPasswordError('La llave guardada en este equipo está corrupta.');
	}
	if (
		!parsed ||
		parsed.v !== 1 ||
		parsed.vaultId !== meta.vaultId ||
		(parsed.keyGeneration ?? 1) !== (meta.keyGeneration ?? 1) ||
		typeof parsed.k !== 'string' ||
		parsed.k.length === 0
	) {
		throw new InvalidPasswordError('La llave guardada en este equipo ya no es válida.');
	}

	const rawVaultKey = base64ToBytes(parsed.k);
	try {
		const vaultKey = await globalThis.crypto.subtle.importKey(
			'raw',
			rawVaultKey,
			{ name: 'AES-GCM' },
			false,
			['encrypt', 'decrypt'],
		);
		const verifierPayload = await decryptJson<{ sentinel: string; vaultId: string }>(
			vaultKey,
			meta.verifier,
		);
		if (verifierPayload.sentinel !== VERIFIER_SENTINEL || verifierPayload.vaultId !== meta.vaultId) {
			throw new InvalidPasswordError('La llave guardada en este equipo no coincide con este contenedor.');
		}
		return vaultKey;
	} catch (err) {
		if (err instanceof InvalidPasswordError) throw err;
		throw new InvalidPasswordError('La llave guardada en este equipo no es válida.');
	} finally {
		rawVaultKey.fill(0);
	}
}

/**
 * Wraps the previous vault key (derived from `oldMeta` + `oldPassword`) encrypted under `newKey`
 * so an interrupted master-key rotation can safely decrypt and merge concurrent remote edits
 * without asking for the old password again. Never synced to remote storage.
 */
export async function wrapPreviousVaultKey(
	oldMeta: VaultMeta,
	oldPassword: string,
	newKey: CryptoKey,
): Promise<EncryptedEnvelope> {
	const rawOldKey = await deriveExtractableVaultKeyBytes(
		oldPassword,
		base64ToBytes(oldMeta.salt),
		oldMeta.iterations,
	);
	try {
		const oldKey = await globalThis.crypto.subtle.importKey(
			'raw',
			rawOldKey,
			{ name: 'AES-GCM' },
			false,
			['encrypt', 'decrypt'],
		);
		const payload = await decryptJson<{ sentinel: string; vaultId: string }>(
			oldKey,
			oldMeta.verifier,
		);
		if (payload.sentinel !== VERIFIER_SENTINEL || payload.vaultId !== oldMeta.vaultId) {
			throw new InvalidPasswordError();
		}
		return await encryptJson(newKey, {
			v: 1,
			vaultId: oldMeta.vaultId,
			keyGeneration: oldMeta.keyGeneration ?? 1,
			k: bytesToBase64(rawOldKey),
		});
	} catch (err) {
		if (err instanceof InvalidPasswordError) throw err;
		throw new InvalidPasswordError();
	} finally {
		rawOldKey.fill(0);
	}
}

/**
 * Unwraps a previously wrapped old vault key using `newKey` and verifies it against `remoteMeta.verifier`.
 * Returns a non-extractable AES-256-GCM CryptoKey.
 */
export async function unwrapPreviousVaultKey(
	newKey: CryptoKey,
	envelope: EncryptedEnvelope,
	remoteMeta: VaultMeta,
): Promise<CryptoKey> {
	let parsed: { v: number; vaultId: string; keyGeneration: number; k: string };
	try {
		parsed = await decryptJson(newKey, envelope);
	} catch {
		throw new InvalidPasswordError('No se pudo recuperar la clave anterior guardada localmente.');
	}
	if (!parsed || parsed.v !== 1 || parsed.vaultId !== remoteMeta.vaultId || !parsed.k) {
		throw new InvalidPasswordError('La clave anterior guardada no corresponde a este contenedor.');
	}
	const rawOldKey = base64ToBytes(parsed.k);
	try {
		const oldKey = await globalThis.crypto.subtle.importKey(
			'raw',
			rawOldKey,
			{ name: 'AES-GCM' },
			false,
			['encrypt', 'decrypt'],
		);
		const verifierPayload = await decryptJson<{ sentinel: string; vaultId: string }>(
			oldKey,
			remoteMeta.verifier,
		);
		if (verifierPayload.sentinel !== VERIFIER_SENTINEL || verifierPayload.vaultId !== remoteMeta.vaultId) {
			throw new InvalidPasswordError(
				'La clave anterior guardada ya no coincide con la clave remota.',
			);
		}
		return oldKey;
	} catch (err) {
		if (err instanceof InvalidPasswordError) throw err;
		throw new InvalidPasswordError('La clave anterior guardada no es válida para fusionar el remoto.');
	} finally {
		rawOldKey.fill(0);
	}
}
