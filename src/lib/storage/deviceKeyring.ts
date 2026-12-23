import { isTauriDesktop } from '../sync/googleAuth.js';

export interface VaultKeyringBackend {
	isSupported(): boolean;
	save(vaultId: string, payload: string): Promise<void>;
	load(vaultId: string): Promise<string | null>;
	has(vaultId: string): Promise<boolean>;
	remove(vaultId: string): Promise<void>;
}

/**
 * Default desktop keyring bridge backed by the OS credential store
 * (Windows Credential Manager via Rust `keyring`). No-op on Web/PWA.
 */
export const defaultDesktopVaultKeyring: VaultKeyringBackend = {
	isSupported(): boolean {
		return isTauriDesktop();
	},
	async save(vaultId: string, payload: string): Promise<void> {
		if (!isTauriDesktop()) {
			throw new Error('Recordar en este equipo solo está disponible en la app de escritorio.');
		}
		const { invoke } = await import('@tauri-apps/api/core');
		await invoke('vault_keyring_save', { vaultId, keyPayload: payload });
	},
	async load(vaultId: string): Promise<string | null> {
		if (!isTauriDesktop()) return null;
		const { invoke } = await import('@tauri-apps/api/core');
		return invoke<string | null>('vault_keyring_load', { vaultId });
	},
	async has(vaultId: string): Promise<boolean> {
		if (!isTauriDesktop()) return false;
		try {
			const { invoke } = await import('@tauri-apps/api/core');
			return await invoke<boolean>('vault_keyring_has', { vaultId });
		} catch {
			return false;
		}
	},
	async remove(vaultId: string): Promise<void> {
		if (!isTauriDesktop()) return;
		const { invoke } = await import('@tauri-apps/api/core');
		await invoke('vault_keyring_delete', { vaultId });
	},
};
