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
		return { ...defaults, ...(JSON.parse(raw) as Partial<ContainerSyncConfig>) };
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
