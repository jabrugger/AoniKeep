import type { NodeMeta, SortMode } from '../types.js';

export interface FlatTreeItem {
	node: NodeMeta;
	depth: number;
	hasChildren: boolean;
	isExpanded: boolean;
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

export function compareNodes(a: NodeMeta, b: NodeMeta, sortMode: SortMode): number {
	if (sortMode === 'alpha-asc') {
		return collator.compare(a.title, b.title) || a.order - b.order;
	}
	if (sortMode === 'alpha-desc') {
		return collator.compare(b.title, a.title) || a.order - b.order;
	}
	return a.order - b.order || a.createdAt - b.createdAt;
}

export function buildChildrenMap(
	nodes: readonly NodeMeta[],
	sortMode: SortMode = 'manual',
): Map<string | null, NodeMeta[]> {
	const map = new Map<string | null, NodeMeta[]>();
	const byId = new Map<string, NodeMeta>();
	for (const node of nodes) {
		if (node.deletedAt === null) byId.set(node.id, node);
	}

	// Detect parent cycles (e.g. X -> Y on device A, Y -> X on device B) so no node can ever vanish.
	const brokenToRoot = new Set<string>();
	for (const node of byId.values()) {
		const seen = new Set<string>([node.id]);
		let currParent = node.parentId;
		while (currParent && byId.has(currParent)) {
			if (seen.has(currParent)) {
				// Break cycle deterministically at the lowest-id node in the cycle.
				let minId = currParent;
				for (const id of seen) {
					if (id < minId) minId = id;
				}
				brokenToRoot.add(minId);
				break;
			}
			seen.add(currParent);
			currParent = byId.get(currParent)!.parentId;
		}
	}

	for (const node of byId.values()) {
		const parentKey =
			!brokenToRoot.has(node.id) && node.parentId && byId.has(node.parentId)
				? node.parentId
				: null;
		let list = map.get(parentKey);
		if (!list) {
			list = [];
			map.set(parentKey, list);
		}
		list.push(node);
	}

	for (const list of map.values()) {
		list.sort((a, b) => compareNodes(a, b, sortMode));
	}

	return map;
}

export function flattenVisibleTree(
	nodes: readonly NodeMeta[],
	expandedIds: ReadonlySet<string>,
	sortMode: SortMode = 'manual',
): FlatTreeItem[] {
	const childrenMap = buildChildrenMap(nodes, sortMode);
	const result: FlatTreeItem[] = [];

	const visit = (parentId: string | null, depth: number) => {
		const children = childrenMap.get(parentId);
		if (!children) return;
		for (const node of children) {
			const grandChildren = childrenMap.get(node.id);
			const hasChildren = Boolean(grandChildren && grandChildren.length > 0);
			const isExpanded = hasChildren && expandedIds.has(node.id);
			result.push({ node, depth, hasChildren, isExpanded });
			if (isExpanded) {
				visit(node.id, depth + 1);
			}
		}
	};

	visit(null, 0);
	return result;
}

export function getSubtreeIds(nodes: readonly NodeMeta[], rootId: string): Set<string> {
	const childrenMap = buildChildrenMap(nodes, 'manual');
	const ids = new Set<string>();
	const stack = [rootId];
	while (stack.length > 0) {
		const id = stack.pop()!;
		if (ids.has(id)) continue;
		ids.add(id);
		const children = childrenMap.get(id);
		if (children) {
			for (const child of children) stack.push(child.id);
		}
	}
	return ids;
}

export function canMoveNode(
	nodes: readonly NodeMeta[],
	nodeId: string,
	targetParentId: string | null,
): boolean {
	if (targetParentId === null) return true;
	if (nodeId === targetParentId) return false;
	const subtree = getSubtreeIds(nodes, nodeId);
	return !subtree.has(targetParentId);
}

export function computeMoveUpdates(
	nodes: readonly NodeMeta[],
	nodeId: string,
	targetParentId: string | null,
	targetIndex: number,
	now = Date.now(),
): NodeMeta[] {
	if (!canMoveNode(nodes, nodeId, targetParentId)) return [];
	const moving = nodes.find((n) => n.id === nodeId && n.deletedAt === null);
	if (!moving) return [];

	const siblings = nodes
		.filter((n) => n.deletedAt === null && n.parentId === targetParentId && n.id !== nodeId)
		.sort((a, b) => compareNodes(a, b, 'manual'));

	const clampedIndex = Math.max(0, Math.min(targetIndex, siblings.length));
	siblings.splice(clampedIndex, 0, { ...moving, parentId: targetParentId });

	const updated: NodeMeta[] = [];
	for (let i = 0; i < siblings.length; i++) {
		const item = siblings[i];
		const original = nodes.find((n) => n.id === item.id)!;
		if (original.parentId !== targetParentId || original.order !== i) {
			updated.push({
				...original,
				parentId: targetParentId,
				order: i,
				updatedAt: now,
				rev: original.rev + 1,
			});
		}
	}
	return updated;
}

export function getBreadcrumb(nodes: readonly NodeMeta[], nodeId: string): NodeMeta[] {
	const byId = new Map<string, NodeMeta>();
	for (const node of nodes) {
		if (node.deletedAt === null) byId.set(node.id, node);
	}
	const trail: NodeMeta[] = [];
	const visited = new Set<string>();
	let current = byId.get(nodeId);
	while (current && !visited.has(current.id)) {
		visited.add(current.id);
		trail.push(current);
		current = current.parentId ? byId.get(current.parentId) : undefined;
	}
	return trail.reverse();
}
