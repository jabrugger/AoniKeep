import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { VaultDb } from '../storage/vaultDb.js';
import { VaultStore } from './vault.svelte.js';

beforeEach(() => {
	localStorage.clear();
	vi.stubGlobal('URL', {
		createObjectURL: vi.fn(() => `blob:mock-${crypto.randomUUID()}`),
		revokeObjectURL: vi.fn(),
	});
});

function makeFile(name: string, content: string, type = 'text/plain'): File {
	return new File([content], name, { type });
}

describe('Attachment versioning in VaultStore', () => {
	it('replaces an attachment with v2, rewrites inline note links, restores v1 as v3, and deletes series cleanly', async () => {
		const db = new VaultDb(`att-ver-${crypto.randomUUID()}`);
		const vault = new VaultStore(db);
		await vault.createVault('clave-adjuntos-123');
		const node = await vault.createNode(null, 'Contrato');
		await vault.selectNode(node.id);

		// Upload v1 and reference it in note body
		const v1 = await vault.addAttachment(node.id, makeFile('contrato.txt', 'Version 1'));
		expect(v1.version).toBe(1);
		expect(v1.seriesId).toBe(v1.id);

		await vault.saveNodeContent(node.id, `Ver [contrato](aonikeep://attachment/${v1.id})`);

		// Replace with v2 -> keeps v1 in history, updates body link to v2
		const v2 = await vault.replaceAttachmentVersion(
			node.id,
			v1.id,
			makeFile('contrato-firmado.txt', 'Version 2 firmada'),
		);
		expect(v2.id).not.toBe(v1.id);
		expect(v2.seriesId).toBe(v1.id);
		expect(v2.version).toBe(2);
		expect(v2.previousVersionId).toBe(v1.id);
		expect(vault.selectedAttachments).toHaveLength(2);
		expect(vault.selectedBody?.content).toContain(`aonikeep://attachment/${v2.id}`);
		expect(vault.selectedBody?.content).not.toContain(`aonikeep://attachment/${v1.id}`);

		// Restore v1 -> creates non-destructive v3 and updates body link to v3
		const v3 = await vault.restoreAttachmentVersion(node.id, v1.id);
		expect(v3.version).toBe(3);
		expect(v3.seriesId).toBe(v1.id);
		expect(v3.name).toBe('contrato.txt');
		expect(vault.selectedAttachments).toHaveLength(3);
		expect(vault.selectedBody?.content).toContain(`aonikeep://attachment/${v3.id}`);

		// Delete just v2 -> v1 and v3 remain
		await vault.removeAttachment(node.id, v2.id);
		expect(vault.selectedAttachments.map((a) => a.id)).toEqual([v1.id, v3.id]);

		// Delete entire series -> removes remaining versions
		await vault.removeAttachmentSeries(node.id, v1.seriesId!);
		expect(vault.selectedAttachments).toHaveLength(0);
	});

	it('revokes attachment object URLs on relockProtectedNode and blocks access while locked', async () => {
		const db = new VaultDb(`att-prot-${crypto.randomUUID()}`);
		const vault = new VaultStore(db);
		await vault.createVault('clave-prot-123', { protectedPin: '4321' });
		const node = await vault.createNode(null, 'Documentos privados');
		await vault.selectNode(node.id);
		await vault.updateNodeMeta(node.id, { isProtected: true });

		const att = await vault.addAttachment(node.id, makeFile('dni.png', 'png-bytes', 'image/png'));
		const urlWhileUnlocked = await vault.getAttachmentObjectUrl(att.id);
		expect(urlWhileUnlocked).toBeTruthy();

		// Relocking protected node must revoke URL and deny future getAttachmentObjectUrl
		vault.relockProtectedNode(node.id);
		expect(URL.revokeObjectURL).toHaveBeenCalledWith(urlWhileUnlocked);
		expect(await vault.getAttachmentObjectUrl(att.id)).toBeNull();
	});
});
