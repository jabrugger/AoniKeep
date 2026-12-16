import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it } from 'vitest';
import { VaultDb } from '../storage/vaultDb.js';
import { VaultStore } from '../stores/vault.svelte.js';
import {
	BUILTIN_TEMPLATES,
	expandTemplateVariables,
	INBOX_NOTE_TITLE,
	TEMPLATE_TAG,
} from './templates.js';

beforeEach(() => {
	localStorage.clear();
});

describe('Templates and Quick Capture', () => {
	it('expands date/time placeholders cleanly', () => {
		const fixed = new Date(2026, 11, 15, 9, 5, 0); // Tuesday Dec 15, 2026 09:05
		const out = expandTemplateVariables(
			'{{dia}} {{fecha}} ({{fecha_larga}} {{hora}}) - {{anio}}',
			fixed,
		);
		expect(out).toBe('Martes 2026-12-15 (15/12/2026 09:05) - 2026');
	});

	it('creates notes from built-in and #plantilla custom templates and appends quick captures to Inbox', async () => {
		const db = new VaultDb(`tpl-test-${crypto.randomUUID()}`);
		const vault = new VaultStore(db);
		await vault.createVault('clave-plantillas-123');
		const fixed = new Date(2026, 11, 15, 14, 30, 0);

		// Create from built-in template
		const meeting = await vault.createNodeFromTemplate({
			parentId: null,
			titleTemplate: BUILTIN_TEMPLATES[0].titleTemplate,
			bodyTemplate: BUILTIN_TEMPLATES[0].bodyTemplate,
			icon: BUILTIN_TEMPLATES[0].icon,
			tags: BUILTIN_TEMPLATES[0].tags,
			now: fixed,
		});
		expect(meeting.title).toBe('Minuta — 2026-12-15');
		expect(meeting.tags).toEqual(['reunion']);
		expect(await vault.getNodeBodyText(meeting.id)).toContain('15/12/2026 14:30');

		// Mark a note with #plantilla -> shows in vault.templateNodes, tag stripped when instantiated
		const customTpl = await vault.createNode(null, 'Reporte {{fecha}}', {
			initialContent: '# Reporte del {{dia}}',
		});
		await vault.addTagToNode(customTpl.id, TEMPLATE_TAG);
		await vault.addTagToNode(customTpl.id, 'semanal');
		expect(vault.templateNodes.map((n) => n.id)).toEqual([customTpl.id]);

		const updatedTpl = vault.templateNodes[0];
		const inst = await vault.createNodeFromTemplate({
			parentId: null,
			titleTemplate: updatedTpl.title,
			bodyTemplate: await vault.getNodeBodyText(updatedTpl.id),
			tags: updatedTpl.tags,
			now: fixed,
		});
		expect(inst.title).toBe('Reporte 2026-12-15');
		expect(inst.tags).toEqual(['semanal']);

		// Quick capture appends to auto-created Bandeja de entrada
		const inbox = await vault.quickCapture({
			text: 'Revisar factura',
			url: 'https://example.com/factura',
			now: fixed,
		});
		expect(inbox.title).toBe(INBOX_NOTE_TITLE);
		const inboxText = await vault.getNodeBodyText(inbox.id);
		expect(inboxText).toContain('Revisar factura');
		expect(inboxText).toContain('https://example.com/factura');

		// Quick capture as separate child note under Bandeja de entrada
		const childCapture = await vault.quickCapture({
			text: 'Idea suelta',
			title: 'Idea clave',
			asNewNote: true,
			now: fixed,
		});
		expect(childCapture.parentId).toBe(inbox.id);
		expect(childCapture.title).toBe('Idea clave');
	});
});
