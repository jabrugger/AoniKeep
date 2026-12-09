import type { GoogleDriveSpace, RemoteFileMeta, SyncAdapter } from './types.js';

const DRIVE_API = 'https://www.googleapis.com/drive/v3';
const DRIVE_UPLOAD_API = 'https://www.googleapis.com/upload/drive/v3';
const SCOPE_DRIVE_FILE = 'https://www.googleapis.com/auth/drive.file';
const SCOPE_APP_DATA = 'https://www.googleapis.com/auth/drive.appdata';
const FOLDER_MIME = 'application/vnd.google-apps.folder';

function pathToDriveName(path: string): string {
	return path.replaceAll('/', '__');
}

function driveNameToPath(name: string): string {
	return name.replaceAll('__', '/');
}

function escapeDriveQuery(val: string): string {
	return val.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

interface DriveFileEntry {
	id: string;
	name: string;
	modifiedTime?: string;
	size?: string;
	md5Checksum?: string;
}

/**
 * Loads Google Identity Services (GIS) lazily and requests an OAuth 2.0 access token
 * scoped strictly to `drive.file` (files created by AoniKeep).
 */
export async function requestGoogleDriveToken(
	clientId: string,
	space: GoogleDriveSpace = 'appDataFolder',
): Promise<string> {
	if (!clientId.trim()) {
		throw new Error('Configurá tu Google OAuth Client ID primero.');
	}

	await ensureGisLoaded();

	const scope = space === 'appDataFolder' ? SCOPE_APP_DATA : SCOPE_DRIVE_FILE;

	return new Promise<string>((resolve, reject) => {
		const googleObj = (
			window as unknown as {
				google?: {
					accounts?: {
						oauth2?: {
							initTokenClient: (cfg: {
								client_id: string;
								scope: string;
								callback: (resp: { access_token?: string; error?: string }) => void;
							}) => { requestAccessToken: (opts?: { prompt?: string }) => void };
						};
					};
				};
			}
		).google;

		const oauth2 = googleObj?.accounts?.oauth2;
		if (!oauth2) {
			reject(new Error('No se pudo cargar Google Identity Services.'));
			return;
		}

		const client = oauth2.initTokenClient({
			client_id: clientId.trim(),
			scope,
			callback: (resp) => {
				if (resp.error || !resp.access_token) {
					reject(new Error(resp.error || 'Autorización de Google cancelada.'));
					return;
				}
				resolve(resp.access_token);
			},
		});
		client.requestAccessToken({ prompt: 'select_account' });
	});
}

function ensureGisLoaded(): Promise<void> {
	if (typeof window === 'undefined') return Promise.reject(new Error('No hay entorno de navegador'));
	if ((window as unknown as { google?: { accounts?: { oauth2?: unknown } } }).google?.accounts?.oauth2) {
		return Promise.resolve();
	}
	return new Promise((resolve, reject) => {
		const existing = document.querySelector<HTMLScriptElement>('script[data-aonikeep-gis="1"]');
		if (existing) {
			existing.addEventListener('load', () => resolve(), { once: true });
			existing.addEventListener('error', () => reject(new Error('Error cargando Google OAuth')), {
				once: true,
			});
			return;
		}
		const script = document.createElement('script');
		script.src = 'https://accounts.google.com/gsi/client';
		script.async = true;
		script.defer = true;
		script.dataset.aonikeepGis = '1';
		script.onload = () => resolve();
		script.onerror = () => reject(new Error('No se pudo cargar https://accounts.google.com/gsi/client'));
		document.head.appendChild(script);
	});
}

export class GoogleDriveAdapter implements SyncAdapter {
	readonly kind = 'google-drive' as const;

	private accessToken: string | null = null;
	private folderName: string;
	private space: GoogleDriveSpace;
	private folderId: string | null = null;
	private fileIdByPath = new Map<string, string>();

	constructor(
		folderName: string,
		accessToken?: string | null,
		space: GoogleDriveSpace = 'appDataFolder',
	) {
		this.folderName = folderName.trim() || 'AoniKeep';
		this.accessToken = accessToken ?? null;
		this.space = space;
	}

	setAccessToken(token: string | null): void {
		this.accessToken = token;
		if (!token) {
			this.folderId = null;
			this.fileIdByPath.clear();
		}
	}

	setFolderName(folderName: string): void {
		const next = folderName.trim() || 'AoniKeep';
		if (next !== this.folderName) {
			this.folderName = next;
			this.folderId = null;
			this.fileIdByPath.clear();
		}
	}

	setSpace(space: GoogleDriveSpace): void {
		if (space !== this.space) {
			this.space = space;
			this.folderId = null;
			this.fileIdByPath.clear();
		}
	}

	private spacesParam(): string {
		return this.space === 'appDataFolder' ? '&spaces=appDataFolder' : '';
	}

	isConnected(): boolean {
		return Boolean(this.accessToken);
	}

	private async authedFetch(url: string, init?: RequestInit): Promise<Response> {
		const maxRetries = 3;
		for (let attempt = 0; attempt <= maxRetries; attempt++) {
			if (!this.accessToken) throw new Error('Google Drive no está conectado.');
			const headers = new Headers(init?.headers);
			headers.set('Authorization', `Bearer ${this.accessToken}`);
			const res = await fetch(url, { ...init, headers });
			if (res.status === 401) {
				this.accessToken = null;
				throw new Error('La sesión de Google Drive expiró. Volvé a conectar.');
			}
			const retryable = res.status === 429 || (res.status >= 500 && res.status <= 504);
			if (retryable && attempt < maxRetries) {
				const retryAfterHeader = res.headers.get('Retry-After');
				const retryAfterMs = retryAfterHeader ? Number(retryAfterHeader) * 1000 : NaN;
				const backoffMs = Number.isFinite(retryAfterMs)
					? Math.min(retryAfterMs, 10_000)
					: 500 * Math.pow(2, attempt);
				await new Promise((r) => setTimeout(r, backoffMs));
				continue;
			}
			if (!res.ok) {
				const errText = await res.text().catch(() => res.statusText);
				throw new Error(`Google Drive error (${res.status}): ${errText}`);
			}
			return res;
		}
		throw new Error('Google Drive no respondió tras varios reintentos.');
	}

	private async ensureFolder(): Promise<string> {
		if (this.folderId) return this.folderId;

		const parentFilter =
			this.space === 'appDataFolder' ? "'appDataFolder' in parents and " : '';
		const q = `${parentFilter}name='${escapeDriveQuery(this.folderName)}' and mimeType='${FOLDER_MIME}' and trashed=false`;
		const listUrl = `${DRIVE_API}/files?q=${encodeURIComponent(q)}&fields=files(id,name)&pageSize=1${this.spacesParam()}`;
		const listRes = await this.authedFetch(listUrl);
		const data = (await listRes.json()) as { files?: DriveFileEntry[] };
		if (data.files && data.files.length > 0) {
			this.folderId = data.files[0].id;
			return this.folderId;
		}

		const createBody: Record<string, unknown> = {
			name: this.folderName,
			mimeType: FOLDER_MIME,
		};
		if (this.space === 'appDataFolder') {
			createBody.parents = ['appDataFolder'];
		}

		const createRes = await this.authedFetch(`${DRIVE_API}/files?fields=id`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(createBody),
		});
		const created = (await createRes.json()) as { id: string };
		this.folderId = created.id;
		return this.folderId;
	}

	async listFiles(): Promise<RemoteFileMeta[]> {
		const folderId = await this.ensureFolder();
		const results: RemoteFileMeta[] = [];
		let pageToken: string | undefined;

		do {
			const q = `'${folderId}' in parents and trashed=false`;
			let url = `${DRIVE_API}/files?q=${encodeURIComponent(q)}&fields=nextPageToken,files(id,name,modifiedTime,size,md5Checksum)&pageSize=1000${this.spacesParam()}`;
			if (pageToken) url += `&pageToken=${encodeURIComponent(pageToken)}`;

			const res = await this.authedFetch(url);
			const data = (await res.json()) as {
				nextPageToken?: string;
				files?: DriveFileEntry[];
			};
			for (const f of data.files ?? []) {
				const logicalPath = driveNameToPath(f.name);
				this.fileIdByPath.set(logicalPath, f.id);
				results.push({
					path: logicalPath,
					updatedAt: f.modifiedTime ? Date.parse(f.modifiedTime) : Date.now(),
					size: f.size ? Number(f.size) : undefined,
					etag: f.md5Checksum,
				});
			}
			pageToken = data.nextPageToken;
		} while (pageToken);

		return results;
	}

	private async resolveFileId(path: string): Promise<string | null> {
		const cached = this.fileIdByPath.get(path);
		if (cached) return cached;
		const folderId = await this.ensureFolder();
		const driveName = pathToDriveName(path);
		const q = `'${folderId}' in parents and name='${escapeDriveQuery(driveName)}' and trashed=false`;
		const res = await this.authedFetch(
			`${DRIVE_API}/files?q=${encodeURIComponent(q)}&fields=files(id)&pageSize=1${this.spacesParam()}`,
		);
		const data = (await res.json()) as { files?: DriveFileEntry[] };
		const id = data.files?.[0]?.id ?? null;
		if (id) this.fileIdByPath.set(path, id);
		return id;
	}

	async getText(path: string): Promise<string | null> {
		const fileId = await this.resolveFileId(path);
		if (!fileId) return null;
		const res = await this.authedFetch(`${DRIVE_API}/files/${fileId}?alt=media`);
		return res.text();
	}

	async putText(path: string, content: string): Promise<void> {
		const bytes = new TextEncoder().encode(content);
		const buf = new ArrayBuffer(bytes.byteLength);
		new Uint8Array(buf).set(bytes);
		await this.putBytes(path, new Uint8Array(buf), 'application/json');
	}

	async getBytes(path: string): Promise<Uint8Array<ArrayBuffer> | null> {
		const fileId = await this.resolveFileId(path);
		if (!fileId) return null;
		const res = await this.authedFetch(`${DRIVE_API}/files/${fileId}?alt=media`);
		const ab = await res.arrayBuffer();
		return new Uint8Array(ab);
	}

	async putBytes(
		path: string,
		data: Uint8Array<ArrayBuffer>,
		mimeType = 'application/octet-stream',
	): Promise<void> {
		const existingId = await this.resolveFileId(path);
		if (existingId) {
			await this.authedFetch(`${DRIVE_UPLOAD_API}/files/${existingId}?uploadType=media`, {
				method: 'PATCH',
				headers: { 'Content-Type': mimeType },
				body: data,
			});
			return;
		}

		const folderId = await this.ensureFolder();
		const metadata = {
			name: pathToDriveName(path),
			parents: [folderId],
		};

		const boundary = `aonikeep_${globalThis.crypto.randomUUID().replace(/-/g, '')}`;
		const metaPart = new TextEncoder().encode(
			`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n--${boundary}\r\nContent-Type: ${mimeType}\r\n\r\n`,
		);
		const endPart = new TextEncoder().encode(`\r\n--${boundary}--`);

		const combined = new Uint8Array(metaPart.byteLength + data.byteLength + endPart.byteLength);
		combined.set(metaPart, 0);
		combined.set(data, metaPart.byteLength);
		combined.set(endPart, metaPart.byteLength + data.byteLength);

		const res = await this.authedFetch(
			`${DRIVE_UPLOAD_API}/files?uploadType=multipart&fields=id`,
			{
				method: 'POST',
				headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
				body: combined,
			},
		);
		const created = (await res.json()) as { id: string };
		this.fileIdByPath.set(path, created.id);
	}

	async deleteFile(path: string): Promise<void> {
		const fileId = await this.resolveFileId(path);
		if (!fileId) return;
		await this.authedFetch(`${DRIVE_API}/files/${fileId}`, { method: 'DELETE' });
		this.fileIdByPath.delete(path);
	}
}
