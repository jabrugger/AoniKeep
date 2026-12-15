import { describe, expect, it } from 'vitest';
import {
	formatFileSize,
	isSafeExternalUrl,
	isSafeInlinePreviewMime,
	makeAttachmentLink,
	makeNodeLink,
	parseAttachmentLink,
	parseNodeLink,
} from './links.js';

describe('editor links helpers', () => {
	it('builds and parses internal node links', () => {
		const url = makeNodeLink('node-abc-123');
		expect(url).toBe('aonikeep://node/node-abc-123');
		expect(parseNodeLink(url)).toBe('node-abc-123');
		expect(parseNodeLink('https://example.com')).toBeNull();
		expect(parseNodeLink(null)).toBeNull();
	});

	it('builds and parses encrypted attachment links', () => {
		const url = makeAttachmentLink('att-999');
		expect(url).toBe('aonikeep://attachment/att-999');
		expect(parseAttachmentLink(url)).toBe('att-999');
		expect(parseAttachmentLink('aonikeep://node/123')).toBeNull();
	});

	it('formats file sizes cleanly', () => {
		expect(formatFileSize(512)).toBe('512 B');
		expect(formatFileSize(2048)).toBe('2.0 KB');
		expect(formatFileSize(3 * 1024 * 1024)).toBe('3.0 MB');
	});

	it('allows only safe external URL schemes and blocks javascript:/data:/vbscript:', () => {
		expect(isSafeExternalUrl('https://github.com/jabrugger/AoniKeep')).toBe(true);
		expect(isSafeExternalUrl('http://localhost:1420')).toBe(true);
		expect(isSafeExternalUrl('mailto:test@example.com')).toBe(true);
		expect(isSafeExternalUrl('javascript:alert(1)')).toBe(false);
		expect(isSafeExternalUrl('JAVASCRIPT:alert(1)')).toBe(false);
		expect(isSafeExternalUrl('data:text/html,<script>alert(1)</script>')).toBe(false);
		expect(isSafeExternalUrl('vbscript:msgbox(1)')).toBe(false);
		expect(isSafeExternalUrl('')).toBe(false);
	});

	it('blocks scriptable MIME types from same-origin inline blob preview', () => {
		expect(isSafeInlinePreviewMime('image/png')).toBe(true);
		expect(isSafeInlinePreviewMime('application/pdf')).toBe(true);
		expect(isSafeInlinePreviewMime('text/plain; charset=utf-8')).toBe(true);
		expect(isSafeInlinePreviewMime('text/html')).toBe(false);
		expect(isSafeInlinePreviewMime('image/svg+xml')).toBe(false);
		expect(isSafeInlinePreviewMime('application/xhtml+xml')).toBe(false);
		expect(isSafeInlinePreviewMime('text/javascript')).toBe(false);
	});
});
