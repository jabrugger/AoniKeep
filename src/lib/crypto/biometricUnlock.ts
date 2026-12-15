import type { EncryptedEnvelope, VaultMeta } from '../types.js';
import {
	base64ToBytes,
	bytesToBase64,
	decryptJson,
	deriveExtractableVaultKeyBytes,
	encryptJson,
	InvalidPasswordError,
	randomBytes,
} from './vaultCrypto.js';

const BIO_STORAGE_PREFIX = 'aonikeep-device-bio-v1:';
const VERIFIER_SENTINEL = 'AONIKEEP_VAULT_V1';

export interface DeviceBiometricRecord {
	v: 1;
	vaultId: string;
	credentialId: string; // base64
	prfSalt: string; // base64 (32 bytes)
	wrappedKey: EncryptedEnvelope;
	createdAt: number;
}

interface PrfExtensionResults {
	prf?: {
		enabled?: boolean;
		results?: {
			first?: ArrayBuffer | Uint8Array;
		};
	};
}

function bioStorageKey(vaultId: string): string {
	return `${BIO_STORAGE_PREFIX}${vaultId}`;
}

export function loadDeviceBiometricRecord(vaultId: string): DeviceBiometricRecord | null {
	if (!vaultId || typeof localStorage === 'undefined') return null;
	try {
		const raw = localStorage.getItem(bioStorageKey(vaultId));
		if (!raw) return null;
		const parsed = JSON.parse(raw) as DeviceBiometricRecord;
		if (
			parsed?.v !== 1 ||
			parsed.vaultId !== vaultId ||
			!parsed.credentialId ||
			!parsed.prfSalt ||
			!parsed.wrappedKey
		) {
			return null;
		}
		return parsed;
	} catch {
		return null;
	}
}

export function saveDeviceBiometricRecord(record: DeviceBiometricRecord): void {
	if (typeof localStorage === 'undefined') return;
	localStorage.setItem(bioStorageKey(record.vaultId), JSON.stringify(record));
}

export function clearDeviceBiometricRecord(vaultId: string): void {
	if (!vaultId || typeof localStorage === 'undefined') return;
	localStorage.removeItem(bioStorageKey(vaultId));
}

export async function isBiometricPlatformAvailable(): Promise<boolean> {
	if (
		typeof window === 'undefined' ||
		!window.isSecureContext ||
		typeof PublicKeyCredential === 'undefined' ||
		typeof navigator === 'undefined' ||
		!navigator.credentials
	) {
		return false;
	}
	try {
		return await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable();
	} catch {
		return false;
	}
}

function toArrayBufferView(input: ArrayBuffer | Uint8Array): Uint8Array<ArrayBuffer> {
	const src = input instanceof Uint8Array ? input : new Uint8Array(input);
	const buf = new ArrayBuffer(src.byteLength);
	const out = new Uint8Array(buf);
	out.set(src);
	return out;
}

async function importPrfWrappingKey(prfSecret: Uint8Array<ArrayBuffer>): Promise<CryptoKey> {
	const subtle = globalThis.crypto.subtle;
	const hkdfKey = await subtle.importKey('raw', prfSecret, 'HKDF', false, ['deriveKey']);
	return subtle.deriveKey(
		{
			name: 'HKDF',
			hash: 'SHA-256',
			salt: new TextEncoder().encode('aonikeep-biometric-wrap-v1'),
			info: new TextEncoder().encode('vault-key'),
		},
		hkdfKey,
		{ name: 'AES-GCM', length: 256 },
		false,
		['encrypt', 'decrypt'],
	);
}

async function requestPrfAssertion(
	credentialId: Uint8Array<ArrayBuffer>,
	prfSalt: Uint8Array<ArrayBuffer>,
): Promise<Uint8Array<ArrayBuffer>> {
	const assertion = (await navigator.credentials.get({
		publicKey: {
			challenge: randomBytes(32),
			allowCredentials: [{ id: credentialId, type: 'public-key' }],
			userVerification: 'required',
			timeout: 60_000,
			extensions: {
				prf: {
					eval: { first: prfSalt },
				},
			} as AuthenticationExtensionsClientInputs,
		},
	})) as PublicKeyCredential | null;

	if (!assertion) {
		throw new Error('Autenticación biométrica cancelada.');
	}

	const ext = assertion.getClientExtensionResults() as PrfExtensionResults;
	const first = ext.prf?.results?.first;
	if (!first) {
		throw new Error(
			'Tu dispositivo o navegador no soporta cifrado biométrico (WebAuthn PRF). Usá el PIN local en su lugar.',
		);
	}
	return toArrayBufferView(first);
}

/**
 * Enrolls this device's platform biometric authenticator (fingerprint / Face ID / Windows Hello)
 * using WebAuthn PRF so the vault key is wrapped with hardware-derived entropy and never stored in plaintext.
 */
export async function enrollBiometricUnlock(
	meta: VaultMeta,
	containerName: string,
	masterPassword: string,
): Promise<DeviceBiometricRecord> {
	const available = await isBiometricPlatformAvailable();
	if (!available) {
		throw new Error(
			'Este dispositivo o navegador no tiene un autenticador biométrico disponible (requiere HTTPS/localhost y huella/biometría configurada).',
		);
	}

	const rawVaultKey = await deriveExtractableVaultKeyBytes(
		masterPassword,
		base64ToBytes(meta.salt),
		meta.iterations,
	);

	// Verify master password first before prompting biometrics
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

	try {
		const prfSalt = randomBytes(32);
		const userId = new TextEncoder().encode(meta.vaultId.slice(0, 32));
		const created = (await navigator.credentials.create({
			publicKey: {
				challenge: randomBytes(32),
				rp: {
					name: 'AoniKeep',
				},
				user: {
					id: userId,
					name: containerName || 'AoniKeep',
					displayName: `AoniKeep — ${containerName || 'Contenedor'}`,
				},
				pubKeyCredParams: [
					{ type: 'public-key', alg: -7 }, // ES256
					{ type: 'public-key', alg: -257 }, // RS256
				],
				authenticatorSelection: {
					authenticatorAttachment: 'platform',
					userVerification: 'required',
					residentKey: 'preferred',
				},
				timeout: 60_000,
				extensions: {
					prf: {
						eval: { first: prfSalt },
					},
				} as AuthenticationExtensionsClientInputs,
			},
		})) as PublicKeyCredential | null;

		if (!created) {
			throw new Error('Registro biométrico cancelado.');
		}

		const credentialIdBytes = toArrayBufferView(created.rawId);
		const ext = created.getClientExtensionResults() as PrfExtensionResults;
		let prfSecret: Uint8Array<ArrayBuffer>;

		if (ext.prf?.results?.first) {
			prfSecret = toArrayBufferView(ext.prf.results.first);
		} else if (ext.prf?.enabled) {
			prfSecret = await requestPrfAssertion(credentialIdBytes, prfSalt);
		} else {
			throw new Error(
				'Tu navegador o dispositivo no soporta la extensión WebAuthn PRF para desbloqueo biométrico cifrado. Podés usar el PIN local.',
			);
		}

		const wrappingKey = await importPrfWrappingKey(prfSecret);
		prfSecret.fill(0);

		const wrappedKey = await encryptJson(wrappingKey, {
			k: bytesToBase64(rawVaultKey),
			vaultId: meta.vaultId,
		});

		return {
			v: 1,
			vaultId: meta.vaultId,
			credentialId: bytesToBase64(credentialIdBytes),
			prfSalt: bytesToBase64(prfSalt),
			wrappedKey,
			createdAt: Date.now(),
		};
	} finally {
		rawVaultKey.fill(0);
	}
}

export async function unlockVaultWithBiometric(
	meta: VaultMeta,
	record: DeviceBiometricRecord,
): Promise<CryptoKey> {
	if (record.vaultId !== meta.vaultId) {
		throw new InvalidPasswordError('La credencial biométrica no corresponde a este contenedor.');
	}
	const prfSecret = await requestPrfAssertion(
		base64ToBytes(record.credentialId),
		base64ToBytes(record.prfSalt),
	);
	try {
		const wrappingKey = await importPrfWrappingKey(prfSecret);
		const unwrapped = await decryptJson<{ k: string; vaultId: string }>(
			wrappingKey,
			record.wrappedKey,
		);
		if (unwrapped.vaultId !== meta.vaultId || !unwrapped.k) {
			throw new InvalidPasswordError('No se pudo descifrar con la credencial biométrica.');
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
			throw new InvalidPasswordError('Credencial biométrica inválida.');
		}
		return vaultKey;
	} finally {
		prfSecret.fill(0);
	}
}
