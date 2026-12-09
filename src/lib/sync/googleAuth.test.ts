import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	computePkceChallenge,
	disconnectGoogleDriveOAuth,
	generateOAuthState,
	generatePkceVerifier,
	getDriveScope,
	SCOPE_APP_DATA,
	SCOPE_DRIVE_FILE,
	validateOAuthState,
} from './googleAuth.js';
import { GoogleDriveAdapter } from './googleDriveAdapter.js';

describe('Google OAuth PKCE, state & scopes', () => {
	it('computes RFC 7636 Appendix B S256 PKCE challenge accurately', async () => {
		const verifier = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
		const expected = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM';
		expect(await computePkceChallenge(verifier)).toBe(expected);
	});

	it('generates valid random PKCE verifiers and OAuth states', () => {
		const v1 = generatePkceVerifier();
		const v2 = generatePkceVerifier();
		expect(v1).not.toBe(v2);
		expect(v1.length).toBeGreaterThanOrEqual(43);
		expect(v1.length).toBeLessThanOrEqual(128);
		expect(v1).toMatch(/^[A-Za-z0-9_-]+$/);

		const s1 = generateOAuthState();
		const s2 = generateOAuthState();
		expect(s1).not.toBe(s2);
		expect(s1).toMatch(/^[A-Za-z0-9_-]+$/);
	});

	it('validates OAuth state strictly', () => {
		const expected = generateOAuthState();
		expect(validateOAuthState(expected, expected)).toBe(true);
		expect(validateOAuthState(`${expected}x`, expected)).toBe(false);
		expect(validateOAuthState('wrong-state', expected)).toBe(false);
		expect(validateOAuthState('', expected)).toBe(false);
		expect(validateOAuthState(null, expected)).toBe(false);
		expect(validateOAuthState(undefined, expected)).toBe(false);
	});

	it('maps Google Drive spaces to drive.appdata and drive.file scopes', () => {
		expect(getDriveScope('appDataFolder')).toBe(SCOPE_APP_DATA);
		expect(getDriveScope('drive')).toBe(SCOPE_DRIVE_FILE);
	});
});

describe('GoogleDriveAdapter token refresh & expiration', () => {
	const originalFetch = globalThis.fetch;

	afterEach(() => {
		globalThis.fetch = originalFetch;
		vi.restoreAllMocks();
	});

	it('proactively refreshes an expiring access token before calling Drive API', async () => {
		const authHeaders: string[] = [];
		globalThis.fetch = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
			const h = new Headers(init?.headers);
			authHeaders.push(h.get('Authorization') ?? '');
			return new Response(JSON.stringify({ files: [{ id: 'folder-1', name: 'AoniKeep' }] }), {
				status: 200,
				headers: { 'Content-Type': 'application/json' },
			});
		}) as typeof fetch;

		const refresher = vi.fn(async () => ({
			accessToken: 'fresh-token-123',
			expiresAt: Date.now() + 3600_000,
		}));

		// Token expires in 10s (inside the 60s skew window)
		const adapter = new GoogleDriveAdapter(
			'AoniKeep',
			'expiring-token',
			'appDataFolder',
			Date.now() + 10_000,
			refresher,
		);

		const files = await adapter.listFiles();
		expect(files).toHaveLength(1);
		expect(refresher).toHaveBeenCalledTimes(1);
		expect(authHeaders.every((h) => h === 'Bearer fresh-token-123')).toBe(true);
	});

	it('retries automatically after a 401 by refreshing the access token once', async () => {
		let callCount = 0;
		globalThis.fetch = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
			callCount++;
			const h = new Headers(init?.headers);
			const auth = h.get('Authorization');
			if (auth === 'Bearer stale-token') {
				return new Response('Unauthorized', { status: 401 });
			}
			return new Response(JSON.stringify({ files: [{ id: 'folder-1', name: 'AoniKeep' }] }), {
				status: 200,
				headers: { 'Content-Type': 'application/json' },
			});
		}) as typeof fetch;

		const refresher = vi.fn(async () => ({
			accessToken: 'renewed-token-456',
			expiresAt: Date.now() + 3600_000,
		}));

		const adapter = new GoogleDriveAdapter(
			'AoniKeep',
			'stale-token',
			'appDataFolder',
			Date.now() + 3600_000,
			refresher,
		);

		const files = await adapter.listFiles();
		expect(files).toHaveLength(1);
		expect(refresher).toHaveBeenCalledTimes(1);
		expect(callCount).toBeGreaterThanOrEqual(2);
		expect(adapter.getAccessToken()).toBe('renewed-token-456');
	});

	it('deduplicates concurrent token refreshes into a single refresh call', async () => {
		globalThis.fetch = vi.fn(async () => {
			return new Response(JSON.stringify({ files: [{ id: 'folder-1', name: 'AoniKeep' }] }), {
				status: 200,
				headers: { 'Content-Type': 'application/json' },
			});
		}) as typeof fetch;

		let resolveRefresh!: (v: { accessToken: string; expiresAt: number }) => void;
		const refresher = vi.fn(
			() =>
				new Promise<{ accessToken: string; expiresAt: number }>((resolve) => {
					resolveRefresh = resolve;
				}),
		);

		// Desktop restored session: no access token in memory yet, only refresher
		const adapter = new GoogleDriveAdapter('AoniKeep', null, 'appDataFolder', null, refresher);
		expect(adapter.isConnected()).toBe(true);

		const p1 = adapter.listFiles();
		const p2 = adapter.listFiles();
		await Promise.resolve();
		expect(refresher).toHaveBeenCalledTimes(1);

		resolveRefresh({ accessToken: 'shared-fresh-token', expiresAt: Date.now() + 3600_000 });
		await Promise.all([p1, p2]);
		expect(refresher).toHaveBeenCalledTimes(1);
	});

	it('marks Web/PWA adapter disconnected and asks to reconnect with one click on 401', async () => {
		globalThis.fetch = vi.fn(async () => new Response('Unauthorized', { status: 401 })) as typeof fetch;

		// Web/PWA mode: no tokenRefresher
		const adapter = new GoogleDriveAdapter('AoniKeep', 'web-token', 'appDataFolder', Date.now() + 3600_000, null);
		await expect(adapter.listFiles()).rejects.toThrow(/Reconectá con un clic/);
		expect(adapter.isConnected()).toBe(false);
	});

	it('revokes the access token on disconnect in Web/PWA mode', async () => {
		const fetchMock = vi.fn(async () => new Response('', { status: 200 }));
		globalThis.fetch = fetchMock as typeof fetch;

		await disconnectGoogleDriveOAuth('c-1', 'web-access-token-xyz');
		expect(fetchMock).toHaveBeenCalledTimes(1);
		const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
		expect(url).toBe('https://oauth2.googleapis.com/revoke');
		expect(init.method).toBe('POST');
		expect(String(init.body)).toContain('token=web-access-token-xyz');
	});
});
