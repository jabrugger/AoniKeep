import type { ImportedTreeNode } from './aonikeepBackup.js';

/**
 * Parses CherryTree XML (.ctd) preserving full nested node hierarchy,
 * rich_text formatting (headings, bold, italic, strikethrough, code, links) and read-only state.
 */
export function parseCherryTreeCtd(xmlText: string): ImportedTreeNode[] {
	const parser = new DOMParser();
	const doc = parser.parseFromString(xmlText, 'application/xml');
	const parseError = doc.querySelector('parsererror');
	if (parseError) {
		throw new Error('El archivo .ctd no contiene XML válido de CherryTree.');
	}

	const rootEl = doc.documentElement;
	if (!rootEl || rootEl.tagName.toLowerCase() !== 'cherrytree') {
		throw new Error('No se encontró el elemento raíz <cherrytree>.');
	}

	const convertRichText = (el: Element): string => {
		const raw = el.textContent ?? '';
		if (!raw) return '';
		const scale = el.getAttribute('scale');
		const weight = el.getAttribute('weight');
		const style = el.getAttribute('style');
		const strike = el.getAttribute('strikethrough');
		const family = el.getAttribute('family');
		const link = el.getAttribute('link');

		let text = raw;
		if (link && link.startsWith('webs ')) {
			const url = link.slice(5).trim();
			text = `[${text}](${url})`;
		} else if (family === 'monospace') {
			text = `\`${text}\``;
		} else {
			if (weight === 'heavy') text = `**${text}**`;
			if (style === 'italic') text = `*${text}*`;
			if (strike === 'true') text = `~~${text}~~`;
		}

		if (scale === 'h1') return `# ${text}`;
		if (scale === 'h2') return `## ${text}`;
		if (scale === 'h3') return `### ${text}`;
		return text;
	};

	const parseNode = (el: Element): ImportedTreeNode => {
		const title = el.getAttribute('name') || 'Sin título';
		const isReadOnly = el.getAttribute('readonly') === '1' || el.getAttribute('readonly') === 'true';
		const progLang = el.getAttribute('prog_lang') || 'custom-colors';

		const contentParts: string[] = [];
		const children: ImportedTreeNode[] = [];

		for (const child of Array.from(el.children)) {
			const tag = child.tagName.toLowerCase();
			if (tag === 'rich_text') {
				contentParts.push(convertRichText(child));
			} else if (tag === 'codebox') {
				const lang = child.getAttribute('syntax_highlighting') || '';
				contentParts.push(`\n\`\`\`${lang}\n${child.textContent ?? ''}\n\`\`\`\n`);
			} else if (tag === 'node') {
				children.push(parseNode(child));
			}
		}

		let content = contentParts.join('');
		if (progLang !== 'custom-colors' && progLang !== 'plain-text' && content.trim()) {
			content = `\`\`\`${progLang}\n${content}\n\`\`\``;
		}

		return {
			title,
			content: content.trim(),
			isReadOnly,
			children,
		};
	};

	return Array.from(rootEl.children)
		.filter((el) => el.tagName.toLowerCase() === 'node')
		.map(parseNode);
}

/**
 * Minimal pure-TS TAR extractor for Joplin .jex archives (standard 512-byte blocks).
 */
export function extractTarTextFiles(buffer: Uint8Array): Map<string, string> {
	const files = new Map<string, string>();
	const decoder = new TextDecoder('utf-8');
	let offset = 0;

	while (offset + 512 <= buffer.length) {
		const header = buffer.subarray(offset, offset + 512);
		// Two zero blocks signal end of archive
		if (header.every((b) => b === 0)) break;

		const nameRaw = decoder.decode(header.subarray(0, 100)).replace(/\0.*$/, '').trim();
		const sizeOctal = decoder.decode(header.subarray(124, 136)).replace(/\0.*$/, '').trim();
		const typeFlag = header[156];
		const size = sizeOctal ? parseInt(sizeOctal, 8) : 0;

		offset += 512;
		if (!Number.isFinite(size) || size < 0 || offset + size > buffer.length) break;

		// Regular file ('0' or 0)
		if ((typeFlag === 0 || typeFlag === 48) && nameRaw) {
			const content = decoder.decode(buffer.subarray(offset, offset + size));
			files.set(nameRaw, content);
		}

		const padded = Math.ceil(size / 512) * 512;
		offset += padded;
	}

	return files;
}

interface JoplinItem {
	id: string;
	parentId: string | null;
	type: number;
	title: string;
	body: string;
}

function parseJoplinMdFile(raw: string): JoplinItem | null {
	const normalized = raw.replace(/\r\n/g, '\n').trimEnd();
	const lines = normalized.split('\n');

	// Joplin stores metadata key: value pairs at the bottom after a blank line.
	const meta: Record<string, string> = {};
	let metaStart = lines.length;
	for (let i = lines.length - 1; i >= 0; i--) {
		const line = lines[i];
		if (line.trim() === '') {
			metaStart = i;
			break;
		}
		const match = /^([a-zA-Z0-9_]+):\s*(.*)$/.exec(line);
		if (match) {
			meta[match[1]] = match[2].trim();
			metaStart = i;
		} else {
			break;
		}
	}

	const id = meta['id'];
	const type = Number(meta['type_']);
	if (!id || !type) return null;

	const contentLines = lines.slice(0, metaStart);
	const title = (contentLines[0] ?? 'Sin título').trim() || 'Sin título';
	const body = contentLines.slice(2).join('\n').trim();

	return {
		id,
		parentId: meta['parent_id'] || null,
		type,
		title,
		body,
	};
}

/**
 * Parses Joplin .jex (TAR) archive reconstructing notebooks (type_=2) and notes (type_=1).
 */
export function parseJoplinJex(buffer: Uint8Array): ImportedTreeNode[] {
	const files = extractTarTextFiles(buffer);
	const items: JoplinItem[] = [];

	for (const [name, content] of files.entries()) {
		if (!name.endsWith('.md')) continue;
		const parsed = parseJoplinMdFile(content);
		if (parsed && (parsed.type === 1 || parsed.type === 2)) {
			items.push(parsed);
		}
	}

	const byId = new Map<string, ImportedTreeNode>();
	for (const item of items) {
		byId.set(item.id, {
			title: item.title,
			content: item.type === 1 ? item.body : '',
			icon: item.type === 2 ? '📓' : '📝',
			children: [],
		});
	}

	const roots: ImportedTreeNode[] = [];
	for (const item of items) {
		const node = byId.get(item.id)!;
		if (item.parentId && byId.has(item.parentId)) {
			byId.get(item.parentId)!.children.push(node);
		} else {
			roots.push(node);
		}
	}

	return roots;
}

interface StandardNotesItem {
	uuid?: string;
	content_type?: string;
	deleted?: boolean;
	content?: {
		title?: string;
		text?: string;
		protected?: boolean;
		references?: { uuid: string; content_type?: string }[];
	};
}

/**
 * Parses Standard Notes JSON backup (decrypted), mapping `protected: true` directly to AoniKeep protected notes.
 */
export function parseStandardNotesJson(rawJson: string): ImportedTreeNode[] {
	const data = JSON.parse(rawJson) as { items?: StandardNotesItem[] };
	if (!Array.isArray(data.items)) {
		throw new Error('El JSON no tiene el formato de backup de Standard Notes (falta items[]).');
	}

	const notesById = new Map<string, ImportedTreeNode>();
	const assignedNoteIds = new Set<string>();
	const tags: StandardNotesItem[] = [];

	for (const item of data.items) {
		if (item.deleted) continue;
		if (item.content_type === 'Note' && item.uuid) {
			notesById.set(item.uuid, {
				title: item.content?.title || 'Sin título',
				content: item.content?.text || '',
				isProtected: Boolean(item.content?.protected),
				icon: item.content?.protected ? '🛡️' : '📝',
				children: [],
			});
		} else if (item.content_type === 'Tag') {
			tags.push(item);
		}
	}

	const roots: ImportedTreeNode[] = [];
	for (const tag of tags) {
		const children: ImportedTreeNode[] = [];
		for (const ref of tag.content?.references ?? []) {
			const note = notesById.get(ref.uuid);
			if (note) {
				children.push(note);
				assignedNoteIds.add(ref.uuid);
			}
		}
		if (children.length > 0) {
			roots.push({
				title: tag.content?.title || 'Etiqueta',
				content: '',
				icon: '🏷️',
				children,
			});
		}
	}

	for (const [id, note] of notesById.entries()) {
		if (!assignedNoteIds.has(id)) {
			roots.push(note);
		}
	}

	return roots;
}
