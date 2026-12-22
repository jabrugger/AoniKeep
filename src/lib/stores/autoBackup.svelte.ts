import { isTauriDesktop } from '../sync/googleAuth.js';
import type { VaultStore } from './vault.svelte.js';

export type AutoBackupFrequency = 'daily' | 'weekly';

export interface AutoBackupConfig {
	enabled: boolean;
	folderPath: string;
	frequency: AutoBackupFrequency;
	retentionCount: number;
	includeProtected: boolean;
	lastBackupAt: number | null;
	lastBackupFile: string | null;
	lastError: string | null;
}

export interface LocalBackupWriteResult {
	writtenPath: string;
	filename: string;
	totalKept: number;
	prunedCount: number;
	sizeBytes: number;
}

export interface LocalBackupFileInfo {
	name: string;
	path: string;
	sizeBytes: number;
	modifiedAtMs: number;
}

export interface AutoBackupBackend {
	pickFolder: () => Promise<string | null>;
	writeBackup: (args: {
		folderPath: string;
		filePrefix: string;
		filename: string;
		content: string;
		maxRetention: number;
	}) => Promise<LocalBackupWriteResult>;
	listBackups: (args: {
		folderPath: string;
		filePrefix: string;
	}) => Promise<LocalBackupFileInfo[]>;
	openFolder: (folderPath: string) => Promise<void>;
}

const STORAGE_PREFIX = 'aonikeep-auto-backup-v1:';
const DAY_MS = 86_400_000;

export const DEFAULT_AUTO_BACKUP_CONFIG: AutoBackupConfig = {
	enabled: false,
	folderPath: '',
	frequency: 'daily',
	retentionCount: 7,
	includeProtected: true,
	lastBackupAt: null,
	lastBackupFile: null,
	lastError: null,
};

function storageKey(containerId: string): string {
	return `${STORAGE_PREFIX}${containerId}`;
}

function pad2(n: number): string {
	return String(n).padStart(2, '0');
}

function slugPart(raw: string, maxLen: number): string {
	return (raw || '')
		.toLowerCase()
		.normalize('NFD')
		.replace(/[\u0300-\u036f]/g, '')
		.replace(/[^a-z0-9]+/g, '-')
		.replace(/^-+|-+$/g, '')
		.slice(0, maxLen)
		.replace(/-+$/g, '');
}

/**
 * Generates a collision-free, filesystem-safe prefix containing both the container name slug
 * and a short containerId suffix so multiple containers sharing a folder never prune each other.
 */
export function makeAutoBackupPrefix(containerId: string, containerName: string): string {
	const nameSlug = slugPart(containerName, 24) || 'contenedor';
	const idSlug = (containerId || 'default')
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, '')
		.slice(0, 8) || '00000000';
	return `aonikeep-${nameSlug}-${idSlug}`.slice(0, 48);
}

/**
 * Produces a lexicographically sortable backup filename (`<prefix>-YYYY-MM-DD_HH-mm-ss.aonikeep`).
 */
export function buildAutoBackupFilename(prefix: string, now: Date = new Date()): string {
	const stamp = `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}_${pad2(now.getHours())}-${pad2(now.getMinutes())}-${pad2(now.getSeconds())}`;
	return `${prefix}-${stamp}.aonikeep`;
}

export function isAutoBackupDue(cfg: AutoBackupConfig, now: number = Date.now()): boolean {
	if (!cfg.enabled || !cfg.folderPath.trim()) return false;
	if (!cfg.lastBackupAt) return true;
	const intervalMs = cfg.frequency === 'weekly' ? 7 * DAY_MS : DAY_MS;
	return now - cfg.lastBackupAt >= intervalMs;
}

function createTauriBackend(): AutoBackupBackend {
	return {
		async pickFolder() {
			if (!isTauriDesktop()) return null;
			const { invoke } = await import('@tauri-apps/api/core');
			return invoke<string | null>('pick_local_backup_folder');
		},
		async writeBackup(args) {
			if (!isTauriDesktop()) {
				throw new Error('Los backups locales automáticos solo están disponibles en Windows (Tauri).');
			}
			const { invoke } = await import('@tauri-apps/api/core');
			return invoke<LocalBackupWriteResult>('write_local_backup', args);
		},
		async listBackups(args) {
			if (!isTauriDesktop()) return [];
			const { invoke } = await import('@tauri-apps/api/core');
			return invoke<LocalBackupFileInfo[]>('list_local_backups', args);
		},
		async openFolder(folderPath) {
			if (!isTauriDesktop()) return;
			const { invoke } = await import('@tauri-apps/api/core');
			await invoke('open_local_backup_folder', { folderPath });
		},
	};
}

export class AutoBackupManager {
	runningByContainer = $state<Record<string, boolean>>({});
	errorByContainer = $state<Record<string, string | null>>({});
	lastResultByContainer = $state<Record<string, LocalBackupWriteResult | null>>({});

	private backend: AutoBackupBackend;
	private inFlight = new Set<string>();

	constructor(backend?: AutoBackupBackend) {
		this.backend = backend ?? createTauriBackend();
	}

	getConfig(containerId: string): AutoBackupConfig {
		if (!containerId || typeof localStorage === 'undefined') {
			return { ...DEFAULT_AUTO_BACKUP_CONFIG };
		}
		try {
			const raw = localStorage.getItem(storageKey(containerId));
			if (!raw) return { ...DEFAULT_AUTO_BACKUP_CONFIG };
			const parsed = JSON.parse(raw) as Partial<AutoBackupConfig>;
			return {
				...DEFAULT_AUTO_BACKUP_CONFIG,
				...parsed,
				retentionCount: Math.min(100, Math.max(1, Number(parsed.retentionCount) || 7)),
			};
		} catch {
			return { ...DEFAULT_AUTO_BACKUP_CONFIG };
		}
	}

	updateConfig(containerId: string, patch: Partial<AutoBackupConfig>): AutoBackupConfig {
		const current = this.getConfig(containerId);
		const next: AutoBackupConfig = {
			...current,
			...patch,
			retentionCount: Math.min(
				100,
				Math.max(1, Number(patch.retentionCount ?? current.retentionCount) || 7),
			),
		};
		if (containerId && typeof localStorage !== 'undefined') {
			localStorage.setItem(storageKey(containerId), JSON.stringify(next));
		}
		return next;
	}

	clearContainer(containerId: string): void {
		if (!containerId) return;
		if (typeof localStorage !== 'undefined') {
			localStorage.removeItem(storageKey(containerId));
		}
		const { [containerId]: _r, ...restR } = this.runningByContainer;
		const { [containerId]: _e, ...restE } = this.errorByContainer;
		const { [containerId]: _l, ...restL } = this.lastResultByContainer;
		this.runningByContainer = restR;
		this.errorByContainer = restE;
		this.lastResultByContainer = restL;
	}

	async pickFolder(): Promise<string | null> {
		return this.backend.pickFolder();
	}

	async openFolder(folderPath: string): Promise<void> {
		await this.backend.openFolder(folderPath);
	}

	async listBackups(containerId: string, containerName: string): Promise<LocalBackupFileInfo[]> {
		const cfg = this.getConfig(containerId);
		if (!cfg.folderPath.trim()) return [];
		const filePrefix = makeAutoBackupPrefix(containerId, containerName);
		return this.backend.listBackups({
			folderPath: cfg.folderPath.trim(),
			filePrefix,
		});
	}

	async runBackupNow(
		containerId: string,
		containerName: string,
		vault: VaultStore,
		now: Date = new Date(),
	): Promise<LocalBackupWriteResult> {
		if (!containerId) {
			throw new Error('Contenedor inválido.');
		}
		if (vault.status !== 'unlocked') {
			throw new Error('Desbloqueá el contenedor para ejecutar el backup.');
		}
		const cfg = this.getConfig(containerId);
		const folderPath = cfg.folderPath.trim();
		if (!folderPath) {
			throw new Error('Elegí una carpeta destino para los backups.');
		}
		if (this.inFlight.has(containerId)) {
			throw new Error('Ya hay un backup en curso para este contenedor.');
		}

		this.inFlight.add(containerId);
		this.runningByContainer = { ...this.runningByContainer, [containerId]: true };
		this.errorByContainer = { ...this.errorByContainer, [containerId]: null };

		try {
			const { content } = await vault.createEncryptedBackupWithVaultKey(
				containerName,
				cfg.includeProtected,
			);
			const filePrefix = makeAutoBackupPrefix(containerId, containerName);
			const filename = buildAutoBackupFilename(filePrefix, now);
			const result = await this.backend.writeBackup({
				folderPath,
				filePrefix,
				filename,
				content,
				maxRetention: cfg.retentionCount,
			});

			this.updateConfig(containerId, {
				lastBackupAt: now.getTime(),
				lastBackupFile: result.filename,
				lastError: null,
			});
			this.lastResultByContainer = { ...this.lastResultByContainer, [containerId]: result };
			return result;
		} catch (err) {
			const message = err instanceof Error ? err.message : 'No se pudo generar el backup local.';
			this.updateConfig(containerId, { lastError: message });
			this.errorByContainer = { ...this.errorByContainer, [containerId]: message };
			throw err;
		} finally {
			this.inFlight.delete(containerId);
			this.runningByContainer = { ...this.runningByContainer, [containerId]: false };
		}
	}

	async runIfDue(
		containerId: string,
		containerName: string,
		vault: VaultStore,
		now: Date = new Date(),
	): Promise<LocalBackupWriteResult | null> {
		if (!containerId || vault.status !== 'unlocked' || this.inFlight.has(containerId)) {
			return null;
		}
		const cfg = this.getConfig(containerId);
		if (!isAutoBackupDue(cfg, now.getTime())) {
			return null;
		}
		try {
			return await this.runBackupNow(containerId, containerName, vault, now);
		} catch {
			return null;
		}
	}
}

export const autoBackupManager = new AutoBackupManager();
