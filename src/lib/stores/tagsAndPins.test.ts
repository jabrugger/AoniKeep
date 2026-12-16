import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it } from 'vitest';
import { VaultDb } from '../storage/vaultDb.js';
import { VaultStore } from './vault.svelte.js';

beforeEach(() => {
	localStorage.clear();
});

describe('Tags and Pinned Favorites in VaultStore', () => {
	it('normalizes tags, computes allTags counts, pins favorites, and persists encrypted across lock/unlock', async () => {
		const db = new VaultDb(`tags-pin-${crypto.randomUUID()}`);
		const vault = new VaultStore(db);
		await vault.createVault('clave-tags-123');

		const n1 = await vault.createNode(null, 'Finanzas');
		const n2 = await vault.createNode(null, 'Arquitectura');

		await vault.addTagToNode(n1.id, '  #Trabajo Urgente ');
		await vault.addTagToNode(n1.id, 'trabajo-urgente'); // duplicate ignored
		await vault.addTagToNode(n1.id, 'finanzas');
		await vault.addTagToNode(n2.id, '#Finanzas');
		await vault.togglePinNode(n1.id);
		await vault.togglePinNode(n2.id);

		expect(vault.pinnedNodes.map((n) => n.title)).toEqual(['Arquitectura', 'Finanzas']);
		expect(vault.allTags).toEqual([
			{ tag: 'finanzas', count: 2 },
			{ tag: 'trabajo-urgente', count: 1 },
		]);

		// Lock and unlock -> verify encrypted persistence
		vault.lock();
		await vault.unlock('clave-tags-123');

		expect(vault.pinnedNodes.map((n) => n.title)).toEqual(['Arquitectura', 'Finanzas']);
		expect(vault.allTags).toEqual([
			{ tag: 'finanzas', count: 2 },
			{ tag: 'trabajo-urgente', count: 1 },
		]);

		await vault.removeTagFromNode(n1.id, 'finanzas');
		await vault.togglePinNode(n2.id);
		expect(vault.pinnedNodes.map((n) => n.title)).toEqual(['Finanzas']);
		expect(vault.allTags).toEqual([
			{ tag: 'finanzas', count: 1 },
			{ tag: 'trabajo-urgente', count: 1 },
		]);

		// Archive n1 -> hidden from visibleTree and pinnedNodes, listed in archivedNodes
		await vault.toggleArchiveNode(n1.id);
		expect(vault.archivedNodes.map((n) => n.id)).toEqual([n1.id]);
		expect(vault.visibleTree.some((item) => item.node.id === n1.id)).toBe(false);
		expect(vault.pinnedNodes.some((n) => n.id === n1.id)).toBe(false);

		// Unarchive -> returns to visibleTree
		await vault.toggleArchiveNode(n1.id);
		expect(vault.archivedNodes).toHaveLength(0);
		expect(vault.visibleTree.some((item) => item.node.id === n1.id)).toBe(true);
	});
});
