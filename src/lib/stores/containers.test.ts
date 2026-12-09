import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it } from 'vitest';
import { VaultDb } from '../storage/vaultDb.js';
import { ContainersStore } from './containers.svelte.js';

beforeEach(() => {
	localStorage.clear();
});

describe('ContainersStore (multi-vault tabs)', () => {
	it('keeps multiple containers completely isolated with independent passwords and trees', async () => {
		const prefix = `iso-${crypto.randomUUID()}-`;
		const manager = new ContainersStore((dbName) => new VaultDb(prefix + dbName));
		await manager.init();

		// Fresh install starts empty so the WelcomeWizard is shown
		expect(manager.ready).toBe(true);
		expect(manager.containers).toHaveLength(0);

		// Create first container "Personal"
		await manager.createContainer('Personal', '🌲');
		expect(manager.containers).toHaveLength(1);
		expect(manager.activeContainer?.name).toBe('Personal');
		const personalVault = manager.activeVault!;
		await personalVault.createVault('clave-personal-123');
		await personalVault.createNode(null, 'Vacaciones');

		// Create second independent container "Trabajo"
		const workEntry = await manager.createContainer('Trabajo', '💼');
		expect(manager.openTabs).toHaveLength(2);
		expect(manager.activeId).toBe(workEntry.id);

		const workVault = manager.activeVault!;
		expect(workVault).not.toBe(personalVault);
		expect(workVault.status).toBe('uninitialized');

		await workVault.createVault('clave-trabajo-999');
		await workVault.createNode(null, 'Proyecto Q4');

		// Trees are 100% independent
		expect(personalVault.nodes.some((n) => n.title === 'Vacaciones')).toBe(true);
		expect(personalVault.nodes.some((n) => n.title === 'Proyecto Q4')).toBe(false);
		expect(workVault.nodes.some((n) => n.title === 'Proyecto Q4')).toBe(true);
		expect(workVault.nodes.some((n) => n.title === 'Vacaciones')).toBe(false);

		// Closing Trabajo tab locks it without affecting Personal
		await manager.closeTab(workEntry.id);
		expect(workVault.status).toBe('locked');
		expect(personalVault.status).toBe('unlocked');
		expect(manager.activeContainer?.name).toBe('Personal');
		expect(manager.closedContainers.map((c) => c.id)).toEqual([workEntry.id]);

		// Reopening Trabajo tab keeps it locked until its own master password is entered
		await manager.selectTab(workEntry.id);
		expect(manager.activeVault?.status).toBe('locked');
		await manager.activeVault!.unlock('clave-trabajo-999');
		expect(manager.activeVault!.nodes.some((n) => n.title === 'Proyecto Q4')).toBe(true);
	});

	it('links an existing remote container on a second device using its vault.meta.json and master password', async () => {
		const prefixA = `devA-${crypto.randomUUID()}-`;
		const prefixB = `devB-${crypto.randomUUID()}-`;
		const devA = new ContainersStore((dbName) => new VaultDb(prefixA + dbName));
		await devA.init();
		await devA.createContainer('Trabajo', '💼');
		await devA.activeVault!.createVault('clave-compartida-2026');
		const remoteMeta = devA.activeVault!.vaultMeta!;

		localStorage.clear();
		const devB = new ContainersStore((dbName) => new VaultDb(prefixB + dbName));
		await devB.init();

		// Wrong password rejects and does NOT add a broken tab
		await expect(
			devB.linkRemoteContainer('Trabajo Sync', '☁️', remoteMeta, 'clave-erronea'),
		).rejects.toThrow();
		expect(devB.containers).toHaveLength(0);

		// Correct password links, unlocks and shares the same vaultId
		const { entry, store } = await devB.linkRemoteContainer(
			'Trabajo Sync',
			'☁️',
			remoteMeta,
			'clave-compartida-2026',
		);
		expect(entry.name).toBe('Trabajo Sync');
		expect(store.status).toBe('unlocked');
		expect(store.vaultMeta?.vaultId).toBe(remoteMeta.vaultId);
	});

	it('auto-cleans an uninitialized legacy default tab so WelcomeWizard is shown', async () => {
		localStorage.setItem(
			'aonikeep-containers-v1',
			JSON.stringify({
				containers: [
					{ id: 'default', name: 'Personal', icon: '🌲', dbName: 'aonikeep-vault', createdAt: 1 },
				],
				openTabIds: ['default'],
				activeId: 'default',
			}),
		);
		const prefix = `clean-${crypto.randomUUID()}-`;
		const manager = new ContainersStore((dbName) => new VaultDb(prefix + dbName));
		await manager.init();
		expect(manager.ready).toBe(true);
		expect(manager.containers).toHaveLength(0);
	});
});
