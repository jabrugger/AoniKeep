import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it } from 'vitest';
import { VaultDb } from '../storage/vaultDb.js';
import { VaultStore } from '../stores/vault.svelte.js';
import { shouldCompressImage } from './imageOptimize.js';
import {
	colIndexToLabel,
	evaluateSheetCell,
	parseChecklistMarkdown,
	parseSheetMarkdown,
	serializeChecklistMarkdown,
	serializeSheetMarkdown,
	sheetToCsv,
} from './noteModes.js';

beforeEach(() => {
	localStorage.clear();
});

describe('Specialized note modes (Checklist & Sheet) and image optimization (Issue #10)', () => {
	it('round-trips checklist markdown and preserves plain lines as pending items', () => {
		const md = [
			'- [x] Comprar pan',
			'- [ ] Llamar al médico',
			'Revisar factura de gas',
			'* [X] Enviar informe',
		].join('\n');

		const items = parseChecklistMarkdown(md);
		expect(items.map((i) => ({ text: i.text, done: i.done }))).toEqual([
			{ text: 'Comprar pan', done: true },
			{ text: 'Llamar al médico', done: false },
			{ text: 'Revisar factura de gas', done: false },
			{ text: 'Enviar informe', done: true },
		]);

		const serialized = serializeChecklistMarkdown(items);
		expect(serialized).toBe(
			'- [x] Comprar pan\n- [ ] Llamar al médico\n- [ ] Revisar factura de gas\n- [x] Enviar informe',
		);
	});

	it('round-trips GFM sheet tables including escaped pipes and exports CSV', () => {
		expect(colIndexToLabel(0)).toBe('A');
		expect(colIndexToLabel(25)).toBe('Z');
		expect(colIndexToLabel(26)).toBe('AA');

		const md = [
			'| Item | Precio | Nota |',
			'| --- | --- | --- |',
			'| Café | 1200 | A \\| B |',
			'| Té | 800 | Verde, orgánico |',
			'| Total | =SUM(B1:B2) | Suma |',
		].join('\n');

		const sheet = parseSheetMarkdown(md);
		expect(sheet.headers).toEqual(['Item', 'Precio', 'Nota']);
		expect(sheet.rows).toHaveLength(3);
		expect(sheet.rows[0][2]).toBe('A | B');

		const roundTripped = serializeSheetMarkdown(sheet);
		expect(roundTripped).toContain('A \\| B');

		const csv = sheetToCsv(sheet);
		expect(csv).toContain('"Verde, orgánico"');
		expect(csv).toContain('Total,2000,Suma');

		// Empty input creates a clean default 3x4 sheet
		const emptySheet = parseSheetMarkdown('');
		expect(emptySheet.headers).toHaveLength(3);
		expect(emptySheet.rows).toHaveLength(4);
	});

	it('evaluates spreadsheet formulas safely without eval and detects cycles and div/0', () => {
		const rows = [
			['10', '20', '=A1+B1'],
			['30', '40', '=SUM(A1:B2)'],
			['=AVG(A1:B1)', '=MIN(A1:B2)', '=MAX(A1:B2)'],
			['=COUNT(A1:B2)', '=(A1*B1)/2', '=A1/0'],
			['=B5', '=A5', '=SUMA(A1:A2)'],
		];

		expect(evaluateSheetCell(rows[0][2], rows)).toBe('30');
		expect(evaluateSheetCell(rows[1][2], rows)).toBe('100');
		expect(evaluateSheetCell(rows[2][0], rows)).toBe('15');
		expect(evaluateSheetCell(rows[2][1], rows)).toBe('10');
		expect(evaluateSheetCell(rows[2][2], rows)).toBe('40');
		expect(evaluateSheetCell(rows[3][0], rows)).toBe('4');
		expect(evaluateSheetCell(rows[3][1], rows)).toBe('100');
		expect(evaluateSheetCell(rows[3][2], rows)).toBe('#DIV/0!');
		expect(evaluateSheetCell(rows[4][0], rows)).toBe('#CICLO!');
		expect(evaluateSheetCell(rows[4][2], rows)).toBe('40');
	});

	it('selects only large raster non-animated images for compression', () => {
		expect(shouldCompressImage({ type: 'image/png', size: 250_000 })).toBe(true);
		expect(shouldCompressImage({ type: 'image/jpeg', size: 500_000 })).toBe(true);
		expect(shouldCompressImage({ type: 'image/png', size: 12_000 })).toBe(false);
		expect(shouldCompressImage({ type: 'image/gif', size: 900_000 })).toBe(false);
		expect(shouldCompressImage({ type: 'image/svg+xml', size: 900_000 })).toBe(false);
	});

	it('persists encrypted noteKind across lock/unlock in VaultStore', async () => {
		const db = new VaultDb(`notekind-${crypto.randomUUID()}`);
		const vault = new VaultStore(db);
		await vault.createVault('clave-notekind-123');

		const listNode = await vault.createNode(null, 'Compras');
		await vault.updateNodeMeta(listNode.id, { noteKind: 'checklist' });

		const sheetNode = await vault.createNode(null, 'Gastos');
		await vault.updateNodeMeta(sheetNode.id, { noteKind: 'sheet' });

		vault.lock();
		await vault.unlock('clave-notekind-123');

		expect(vault.nodes.find((n) => n.id === listNode.id)?.noteKind).toBe('checklist');
		expect(vault.nodes.find((n) => n.id === sheetNode.id)?.noteKind).toBe('sheet');
	});
});
