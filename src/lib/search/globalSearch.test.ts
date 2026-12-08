import { describe, expect, it } from 'vitest';
import type { NodeMeta } from '../types.js';
import { runGlobalSearch } from './globalSearch.js';

function makeNode(partial: Partial<NodeMeta> & { id: string; title: string }): NodeMeta {
	return {
		parentId: null,
		order: 0,
		icon: null,
		color: null,
		isReadOnly: false,
		isProtected: false,
		attachmentIds: [],
		createdAt: 1000,
		updatedAt: 1000,
		deletedAt: null,
		rev: 1,
		...partial,
	};
}

describe('runGlobalSearch', () => {
	const nodes: NodeMeta[] = [
		makeNode({ id: 'root', title: 'Proyectos' }),
		makeNode({ id: 'child1', parentId: 'root', title: 'AoniKeep Plan' }),
		makeNode({ id: 'secret', parentId: 'root', title: 'Claves', isProtected: true }),
		makeNode({ id: 'other', title: 'Personal' }),
	];

	const bodies = new Map<string, string>([
		['root', 'Resumen general de proyectos.'],
		['child1', 'Implementación de buscador CherryTree con regex y snippets.'],
		['secret', 'Mi contraseña secreta de CherryTree es 9999.'],
		['other', 'Receta de empanadas y notas de CherryTree.'],
	]);

	it('excludes locked protected node content and reports skipped count', () => {
		const res = runGlobalSearch(nodes, bodies, new Set(), {
			query: 'CherryTree',
			scope: 'all',
			rootNodeId: null,
			fields: 'both',
			matchCase: false,
			wholeWord: false,
			useRegex: false,
		});

		expect(res.skippedProtectedCount).toBe(1);
		expect(res.hits.map((h) => h.node.id).sort()).toEqual(['child1', 'other']);
	});

	it('includes protected node content once explicitly unlocked', () => {
		const res = runGlobalSearch(nodes, bodies, new Set(['secret']), {
			query: '9999',
			scope: 'all',
			rootNodeId: null,
			fields: 'content',
			matchCase: false,
			wholeWord: false,
			useRegex: false,
		});

		expect(res.skippedProtectedCount).toBe(0);
		expect(res.hits.map((h) => h.node.id)).toEqual(['secret']);
		expect(res.hits[0].snippets[0].match).toBe('9999');
	});

	it('restricts results to subtree when scope is subtree', () => {
		const res = runGlobalSearch(nodes, bodies, new Set(), {
			query: 'CherryTree',
			scope: 'subtree',
			rootNodeId: 'root',
			fields: 'both',
			matchCase: false,
			wholeWord: false,
			useRegex: false,
		});

		expect(res.hits.map((h) => h.node.id)).toEqual(['child1']);
		expect(res.hits[0].breadcrumb).toEqual(['Proyectos', 'AoniKeep Plan']);
	});

	it('handles invalid regex gracefully without throwing', () => {
		const res = runGlobalSearch(nodes, bodies, new Set(), {
			query: '[invalid',
			scope: 'all',
			rootNodeId: null,
			fields: 'both',
			matchCase: false,
			wholeWord: false,
			useRegex: true,
		});
		expect(res.invalidRegex).toBe(true);
		expect(res.hits).toEqual([]);
	});
});
