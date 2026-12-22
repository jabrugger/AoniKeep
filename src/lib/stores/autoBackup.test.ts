import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { parseAoniKeepBackup } from '../portability/aonikeepBackup.js';
import { VaultDb } from '../storage/vaultDb.js';
import {
	AutoBackupManager,
	buildAutoBackupFilename,
	isAutoBackupDue,
	makeAutoBackupPrefix,
	type AutoBackupBackend,
	type AutoBackupConfig,
} from './autoBackup.svelte.js';
import { VaultStore } from './vault.svelte.js';

beforeEach(() => {
	localStorage.clear();
});

describe('AutoBackupManager & vault-key encrypted .aonikeep backups (Issue #9)', () => {
	it('evaluates daily and weekly backup schedules accurately', () => {
		const base: AutoBackupConfig = {
			enabled: true,
			folderPath: 'D:\\Backups',
			frequency: 'daily',
			retentionCount: 7,
			includeProtected: true,
			lastBackupAt: null,
			lastBackupFile: null,
			lastError: null,
		};

		const now = new Date(2026, 11, 22, 14, 30, 0).getTime();
		expect(isAutoBackupDue({ ...base, enabled: false }, now)).toBe(false);
		expect(isAutoBackupDue({ ...base, folderPath: '' }, now)).toBe(false);
		expect(isAutoBackupDue(base, now)).toBe(true);

		expect(isAutoBackupDue({ ...base, lastBackupAt: now - 23 * 3600_000 }, now)).toBe(false);
		expect(isAutoBackupDue({ ...base, lastBackupAt: now - 25 * 3600_000 }, now)).toBe(true);

		const weekly: AutoBackupConfig = { ...base, frequency: 'weekly' };
		expect(isAutoBackupDue({ ...weekly, lastBackupAt: now - 6 * 86_400_000 }, now)).toBe(false);
		expect(isAutoBackupDue({ ...weekly, lastBackupAt: now - 8 * 86_400_000 }, now)).toBe(true);
	});

	it('builds safe, unique container prefixes and sortable filenames', () => {
		const prefixA = makeAutoBackupPrefix('a1b2c3d4-9999', 'Personal & Casa!');
		const prefixB = makeAutoBackupPrefix('e5f6g7h8-0000', 'Personal & Casa!');
		expect(prefixA).toMatch(/^[a-z0-9-]+$/);
		expect(prefixA).not.toBe(prefixB);

		const f1 = buildAutoBackupFilename(prefixA, new Date(2026, 11, 1, 9, 5, 2));
		const f2 = buildAutoBackupFilename(prefixA, new Date(2026, 11, 22, 14, 30, 0));
		expect(f1).toBe(`${prefixA}-2026-12-01_09-05-02.aonikeep`);
		expect(f2 > f1).toBe(true);
	});

	it('creates encrypted backups with the vault key and skips re-running until due', async () => {
		const written: Array<{ filename: string; content: string; maxRetention: number }> = [];
		const mockBackend: AutoBackupBackend = {
			pickFolder: vi.fn().mockResolvedValue('D:\\Backups\\AoniKeep'),
			openFolder: vi.fn().mockResolvedValue(undefined),
			listBackups: vi.fn().mockResolvedValue([]),
			writeBackup: vi.fn(async (args) => {
				written.push({
					filename: args.filename,
					content: args.content,
					maxRetention: args.maxRetention,
				});
				return {
					writtenPath: `${args.folderPath}\\${args.filename}`,
					filename: args.filename,
					totalKept: written.length,
					prunedCount: 0,
					sizeBytes: args.content.length,
				};
			}),
		};

		const manager = new AutoBackupManager(mockBackend);
		const db = new VaultDb(`autobkp-${crypto.randomUUID()}`);
		const vault = new VaultStore(db);
		await vault.createVault('clave-maestra-backup-123');
		await vault.createNode(null, 'Documento ultra secreto', {
			initialContent: 'Contenido confidencial 987654',
		});

		manager.updateConfig('c1', {
			enabled: true,
			folderPath: 'D:\\Backups\\AoniKeep',
			frequency: 'daily',
			retentionCount: 5,
		});

		const t1 = new Date(2026, 11, 22, 10, 0, 0);
		const res1 = await manager.runIfDue('c1', 'Personal', vault, t1);
		expect(res1).not.toBeNull();
		expect(written).toHaveLength(1);
		expect(written[0].maxRetention).toBe(5);

		// Backup file MUST be encrypted (zero plaintext) and decrypt with master password!
		expect(written[0].content).not.toContain('confidencial');
		expect(written[0].content).not.toContain('Documento ultra secreto');
		const parsed = await parseAoniKeepBackup(written[0].content, 'clave-maestra-backup-123');
		expect(parsed.nodes.some((n) => n.title === 'Documento ultra secreto')).toBe(true);

		// Not due again 1 hour later
		const res2 = await manager.runIfDue('c1', 'Personal', vault, new Date(t1.getTime() + 3600_000));
		expect(res2).toBeNull();
		expect(written).toHaveLength(1);

		// Locked container must NOT write a backup even if due
		vault.lock();
		const resLocked = await manager.runIfDue(
			'c1',
			'Personal',
			vault,
			new Date(t1.getTime() + 2 * 86_400_000),
		);
		expect(resLocked).toBeNull();
		expect(written).toHaveLength(1);
	});
});
