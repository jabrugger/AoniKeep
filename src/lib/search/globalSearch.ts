import { buildSearchPattern } from '../editor/documentFind.js';
import { getBreadcrumb, getSubtreeIds } from '../tree/treeUtils.js';
import type { NodeMeta } from '../types.js';

export type GlobalSearchScope = 'all' | 'subtree';
export type GlobalSearchFields = 'both' | 'title' | 'content';

export interface GlobalSearchOptions {
	query: string;
	scope: GlobalSearchScope;
	rootNodeId: string | null;
	fields: GlobalSearchFields;
	matchCase: boolean;
	wholeWord: boolean;
	useRegex: boolean;
}

export interface SearchSnippet {
	before: string;
	match: string;
	after: string;
}

export interface GlobalSearchHit {
	node: NodeMeta;
	breadcrumb: string[];
	titleMatch: boolean;
	snippets: SearchSnippet[];
	matchCount: number;
}

export interface GlobalSearchResponse {
	hits: GlobalSearchHit[];
	skippedProtectedCount: number;
	invalidRegex: boolean;
}

const SNIPPET_RADIUS = 42;
const MAX_SNIPPETS_PER_NODE = 3;

function stripMarkdownNoise(text: string): string {
	return text.replace(/!\[([^\]]*)\]\([^)]+\)/g, '$1').replace(/\[([^\]]+)\]\([^)]+\)/g, '$1');
}

function extractSnippets(text: string, pattern: RegExp): { snippets: SearchSnippet[]; count: number } {
	const snippets: SearchSnippet[] = [];
	let count = 0;
	pattern.lastIndex = 0;

	for (const m of text.matchAll(pattern)) {
		if (m[0].length === 0) continue;
		count++;
		if (snippets.length < MAX_SNIPPETS_PER_NODE) {
			const idx = m.index;
			const start = Math.max(0, idx - SNIPPET_RADIUS);
			const end = Math.min(text.length, idx + m[0].length + SNIPPET_RADIUS);
			const before = (start > 0 ? '…' : '') + text.slice(start, idx).replace(/\s+/g, ' ');
			const after =
				text.slice(idx + m[0].length, end).replace(/\s+/g, ' ') + (end < text.length ? '…' : '');
			snippets.push({ before, match: m[0], after });
		}
	}
	return { snippets, count };
}

export function runGlobalSearch(
	nodes: readonly NodeMeta[],
	bodiesById: ReadonlyMap<string, string>,
	unlockedProtectedIds: ReadonlySet<string>,
	options: GlobalSearchOptions,
): GlobalSearchResponse {
	if (!options.query.trim()) {
		return { hits: [], skippedProtectedCount: 0, invalidRegex: false };
	}

	const pattern = buildSearchPattern({
		query: options.query,
		matchCase: options.matchCase,
		wholeWord: options.wholeWord,
		useRegex: options.useRegex,
	});
	if (!pattern) {
		return { hits: [], skippedProtectedCount: 0, invalidRegex: true };
	}

	const allowedIds =
		options.scope === 'subtree' && options.rootNodeId
			? getSubtreeIds(nodes, options.rootNodeId)
			: null;

	const hits: GlobalSearchHit[] = [];
	let skippedProtectedCount = 0;

	const searchTitle = options.fields === 'both' || options.fields === 'title';
	const searchContent = options.fields === 'both' || options.fields === 'content';

	for (const node of nodes) {
		if (node.deletedAt !== null) continue;
		if (allowedIds && !allowedIds.has(node.id)) continue;

		const isProtectedLocked = node.isProtected && !unlockedProtectedIds.has(node.id);
		if (isProtectedLocked && searchContent) {
			skippedProtectedCount++;
		}

		let titleMatch = false;
		let matchCount = 0;
		if (searchTitle) {
			pattern.lastIndex = 0;
			const titleMatches = Array.from(node.title.matchAll(pattern)).filter((m) => m[0].length > 0);
			if (titleMatches.length > 0) {
				titleMatch = true;
				matchCount += titleMatches.length;
			}
		}

		let snippets: SearchSnippet[] = [];
		if (searchContent && !isProtectedLocked) {
			const rawContent = bodiesById.get(node.id) ?? '';
			if (rawContent) {
				const clean = stripMarkdownNoise(rawContent);
				const extracted = extractSnippets(clean, pattern);
				snippets = extracted.snippets;
				matchCount += extracted.count;
			}
		}

		if (matchCount > 0) {
			const breadcrumb = getBreadcrumb(nodes, node.id).map((n) => n.title || 'Sin título');
			hits.push({ node, breadcrumb, titleMatch, snippets, matchCount });
		}
	}

	// Title matches rank first, then higher match count.
	hits.sort((a, b) => Number(b.titleMatch) - Number(a.titleMatch) || b.matchCount - a.matchCount);

	return { hits, skippedProtectedCount, invalidRegex: false };
}
