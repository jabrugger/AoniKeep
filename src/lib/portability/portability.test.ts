import { describe, expect, it } from 'vitest';
import type { NodeMeta } from '../types.js';
import { createAoniKeepBackup, parseAoniKeepBackup } from './aonikeepBackup.js';
import { exportSubtreeToHtml, exportSubtreeToMarkdown } from './exporters.js';
import { parseCherryTreeCtd, parseJoplinJex, parseStandardNotesJson } from './importers.js';

function makeTarArchive(entries: { name: string; content: string }[]): Uint8Array {
	const encoder = new TextEncoder();
	const chunks: Uint8Array[] = [];
	for (const entry of entries) {
		const contentBytes = encoder.encode(entry.content);
		const header = new Uint8Array(512);
		header.set(encoder.encode(entry.name).subarray(0, 100), 0);
		header.set(encoder.encode(contentBytes.length.toString(8).padStart(11, '0') + '\0'), 124);
		header[156] = 48; // '0' regular file
		chunks.push(header);
		const paddedLen = Math.ceil(contentBytes.length / 512) * 512;
		const body = new Uint8Array(paddedLen);
		body.set(contentBytes, 0);
		chunks.push(body);
	}
	chunks.push(new Uint8Array(1024)); // EOF two zero blocks
	const total = chunks.reduce((s, c) => s + c.length, 0);
	const out = new Uint8Array(total);
	let pos = 0;
	for (const c of chunks) {
		out.set(c, pos);
		pos += c.length;
	}
	return out;
}

describe('portability (backup, importers & exporters)', () => {
	const sampleNodes: NodeMeta[] = [
		{
			id: 'n1',
			parentId: null,
			order: 0,
			title: 'Raíz',
			icon: '🌲',
			color: null,
			isReadOnly: false,
			isProtected: false,
			attachmentIds: [],
			createdAt: 1000,
			updatedAt: 1000,
			deletedAt: null,
			rev: 1,
		},
		{
			id: 'n2',
			parentId: 'n1',
			order: 0,
			title: 'Hijo',
			icon: null,
			color: null,
			isReadOnly: false,
			isProtected: true,
			attachmentIds: [],
			createdAt: 1000,
			updatedAt: 1000,
			deletedAt: null,
			rev: 1,
		},
	];
	const sampleBodies = new Map<string, string>([
		['n1', 'Texto **importante** de raíz'],
		['n2', '- [x] Tarea completada'],
	]);

	it('round-trips encrypted .aonikeep backups and rejects wrong passwords', async () => {
		const raw = await createAoniKeepBackup(sampleNodes, sampleBodies, 'Personal', 'clave-backup');
		expect(raw).not.toContain('Texto **importante**');

		await expect(parseAoniKeepBackup(raw, 'mala')).rejects.toThrow();
		const parsed = await parseAoniKeepBackup(raw, 'clave-backup');
		expect(parsed.containerName).toBe('Personal');
		expect(parsed.nodes).toHaveLength(2);
		expect(parsed.nodes[1].isProtected).toBe(true);
	});

	it('parses CherryTree .ctd XML with nested nodes and rich_text formatting', () => {
		const xml = `<?xml version="1.0" encoding="UTF-8"?>
<cherrytree>
  <node name="Trabajo" readonly="1">
    <rich_text weight="heavy">Hola</rich_text>
    <rich_text> mundo</rich_text>
    <node name="Subnota">
      <rich_text scale="h2">Sección</rich_text>
    </node>
  </node>
</cherrytree>`;

		const tree = parseCherryTreeCtd(xml);
		expect(tree).toHaveLength(1);
		expect(tree[0].title).toBe('Trabajo');
		expect(tree[0].isReadOnly).toBe(true);
		expect(tree[0].content).toBe('**Hola** mundo');
		expect(tree[0].children[0].title).toBe('Subnota');
		expect(tree[0].children[0].content).toBe('## Sección');
	});

	it('parses Joplin .jex TAR archives into notebook + note hierarchy', () => {
		const tar = makeTarArchive([
			{ name: 'nb1.md', content: 'Mi Cuaderno\n\nid: nb1\ntype_: 2\n' },
			{
				name: 'note1.md',
				content: 'Lista de compras\n\n- Pan\n- Leche\n\nid: note1\nparent_id: nb1\ntype_: 1\n',
			},
		]);
		const tree = parseJoplinJex(tar);
		expect(tree).toHaveLength(1);
		expect(tree[0].title).toBe('Mi Cuaderno');
		expect(tree[0].children).toHaveLength(1);
		expect(tree[0].children[0].title).toBe('Lista de compras');
		expect(tree[0].children[0].content).toContain('- Pan');
	});

	it('parses Standard Notes JSON preserving protected notes and tag grouping', () => {
		const snJson = JSON.stringify({
			items: [
				{
					uuid: 'u1',
					content_type: 'Note',
					content: { title: 'Clave Banco', text: '1234', protected: true },
				},
				{
					uuid: 't1',
					content_type: 'Tag',
					content: { title: 'Finanzas', references: [{ uuid: 'u1', content_type: 'Note' }] },
				},
			],
		});
		const tree = parseStandardNotesJson(snJson);
		expect(tree).toHaveLength(1);
		expect(tree[0].title).toBe('Finanzas');
		expect(tree[0].children[0].title).toBe('Clave Banco');
		expect(tree[0].children[0].isProtected).toBe(true);
	});

	it('exports subtrees to clean Markdown and HTML', () => {
		const md = exportSubtreeToMarkdown(sampleNodes, sampleBodies, 'n1', true);
		expect(md).toContain('# Raíz');
		expect(md).toContain('## Hijo');

		const html = exportSubtreeToHtml(sampleNodes, sampleBodies, 'n1', true);
		expect(html).toContain('<strong>importante</strong>');
		expect(html).toContain('type="checkbox"');
	});
});
