import { describe, expect, it } from 'vitest';
import { normalizeCodeLanguage, tokenizeCode } from './codeHighlight.js';

describe('codeHighlight tokenizer', () => {
	it('normalizes common language aliases', () => {
		expect(normalizeCodeLanguage('TS')).toBe('typescript');
		expect(normalizeCodeLanguage('py')).toBe('python');
		expect(normalizeCodeLanguage('sh')).toBe('bash');
		expect(normalizeCodeLanguage('ps1')).toBe('powershell');
		expect(normalizeCodeLanguage('')).toBe('');
	});

	it('tokenizes TypeScript keywords, strings, comments, numbers, types, and functions without overlaps', () => {
		const code = `// greeting\nconst count: number = 42;\nfunction greet(name: string) { return "hola"; }`;
		const tokens = tokenizeCode(code, 'ts');

		expect(tokens.some((t) => t.type === 'comment' && code.slice(t.from, t.to) === '// greeting')).toBe(true);
		expect(tokens.some((t) => t.type === 'keyword' && code.slice(t.from, t.to) === 'const')).toBe(true);
		expect(tokens.some((t) => t.type === 'number' && code.slice(t.from, t.to) === '42')).toBe(true);
		expect(tokens.some((t) => t.type === 'function' && code.slice(t.from, t.to) === 'greet')).toBe(true);
		expect(tokens.some((t) => t.type === 'string' && code.slice(t.from, t.to) === '"hola"')).toBe(true);

		// Spans must be strictly ordered and non-overlapping
		for (let i = 1; i < tokens.length; i++) {
			expect(tokens[i].from).toBeGreaterThanOrEqual(tokens[i - 1].to);
		}
	});

	it('tokenizes Python, SQL, and JSON appropriately', () => {
		const py = `# comment\ndef run():\n    return True`;
		const pyToks = tokenizeCode(py, 'python');
		expect(pyToks.some((t) => t.type === 'comment')).toBe(true);
		expect(pyToks.some((t) => t.type === 'keyword' && py.slice(t.from, t.to) === 'def')).toBe(true);
		expect(pyToks.some((t) => t.type === 'function' && py.slice(t.from, t.to) === 'run')).toBe(true);

		const sql = `SELECT id FROM users WHERE active = 1 -- filter`;
		const sqlToks = tokenizeCode(sql, 'sql');
		expect(sqlToks.some((t) => t.type === 'keyword' && sql.slice(t.from, t.to) === 'SELECT')).toBe(true);
		expect(sqlToks.some((t) => t.type === 'comment' && sql.slice(t.from, t.to) === '-- filter')).toBe(true);

		const json = `{"key": "value", "ok": true}`;
		const jsonToks = tokenizeCode(json, 'json');
		expect(jsonToks.some((t) => t.type === 'property' && json.slice(t.from, t.to) === '"key"')).toBe(true);
		expect(jsonToks.some((t) => t.type === 'string' && json.slice(t.from, t.to) === '"value"')).toBe(true);
		expect(jsonToks.some((t) => t.type === 'keyword' && json.slice(t.from, t.to) === 'true')).toBe(true);
	});
});
