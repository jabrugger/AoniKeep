import { isTauriDesktop } from './googleAuth.js';
import type { RemoteFileMeta, SyncAdapter } from './types.js';

export interface LocalFolderBackend {
	list(folderPath: string): Promise<RemoteFileMeta[]>;
	getText(folderPath: string, relPath: string): Promise<string | null>;
	putText(folderPath: string, relPath: string, content: string): Promise<void>;
	deleteFile(folderPath: string, relPath: string): Promise<void>;
}

const defaultTauriBackend: LocalFolderBackend = {
	async list(folderPath: string): Promise<RemoteFileMeta[]> {
		const { invoke } = await import('@tauri-apps/api/core');
		return invoke<RemoteFileMeta[]>('local_sync_list', { folderPath });
	},
	async getText(folderPath: string, relPath: string): Promise<string | null> {
		const { invoke } = await import('@tauri-apps/api/core');
		return invoke<string | null>('local_sync_get_text', { folderPath, relPath });
	},
	async putText(folderPath: string, relPath: string, content: string): Promise<void> {
		const { invoke } = await import('@tauri-apps/api/core');
		await invoke('local_sync_put_text', { folderPath, relPath, content });
	},
	async deleteFile(folderPath: string, relPath: string): Promise<void> {
		const { invoke } = await import('@tauri-apps/api/core');
		await invoke('local_sync_delete', { folderPath, relPath });
	},
};

export async function pickLocalSyncFolder(): Promise<string | null> {
	if (!isTauriDesktop()) return null;
	const { invoke } = await import('@tauri-apps/api/core');
	return invoke<string | null>('pick_sync_folder');
}

export class LocalFolderAdapter implements SyncAdapter {
	readonly kind = 'local-folder' as const;

	private folderPath: string;
	private connected: boolean;
	private backend: LocalFolderBackend;

	constructor(
		folderPath: string,
		connected = true,
		backend: LocalFolderBackend = defaultTauriBackend,
	) {
		this.folderPath = folderPath.trim();
		this.connected = connected && Boolean(this.folderPath);
		this.backend = backend;
	}

	getFolderPath(): string {
		return this.folderPath;
	}

	setFolderPath(path: string): void {
		this.folderPath = path.trim();
	}

	setConnected(connected: boolean): void {
		this.connected = connected && Boolean(this.folderPath);
	}

	isConnected(): boolean {
		return this.connected && Boolean(this.folderPath);
	}

	private assertReady(): string {
		if (!this.isConnected()) {
			throw new Error('La carpeta local de sincronización no está conectada.');
		}
		if (this.backend === defaultTauriBackend && !isTauriDesktop()) {
			throw new Error(
				'La sincronización por carpeta local / Syncthing solo está disponible en la app de escritorio Windows.',
			);
		}
		return this.folderPath;
	}

	async listFiles(): Promise<RemoteFileMeta[]> {
		const folder = this.assertReady();
		return this.backend.list(folder);
	}

	async getText(path: string): Promise<string | null> {
		const folder = this.assertReady();
		return this.backend.getText(folder, path);
	}

	async putText(path: string, content: string): Promise<void> {
		const folder = this.assertReady();
		await this.backend.putText(folder, path, content);
	}

	async getBytes(path: string): Promise<Uint8Array<ArrayBuffer> | null> {
		const text = await this.getText(path);
		if (text === null) return null;
		const encoded = new TextEncoder().encode(text);
		const copy = new Uint8Array(new ArrayBuffer(encoded.byteLength));
		copy.set(encoded);
		return copy;
	}

	async putBytes(path: string, data: Uint8Array<ArrayBuffer>): Promise<void> {
		const text = new TextDecoder().decode(data);
		await this.putText(path, text);
	}

	async deleteFile(path: string): Promise<void> {
		const folder = this.assertReady();
		await this.backend.deleteFile(folder, path);
	}
}
