import { isTauriDesktop } from './googleAuth.js';
import type { RemoteFileMeta, SyncAdapter } from './types.js';

const ALLOWED_SUBDIRS = ['nodes', 'blobs', 'calendar'] as const;
const MAX_STEM_LEN = 160;
const PROPFIND_BODY =
	'<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/><d:getetag/><d:getcontentlength/><d:getlastmodified/></d:prop></d:propfind>';

export type WebDavDirPrefix = '' | 'nodes' | 'blobs' | 'calendar';

export function validateSyncRelPath(relPath: string): boolean {
	if (relPath === 'vault.meta.json') return true;
	if (relPath.includes('\\') || relPath.includes('\0') || relPath.includes('..')) return false;
	const parts = relPath.split('/');
	if (parts.length !== 2) return false;
	const [dir, file] = parts;
	if (!(ALLOWED_SUBDIRS as readonly string[]).includes(dir)) return false;
	if (!file || file.startsWith('.') || file.includes('.sync-conflict-') || !file.endsWith('.enc')) {
		return false;
	}
	const stem = file.slice(0, -4);
	if (!stem || stem.length > MAX_STEM_LEN) return false;
	return /^[A-Za-z0-9_-]+$/.test(stem);
}

export function normalizeWebDavUrl(
	baseUrl: string,
	basePath: string,
	relPath?: string,
): string {
	let parsed: URL;
	try {
		parsed = new URL(baseUrl.trim());
	} catch {
		throw new Error('URL de servidor WebDAV inválida.');
	}
	if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
		throw new Error('La URL WebDAV debe comenzar con https:// o http://.');
	}

	const segments: string[] = parsed.pathname
		.split('/')
		.filter((s) => s.length > 0)
		.map((s) => {
			try {
				return decodeURIComponent(s);
			} catch {
				return s;
			}
		});

	for (const rawSeg of basePath.replaceAll('\\', '/').split('/')) {
		const seg = rawSeg.trim();
		if (!seg) continue;
		if (seg === '.' || seg === '..') {
			throw new Error("La subcarpeta WebDAV no puede contener '.' ni '..'.");
		}
		segments.push(seg);
	}

	if (relPath !== undefined) {
		if (!validateSyncRelPath(relPath)) {
			throw new Error('Ruta de sincronización WebDAV inválida.');
		}
		for (const seg of relPath.split('/')) {
			segments.push(seg);
		}
	}

	parsed.search = '';
	parsed.hash = '';
	parsed.pathname = '/' + segments.map((s) => encodeURIComponent(s)).join('/');
	return parsed.toString();
}

function ensureTrailingSlash(url: string): string {
	return url.endsWith('/') ? url : `${url}/`;
}

function xmlUnescapeBasic(value: string): string {
	return value
		.replaceAll('&amp;', '&')
		.replaceAll('&quot;', '"')
		.replaceAll('&apos;', "'")
		.replaceAll('&lt;', '<')
		.replaceAll('&gt;', '>');
}

function findTagValue(block: string, tagLocal: string): string | null {
	const needle = tagLocal.toLowerCase();
	const openRe = new RegExp(`<(?:[a-z0-9_-]+:)?${needle}(?:\\s[^>]*)?>`, 'i');
	const match = openRe.exec(block);
	if (!match) return null;
	if (match[0].endsWith('/>')) return '';
	const start = match.index + match[0].length;
	const closeRe = new RegExp(`</(?:[a-z0-9_-]+:)?${needle}\\s*>`, 'i');
	const closeMatch = closeRe.exec(block.slice(start));
	if (!closeMatch) return null;
	return block.slice(start, start + closeMatch.index).trim();
}

function splitResponseBlocks(xml: string): string[] {
	const blocks: string[] = [];
	const openRe = /<(?:[a-z0-9_-]+:)?response(?:\s[^>]*)?>/gi;
	const closeRe = /<\/(?:[a-z0-9_-]+:)?response\s*>/gi;

	let pos = 0;
	while (pos < xml.length) {
		openRe.lastIndex = pos;
		const openMatch = openRe.exec(xml);
		if (!openMatch) break;
		const contentStart = openMatch.index + openMatch[0].length;
		closeRe.lastIndex = contentStart;
		const closeMatch = closeRe.exec(xml);
		if (!closeMatch) break;
		blocks.push(xml.slice(contentStart, closeMatch.index));
		pos = closeMatch.index + closeMatch[0].length;
	}
	return blocks;
}

export function parseWebDavPropfindXml(
	xml: string,
	dirPrefix: WebDavDirPrefix,
): RemoteFileMeta[] {
	const out: RemoteFileMeta[] = [];
	for (const block of splitResponseBlocks(xml)) {
		const rt = findTagValue(block, 'resourcetype');
		if (rt && /collection/i.test(rt)) continue;

		const rawHref = findTagValue(block, 'href');
		if (!rawHref) continue;
		const href = xmlUnescapeBasic(rawHref);
		let hrefPath = href;
		try {
			hrefPath = new URL(href).pathname;
		} catch {
			hrefPath = href.split('?')[0] ?? href;
		}
		if (hrefPath.endsWith('/')) continue;

		const rawSegments = hrefPath.split('/').filter((s) => s.length > 0);
		if (rawSegments.length === 0) continue;
		const lastRaw = rawSegments[rawSegments.length - 1];
		let fileName = lastRaw;
		try {
			fileName = decodeURIComponent(lastRaw);
		} catch {
			fileName = lastRaw;
		}

		const relPath = dirPrefix ? `${dirPrefix}/${fileName}` : fileName;
		if (!validateSyncRelPath(relPath)) continue;

		const rawEtag = findTagValue(block, 'getetag');
		const etag = rawEtag
			? xmlUnescapeBasic(rawEtag)
					.trim()
					.replace(/^W\//i, '')
					.replace(/^"|"$/g, '')
			: undefined;

		const rawSize = findTagValue(block, 'getcontentlength');
		const parsedSize = rawSize ? Number.parseInt(rawSize.trim(), 10) : NaN;
		const size = Number.isFinite(parsedSize) && parsedSize >= 0 ? parsedSize : undefined;

		const rawModified = findTagValue(block, 'getlastmodified');
		const parsedModified = rawModified ? Date.parse(rawModified.trim()) : NaN;
		const updatedAt = Number.isFinite(parsedModified) ? parsedModified : 0;

		out.push({
			path: relPath,
			updatedAt,
			...(size !== undefined ? { size } : {}),
			...(etag ? { etag } : {}),
		});
	}
	return out;
}

function encodeBasicAuth(username: string, password: string): string {
	const bytes = new TextEncoder().encode(`${username}:${password}`);
	let binary = '';
	for (let i = 0; i < bytes.length; i++) {
		binary += String.fromCharCode(bytes[i]);
	}
	return `Basic ${btoa(binary)}`;
}

// --- Desktop OS Keyring Helpers (no-op / false on Web) ---

export async function saveWebDavCredentials(
	containerId: string,
	password: string,
): Promise<void> {
	if (!isTauriDesktop()) return;
	const { invoke } = await import('@tauri-apps/api/core');
	await invoke('webdav_save_credentials', { containerId, password });
}

export async function hasWebDavCredentials(containerId: string): Promise<boolean> {
	if (!isTauriDesktop()) return false;
	const { invoke } = await import('@tauri-apps/api/core');
	return invoke<boolean>('webdav_has_credentials', { containerId });
}

export async function clearWebDavCredentials(containerId: string): Promise<void> {
	if (!isTauriDesktop()) return;
	const { invoke } = await import('@tauri-apps/api/core');
	await invoke('webdav_clear_credentials', { containerId }).catch(() => {});
}

export async function moveWebDavCredentials(
	fromContainerId: string,
	toContainerId: string,
): Promise<boolean> {
	if (!isTauriDesktop()) return false;
	const { invoke } = await import('@tauri-apps/api/core');
	return invoke<boolean>('webdav_move_credentials', { fromContainerId, toContainerId });
}

export interface WebDavAdapterOptions {
	baseUrl: string;
	basePath: string;
	username: string;
	containerId: string;
	password?: string | null;
	connected?: boolean;
	fetchFn?: typeof fetch;
	forceWebFetch?: boolean;
}

export class WebDavAdapter implements SyncAdapter {
	readonly kind = 'webdav' as const;

	private baseUrl: string;
	private basePath: string;
	private username: string;
	private containerId: string;
	private memoryPassword: string | null;
	private connected: boolean;
	private fetchFn: typeof fetch;
	private forceWebFetch: boolean;

	constructor(options: WebDavAdapterOptions) {
		this.baseUrl = options.baseUrl.trim();
		this.basePath = options.basePath.trim();
		this.username = options.username.trim();
		this.containerId = options.containerId;
		this.memoryPassword = options.password ?? null;
		this.connected = options.connected ?? Boolean(this.baseUrl);
		this.fetchFn = options.fetchFn ?? ((input, init) => globalThis.fetch(input, init));
		this.forceWebFetch = Boolean(options.forceWebFetch);
	}

	private usesDesktopBackend(): boolean {
		return isTauriDesktop() && !this.forceWebFetch;
	}

	updateConfig(patch: { baseUrl?: string; basePath?: string; username?: string }): void {
		if (patch.baseUrl !== undefined) this.baseUrl = patch.baseUrl.trim();
		if (patch.basePath !== undefined) this.basePath = patch.basePath.trim();
		if (patch.username !== undefined) this.username = patch.username.trim();
	}

	setPassword(password: string | null): void {
		this.memoryPassword = password;
	}

	setConnected(connected: boolean): void {
		this.connected = connected;
	}

	wipeCredentials(): void {
		this.memoryPassword = null;
		this.connected = false;
	}

	isConnected(): boolean {
		if (!this.connected || !this.baseUrl) return false;
		if (this.usesDesktopBackend()) return true;
		return Boolean(this.memoryPassword);
	}

	private mapWebError(err: unknown, context: string): Error {
		if (err instanceof Error) {
			if (/Failed to fetch|NetworkError|Load failed|CORS/i.test(err.message)) {
				return new Error(
					`Error de red o CORS al conectar con WebDAV (${context}). Si tu servidor WebDAV no habilita CORS para navegadores, usá AoniKeep para escritorio Windows.`,
				);
			}
			return err;
		}
		return new Error(`Error WebDAV durante ${context}.`);
	}

	private handleAuthFailure(status: number, rawMessage?: string): never {
		if (status === 401 || status === 403 || /Autenticación WebDAV rechazada/i.test(rawMessage ?? '')) {
			this.connected = false;
			throw new Error(
				rawMessage ||
					`Autenticación WebDAV rechazada (${status}). La sesión venció o las credenciales no son válidas.`,
			);
		}
		throw new Error(rawMessage || `Error WebDAV (HTTP ${status}).`);
	}

	private desktopArgs() {
		return {
			baseUrl: this.baseUrl,
			basePath: this.basePath,
			username: this.username,
			containerId: this.containerId,
			passwordOverride: this.memoryPassword || null,
		};
	}

	private authHeader(): string {
		if (!this.memoryPassword) {
			this.connected = false;
			throw new Error('La sesión WebDAV no está activa. Reconectá con tu contraseña.');
		}
		return encodeBasicAuth(this.username, this.memoryPassword);
	}

	private async webRequest(
		url: string,
		init: RequestInit,
		context: string,
	): Promise<Response> {
		try {
			return await this.fetchFn(url, init);
		} catch (err) {
			throw this.mapWebError(err, context);
		}
	}

	private async webMkcolIfNeeded(subdir?: string): Promise<void> {
		const auth = this.authHeader();
		const segments = this.basePath
			.replaceAll('\\', '/')
			.split('/')
			.map((s) => s.trim())
			.filter(Boolean);
		if (subdir) segments.push(subdir);

		let partial = '';
		for (const seg of segments) {
			if (seg === '.' || seg === '..') {
				throw new Error("La subcarpeta WebDAV no puede contener '.' ni '..'.");
			}
			partial = partial ? `${partial}/${seg}` : seg;
			const dirUrl = ensureTrailingSlash(normalizeWebDavUrl(this.baseUrl, partial));
			const resp = await this.webRequest(
				dirUrl,
				{
					method: 'MKCOL',
					headers: { Authorization: auth },
				},
				'MKCOL',
			);
			if (resp.ok || resp.status === 405 || resp.status === 301) continue;
			if (resp.status === 401 || resp.status === 403) {
				this.handleAuthFailure(resp.status);
			}
		}
	}

	async testConnection(): Promise<void> {
		if (!this.baseUrl) throw new Error('Ingresá la URL del servidor WebDAV.');
		if (!this.username) throw new Error('Ingresá el usuario WebDAV.');

		if (this.usesDesktopBackend()) {
			const { invoke } = await import('@tauri-apps/api/core');
			try {
				await invoke<boolean>('webdav_test_connection', this.desktopArgs());
			} catch (err) {
				const msg = err instanceof Error ? err.message : String(err);
				if (/Autenticación WebDAV rechazada|sesión WebDAV venció/i.test(msg)) {
					this.connected = false;
				}
				throw new Error(msg);
			}
			return;
		}

		const auth = this.authHeader();
		const url = ensureTrailingSlash(normalizeWebDavUrl(this.baseUrl, ''));
		const resp = await this.webRequest(
			url,
			{
				method: 'PROPFIND',
				headers: {
					Authorization: auth,
					Depth: '0',
					'Content-Type': 'application/xml; charset=utf-8',
				},
				body: '<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/></d:prop></d:propfind>',
			},
			'verificación',
		);
		if (!resp.ok && resp.status !== 207) {
			this.handleAuthFailure(resp.status);
		}
	}

	private async webPropfindDir(subdir: WebDavDirPrefix): Promise<RemoteFileMeta[]> {
		const auth = this.authHeader();
		const combined = subdir
			? this.basePath
				? `${this.basePath.replace(/\/+$/, '')}/${subdir}`
				: subdir
			: this.basePath;
		const url = ensureTrailingSlash(normalizeWebDavUrl(this.baseUrl, combined));
		const resp = await this.webRequest(
			url,
			{
				method: 'PROPFIND',
				headers: {
					Authorization: auth,
					Depth: '1',
					'Content-Type': 'application/xml; charset=utf-8',
				},
				body: PROPFIND_BODY,
			},
			'PROPFIND',
		);
		if (resp.status === 404) return [];
		if (!resp.ok && resp.status !== 207) {
			this.handleAuthFailure(resp.status);
		}
		const xml = await resp.text();
		return parseWebDavPropfindXml(xml, subdir);
	}

	async listFiles(): Promise<RemoteFileMeta[]> {
		if (!this.isConnected()) {
			throw new Error('WebDAV no está conectado.');
		}
		if (this.usesDesktopBackend()) {
			const { invoke } = await import('@tauri-apps/api/core');
			try {
				return await invoke<RemoteFileMeta[]>('webdav_list', this.desktopArgs());
			} catch (err) {
				const msg = err instanceof Error ? err.message : String(err);
				if (/Autenticación WebDAV rechazada|sesión WebDAV venció/i.test(msg)) {
					this.connected = false;
				}
				throw new Error(msg);
			}
		}

		const seen = new Set<string>();
		const results: RemoteFileMeta[] = [];
		const dirs: WebDavDirPrefix[] = ['', ...ALLOWED_SUBDIRS];
		for (const dir of dirs) {
			const items = await this.webPropfindDir(dir);
			for (const item of items) {
				if (!seen.has(item.path)) {
					seen.add(item.path);
					results.push(item);
				}
			}
		}
		results.sort((a, b) => a.path.localeCompare(b.path));
		return results;
	}

	async getText(path: string): Promise<string | null> {
		if (!this.isConnected()) {
			throw new Error('WebDAV no está conectado.');
		}
		if (this.usesDesktopBackend()) {
			const { invoke } = await import('@tauri-apps/api/core');
			try {
				return await invoke<string | null>('webdav_get_text', {
					...this.desktopArgs(),
					relPath: path,
				});
			} catch (err) {
				const msg = err instanceof Error ? err.message : String(err);
				if (/Autenticación WebDAV rechazada|sesión WebDAV venció/i.test(msg)) {
					this.connected = false;
				}
				throw new Error(msg);
			}
		}

		const auth = this.authHeader();
		const url = normalizeWebDavUrl(this.baseUrl, this.basePath, path);
		const resp = await this.webRequest(
			url,
			{ method: 'GET', headers: { Authorization: auth } },
			`GET ${path}`,
		);
		if (resp.status === 404) return null;
		if (!resp.ok) {
			this.handleAuthFailure(resp.status);
		}
		return resp.text();
	}

	async putText(path: string, content: string): Promise<void> {
		if (!this.isConnected()) {
			throw new Error('WebDAV no está conectado.');
		}
		if (this.usesDesktopBackend()) {
			const { invoke } = await import('@tauri-apps/api/core');
			try {
				await invoke('webdav_put_text', {
					...this.desktopArgs(),
					relPath: path,
					content,
				});
				return;
			} catch (err) {
				const msg = err instanceof Error ? err.message : String(err);
				if (/Autenticación WebDAV rechazada|sesión WebDAV venció/i.test(msg)) {
					this.connected = false;
				}
				throw new Error(msg);
			}
		}

		const auth = this.authHeader();
		const url = normalizeWebDavUrl(this.baseUrl, this.basePath, path);
		const doPut = () =>
			this.webRequest(
				url,
				{
					method: 'PUT',
					headers: {
						Authorization: auth,
						'Content-Type': 'application/json; charset=utf-8',
					},
					body: content,
				},
				`PUT ${path}`,
			);

		let resp = await doPut();
		if (resp.status === 404 || resp.status === 409) {
			const slashIdx = path.indexOf('/');
			const subdir = slashIdx >= 0 ? path.slice(0, slashIdx) : undefined;
			await this.webMkcolIfNeeded(subdir);
			resp = await doPut();
		}
		if (!resp.ok) {
			this.handleAuthFailure(resp.status);
		}
	}

	async getBytes(path: string): Promise<Uint8Array<ArrayBuffer> | null> {
		const text = await this.getText(path);
		if (text === null) return null;
		const encoded = new TextEncoder().encode(text);
		const copy = new Uint8Array(new ArrayBuffer(encoded.byteLength));
		copy.set(encoded);
		return copy;
	}

	async putBytes(path: string, data: Uint8Array<ArrayBuffer>): Promise<void> {
		const text = new TextDecoder().decode(data);
		await this.putText(path, text);
	}

	async deleteFile(path: string): Promise<void> {
		if (!this.isConnected()) {
			throw new Error('WebDAV no está conectado.');
		}
		if (this.usesDesktopBackend()) {
			const { invoke } = await import('@tauri-apps/api/core');
			try {
				await invoke('webdav_delete', {
					...this.desktopArgs(),
					relPath: path,
				});
				return;
			} catch (err) {
				const msg = err instanceof Error ? err.message : String(err);
				if (/Autenticación WebDAV rechazada|sesión WebDAV venció/i.test(msg)) {
					this.connected = false;
				}
				throw new Error(msg);
			}
		}

		const auth = this.authHeader();
		const url = normalizeWebDavUrl(this.baseUrl, this.basePath, path);
		const resp = await this.webRequest(
			url,
			{ method: 'DELETE', headers: { Authorization: auth } },
			`DELETE ${path}`,
		);
		if (resp.status === 404 || resp.ok) return;
		this.handleAuthFailure(resp.status);
	}
}
