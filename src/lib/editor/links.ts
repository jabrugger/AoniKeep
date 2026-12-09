export const NODE_LINK_PREFIX = 'aonikeep://node/';
export const ATTACHMENT_LINK_PREFIX = 'aonikeep://attachment/';

export function makeNodeLink(nodeId: string): string {
	return `${NODE_LINK_PREFIX}${encodeURIComponent(nodeId)}`;
}

export function parseNodeLink(href: string | null | undefined): string | null {
	if (!href || !href.startsWith(NODE_LINK_PREFIX)) return null;
	const raw = href.slice(NODE_LINK_PREFIX.length);
	return raw ? decodeURIComponent(raw) : null;
}

export function makeAttachmentLink(attachmentId: string): string {
	return `${ATTACHMENT_LINK_PREFIX}${encodeURIComponent(attachmentId)}`;
}

export function parseAttachmentLink(href: string | null | undefined): string | null {
	if (!href || !href.startsWith(ATTACHMENT_LINK_PREFIX)) return null;
	const raw = href.slice(ATTACHMENT_LINK_PREFIX.length);
	return raw ? decodeURIComponent(raw) : null;
}

/**
 * Allows only safe external URL schemes (http, https, mailto).
 * Blocks `javascript:`, `vbscript:`, `data:`, etc. against XSS.
 */
export function isSafeExternalUrl(href: string | null | undefined): boolean {
	if (!href) return false;
	const trimmed = href.trim();
	if (!trimmed) return false;
	try {
		const parsed = new URL(trimmed);
		return parsed.protocol === 'https:' || parsed.protocol === 'http:' || parsed.protocol === 'mailto:';
	} catch {
		return false;
	}
}

export function formatFileSize(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
