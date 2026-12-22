<script lang="ts">
	import { triggerTextDownload } from '../portability/exporters.js';
	import {
		colIndexToLabel,
		createDefaultSheet,
		evaluateSheetCell,
		parseSheetMarkdown,
		serializeSheetMarkdown,
		sheetToCsv,
		type SheetData,
	} from '../editor/noteModes.js';

	interface Props {
		nodeId: string;
		value: string;
		title?: string;
		readOnly?: boolean;
		onchange: (markdown: string) => void;
	}

	let { nodeId, value, title = 'hoja', readOnly = false, onchange }: Props = $props();

	let sheet = $state<SheetData>(createDefaultSheet());
	let activeCell = $state<{ row: number; col: number } | null>(null);
	let lastNodeId = '';
	let lastEmitted = '';

	$effect(() => {
		const switching = nodeId !== lastNodeId;
		if (!switching && value === lastEmitted) return;
		lastNodeId = nodeId;
		lastEmitted = value;
		activeCell = null;
		sheet = parseSheetMarkdown(value);
	});

	const activeColSum = $derived.by(() => {
		if (!activeCell) return null;
		const col = activeCell.col;
		let sum = 0;
		let count = 0;
		for (const row of sheet.rows) {
			const val = evaluateSheetCell(row[col] ?? '', sheet.rows);
			if (!val.trim() || val.startsWith('#')) continue;
			const num = Number(val.replace(',', '.'));
			if (Number.isFinite(num)) {
				sum += num;
				count++;
			}
		}
		if (count === 0) return null;
		return {
			label: colIndexToLabel(col),
			sum: Number.isInteger(sum) ? String(sum) : String(Math.round(sum * 10000) / 10000),
			count,
		};
	});

	function emit(next: SheetData) {
		sheet = next;
		const md = serializeSheetMarkdown(next);
		lastEmitted = md;
		onchange(md);
	}

	function updateHeader(col: number, val: string) {
		if (readOnly) return;
		const headers = [...sheet.headers];
		headers[col] = val;
		emit({ ...sheet, headers });
	}

	function updateCell(row: number, col: number, val: string) {
		if (readOnly) return;
		const rows = sheet.rows.map((r, rIdx) =>
			rIdx === row ? r.map((c, cIdx) => (cIdx === col ? val : c)) : r,
		);
		emit({ ...sheet, rows });
	}

	function addRow() {
		if (readOnly) return;
		const emptyRow = Array.from({ length: sheet.headers.length }, () => '');
		emit({ ...sheet, rows: [...sheet.rows, emptyRow] });
	}

	function removeRow(rowIdx: number) {
		if (readOnly || sheet.rows.length <= 1) return;
		emit({ ...sheet, rows: sheet.rows.filter((_, i) => i !== rowIdx) });
	}

	function addColumn() {
		if (readOnly) return;
		const nextLabel = `Columna ${colIndexToLabel(sheet.headers.length)}`;
		emit({
			headers: [...sheet.headers, nextLabel],
			rows: sheet.rows.map((r) => [...r, '']),
		});
	}

	function removeColumn(colIdx: number) {
		if (readOnly || sheet.headers.length <= 1) return;
		emit({
			headers: sheet.headers.filter((_, i) => i !== colIdx),
			rows: sheet.rows.map((r) => r.filter((_, i) => i !== colIdx)),
		});
	}

	function exportCsv() {
		const slug = (title || 'hoja')
			.toLowerCase()
			.replace(/[^a-z0-9-_]+/g, '-')
			.replace(/^-+|-+$/g, '')
			.slice(0, 48);
		triggerTextDownload(`${slug || 'hoja'}.csv`, sheetToCsv(sheet), 'text/csv;charset=utf-8');
	}

	function cellDisplay(raw: string, rowIdx: number, colIdx: number): string {
		if (activeCell && activeCell.row === rowIdx && activeCell.col === colIdx) {
			return raw;
		}
		return evaluateSheetCell(raw, sheet.rows);
	}

	function onCellKeydown(e: KeyboardEvent, rowIdx: number, colIdx: number) {
		if (e.key === 'Enter') {
			e.preventDefault();
			const nextRow = rowIdx + 1;
			if (nextRow < sheet.rows.length) {
				const el = document.querySelector<HTMLInputElement>(
					`input[data-sheet-cell="${nextRow}-${colIdx}"]`,
				);
				el?.focus();
			} else if (!readOnly) {
				addRow();
				queueMicrotask(() => {
					const el = document.querySelector<HTMLInputElement>(
						`input[data-sheet-cell="${nextRow}-${colIdx}"]`,
					);
					el?.focus();
				});
			}
		}
	}
</script>

<div class="sheet-root">
	<div class="sheet-toolbar">
		<div class="sheet-actions">
			{#if !readOnly}
				<button type="button" class="sheet-btn" onclick={addRow}>+ Fila</button>
				<button type="button" class="sheet-btn" onclick={addColumn}>+ Columna</button>
			{/if}
			<button type="button" class="sheet-btn" onclick={exportCsv}>⬇️ CSV</button>
		</div>
		<div class="sheet-hint">
			{#if activeColSum}
				<span>Col {activeColSum.label}: <strong>Σ {activeColSum.sum}</strong> ({activeColSum.count})</span>
			{:else}
				<span>Fórmulas: <code>=SUM(A1:A4)</code>, <code>=AVG(...)</code>, <code>=B1*C1</code></span>
			{/if}
		</div>
	</div>

	<div class="sheet-scroll">
		<table class="sheet-table">
			<thead>
				<tr class="col-letters-row">
					<th class="corner-cell"></th>
					{#each sheet.headers as _, cIdx (cIdx)}
						<th class="letter-cell">
							<span>{colIndexToLabel(cIdx)}</span>
							{#if !readOnly && sheet.headers.length > 1}
								<button
									type="button"
									class="del-axis-btn"
									title={`Eliminar columna ${colIndexToLabel(cIdx)}`}
									onclick={() => removeColumn(cIdx)}>
									×
								</button>
							{/if}
						</th>
					{/each}
				</tr>
				<tr>
					<th class="row-num-head">#</th>
					{#each sheet.headers as header, cIdx (cIdx)}
						<th class="header-cell">
							<input
								type="text"
								value={header}
								readonly={readOnly}
								aria-label={`Encabezado columna ${colIndexToLabel(cIdx)}`}
								oninput={(e) => updateHeader(cIdx, e.currentTarget.value)} />
						</th>
					{/each}
				</tr>
			</thead>
			<tbody>
				{#each sheet.rows as row, rIdx (rIdx)}
					<tr>
						<td class="row-num-cell">
							<span>{rIdx + 1}</span>
							{#if !readOnly && sheet.rows.length > 1}
								<button
									type="button"
									class="del-axis-btn"
									title={`Eliminar fila ${rIdx + 1}`}
									onclick={() => removeRow(rIdx)}>
									×
								</button>
							{/if}
						</td>
						{#each row as cellRaw, cIdx (cIdx)}
							{@const isFormula = cellRaw.trim().startsWith('=')}
							{@const displayVal = cellDisplay(cellRaw, rIdx, cIdx)}
							<td class="data-cell" class:formula={isFormula} class:error-cell={displayVal.startsWith('#')}>
								<input
									type="text"
									data-sheet-cell={`${rIdx}-${cIdx}`}
									value={displayVal}
									readonly={readOnly}
									title={isFormula ? `Fórmula: ${cellRaw}` : `${colIndexToLabel(cIdx)}${rIdx + 1}`}
									onfocus={() => (activeCell = { row: rIdx, col: cIdx })}
									onblur={() => {
										if (activeCell?.row === rIdx && activeCell?.col === cIdx) {
											activeCell = null;
										}
									}}
									oninput={(e) => updateCell(rIdx, cIdx, e.currentTarget.value)}
									onkeydown={(e) => onCellKeydown(e, rIdx, cIdx)} />
							</td>
						{/each}
					</tr>
				{/each}
			</tbody>
		</table>
	</div>
</div>

<style>
	.sheet-root {
		flex: 1;
		min-height: 0;
		display: flex;
		flex-direction: column;
		gap: 8px;
		padding: 10px 0 6px;
		overflow: hidden;
	}

	.sheet-toolbar {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 10px;
		flex-wrap: wrap;
		flex-shrink: 0;
	}

	.sheet-actions {
		display: flex;
		gap: 6px;
	}

	.sheet-btn {
		border: 1px solid var(--border-subtle);
		background: var(--bg-sidebar);
		color: var(--fg-primary);
		border-radius: 6px;
		padding: 4px 10px;
		font-size: 0.8rem;
		cursor: pointer;
	}

	.sheet-btn:hover {
		background: var(--bg-hover);
	}

	.sheet-hint {
		font-size: 0.76rem;
		color: var(--fg-secondary);
	}

	.sheet-scroll {
		flex: 1;
		min-height: 0;
		overflow: auto;
		border: 1px solid var(--border-subtle);
		border-radius: 8px;
		background: var(--bg-surface);
	}

	.sheet-table {
		width: 100%;
		border-collapse: collapse;
		table-layout: fixed;
		min-width: 420px;
	}

	.sheet-table th,
	.sheet-table td {
		border: 1px solid var(--border-subtle);
		padding: 0;
		min-width: 110px;
	}

	.corner-cell,
	.row-num-head,
	.row-num-cell {
		width: 48px !important;
		min-width: 48px !important;
		background: var(--bg-sidebar);
		color: var(--fg-secondary);
		font-size: 0.74rem;
		text-align: center;
	}

	.letter-cell {
		background: var(--bg-sidebar);
		color: var(--fg-secondary);
		font-size: 0.72rem;
		font-weight: 600;
		padding: 2px 6px !important;
		text-align: center;
		position: relative;
	}

	.row-num-cell {
		position: relative;
	}

	.del-axis-btn {
		position: absolute;
		right: 2px;
		top: 50%;
		transform: translateY(-50%);
		border: none;
		background: transparent;
		color: var(--fg-muted, var(--fg-secondary));
		font-size: 0.78rem;
		cursor: pointer;
		padding: 0 3px;
		opacity: 0;
	}

	.letter-cell:hover .del-axis-btn,
	.row-num-cell:hover .del-axis-btn {
		opacity: 1;
	}

	.del-axis-btn:hover {
		color: var(--danger, #ef4444);
	}

	.header-cell {
		background: color-mix(in srgb, var(--bg-sidebar) 70%, var(--bg-surface));
	}

	.header-cell input {
		width: 100%;
		box-sizing: border-box;
		border: none;
		background: transparent;
		padding: 6px 8px;
		font-weight: 600;
		font-size: 0.84rem;
		color: var(--fg-primary);
		outline: none;
	}

	.data-cell input {
		width: 100%;
		box-sizing: border-box;
		border: none;
		background: transparent;
		padding: 6px 8px;
		font-size: 0.86rem;
		color: var(--fg-primary);
		outline: none;
	}

	.data-cell input:focus {
		background: color-mix(in srgb, var(--accent, #2563eb) 10%, var(--bg-surface));
		box-shadow: inset 0 0 0 1px var(--accent, #2563eb);
	}

	.data-cell.formula input {
		color: var(--accent, #2563eb);
		font-weight: 500;
	}

	.data-cell.error-cell input {
		color: var(--danger, #ef4444);
		font-weight: 600;
	}
</style>
