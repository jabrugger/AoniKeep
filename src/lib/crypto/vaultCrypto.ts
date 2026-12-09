import type { EncryptedEnvelope, VaultMeta } from '../types.js';

export const DEFAULT_PBKDF2_ITERATIONS = 600_000;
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
