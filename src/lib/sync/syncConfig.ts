import type { ContainerSyncConfig } from './types.js';

function configKey(containerId: string): string {
	return `aonikeep-sync-cfg-${containerId}`;
}

export function loadContainerSyncConfig(
	containerId: string,
	containerName: string,
): ContainerSyncConfig {
	const defaults: ContainerSyncConfig = {
		provider: 'none',
		googleClientId: '',
		googleDriveSpace: 'appDataFolder',
		folderName: `AoniKeep - ${containerName}`,
		localFolderPath: '',
		webdavUrl: '',
		webdavUsername: '',
		webdavBasePath: `AoniKeep - ${containerName}`,
		autoSync: true,
		intervalMinutes: 5,
		lastSyncAt: null,
		syncedNodeRevs: {},
		syncedNodeWriteIds: {},
		syncedFileEtags: {},
	};
	if (typeof localStorage === 'undefined') return defaults;
	try {
		const raw = localStorage.getItem(configKey(containerId));
		if (!raw) return defaults;
		const parsed = JSON.parse(raw) as Partial<ContainerSyncConfig>;
		// Legacy configs saved before `provider` / `googleDriveSpace` existed used Google Drive visible folders.
		const migratedProvider = parsed.provider ?? 'google-drive';
		const migratedSpace = parsed.googleDriveSpace ?? 'drive';
		return { ...defaults, ...parsed, provider: migratedProvider, googleDriveSpace: migratedSpace };
	} catch {
		return defaults;
	}
}

export function saveContainerSyncConfig(
	containerId: string,
	config: ContainerSyncConfig,
): void {
	if (typeof localStorage === 'undefined') return;
	localStorage.setItem(configKey(containerId), JSON.stringify(config));
}
