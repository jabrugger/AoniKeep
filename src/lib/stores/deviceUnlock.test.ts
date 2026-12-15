import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VaultDb } from '../storage/vaultDb.js';
import { VaultStore } from './vault.svelte.js';

beforeEach(() => {
	localStorage.clear();
	sessionStorage.clear();
});

afterEach(() => {
	vi.restoreAllMocks();
});

describe('Device PIN & Biometric unlock (per-installation)', () => {
	it('enables a per-device PIN, unlocks without master password, and wipes PIN after 5 failed attempts', async () => {
		const db = new VaultDb(`pin-test-${crypto.randomUUID()}`);
		const vault = new VaultStore(db);
		await vault.createVault('clave-maestra-super-segura');
		await vault.createNode(null, 'Nota confidencial');

		// Rejects wrong master password when enabling PIN
		await expect(vault.enableDevicePin('clave-erronea', '4321')).rejects.toThrow();
		expect(vault.hasDevicePin).toBe(false);

		// Enable persistent device PIN
		await vault.enableDevicePin('clave-maestra-super-segura', '4321', {
			requirePasswordOnRestart: false,
		});
		expect(vault.hasDevicePin).toBe(true);
		expect(vault.devicePinRequirePasswordOnRestart).toBe(false);

		// Verify raw master password is NOT in localStorage
		const allLocal = JSON.stringify(localStorage);
		expect(allLocal).not.toContain('clave-maestra-super-segura');

		// Lock and unlock using only the device PIN
		vault.lock();
		expect(vault.status).toBe('locked');
		await vault.unlockWithPin('4321');
		expect(vault.status).toBe('unlocked');
		expect(vault.nodes.some((n) => n.title === 'Nota confidencial')).toBe(true);

		// Lock and fail 5 times -> PIN must be wiped automatically!
		vault.lock();
		for (let i = 1; i <= 4; i++) {
			await expect(vault.unlockWithPin('0000')).rejects.toThrow(/Quedan/i);
			expect(vault.hasDevicePin).toBe(true);
		}
		await expect(vault.unlockWithPin('0000')).rejects.toThrow(/borró el PIN/i);
		expect(vault.hasDevicePin).toBe(false);

		// Master password still unlocks normally
		await vault.unlock('clave-maestra-super-segura');
		expect(vault.status).toBe('unlocked');
	});

	it('stores session-only PIN in sessionStorage when requirePasswordOnRestart is enabled', async () => {
		const db = new VaultDb(`pin-sess-${crypto.randomUUID()}`);
		const vault = new VaultStore(db);
		await vault.createVault('clave-maestra-sesion-123');

		await vault.enableDevicePin('clave-maestra-sesion-123', '9876', {
			requirePasswordOnRestart: true,
		});
		expect(vault.hasDevicePin).toBe(true);
		expect(vault.devicePinRequirePasswordOnRestart).toBe(true);

		const key = `aonikeep-device-pin-v1:${vault.vaultMeta!.vaultId}`;
		expect(sessionStorage.getItem(key)).not.toBeNull();
		expect(localStorage.getItem(key)).toBeNull();

		vault.lock();
		await vault.unlockWithPin('9876');
		expect(vault.status).toBe('unlocked');
	});

	it('enrolls and unlocks via WebAuthn PRF biometric authenticator', async () => {
		const fakeRawId = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]).buffer;
		const fakePrfSecret = new Uint8Array(32).fill(42).buffer;

		// Mock secure context + PublicKeyCredential + navigator.credentials
		vi.stubGlobal('isSecureContext', true);
		vi.stubGlobal('PublicKeyCredential', {
			isUserVerifyingPlatformAuthenticatorAvailable: vi.fn().mockResolvedValue(true),
		});
		Object.defineProperty(navigator, 'credentials', {
			configurable: true,
			value: {
				create: vi.fn().mockResolvedValue({
					rawId: fakeRawId,
					getClientExtensionResults: () => ({
						prf: { enabled: true, results: { first: fakePrfSecret } },
					}),
				}),
				get: vi.fn().mockResolvedValue({
					rawId: fakeRawId,
					getClientExtensionResults: () => ({
						prf: { results: { first: fakePrfSecret } },
					}),
				}),
			},
		});

		const db = new VaultDb(`bio-test-${crypto.randomUUID()}`);
		const vault = new VaultStore(db);
		await vault.createVault('clave-maestra-bio-123');
		await vault.createNode(null, 'Nota biométrica');

		await vault.enableDeviceBiometric('clave-maestra-bio-123', 'Personal');
		expect(vault.hasDeviceBiometric).toBe(true);

		vault.lock();
		expect(vault.status).toBe('locked');

		await vault.unlockWithBiometric();
		expect(vault.status).toBe('unlocked');
		expect(vault.nodes.some((n) => n.title === 'Nota biométrica')).toBe(true);

		vault.disableDeviceBiometric();
		expect(vault.hasDeviceBiometric).toBe(false);
	});

	it('updates autoLockMinutes, persists it, locks on timeout, and disables auto-lock when set to 0', async () => {
		const db = new VaultDb(`autolock-test-${crypto.randomUUID()}`);
		const vault = new VaultStore(db);
		await vault.createVault('clave-autolock-123');
		expect(vault.vaultMeta?.autoLockMinutes).toBe(15);

		await vault.setAutoLockMinutes(1);
		expect(vault.vaultMeta?.autoLockMinutes).toBe(1);
		const persisted = await db.getVaultMeta();
		expect(persisted?.autoLockMinutes).toBe(1);

		vi.useFakeTimers();
		try {
			vault.touchActivity();
			vi.advanceTimersByTime(61_000);
			expect(vault.status).toBe('locked');
		} finally {
			vi.useRealTimers();
		}

		await vault.unlock('clave-autolock-123');
		await vault.setAutoLockMinutes(0);
		expect(vault.vaultMeta?.autoLockMinutes).toBe(0);

		vi.useFakeTimers();
		try {
			vault.touchActivity();
			vi.advanceTimersByTime(2 * 60 * 60_000);
			expect(vault.status).toBe('unlocked');
		} finally {
			vi.useRealTimers();
		}
	});
});
