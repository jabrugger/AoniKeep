import { $prose } from '@milkdown/kit/utils';
import type { Node as ProseNode } from '@milkdown/prose/model';
import { Plugin, PluginKey } from '@milkdown/prose/state';
import { Decoration, DecorationSet, type EditorView, type NodeView } from '@milkdown/prose/view';

export type CodeTokenType =
	| 'comment'
	| 'string'
	| 'keyword'
	| 'number'
	| 'type'
	| 'function'
	| 'property';

export interface CodeToken {
	from: number;
	to: number;
	type: CodeTokenType;
}

export const CODE_LANGUAGES: Array<{ value: string; label: string }> = [
	{ value: '', label: 'Texto / Auto' },
	{ value: 'javascript', label: 'JavaScript' },
	{ value: 'typescript', label: 'TypeScript' },
	{ value: 'python', label: 'Python' },
	{ value: 'rust', label: 'Rust' },
	{ value: 'bash', label: 'Bash / Shell' },
	{ value: 'powershell', label: 'PowerShell' },
	{ value: 'sql', label: 'SQL' },
	{ value: 'json', label: 'JSON' },
	{ value: 'html', label: 'HTML / XML' },
	{ value: 'css', label: 'CSS' },
	{ value: 'yaml', label: 'YAML / TOML' },
	{ value: 'csharp', label: 'C# / Java / Go' },
];

const LANG_ALIASES: Record<string, string> = {
	js: 'javascript',
	jsx: 'javascript',
	ts: 'typescript',
	tsx: 'typescript',
	py: 'python',
	rs: 'rust',
	sh: 'bash',
	shell: 'bash',
	zsh: 'bash',
	ps1: 'powershell',
	pwsh: 'powershell',
	xml: 'html',
	svelte: 'html',
	yml: 'yaml',
	toml: 'yaml',
	cs: 'csharp',
	java: 'csharp',
	go: 'csharp',
	c: 'csharp',
	cpp: 'csharp',
};

const KEYWORDS_BY_LANG: Record<string, Set<string>> = {
	javascript: new Set([
		'async', 'await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'default', 'delete',
		'do', 'else', 'export', 'extends', 'false', 'finally', 'for', 'from', 'function', 'if',
		'import', 'in', 'instanceof', 'let', 'new', 'null', 'of', 'return', 'static', 'super',
		'switch', 'this', 'throw', 'true', 'try', 'typeof', 'undefined', 'var', 'void', 'while',
		'yield',
	]),
	typescript: new Set([
		'as', 'async', 'await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'default',
		'delete', 'do', 'else', 'enum', 'export', 'extends', 'false', 'finally', 'for', 'from',
		'function', 'if', 'implements', 'import', 'in', 'instanceof', 'interface', 'keyof', 'let',
		'new', 'null', 'of', 'private', 'protected', 'public', 'readonly', 'return', 'static',
		'super', 'switch', 'this', 'throw', 'true', 'try', 'type', 'typeof', 'undefined', 'var',
		'void', 'while', 'yield',
	]),
	python: new Set([
		'and', 'as', 'assert', 'async', 'await', 'break', 'class', 'continue', 'def', 'del', 'elif',
		'else', 'except', 'False', 'finally', 'for', 'from', 'global', 'if', 'import', 'in', 'is',
		'lambda', 'None', 'nonlocal', 'not', 'or', 'pass', 'raise', 'return', 'True', 'try',
		'while', 'with', 'yield',
	]),
	rust: new Set([
		'as', 'async', 'await', 'break', 'const', 'continue', 'crate', 'dyn', 'else', 'enum',
		'extern', 'false', 'fn', 'for', 'if', 'impl', 'in', 'let', 'loop', 'match', 'mod', 'move',
		'mut', 'pub', 'ref', 'return', 'self', 'Self', 'static', 'struct', 'super', 'trait', 'true',
		'type', 'unsafe', 'use', 'where', 'while',
	]),
	bash: new Set([
		'case', 'do', 'done', 'elif', 'else', 'esac', 'export', 'fi', 'for', 'function', 'if', 'in',
		'local', 'readonly', 'return', 'then', 'until', 'while', 'true', 'false',
	]),
	powershell: new Set([
		'begin', 'break', 'catch', 'class', 'continue', 'do', 'else', 'elseif', 'end', 'enum',
		'exit', 'filter', 'finally', 'for', 'foreach', 'function', 'if', 'in', 'param', 'process',
		'return', 'switch', 'throw', 'trap', 'try', 'until', 'where', 'while', '$true', '$false',
		'$null',
	]),
	sql: new Set([
		'select', 'from', 'where', 'insert', 'into', 'values', 'update', 'set', 'delete', 'create',
		'table', 'drop', 'alter', 'index', 'join', 'left', 'right', 'inner', 'outer', 'on', 'group',
		'by', 'order', 'asc', 'desc', 'limit', 'offset', 'and', 'or', 'not', 'null', 'is', 'in',
		'as', 'distinct', 'having', 'union', 'primary', 'key', 'foreign', 'references', 'begin',
		'commit', 'rollback',
	]),
	csharp: new Set([
		'async', 'await', 'bool', 'break', 'case', 'catch', 'class', 'const', 'continue', 'default',
		'defer', 'do', 'else', 'enum', 'false', 'finally', 'for', 'foreach', 'func', 'go', 'if',
		'implements', 'import', 'in', 'int', 'interface', 'namespace', 'new', 'nil', 'null',
		'package', 'private', 'protected', 'public', 'range', 'readonly', 'return', 'static',
		'string', 'struct', 'switch', 'this', 'throw', 'true', 'try', 'type', 'using', 'var',
		'void', 'while',
	]),
	css: new Set(['important', 'from', 'to', 'and', 'not', 'only']),
	json: new Set(['true', 'false', 'null']),
	yaml: new Set(['true', 'false', 'null', 'yes', 'no']),
};

export function normalizeCodeLanguage(lang?: string | null): string {
	const clean = (lang ?? '').trim().toLowerCase();
	if (!clean) return '';
	return LANG_ALIASES[clean] ?? clean;
}

/**
 * Lightweight, zero-dependency syntax tokenizer for code blocks.
 * Produces non-overlapping sorted token spans suitable for ProseMirror inline decorations.
 */
export function tokenizeCode(code: string, rawLanguage?: string | null): CodeToken[] {
	if (!code) return [];
	const lang = normalizeCodeLanguage(rawLanguage);
	const tokens: CodeToken[] = [];
	const keywords =
		KEYWORDS_BY_LANG[lang] ??
		KEYWORDS_BY_LANG.javascript;
	const isSql = lang === 'sql';
	const isPowerShell = lang === 'powershell';
	const hashComments =
		lang === 'python' || lang === 'bash' || lang === 'powershell' || lang === 'yaml';
	const dashComments = lang === 'sql';

	// Build a single combined regex in priority order so tokens never overlap.
	const parts: string[] = [];
	if (lang === 'html') {
		parts.push('(?<comment><!--[\\s\\S]*?-->)');
		parts.push('(?<string>"(?:\\\\.|[^"\\\\])*"|\'(?:\\\\.|[^\'\\\\])*\')');
		parts.push('(?<keyword><\\/?[A-Za-z][\\w:-]*|\\/?\\>)');
		parts.push('(?<property>\\b[A-Za-z_:][\\w:.-]*(?=\\s*=))');
	} else {
		// Comments
		if (hashComments) {
			parts.push('(?<comment>#[^\\n]*)');
		} else if (dashComments) {
			parts.push('(?<comment>--[^\\n]*|\\/\\*[\\s\\S]*?\\*\\/)');
		} else {
			parts.push('(?<comment>\\/\\/[^\\n]*|\\/\\*[\\s\\S]*?\\*\\/)');
		}
		// Strings
		parts.push('(?<string>`(?:\\\\.|[^`\\\\])*`|"(?:\\\\.|[^"\\\\])*"|\'(?:\\\\.|[^\'\\\\])*\')');
		// JSON / YAML keys
		if (lang === 'yaml') {
			parts.push('(?<property>^[ \\t]*[A-Za-z0-9_.-]+(?=\\s*:))');
		}
		// Numbers
		parts.push('(?<number>\\b(?:0x[0-9a-fA-F]+|\\d+(?:\\.\\d+)?)\\b)');
		// Identifiers (classified as keyword / type / function)
		parts.push('(?<ident>(?:\\$)?[A-Za-z_][A-Za-z0-9_]*)');
	}

	const regex = new RegExp(parts.join('|'), 'gm');
	let match: RegExpExecArray | null;
	while ((match = regex.exec(code)) !== null) {
		const groups = match.groups;
		if (!groups) continue;
		const from = match.index;
		const to = from + match[0].length;
		if (to <= from) {
			regex.lastIndex++;
			continue;
		}

		if (groups.comment) {
			tokens.push({ from, to, type: 'comment' });
		} else if (groups.string) {
			// In JSON, quoted keys followed by ':' get property styling
			if (lang === 'json' && /^\s*:/.test(code.slice(to))) {
				tokens.push({ from, to, type: 'property' });
			} else {
				tokens.push({ from, to, type: 'string' });
			}
		} else if (groups.property) {
			tokens.push({ from, to, type: 'property' });
		} else if (groups.keyword) {
			tokens.push({ from, to, type: 'keyword' });
		} else if (groups.number) {
			tokens.push({ from, to, type: 'number' });
		} else if (groups.ident) {
			const word = groups.ident;
			const lookup = isSql || isPowerShell ? word.toLowerCase() : word;
			if (keywords.has(lookup)) {
				tokens.push({ from, to, type: 'keyword' });
			} else if (code[to] === '(') {
				tokens.push({ from, to, type: 'function' });
			} else if (/^[A-Z][A-Za-z0-9_]*$/.test(word) && lang !== 'sql') {
				tokens.push({ from, to, type: 'type' });
			}
		}
	}

	return tokens;
}

const codeHighlightKey = new PluginKey<DecorationSet>('aonikeep-code-highlight');

function buildCodeDecorations(doc: ProseNode): DecorationSet {
	const decorations: Decoration[] = [];
	doc.descendants((node, pos) => {
		if (node.type.name !== 'code_block') return;
		const text = node.textContent;
		if (!text) return;
		const lang = (node.attrs?.language as string | undefined) ?? '';
		const tokens = tokenizeCode(text, lang);
		for (const tok of tokens) {
			decorations.push(
				Decoration.inline(pos + 1 + tok.from, pos + 1 + tok.to, {
					class: `tok-${tok.type}`,
				}),
			);
		}
	});
	return DecorationSet.create(doc, decorations);
}

class CodeBlockNodeView implements NodeView {
	dom: HTMLElement;
	contentDOM: HTMLElement;
	private node: ProseNode;
	private view: EditorView;
	private getPos: () => number | undefined;
	private langSelect: HTMLSelectElement;
	private copyBtn: HTMLButtonElement;
	private copyTimer: ReturnType<typeof setTimeout> | null = null;

	constructor(node: ProseNode, view: EditorView, getPos: () => number | undefined) {
		this.node = node;
		this.view = view;
		this.getPos = getPos;

		const wrap = document.createElement('div');
		wrap.className = 'code-block-wrap';

		const bar = document.createElement('div');
		bar.className = 'code-block-bar';
		bar.contentEditable = 'false';

		const select = document.createElement('select');
		select.className = 'code-lang-select';
		select.setAttribute('aria-label', 'Lenguaje del bloque de código');
		for (const opt of CODE_LANGUAGES) {
			const option = document.createElement('option');
			option.value = opt.value;
			option.textContent = opt.label;
			select.appendChild(option);
		}
		this.syncSelectValue(select, (node.attrs?.language as string | undefined) ?? '');
		select.disabled = !view.editable;
		select.addEventListener('change', () => {
			if (!this.view.editable) return;
			const pos = this.getPos();
			if (typeof pos !== 'number') return;
			const tr = this.view.state.tr.setNodeMarkup(pos, undefined, {
				...this.node.attrs,
				language: select.value,
			});
			this.view.dispatch(tr);
		});

		const copyBtn = document.createElement('button');
		copyBtn.type = 'button';
		copyBtn.className = 'code-copy-btn';
		copyBtn.textContent = '📋 Copiar';
		copyBtn.addEventListener('click', () => {
			const text = this.node.textContent;
			if (!navigator.clipboard?.writeText) return;
			void navigator.clipboard.writeText(text).then(() => {
				copyBtn.textContent = '✓ Copiado';
				if (this.copyTimer) clearTimeout(this.copyTimer);
				this.copyTimer = setTimeout(() => {
					copyBtn.textContent = '📋 Copiar';
				}, 1600);
			});
		});

		bar.appendChild(select);
		bar.appendChild(copyBtn);

		const pre = document.createElement('pre');
		const code = document.createElement('code');
		pre.appendChild(code);

		wrap.appendChild(bar);
		wrap.appendChild(pre);

		this.dom = wrap;
		this.contentDOM = code;
		this.langSelect = select;
		this.copyBtn = copyBtn;
	}

	private syncSelectValue(select: HTMLSelectElement, rawLang: string): void {
		const normalized = normalizeCodeLanguage(rawLang);
		if (
			normalized &&
			!Array.from(select.options).some((o) => o.value === normalized)
		) {
			const custom = document.createElement('option');
			custom.value = normalized;
			custom.textContent = normalized;
			select.appendChild(custom);
		}
		select.value = normalized;
	}

	update(node: ProseNode): boolean {
		if (node.type !== this.node.type) return false;
		this.node = node;
		this.syncSelectValue(this.langSelect, (node.attrs?.language as string | undefined) ?? '');
		this.langSelect.disabled = !this.view.editable;
		return true;
	}

	stopEvent(event: Event): boolean {
		const target = event.target as HTMLElement | null;
		return Boolean(target?.closest('.code-block-bar'));
	}

	ignoreMutation(mutation: { type: string; target: Node }): boolean {
		if (mutation.target instanceof HTMLElement && mutation.target.closest('.code-block-bar')) {
			return true;
		}
		return false;
	}

	destroy(): void {
		if (this.copyTimer) {
			clearTimeout(this.copyTimer);
			this.copyTimer = null;
		}
		void this.copyBtn;
	}
}

export const codeBlockPlugin = $prose(() => {
	return new Plugin<DecorationSet>({
		key: codeHighlightKey,
		state: {
			init: (_, state) => buildCodeDecorations(state.doc),
			apply(tr, oldSet) {
				if (!tr.docChanged) return oldSet;
				return buildCodeDecorations(tr.doc);
			},
		},
		props: {
			decorations(state) {
				return codeHighlightKey.getState(state) ?? DecorationSet.empty;
			},
			nodeViews: {
				code_block(node, view, getPos) {
					return new CodeBlockNodeView(node, view, getPos);
				},
			},
		},
	});
});
