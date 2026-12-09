import type { GoogleDriveSpace } from './types.js';

export const SCOPE_DRIVE_FILE = 'https://www.googleapis.com/auth/drive.file';
export const SCOPE_APP_DATA = 'https://www.googleapis.com/auth/drive.appdata';
const GOOGLE_REVOKE_URL = 'https://oauth2.googleapis.com/revoke';

export interface OAuthTokenResult {
	accessToken: string;
	expiresAt: number;
	hasRefreshToken: boolean;
}

interface DesktopOAuthPayload {
	accessToken: string;
	expiresIn: number;
	hasRefreshToken: boolean;
}

const env = (import.meta as unknown as { env?: Record<string, string | undefined> }).env ?? {};

export const BUILD_GOOGLE_DESKTOP_CLIENT_ID = (env.VITE_GOOGLE_DESKTOP_CLIENT_ID ?? '').trim();
export const BUILD_GOOGLE_DESKTOP_CLIENT_SECRET = (
	env.VITE_GOOGLE_DESKTOP_CLIENT_SECRET ?? ''
).trim();
export const BUILD_GOOGLE_WEB_CLIENT_ID = (env.VITE_GOOGLE_WEB_CLIENT_ID ?? '').trim();

export function isTauriDesktop(): boolean {
	return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

export function getDriveScope(space: GoogleDriveSpace): string {
	return space === 'appDataFolder' ? SCOPE_APP_DATA : SCOPE_DRIVE_FILE;
}

export function resolveGoogleClientId(
	overrideClientId?: string,
	desktop: boolean = isTauriDesktop(),
): string {
	const custom = (overrideClientId ?? '').trim();
	if (custom) return custom;
	return desktop ? BUILD_GOOGLE_DESKTOP_CLIENT_ID : BUILD_GOOGLE_WEB_CLIENT_ID;
}

export function hasBuildGoogleClientId(desktop: boolean = isTauriDesktop()): boolean {
	return Boolean(desktop ? BUILD_GOOGLE_DESKTOP_CLIENT_ID : BUILD_GOOGLE_WEB_CLIENT_ID);
}

// --- Pure PKCE & OAuth State helpers (RFC 7636) ---

export function toBase64Url(bytes: Uint8Array): string {
	let bin = '';
	for (let i = 0; i < bytes.length; i++) {
		bin += String.fromCharCode(bytes[i]);
	}
	return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function generatePkceVerifier(byteLength = 32): string {
	const bytes = new Uint8Array(byteLength);
	globalThis.crypto.getRandomValues(bytes);
	return toBase64Url(bytes);
}

export async function computePkceChallenge(codeVerifier: string): Promise<string> {
	const encoded = new TextEncoder().encode(codeVerifier);
	const digest = await globalThis.crypto.subtle.digest('SHA-256', encoded);
	return toBase64Url(new Uint8Array(digest));
}

export function generateOAuthState(byteLength = 32): string {
	const bytes = new Uint8Array(byteLength);
	globalThis.crypto.getRandomValues(bytes);
	return toBase64Url(bytes);
}

export function validateOAuthState(
	received: string | null | undefined,
	expected: string,
): boolean {
	if (!received || !expected || received.length !== expected.length) return false;
	let diff = 0;
	for (let i = 0; i < expected.length; i++) {
		diff |= received.charCodeAt(i) ^ expected.charCodeAt(i);
	}
	return diff === 0;
}

// --- Web/PWA Google Identity Services (GIS) ---

function ensureGisLoaded(): Promise<void> {
	if (typeof window === 'undefined') {
		return Promise.reject(new Error('No hay entorno de navegador.'));
	}
	if (
		(window as unknown as { google?: { accounts?: { oauth2?: unknown } } }).google?.accounts?.oauth2
	) {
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
		script.onerror = () =>
			reject(new Error('No se pudo cargar https://accounts.google.com/gsi/client'));
		document.head.appendChild(script);
	});
}

async function requestGisAccessToken(
	clientId: string,
	space: GoogleDriveSpace,
): Promise<OAuthTokenResult> {
	await ensureGisLoaded();
	const scope = getDriveScope(space);

	return new Promise<OAuthTokenResult>((resolve, reject) => {
		const googleObj = (
			window as unknown as {
				google?: {
					accounts?: {
						oauth2?: {
							initTokenClient: (cfg: {
								client_id: string;
								scope: string;
								callback: (resp: {
									access_token?: string;
									expires_in?: number | string;
									error?: string;
								}) => void;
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
				const expiresInSec = Number(resp.expires_in) || 3600;
				resolve({
					accessToken: resp.access_token,
					expiresAt: Date.now() + expiresInSec * 1000,
					hasRefreshToken: false,
				});
			},
		});
		client.requestAccessToken({ prompt: 'select_account' });
	});
}

// --- Unified Connect / Refresh / Disconnect API ---

export async function connectGoogleDriveOAuth(options: {
	containerId: string;
	space: GoogleDriveSpace;
	overrideClientId?: string;
}): Promise<OAuthTokenResult> {
	const desktop = isTauriDesktop();
	const clientId = resolveGoogleClientId(options.overrideClientId, desktop);

	if (desktop) {
		if (!clientId) {
			throw new Error(
				'Falta el Client ID de escritorio (VITE_GOOGLE_DESKTOP_CLIENT_ID). Configuralo en el build o en "Opciones avanzadas".',
			);
		}
		const { invoke } = await import('@tauri-apps/api/core');
		const scope = getDriveScope(options.space);
		const res = await invoke<DesktopOAuthPayload>('google_oauth_connect', {
			containerId: options.containerId,
			clientId,
			clientSecret: BUILD_GOOGLE_DESKTOP_CLIENT_SECRET || null,
			scope,
		});
		return {
			accessToken: res.accessToken,
			expiresAt: Date.now() + (res.expiresIn || 3600) * 1000,
			hasRefreshToken: res.hasRefreshToken,
		};
	}

	if (!clientId) {
		throw new Error(
			'Falta el Client ID web (VITE_GOOGLE_WEB_CLIENT_ID). Configuralo en el build o en "Opciones avanzadas".',
		);
	}
	return requestGisAccessToken(clientId, options.space);
}

export async function refreshGoogleDriveOAuth(options: {
	containerId: string;
	overrideClientId?: string;
}): Promise<OAuthTokenResult> {
	if (!isTauriDesktop()) {
		throw new Error('La sesión de Google Drive venció. Reconectá con un clic.');
	}
	const clientId = resolveGoogleClientId(options.overrideClientId, true);
	if (!clientId) {
		throw new Error(
			'Falta el Client ID de escritorio para renovar la sesión. Reconectá Google Drive.',
		);
	}
	const { invoke } = await import('@tauri-apps/api/core');
	const res = await invoke<DesktopOAuthPayload>('google_oauth_refresh', {
		containerId: options.containerId,
		clientId,
		clientSecret: BUILD_GOOGLE_DESKTOP_CLIENT_SECRET || null,
	});
	return {
		accessToken: res.accessToken,
		expiresAt: Date.now() + (res.expiresIn || 3600) * 1000,
		hasRefreshToken: res.hasRefreshToken,
	};
}

export async function hasStoredGoogleDriveSession(containerId: string): Promise<boolean> {
	if (!isTauriDesktop()) return false;
	try {
		const { invoke } = await import('@tauri-apps/api/core');
		return await invoke<boolean>('google_oauth_has_session', { containerId });
	} catch {
		return false;
	}
}

export async function moveStoredGoogleDriveSession(
	fromContainerId: string,
	toContainerId: string,
): Promise<boolean> {
	if (!isTauriDesktop()) return false;
	try {
		const { invoke } = await import('@tauri-apps/api/core');
		return await invoke<boolean>('google_oauth_move_session', {
			fromContainerId,
			toContainerId,
		});
	} catch {
		return false;
	}
}

export async function revokeGoogleAccessToken(accessToken: string | null): Promise<void> {
	const trimmed = accessToken?.trim();
	if (!trimmed) return;
	try {
		await fetch(GOOGLE_REVOKE_URL, {
			method: 'POST',
			headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
			body: new URLSearchParams({ token: trimmed }),
			keepalive: true,
		});
	} catch {
		// Best-effort revoke when offline
	}
}

export async function disconnectGoogleDriveOAuth(
	containerId: string,
	accessToken: string | null,
): Promise<void> {
	if (isTauriDesktop()) {
		const { invoke } = await import('@tauri-apps/api/core');
		await invoke('google_oauth_disconnect', {
			containerId,
			accessToken: accessToken || null,
		});
		return;
	}

	await revokeGoogleAccessToken(accessToken);
}
