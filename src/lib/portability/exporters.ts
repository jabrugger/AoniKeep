import { isSafeExternalUrl } from '../editor/links.js';
import { buildChildrenMap } from '../tree/treeUtils.js';
import type { NodeMeta } from '../types.js';

function escapeHtml(text: string): string {
	return text
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;');
}

function inlineMarkdownToHtml(text: string): string {
	let out = escapeHtml(text);
	out = out.replace(/`([^`]+)`/g, '<code>$1</code>');
	out = out.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
	out = out.replace(/\*([^*]+)\*/g, '<em>$1</em>');
	out = out.replace(/~~([^~]+)~~/g, '<del>$1</del>');
	out = out.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_m, label: string, url: string) => {
		if (!isSafeExternalUrl(url)) return label;
		return `<a href="${url}" target="_blank" rel="noopener noreferrer">${label}</a>`;
	});
	return out;
}

export function markdownToCleanHtml(md: string): string {
	const lines = md.replace(/\r\n/g, '\n').split('\n');
	const out: string[] = [];
	let inCode = false;
	let inList = false;

	const closeList = () => {
		if (inList) {
			out.push('</ul>');
			inList = false;
		}
	};

	for (const line of lines) {
		if (line.startsWith('```')) {
			closeList();
			if (!inCode) {
				inCode = true;
				out.push('<pre><code>');
			} else {
				inCode = false;
				out.push('</code></pre>');
			}
			continue;
		}
		if (inCode) {
			out.push(escapeHtml(line) + '\n');
			continue;
		}

		const heading = /^(#{1,6})\s+(.*)$/.exec(line);
		if (heading) {
			closeList();
			const level = heading[1].length;
			out.push(`<h${level}>${inlineMarkdownToHtml(heading[2])}</h${level}>`);
			continue;
		}

		if (/^---+$/.test(line.trim())) {
			closeList();
			out.push('<hr />');
			continue;
		}

		if (line.startsWith('> ')) {
			closeList();
			out.push(`<blockquote>${inlineMarkdownToHtml(line.slice(2))}</blockquote>`);
			continue;
		}

		const task = /^[-*]\s+\[([ xX])\]\s+(.*)$/.exec(line);
		if (task) {
			if (!inList) {
				inList = true;
				out.push('<ul class="checklist">');
			}
			const checked = task[1].toLowerCase() === 'x' ? 'checked' : '';
			out.push(`<li><input type="checkbox" disabled ${checked} /> ${inlineMarkdownToHtml(task[2])}</li>`);
			continue;
		}

		const bullet = /^[-*]\s+(.*)$/.exec(line);
		if (bullet) {
			if (!inList) {
				inList = true;
				out.push('<ul>');
			}
			out.push(`<li>${inlineMarkdownToHtml(bullet[1])}</li>`);
			continue;
		}

		if (!line.trim()) {
			closeList();
			continue;
		}

		closeList();
		out.push(`<p>${inlineMarkdownToHtml(line)}</p>`);
	}

	closeList();
	if (inCode) out.push('</code></pre>');
	return out.join('\n');
}

export function exportSubtreeToMarkdown(
	nodes: readonly NodeMeta[],
	bodiesById: ReadonlyMap<string, string>,
	rootId: string,
	includeChildren: boolean,
): string {
	const byId = new Map(nodes.filter((n) => n.deletedAt === null).map((n) => [n.id, n]));
	const root = byId.get(rootId);
	if (!root) return '';

	const childrenMap = buildChildrenMap(nodes, 'manual');
	const sections: string[] = [];

	const visit = (node: NodeMeta, depth: number) => {
		const hashes = '#'.repeat(Math.min(6, depth + 1));
		const body = (bodiesById.get(node.id) ?? '').trim();
		sections.push(`${hashes} ${node.title || 'Sin título'}\n\n${body}`);
		if (includeChildren) {
			for (const child of childrenMap.get(node.id) ?? []) {
				visit(child, depth + 1);
			}
		}
	};

	visit(root, 0);
	return sections.join('\n\n---\n\n') + '\n';
}

export function exportSubtreeToHtml(
	nodes: readonly NodeMeta[],
	bodiesById: ReadonlyMap<string, string>,
	rootId: string,
	includeChildren: boolean,
): string {
	const root = nodes.find((n) => n.id === rootId);
	const title = root?.title || 'AoniKeep Export';
	const md = exportSubtreeToMarkdown(nodes, bodiesById, rootId, includeChildren);
	const htmlBody = markdownToCleanHtml(md);

	return `<!doctype html>
<html lang="es">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapeHtml(title)}</title>
<style>
  body { font-family: system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif; max-width: 820px; margin: 32px auto; padding: 0 20px; color: #0f172a; line-height: 1.65; }
  h1, h2, h3 { line-height: 1.25; margin-top: 1.4em; }
  h1 { border-bottom: 1px solid #cbd5e1; padding-bottom: 0.3em; }
  code { background: #f1f5f9; padding: 2px 5px; border-radius: 4px; font-family: Consolas, monospace; font-size: 0.9em; }
  pre { background: #f1f5f9; padding: 12px 14px; border-radius: 8px; overflow-x: auto; }
  pre code { background: transparent; padding: 0; }
  blockquote { border-left: 3px solid #0284c7; margin: 1em 0; padding: 0.2em 1em; color: #475569; }
  hr { border: 0; border-top: 1px solid #cbd5e1; margin: 2em 0; }
  ul.checklist { list-style: none; padding-left: 0.4em; }
  @media print { body { margin: 0; max-width: none; } }
</style>
</head>
<body>
${htmlBody}
</body>
</html>`;
}

export function triggerTextDownload(filename: string, content: string, mimeType: string): void {
	const blob = new Blob([content], { type: mimeType });
	const url = URL.createObjectURL(blob);
	const a = document.createElement('a');
	a.href = url;
	a.download = filename;
	a.click();
	setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function printHtmlToPdf(html: string): void {
	const win = window.open('', '_blank', 'width=900,height=700');
	if (!win) {
		triggerTextDownload('aonikeep-export.html', html, 'text/html;charset=utf-8');
		return;
	}
	win.document.open();
	win.document.write(html);
	win.document.close();
	win.focus();
	setTimeout(() => win.print(), 250);
}
