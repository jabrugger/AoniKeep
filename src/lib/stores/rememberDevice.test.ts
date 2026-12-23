import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it } from 'vitest';
import type { VaultKeyringBackend } from '../storage/deviceKeyring.js';
import { VaultDb } from '../storage/vaultDb.js';
import { VaultStore } from './vault.svelte.js';

function createMemoryKeyring(): VaultKeyringBackend & { data: Map<string, string> } {
	const data = new Map<string, string>();
	return {
		data,
		isSupported: () => true,
		save: async (vaultId, payload) => {
			data.set(vaultId, payload);
		},
		load: async (vaultId) => data.get(vaultId) ?? null,
		has: async (vaultId) => data.has(vaultId),
		remove: async (vaultId) => {
			data.delete(vaultId);
		},
	};
}

beforeEach(() => {
	localStorage.clear();
});

describe('Remember on this device (OS keyring)', () => {
	it('stores derived key payload (never raw password) and auto-unlocks fresh VaultStore', async () => {
		const keyring = createMemoryKeyring();
		const dbName = `rem-auto-${crypto.randomUUID()}`;
		const vault1 = new VaultStore(new VaultDb(dbName), keyring);
		const masterPass = 'clave-secreta-super-larga-123!';

		await vault1.createVault(masterPass, { rememberOnDevice: true });
		expect(vault1.hasRememberedKey).toBe(true);
		const note = await vault1.createNode(null, 'Mi nota recordada');
		await vault1.saveNodeContent(note.id, 'Contenido E2EE intacto');
		await vault1.waitForPendingWrites();

		const vaultId = vault1.vaultMeta!.vaultId;
		const savedPayload = keyring.data.get(vaultId);
		expect(savedPayload).toBeTruthy();
		expect(savedPayload).not.toContain(masterPass);
		expect(savedPayload).toContain('"keyGeneration":1');

		// Fresh instance (simulates app restart) auto-unlocks without typing password!
		const vault2 = new VaultStore(new VaultDb(dbName), keyring);
		await vault2.init();
		expect(vault2.status).toBe('unlocked');
		expect(vault2.hasRememberedKey).toBe(true);
		expect(vault2.nodes.some((n) => n.title === 'Mi nota recordada')).toBe(true);
	});

	it('respects manual lock and allows quick re-unlock via unlockWithRememberedKey', async () => {
		const keyring = createMemoryKeyring();
		const dbName = `rem-lock-${crypto.randomUUID()}`;
		const vault = new VaultStore(new VaultDb(dbName), keyring);
		await vault.createVault('clave-manual-lock-123', { rememberOnDevice: true });
		expect(vault.status).toBe('unlocked');

		vault.lock();
		expect(vault.status).toBe('locked');
		expect(vault.hasRememberedKey).toBe(true);

		// Calling init() after manual lock does NOT bypass manual lock in same instance
		await vault.init();
		expect(vault.status).toBe('locked');

		// Explicit quick unlock works cleanly
		await vault.unlockWithRememberedKey();
		expect(vault.status).toBe('unlocked');
	});

	it('clears keyring on master password rotation and rejects stale keyGeneration payloads', async () => {
		const keyring = createMemoryKeyring();
		const dbName = `rem-rot-${crypto.randomUUID()}`;
		const vault = new VaultStore(new VaultDb(dbName), keyring);
		await vault.createVault('clave-vieja-1234', { rememberOnDevice: true });
		const vaultId = vault.vaultMeta!.vaultId;
		const oldPayload = keyring.data.get(vaultId)!;
		expect(oldPayload).toBeTruthy();

		await vault.changeMasterPassword('clave-vieja-1234', 'clave-nueva-5678');
		expect(vault.hasRememberedKey).toBe(false);
		expect(keyring.data.has(vaultId)).toBe(false);

		// Simulate stale old payload still sitting in keyring
		keyring.data.set(vaultId, oldPayload);
		vault.lock();
		await expect(vault.unlockWithRememberedKey()).rejects.toThrow(/no es válida/i);
		expect(keyring.data.has(vaultId)).toBe(false);
		expect(vault.hasRememberedKey).toBe(false);
	});

	it('rejects wrong master password in enableRememberOnDevice and leaves keyring empty', async () => {
		const keyring = createMemoryKeyring();
		const vault = new VaultStore(new VaultDb(`rem-bad-${crypto.randomUUID()}`), keyring);
		await vault.createVault('clave-correcta-1234');
		await expect(vault.enableRememberOnDevice('clave-incorrecta')).rejects.toThrow();
		expect(vault.hasRememberedKey).toBe(false);
		expect(keyring.data.size).toBe(0);
	});

	it('auto-disables remembered key cleanly via disableRememberOnDevice', async () => {
		const keyring = createMemoryKeyring();
		const vault = new VaultStore(new VaultDb(`rem-off-${crypto.randomUUID()}`), keyring);
		await vault.createVault('clave-off-1234', { rememberOnDevice: true });
		expect(vault.hasRememberedKey).toBe(true);
		await vault.disableRememberOnDevice();
		expect(vault.hasRememberedKey).toBe(false);
		expect(keyring.data.size).toBe(0);
	});
});
