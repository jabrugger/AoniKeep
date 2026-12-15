import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it } from 'vitest';
import { VaultDb } from '../storage/vaultDb.js';
import { VaultStore } from '../stores/vault.svelte.js';
import { makeNodeLink } from './links.js';
import { extractHeadings, extractLinkedNodeIds, findBacklinks } from './outlineAndBacklinks.js';

beforeEach(() => {
	localStorage.clear();
});

describe('outlineAndBacklinks', () => {
	it('extracts H1-H4 headings while ignoring fenced code blocks and stripping inline markdown', () => {
		const md = [
			'# **Título** principal',
			'Texto normal',
			'```bash',
			'# Esto es un comentario en bash, no un heading',
			'## Tampoco esto',
			'```',
			'## Sección con `código` y [enlace](https://example.com)',
			'### Subsección',
			'#### Detalle',
		].join('\n');

		expect(extractHeadings(md)).toEqual([
			{ index: 0, level: 1, text: 'Título principal' },
			{ index: 1, level: 2, text: 'Sección con código y enlace' },
			{ index: 2, level: 3, text: 'Subsección' },
			{ index: 3, level: 4, text: 'Detalle' },
		]);
	});

	it('extracts internal node links and computes backlinks while respecting locked protected notes', async () => {
		const db = new VaultDb(`backlinks-${crypto.randomUUID()}`);
		const vault = new VaultStore(db);
		await vault.createVault('clave-backlinks-123', { protectedPin: '1234' });

		const target = await vault.createNode(null, 'Arquitectura');
		const sourceA = await vault.createNode(null, 'Roadmap');
		const secretSource = await vault.createNode(null, 'Nota Secreta');

		const link = makeNodeLink(target.id);
		expect(extractLinkedNodeIds(`Ver [Arq](${link}) y repetir [Arq](${link})`)).toEqual([
			target.id,
		]);

		await vault.saveNodeContent(sourceA.id, `Revisar la [Arquitectura](${link}) antes de v1.`);
		await vault.saveNodeContent(secretSource.id, `Referencia privada a [Arq](${link}).`);
		await vault.updateNodeMeta(secretSource.id, { isProtected: true });
		vault.relockProtectedNode(secretSource.id);

		// While secretSource is locked, only Roadmap should appear in backlinks
		const hitsLocked = await vault.getBacklinks(target.id);
		expect(hitsLocked.map((h) => h.node.title)).toEqual(['Roadmap']);
		expect(hitsLocked[0].snippet).toContain('Arquitectura');

		// Pure findBacklinks excludes self-links
		const selfMap = new Map([[target.id, `Self ${link}`]]);
		expect(findBacklinks(target.id, vault.nodes, selfMap)).toEqual([]);
	});
});
