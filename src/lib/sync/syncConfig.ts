import type { ContainerSyncConfig } from './types.js';

function configKey(containerId: string): string {
	return `aonikeep-sync-cfg-${containerId}`;
}

export function loadContainerSyncConfig(
	containerId: string,
	containerName: string,
): ContainerSyncConfig {
	const defaults: ContainerSyncConfig = {
		provider: 'google-drive',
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
		syncedFileEtags: {},
	};
	if (typeof localStorage === 'undefined') return defaults;
	try {
		const raw = localStorage.getItem(configKey(containerId));
		if (!raw) return defaults;
		const parsed = JSON.parse(raw) as Partial<ContainerSyncConfig>;
		// Existing configs saved before `googleDriveSpace` existed used visible My Drive folders ('drive').
		const migratedSpace = parsed.googleDriveSpace ?? 'drive';
		return { ...defaults, ...parsed, googleDriveSpace: migratedSpace };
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
