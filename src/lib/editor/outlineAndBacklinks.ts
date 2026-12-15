import type { NodeMeta } from '../types.js';
import { NODE_LINK_PREFIX } from './links.js';

export interface TocHeading {
	/** 0-based index among all h1-h4 headings in document order */
	index: number;
	level: 1 | 2 | 3 | 4;
	text: string;
}

export interface BacklinkHit {
	node: NodeMeta;
	snippet: string;
}

function stripInlineMarkdown(raw: string): string {
	return raw
		.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
		.replace(/`([^`]+)`/g, '$1')
		.replace(/(\*\*|__)(.*?)\1/g, '$2')
		.replace(/(\*|_)(.*?)\1/g, '$2')
		.replace(/~~(.*?)~~/g, '$1')
		.replace(/\s+#+\s*$/, '')
		.trim();
}

/**
 * Extracts ATX headings (H1-H4) from a Markdown string, ignoring fenced code blocks.
 */
export function extractHeadings(markdown: string): TocHeading[] {
	if (!markdown) return [];
	const lines = markdown.split(/\r?\n/);
	const headings: TocHeading[] = [];
	let inFence = false;
	let fenceChar = '';

	for (const line of lines) {
		const fenceMatch = /^\s*(`{3,}|~{3,})/.exec(line);
		if (fenceMatch) {
			const marker = fenceMatch[1][0];
			if (!inFence) {
				inFence = true;
				fenceChar = marker;
			} else if (marker === fenceChar) {
				inFence = false;
				fenceChar = '';
			}
			continue;
		}
		if (inFence) continue;

		const hMatch = /^(#{1,4})\s+(.+?)\s*$/.exec(line);
		if (hMatch) {
			const level = hMatch[1].length as 1 | 2 | 3 | 4;
			const text = stripInlineMarkdown(hMatch[2]);
			if (text) {
				headings.push({
					index: headings.length,
					level,
					text,
				});
			}
		}
	}
	return headings;
}

/**
 * Extracts all unique internal node IDs referenced via `aonikeep://node/<id>` in markdown.
 */
export function extractLinkedNodeIds(markdown: string): string[] {
	if (!markdown || !markdown.includes(NODE_LINK_PREFIX)) return [];
	const regex = /aonikeep:\/\/node\/([^\s)"'<>]+)/g;
	const ids = new Set<string>();
	let match: RegExpExecArray | null;
	while ((match = regex.exec(markdown)) !== null) {
		try {
			const decoded = decodeURIComponent(match[1]);
			if (decoded) ids.add(decoded);
		} catch {
			// Ignore malformed percent-encoding
		}
	}
	return Array.from(ids);
}

function buildLinkSnippet(markdown: string, targetToken: string): string {
	const lines = markdown.split(/\r?\n/);
	for (const line of lines) {
		if (line.includes(targetToken)) {
			const cleaned = stripInlineMarkdown(line).replace(/\s+/g, ' ').trim();
			if (cleaned.length <= 120) return cleaned;
			return `${cleaned.slice(0, 117)}…`;
		}
	}
	return '';
}

/**
 * Finds all active nodes whose decrypted body links to `targetNodeId`.
 */
export function findBacklinks(
	targetNodeId: string,
	nodes: readonly NodeMeta[],
	bodies: ReadonlyMap<string, string>,
): BacklinkHit[] {
	const encodedToken = `${NODE_LINK_PREFIX}${encodeURIComponent(targetNodeId)}`;
	const rawToken = `${NODE_LINK_PREFIX}${targetNodeId}`;
	const hits: BacklinkHit[] = [];

	for (const node of nodes) {
		if (node.deletedAt !== null || node.id === targetNodeId) continue;
		const content = bodies.get(node.id);
		if (!content) continue;
		const linkedIds = extractLinkedNodeIds(content);
		if (!linkedIds.includes(targetNodeId)) continue;
		const token = content.includes(encodedToken) ? encodedToken : rawToken;
		hits.push({
			node,
			snippet: buildLinkSnippet(content, token),
		});
	}

	return hits.sort((a, b) => a.node.title.localeCompare(b.node.title));
}
