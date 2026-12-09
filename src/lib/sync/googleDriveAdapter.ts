import type { GoogleDriveSpace, RemoteFileMeta, SyncAdapter } from './types.js';

const DRIVE_API = 'https://www.googleapis.com/drive/v3';
const DRIVE_UPLOAD_API = 'https://www.googleapis.com/upload/drive/v3';
const FOLDER_MIME = 'application/vnd.google-apps.folder';
const REFRESH_SKEW_MS = 60_000;

export type TokenRefresher = () => Promise<{ accessToken: string; expiresAt: number }>;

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

export class GoogleDriveAdapter implements SyncAdapter {
	readonly kind = 'google-drive' as const;

	private accessToken: string | null = null;
	private tokenExpiresAt: number | null = null;
	private tokenRefresher: TokenRefresher | null = null;
	private refreshInFlight: Promise<string> | null = null;
	private folderName: string;
	private space: GoogleDriveSpace;
	private folderId: string | null = null;
	private fileIdByPath = new Map<string, string>();

	constructor(
		folderName: string,
		accessToken?: string | null,
		space: GoogleDriveSpace = 'appDataFolder',
		tokenExpiresAt?: number | null,
		tokenRefresher?: TokenRefresher | null,
	) {
		this.folderName = folderName.trim() || 'AoniKeep';
		this.accessToken = accessToken ?? null;
		this.tokenExpiresAt = tokenExpiresAt ?? null;
		this.tokenRefresher = tokenRefresher ?? null;
		this.space = space;
	}

	getAccessToken(): string | null {
		return this.accessToken;
	}

	setAccessToken(token: string | null, expiresAt: number | null = null): void {
		this.accessToken = token;
		this.tokenExpiresAt = token ? expiresAt : null;
		if (!token && !this.tokenRefresher) {
			this.folderId = null;
			this.fileIdByPath.clear();
		}
	}

	setTokenRefresher(refresher: TokenRefresher | null): void {
		this.tokenRefresher = refresher;
		if (!refresher && !this.accessToken) {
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
		return Boolean(this.accessToken || this.tokenRefresher);
	}

	private isTokenExpiringSoon(): boolean {
		return this.tokenExpiresAt !== null && Date.now() >= this.tokenExpiresAt - REFRESH_SKEW_MS;
	}

	private async refreshTokenOnce(): Promise<string> {
		if (!this.tokenRefresher) {
			this.accessToken = null;
			this.tokenExpiresAt = null;
			throw new Error('La sesión de Google Drive venció. Reconectá con un clic.');
		}
		if (!this.refreshInFlight) {
			const refresher = this.tokenRefresher;
			this.refreshInFlight = refresher()
				.then((res) => {
					this.accessToken = res.accessToken;
					this.tokenExpiresAt = res.expiresAt;
					return res.accessToken;
				})
				.catch((err) => {
					this.accessToken = null;
					this.tokenExpiresAt = null;
					this.tokenRefresher = null;
					throw err;
				})
				.finally(() => {
					this.refreshInFlight = null;
				});
		}
		return this.refreshInFlight;
	}

	private async ensureValidToken(forceRefresh = false): Promise<string> {
		if (!forceRefresh && this.accessToken && !this.isTokenExpiringSoon()) {
			return this.accessToken;
		}
		if (this.tokenRefresher) {
			return this.refreshTokenOnce();
		}
		if (this.accessToken && this.tokenExpiresAt !== null && Date.now() >= this.tokenExpiresAt) {
			this.accessToken = null;
			this.tokenExpiresAt = null;
			throw new Error('La sesión de Google Drive venció. Reconectá con un clic.');
		}
		if (!this.accessToken) {
			throw new Error('Google Drive no está conectado.');
		}
		return this.accessToken;
	}

	private async authedFetch(url: string, init?: RequestInit): Promise<Response> {
		const maxRetries = 3;
		let refreshedOn401 = false;
		for (let attempt = 0; attempt <= maxRetries; attempt++) {
			const token = await this.ensureValidToken(false);
			const headers = new Headers(init?.headers);
			headers.set('Authorization', `Bearer ${token}`);
			const res = await fetch(url, { ...init, headers });
			if (res.status === 401) {
				if (this.tokenRefresher && !refreshedOn401) {
					refreshedOn401 = true;
					await this.ensureValidToken(true);
					continue;
				}
				this.accessToken = null;
				this.tokenExpiresAt = null;
				throw new Error('La sesión de Google Drive venció. Reconectá con un clic.');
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
