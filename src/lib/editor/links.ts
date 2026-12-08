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

export function formatFileSize(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
