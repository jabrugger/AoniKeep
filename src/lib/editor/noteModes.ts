export interface ChecklistItem {
	id: string;
	text: string;
	done: boolean;
}

export interface SheetData {
	headers: string[];
	rows: string[][];
}

// --- Checklist Markdown helpers ---

function makeItemId(index: number): string {
	return `chk-${index}-${globalThis.crypto?.randomUUID?.().slice(0, 8) ?? Math.random().toString(36).slice(2, 10)}`;
}

export function parseChecklistMarkdown(md: string): ChecklistItem[] {
	if (!md || !md.trim()) return [];
	const lines = md.split(/\r?\n/);
	const items: ChecklistItem[] = [];
	for (const rawLine of lines) {
		const trimmed = rawLine.trim();
		if (!trimmed) continue;
		const checkMatch = /^[-*+]\s+\[([ xX])\]\s*(.*)$/.exec(trimmed);
		if (checkMatch) {
			items.push({
				id: makeItemId(items.length),
				done: checkMatch[1].toLowerCase() === 'x',
				text: checkMatch[2].trim(),
			});
			continue;
		}
		// Preserve plain bullet or paragraph lines as pending items when switching note modes
		const bulletMatch = /^[-*+]\s+(.*)$/.exec(trimmed);
		const text = bulletMatch ? bulletMatch[1].trim() : trimmed;
		if (text) {
			items.push({
				id: makeItemId(items.length),
				done: false,
				text,
			});
		}
	}
	return items;
}

export function serializeChecklistMarkdown(items: readonly ChecklistItem[]): string {
	return items
		.filter((item) => item.text.trim().length > 0)
		.map((item) => `- [${item.done ? 'x' : ' '}] ${item.text.trim()}`)
		.join('\n');
}

// --- Spreadsheet GFM Table helpers ---

export function colIndexToLabel(col: number): string {
	let n = col;
	let label = '';
	do {
		label = String.fromCharCode(65 + (n % 26)) + label;
		n = Math.floor(n / 26) - 1;
	} while (n >= 0);
	return label;
}

function labelToColIndex(label: string): number {
	const upper = label.toUpperCase();
	let col = 0;
	for (let i = 0; i < upper.length; i++) {
		const code = upper.charCodeAt(i);
		if (code < 65 || code > 90) return -1;
		col = col * 26 + (code - 64);
	}
	return col - 1;
}

export function parseCellRef(ref: string): { row: number; col: number } | null {
	const match = /^([A-Za-z]+)(\d+)$/.exec(ref.trim());
	if (!match) return null;
	const col = labelToColIndex(match[1]);
	const row = Number(match[2]) - 1;
	if (col < 0 || row < 0 || !Number.isInteger(row)) return null;
	return { row, col };
}

function splitGfmRow(line: string): string[] {
	let inner = line.trim();
	if (inner.startsWith('|')) inner = inner.slice(1);
	if (inner.endsWith('|') && !inner.endsWith('\\|')) inner = inner.slice(0, -1);

	const cells: string[] = [];
	let cur = '';
	for (let i = 0; i < inner.length; i++) {
		const ch = inner[i];
		if (ch === '\\' && inner[i + 1] === '|') {
			cur += '|';
			i++;
		} else if (ch === '|') {
			cells.push(cur.trim());
			cur = '';
		} else {
			cur += ch;
		}
	}
	cells.push(cur.trim());
	return cells;
}

function escapeGfmCell(raw: string): string {
	return raw.replace(/\r?\n/g, ' ').replaceAll('|', '\\|').trim();
}

function isSeparatorRow(cells: readonly string[]): boolean {
	return cells.length > 0 && cells.every((c) => /^:?-{2,}:?$/.test(c.trim()));
}

export function createDefaultSheet(cols = 3, rows = 4): SheetData {
	const headers = Array.from({ length: cols }, (_, c) => `Columna ${colIndexToLabel(c)}`);
	const grid = Array.from({ length: rows }, () => Array.from({ length: cols }, () => ''));
	return { headers, rows: grid };
}

export function parseSheetMarkdown(md: string): SheetData {
	if (!md || !md.trim()) return createDefaultSheet();
	const lines = md
		.split(/\r?\n/)
		.map((l) => l.trim())
		.filter((l) => l.length > 0);

	// Find first GFM table block (header + separator)
	for (let i = 0; i < lines.length - 1; i++) {
		if (!lines[i].includes('|')) continue;
		const sepCells = splitGfmRow(lines[i + 1]);
		if (!isSeparatorRow(sepCells)) continue;

		const headers = splitGfmRow(lines[i]);
		const rows: string[][] = [];
		for (let j = i + 2; j < lines.length; j++) {
			if (!lines[j].includes('|')) break;
			rows.push(splitGfmRow(lines[j]));
		}
		const colCount = Math.max(
			headers.length,
			...rows.map((r) => r.length),
			1,
		);
		while (headers.length < colCount) {
			headers.push(`Columna ${colIndexToLabel(headers.length)}`);
		}
		const normalizedRows = rows.map((r) => {
			const next = r.slice(0, colCount);
			while (next.length < colCount) next.push('');
			return next;
		});
		if (normalizedRows.length === 0) {
			normalizedRows.push(Array.from({ length: colCount }, () => ''));
		}
		return { headers: headers.slice(0, colCount), rows: normalizedRows };
	}

	return createDefaultSheet();
}

export function serializeSheetMarkdown(sheet: SheetData): string {
	const colCount = Math.max(sheet.headers.length, 1);
	const headers = sheet.headers
		.slice(0, colCount)
		.map((h, i) => escapeGfmCell(h) || `Columna ${colIndexToLabel(i)}`);
	const headerLine = `| ${headers.join(' | ')} |`;
	const sepLine = `| ${headers.map(() => '---').join(' | ')} |`;
	const rowLines = sheet.rows.map((r) => {
		const cells = Array.from({ length: colCount }, (_, c) => escapeGfmCell(r[c] ?? ''));
		return `| ${cells.join(' | ')} |`;
	});
	return [headerLine, sepLine, ...rowLines].join('\n');
}

// --- Safe recursive-descent formula evaluator (ZERO eval / Function) ---

type FormulaToken =
	| { type: 'num'; value: number }
	| { type: 'ident'; value: string }
	| { type: 'op'; value: '+' | '-' | '*' | '/' }
	| { type: 'lparen' }
	| { type: 'rparen' }
	| { type: 'comma' }
	| { type: 'colon' };

function tokenizeFormula(expr: string): FormulaToken[] | null {
	const tokens: FormulaToken[] = [];
	let i = 0;
	while (i < expr.length) {
		const ch = expr[i];
		if (/\s/.test(ch)) {
			i++;
			continue;
		}
		if (ch === '+' || ch === '-' || ch === '*' || ch === '/') {
			tokens.push({ type: 'op', value: ch });
			i++;
			continue;
		}
		if (ch === '(') {
			tokens.push({ type: 'lparen' });
			i++;
			continue;
		}
		if (ch === ')') {
			tokens.push({ type: 'rparen' });
			i++;
			continue;
		}
		if (ch === ',' || ch === ';') {
			tokens.push({ type: 'comma' });
			i++;
			continue;
		}
		if (ch === ':') {
			tokens.push({ type: 'colon' });
			i++;
			continue;
		}
		if (/[0-9.]/.test(ch)) {
			let raw = '';
			while (i < expr.length && /[0-9.]/.test(expr[i])) {
				raw += expr[i++];
			}
			const num = Number(raw);
			if (!Number.isFinite(num)) return null;
			tokens.push({ type: 'num', value: num });
			continue;
		}
		if (/[A-Za-z_]/.test(ch)) {
			let raw = '';
			while (i < expr.length && /[A-Za-z0-9_]/.test(expr[i])) {
				raw += expr[i++];
			}
			tokens.push({ type: 'ident', value: raw.toUpperCase() });
			continue;
		}
		return null;
	}
	return tokens;
}

function formatNumber(n: number): string {
	if (!Number.isFinite(n)) return '#ERROR!';
	if (Number.isInteger(n)) return String(n);
	return String(Math.round(n * 10000) / 10000);
}

class FormulaError extends Error {
	constructor(message: string) {
		super(message);
	}
}

export function evaluateSheetCell(
	raw: string,
	rows: readonly (readonly string[])[],
	depth = 0,
): string {
	const trimmed = (raw ?? '').trim();
	if (!trimmed.startsWith('=')) return raw;
	if (depth > 8) return '#CICLO!';
	const expr = trimmed.slice(1).trim();
	if (!expr) return '';

	const tokens = tokenizeFormula(expr);
	if (!tokens || tokens.length === 0) return '#ERROR!';

	let pos = 0;

	const peek = (): FormulaToken | undefined => tokens[pos];
	const next = (): FormulaToken | undefined => tokens[pos++];

	const resolveCellNumber = (refStr: string): number => {
		const ref = parseCellRef(refStr);
		if (!ref) throw new FormulaError('#ERROR!');
		const cellRaw = rows[ref.row]?.[ref.col] ?? '';
		if (!cellRaw.trim()) return 0;
		const evaluated = evaluateSheetCell(cellRaw, rows, depth + 1);
		if (evaluated.startsWith('#')) throw new FormulaError(evaluated);
		const num = Number(evaluated.replace(',', '.'));
		if (!Number.isFinite(num)) throw new FormulaError('#ERROR!');
		return num;
	};

	const collectRangeNumbers = (startRef: string, endRef: string): number[] => {
		const s = parseCellRef(startRef);
		const e = parseCellRef(endRef);
		if (!s || !e) throw new FormulaError('#ERROR!');
		const rMin = Math.min(s.row, e.row);
		const rMax = Math.max(s.row, e.row);
		const cMin = Math.min(s.col, e.col);
		const cMax = Math.max(s.col, e.col);
		const vals: number[] = [];
		for (let r = rMin; r <= rMax; r++) {
			for (let c = cMin; c <= cMax; c++) {
				const cellRaw = rows[r]?.[c] ?? '';
				if (!cellRaw.trim()) continue;
				const evaluated = evaluateSheetCell(cellRaw, rows, depth + 1);
				if (evaluated.startsWith('#')) throw new FormulaError(evaluated);
				const num = Number(evaluated.replace(',', '.'));
				if (Number.isFinite(num)) vals.push(num);
			}
		}
		return vals;
	};

	const parseFunctionArgs = (): number[] => {
		const vals: number[] = [];
		if (peek()?.type === 'rparen') {
			next();
			return vals;
		}
		while (pos < tokens.length) {
			const t = peek();
			const t1 = tokens[pos + 1];
			const t2 = tokens[pos + 2];
			if (t?.type === 'ident' && t1?.type === 'colon' && t2?.type === 'ident') {
				pos += 3;
				vals.push(...collectRangeNumbers(t.value, t2.value));
			} else {
				vals.push(parseExpr());
			}
			const sep = peek();
			if (sep?.type === 'comma') {
				next();
				continue;
			}
			if (sep?.type === 'rparen') {
				next();
				return vals;
			}
			throw new FormulaError('#ERROR!');
		}
		throw new FormulaError('#ERROR!');
	};

	const parseFactor = (): number => {
		const t = next();
		if (!t) throw new FormulaError('#ERROR!');
		if (t.type === 'op' && t.value === '-') return -parseFactor();
		if (t.type === 'op' && t.value === '+') return parseFactor();
		if (t.type === 'num') return t.value;
		if (t.type === 'lparen') {
			const v = parseExpr();
			if (next()?.type !== 'rparen') throw new FormulaError('#ERROR!');
			return v;
		}
		if (t.type === 'ident') {
			if (peek()?.type === 'lparen') {
				next(); // consume '('
				const args = parseFunctionArgs();
				switch (t.value) {
					case 'SUM':
					case 'SUMA':
						return args.reduce((acc, v) => acc + v, 0);
					case 'AVG':
					case 'PROMEDIO':
						return args.length === 0 ? 0 : args.reduce((acc, v) => acc + v, 0) / args.length;
					case 'MIN':
						return args.length === 0 ? 0 : Math.min(...args);
					case 'MAX':
						return args.length === 0 ? 0 : Math.max(...args);
					case 'COUNT':
					case 'CONTAR':
						return args.length;
					default:
						throw new FormulaError('#ERROR!');
				}
			}
			return resolveCellNumber(t.value);
		}
		throw new FormulaError('#ERROR!');
	};

	const parseTerm = (): number => {
		let left = parseFactor();
		while (true) {
			const t = peek();
			if (t?.type === 'op' && (t.value === '*' || t.value === '/')) {
				next();
				const right = parseFactor();
				if (t.value === '*') {
					left *= right;
				} else {
					if (right === 0) throw new FormulaError('#DIV/0!');
					left /= right;
				}
			} else {
				break;
			}
		}
		return left;
	};

	const parseExpr = (): number => {
		let left = parseTerm();
		while (true) {
			const t = peek();
			if (t?.type === 'op' && (t.value === '+' || t.value === '-')) {
				next();
				const right = parseTerm();
				left = t.value === '+' ? left + right : left - right;
			} else {
				break;
			}
		}
		return left;
	};

	try {
		const result = parseExpr();
		if (pos !== tokens.length) return '#ERROR!';
		return formatNumber(result);
	} catch (err) {
		if (err instanceof FormulaError) return err.message;
		return '#ERROR!';
	}
}

function csvEscape(cell: string): string {
	if (/[",\r\n]/.test(cell)) {
		return `"${cell.replaceAll('"', '""')}"`;
	}
	return cell;
}

export function sheetToCsv(sheet: SheetData): string {
	const headerRow = sheet.headers.map(csvEscape).join(',');
	const dataRows = sheet.rows.map((row) =>
		sheet.headers
			.map((_, colIdx) => csvEscape(evaluateSheetCell(row[colIdx] ?? '', sheet.rows)))
			.join(','),
	);
	return [headerRow, ...dataRows].join('\r\n');
}
