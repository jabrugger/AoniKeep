import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

describe('Auto-updater Ed25519 signing', () => {
	it('embeds a valid 32-byte Ed25519 public key in src-tauri/updater_public_key.txt', () => {
		const pubPath = path.resolve('src-tauri/updater_public_key.txt');
		expect(fs.existsSync(pubPath)).toBe(true);
		const b64 = fs.readFileSync(pubPath, 'utf8').trim();
		const raw = Buffer.from(b64, 'base64');
		expect(raw.length).toBe(32);

		const pubKey = crypto.createPublicKey({
			key: Buffer.concat([ED25519_SPKI_PREFIX, raw]),
			format: 'der',
			type: 'spki',
		});
		expect(pubKey.asymmetricKeyType).toBe('ed25519');
	});

	it('signs and verifies SHA256SUMS.txt manifests and rejects tampered bytes', () => {
		const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
		const manifest = Buffer.from(
			'0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef  AoniKeep_1.0.0_x64-setup.exe\n',
			'utf8',
		);
		const sig = crypto.sign(null, manifest, privateKey);
		expect(sig.length).toBe(64);
		expect(crypto.verify(null, manifest, publicKey, sig)).toBe(true);

		const tampered = Buffer.from(
			'ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff  AoniKeep_1.0.0_x64-setup.exe\n',
			'utf8',
		);
		expect(crypto.verify(null, tampered, publicKey, sig)).toBe(false);
	});
});
