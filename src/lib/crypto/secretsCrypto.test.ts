import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VaultDb } from '../storage/vaultDb.js';
import { VaultStore } from '../stores/vault.svelte.js';
import {
	base32Decode,
	copySecretWithAutoClear,
	generatePassphrase,
	generatePassword,
	generateTotp,
} from './secretsCrypto.js';

beforeEach(() => {
	localStorage.clear();
});

afterEach(() => {
	vi.restoreAllMocks();
	vi.useRealTimers();
});

describe('secretsCrypto (TOTP 2FA, password generator, auto-clear clipboard)', () => {
	it('matches RFC 6238 SHA-1 TOTP test vector offline (raw Base32 and otpauth:// URI)', async () => {
		// ASCII "12345678901234567890" encoded in Base32
		const rfcSecret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
		expect(new TextDecoder().decode(base32Decode(rfcSecret))).toBe('12345678901234567890');

		// At T = 59s, RFC 6238 SHA-1 8-digit value is 94287082 -> 6-digit is 287082
		const res6 = await generateTotp(rfcSecret, 59_000);
		expect(res6.code).toBe('287082');
		expect(res6.remainingSeconds).toBe(1);

		const res8 = await generateTotp(
			`otpauth://totp/AoniKeep:test?secret=${rfcSecret}&digits=8&period=30`,
			59_000,
		);
		expect(res8.code).toBe('94287082');
	});

	it('generates strong CSPRNG passwords and passphrases matching requested options', () => {
		const pw = generatePassword({
			length: 24,
			uppercase: true,
			lowercase: true,
			digits: true,
			symbols: true,
		});
		expect(pw).toHaveLength(24);
		expect(/[A-Z]/.test(pw)).toBe(true);
		expect(/[a-z]/.test(pw)).toBe(true);
		expect(/[0-9]/.test(pw)).toBe(true);
		expect(/[^A-Za-z0-9]/.test(pw)).toBe(true);

		const phrase = generatePassphrase(4, '-');
		expect(phrase.split('-')).toHaveLength(5); // 4 words + 2-digit suffix
	});

	it('auto-clears copied secret from clipboard after timeout', async () => {
		const writeText = vi.fn().mockResolvedValue(undefined);
		Object.defineProperty(navigator, 'clipboard', {
			configurable: true,
			value: { writeText },
		});

		vi.useFakeTimers();
		await copySecretWithAutoClear('mi-secreto-xyz', 30_000);
		expect(writeText).toHaveBeenCalledWith('mi-secreto-xyz');

		vi.advanceTimersByTime(30_000);
		await Promise.resolve();
		expect(writeText).toHaveBeenLastCalledWith('');
	});

	it('persists encrypted secrets in NodeBody and preserves them across markdown edits', async () => {
		const db = new VaultDb(`secrets-node-${crypto.randomUUID()}`);
		const vault = new VaultStore(db);
		await vault.createVault('clave-maestra-sec-123');
		const node = await vault.createNode(null, 'Servidor VPS');
		await vault.selectNode(node.id);

		await vault.saveNodeContent(node.id, 'IP: 10.0.0.1');
		await vault.saveNodeSecrets(node.id, [
			{ id: 's1', label: 'Root', kind: 'password', value: 'S3cr3t!Pass' },
			{ id: 's2', label: '2FA', kind: 'totp', value: 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ' },
		]);

		// Subsequent markdown edit must NOT wipe secrets!
		await vault.saveNodeContent(node.id, 'IP: 10.0.0.1\nPuerto SSH: 2222');
		expect(vault.selectedBody?.secrets).toHaveLength(2);

		// Lock and unlock -> secrets decrypt cleanly
		vault.lock();
		await vault.unlock('clave-maestra-sec-123');
		await vault.selectNode(node.id);
		expect(vault.selectedBody?.secrets?.map((s) => s.label)).toEqual(['Root', '2FA']);
		expect(vault.selectedBody?.content).toContain('2222');
	});
});
