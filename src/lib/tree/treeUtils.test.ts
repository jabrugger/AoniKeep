import { describe, expect, it } from 'vitest';
import type { NodeMeta } from '../types.js';
import {
	canMoveNode,
	computeMoveUpdates,
	flattenVisibleTree,
	getBreadcrumb,
	getSubtreeIds,
} from './treeUtils.js';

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

describe('treeUtils', () => {
	const sample: NodeMeta[] = [
		makeNode({ id: 'b', title: 'Beta', order: 1 }),
		makeNode({ id: 'a', title: 'Alfa', order: 0 }),
		makeNode({ id: 'a1', title: 'Sub 1', parentId: 'a', order: 0 }),
		makeNode({ id: 'a2', title: 'Sub 2', parentId: 'a', order: 1 }),
		makeNode({ id: 'a1x', title: 'Nieto', parentId: 'a1', order: 0 }),
	];

	it('flattens only expanded branches and respects manual/alpha sort modes', () => {
		const collapsed = flattenVisibleTree(sample, new Set(), 'manual');
		expect(collapsed.map((i) => i.node.id)).toEqual(['a', 'b']);
		expect(collapsed[0].hasChildren).toBe(true);
		expect(collapsed[0].isExpanded).toBe(false);

		const expanded = flattenVisibleTree(sample, new Set(['a', 'a1']), 'manual');
		expect(expanded.map((i) => `${i.depth}:${i.node.id}`)).toEqual([
			'0:a',
			'1:a1',
			'2:a1x',
			'1:a2',
			'0:b',
		]);

		const alphaDesc = flattenVisibleTree(sample, new Set(), 'alpha-desc');
		expect(alphaDesc.map((i) => i.node.id)).toEqual(['b', 'a']);
	});

	it('prevents cycles when moving nodes into their own descendants', () => {
		expect(canMoveNode(sample, 'a', 'a1x')).toBe(false);
		expect(canMoveNode(sample, 'a', 'a')).toBe(false);
		expect(canMoveNode(sample, 'a', 'b')).toBe(true);
		expect(canMoveNode(sample, 'a1x', null)).toBe(true);
	});

	it('computes subtree ids and breadcrumbs accurately', () => {
		expect(Array.from(getSubtreeIds(sample, 'a')).sort()).toEqual(['a', 'a1', 'a1x', 'a2']);
		expect(getBreadcrumb(sample, 'a1x').map((n) => n.id)).toEqual(['a', 'a1', 'a1x']);
	});

	it('computes minimal reorder updates when moving a node', () => {
		const updates = computeMoveUpdates(sample, 'b', 'a', 0, 2000);
		const byId = new Map(updates.map((u) => [u.id, u]));
		expect(byId.get('b')?.parentId).toBe('a');
		expect(byId.get('b')?.order).toBe(0);
		expect(byId.get('a1')?.order).toBe(1);
		expect(byId.get('a2')?.order).toBe(2);
	});

	it('breaks cross-device parent cycles (X->Y and Y->X) so no node disappears (Bug 4)', () => {
		const cyclic: NodeMeta[] = [
			makeNode({ id: 'x', title: 'Nodo X', parentId: 'y', order: 0 }),
			makeNode({ id: 'y', title: 'Nodo Y', parentId: 'x', order: 1 }),
		];
		const flat = flattenVisibleTree(cyclic, new Set(['x', 'y']), 'manual');
		const ids = flat.map((i) => i.node.id).sort();
		expect(ids).toEqual(['x', 'y']);
	});
});
