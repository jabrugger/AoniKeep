import { describe, expect, it } from 'vitest';
import {
	InvalidPasswordError,
	createVaultMeta,
	decryptBytes,
	decryptJson,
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
});
