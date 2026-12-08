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

		// Default container "Personal"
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
});
