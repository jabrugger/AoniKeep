import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import { VaultDb } from '../storage/vaultDb.js';
import { VaultStore } from './vault.svelte.js';

describe('VaultStore history, rewind and trash recovery', () => {
	it('records snapshots, rewinds a node cleanly, and preserves pre-rewind state', async () => {
		const db = new VaultDb(`hist-${crypto.randomUUID()}`);
		const store = new VaultStore(db);
		await store.createVault('hist-pass-123');

		const node = await store.createNode(null, 'Documento v1', {
			initialContent: 'Contenido inicial',
		});
		await store.selectNode(node.id);

		// Manual snapshot v1
		const snap1 = await store.createNodeSnapshot(node.id, 'manual');
		expect(snap1?.content).toBe('Contenido inicial');

		// Edit to v2
		await store.updateNodeMeta(node.id, { title: 'Documento v2' });
		await store.saveNodeContent(node.id, 'Contenido modificado v2');
		expect(store.selectedBody?.content).toBe('Contenido modificado v2');

		// Rewind to snap1
		await store.restoreNodeRevision(snap1!);
		expect(store.selectedNode?.title).toBe('Documento v1');
		expect(store.selectedBody?.content).toBe('Contenido inicial');

		// Pre-rewind v2 state was also saved automatically so even rewind is reversible!
		const revs = await store.getNodeRevisions(node.id);
		expect(revs.some((r) => r.reason === 'restore' && r.content === 'Contenido modificado v2')).toBe(
			true,
		);
	});

	it('keeps deleted subtrees inspectable and recoverable at container level', async () => {
		const db = new VaultDb(`trash-${crypto.randomUUID()}`);
		const store = new VaultStore(db);
		await store.createVault('trash-pass-123');

		const parent = await store.createNode(null, 'Carpeta importante', {
			initialContent: 'Texto del padre',
		});
		const child = await store.createNode(parent.id, 'Hijo importante', {
			initialContent: 'Texto del hijo',
		});

		await store.deleteNode(parent.id);
		expect(store.nodes.some((n) => n.id === parent.id)).toBe(false);
		expect(store.nodes.some((n) => n.id === child.id)).toBe(false);
		expect(store.deletedNodes.map((n) => n.id).sort()).toEqual([child.id, parent.id].sort());

		// Inspect deleted node without restoring yet
		expect(await store.getDeletedNodeBody(child.id)).toBe('Texto del hijo');

		// Restore parent -> restores whole subtree
		await store.restoreDeletedNode(parent.id);
		expect(store.deletedNodes).toHaveLength(0);
		expect(store.nodes.some((n) => n.id === parent.id)).toBe(true);
		expect(store.nodes.some((n) => n.id === child.id)).toBe(true);

		await store.selectNode(child.id);
		expect(store.selectedBody?.content).toBe('Texto del hijo');
	});

	it('persists in-flight edits safely when awaiting waitForPendingWrites before lock', async () => {
		const db = new VaultDb(`flush-${crypto.randomUUID()}`);
		const store = new VaultStore(db);
		await store.createVault('flush-pass-123');

		const node = await store.createNode(null, 'Nota rápida', { initialContent: 'v1' });
		await store.selectNode(node.id);

		// Fire save and immediately wait + lock
		void store.saveNodeContent(node.id, 'Última edición antes de bloquear');
		await store.waitForPendingWrites();
		store.lock();
		expect(store.status).toBe('locked');

		// Re-unlock and verify the edit was safely persisted
		await store.unlock('flush-pass-123');
		await store.selectNode(node.id);
		expect(store.selectedBody?.content).toBe('Última edición antes de bloquear');
	});

	it('blocks unprotecting or deleting a locked protected node until unlocked with PIN/password (Bug 5)', async () => {
		const db = new VaultDb(`prot-${crypto.randomUUID()}`);
		const store = new VaultStore(db);
		await store.createVault('master-pass-999', { protectedPin: '4321' });

		const secret = await store.createNode(null, 'Secreto', { initialContent: 'clave bancaria' });
		await store.updateNodeMeta(secret.id, { isProtected: true });
		store.relockProtectedNode(secret.id);

		// Attempting to unprotect or delete while locked must be rejected
		await store.updateNodeMeta(secret.id, { isProtected: false });
		expect(store.nodes.find((n) => n.id === secret.id)?.isProtected).toBe(true);

		await store.deleteNode(secret.id);
		expect(store.nodes.some((n) => n.id === secret.id)).toBe(true);

		// After unlocking with PIN, unprotecting works
		expect(await store.unlockProtectedNode(secret.id, '4321')).toBe(true);
		await store.updateNodeMeta(secret.id, { isProtected: false });
		expect(store.nodes.find((n) => n.id === secret.id)?.isProtected).toBe(false);
	});
});
