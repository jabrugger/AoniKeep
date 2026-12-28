import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import { VaultDb } from '../storage/vaultDb.js';
import { VaultStore } from '../stores/vault.svelte.js';
import { syncVault } from '../sync/syncEngine.js';
import type { SyncAdapter } from '../sync/types.js';
import {
	assertVaultFormatCompatible,
	CURRENT_VAULT_FORMAT_VERSION,
	InvalidPasswordError,
	VaultVersionMismatchError,
	createVaultMeta,
	decryptBytes,
	decryptJson,
	deriveVaultKey,
	encryptBytes,
	encryptJson,
	verifyAndUnlockVault,
	verifyPin,
} from './vaultCrypto.js';

describe('vaultCrypto', () => {
	it('creates a vault, unlocks with correct password, and rejects wrong password', async () => {
		const { meta, key } = await createVaultMeta('mi-clave-super-segura', { iterations: 1000 });
		expect(meta.version).toBe(1);
		expect(meta.vaultId).toBeTruthy();

		const unlockedKey = await verifyAndUnlockVault(meta, 'mi-clave-super-segura');
		expect(unlockedKey).toBeDefined();

		await expect(verifyAndUnlockVault(meta, 'clave-incorrecta')).rejects.toThrow(
			InvalidPasswordError,
		);

		const envelope = await encryptJson(key, { title: 'Secreto', count: 42 });
		expect(envelope.ct).not.toContain('Secreto');
		const decrypted = await decryptJson<{ title: string; count: number }>(unlockedKey, envelope);
		expect(decrypted).toEqual({ title: 'Secreto', count: 42 });
	});

	it('uses unique IVs on every encryption and detects tampered ciphertext', async () => {
		const { key } = await createVaultMeta('pass-123', { iterations: 1000 });
		const e1 = await encryptJson(key, { hello: 'world' });
		const e2 = await encryptJson(key, { hello: 'world' });
		expect(e1.iv).not.toBe(e2.iv);
		expect(e1.ct).not.toBe(e2.ct);

		const tampered = { ...e1, ct: e1.ct.slice(0, -4) + 'AAAA' };
		await expect(decryptJson(key, tampered)).rejects.toThrow();
	});

	it('encrypts and decrypts binary attachment bytes cleanly', async () => {
		const { key } = await createVaultMeta('binary-pass', { iterations: 1000 });
		const original = new Uint8Array(new ArrayBuffer(256));
		for (let i = 0; i < 256; i++) original[i] = i;

		const { iv, ciphertext } = await encryptBytes(key, original);
		const decrypted = await decryptBytes(key, iv, ciphertext);
		expect(Array.from(decrypted)).toEqual(Array.from(original));
	});

	it('hashes and verifies optional protected-note PIN', async () => {
		const { meta } = await createVaultMeta('master', {
			iterations: 1000,
			protectedPin: '4829',
		});
		expect(meta.protectedPinSalt).toBeTruthy();
		expect(meta.protectedPinHash).toBeTruthy();
		expect(
			await verifyPin('4829', meta.protectedPinSalt!, meta.protectedPinHash!, meta.protectedPinIterations),
		).toBe(true);
		expect(
			await verifyPin('0000', meta.protectedPinSalt!, meta.protectedPinHash!, meta.protectedPinIterations),
		).toBe(false);
	});

	it('rejects opening or syncing a container whose formatVersion is newer than this app', async () => {
		const { meta, key } = await createVaultMeta('master-pass', { iterations: 1000 });
		expect(() => assertVaultFormatCompatible(meta)).not.toThrow();

		const futureMeta = { ...meta, formatVersion: CURRENT_VAULT_FORMAT_VERSION + 5 };
		expect(() => assertVaultFormatCompatible(futureMeta)).toThrow(VaultVersionMismatchError);

		// Local VaultStore refuses to unlock a newer-format container and sets upgradeRequiredError
		const db = new VaultDb(`ver-guard-${crypto.randomUUID()}`);
		await db.putVaultMeta(futureMeta);
		const store = new VaultStore(db);
		await store.init();
		expect(store.upgradeRequiredError).toMatch(/Actualizá AoniKeep/i);
		await expect(store.unlock('master-pass')).rejects.toThrow(VaultVersionMismatchError);

		// SyncEngine refuses to sync against a remote vault with a newer formatVersion
		const localDb = new VaultDb(`ver-sync-${crypto.randomUUID()}`);
		await localDb.putVaultMeta(meta);
		const mockAdapter: SyncAdapter = {
			kind: 'memory',
			isConnected: () => true,
			listFiles: async () => [],
			getText: async (path) => (path === 'vault.meta.json' ? JSON.stringify(futureMeta) : null),
			putText: async () => {
				throw new Error('Should not write when remote format is newer');
			},
			getBytes: async () => null,
			putBytes: async () => {},
			deleteFile: async () => {},
		};
		await expect(syncVault(localDb, key, mockAdapter, {})).rejects.toThrow(
			VaultVersionMismatchError,
		);
	});

	it('rejects salts shorter than 16 bytes in deriveVaultKey and accepts 16/32-byte salts', async () => {
		const shortSalt = new Uint8Array(new ArrayBuffer(8));
		await expect(deriveVaultKey('pass-123', shortSalt, 1000)).rejects.toThrow(/Salt de longitud inválida/i);

		const salt16 = new Uint8Array(new ArrayBuffer(16));
		salt16.fill(1);
		await expect(deriveVaultKey('pass-123', salt16, 1000)).resolves.toBeDefined();

		const salt32 = new Uint8Array(new ArrayBuffer(32));
		salt32.fill(2);
		await expect(deriveVaultKey('pass-123', salt32, 1000)).resolves.toBeDefined();
	});
});
