import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createVaultMeta, verifyAndUnlockVault } from '../crypto/vaultCrypto.js';
import { VaultDb } from '../storage/vaultDb.js';
import { SyncManager } from '../stores/sync.svelte.js';
import { VaultStore } from '../stores/vault.svelte.js';
import type { AttachmentMeta, CalendarItem, NodeBody, NodeMeta } from '../types.js';
import { LocalFolderAdapter, type LocalFolderBackend } from './localFolderAdapter.js';
import { syncVault } from './syncEngine.js';
import {
	normalizeWebDavUrl,
	parseWebDavPropfindXml,
	validateSyncRelPath,
	WebDavAdapter,
} from './webdavAdapter.js';

function createMockLocalBackend(): {
	backend: LocalFolderBackend;
	files: Map<string, { content: string; mtime: number; etag: string }>;
} {
	const files = new Map<string, { content: string; mtime: number; etag: string }>();
	let seq = 0;
	const keyOf = (folder: string, rel: string) => `${folder}::${rel}`;

	const backend: LocalFolderBackend = {
		async list(folderPath) {
			const prefix = `${folderPath}::`;
			const out = [];
			for (const [k, v] of files.entries()) {
				if (!k.startsWith(prefix)) continue;
				const path = k.slice(prefix.length);
				out.push({ path, updatedAt: v.mtime, size: v.content.length, etag: v.etag });
			}
			return out.sort((a, b) => a.path.localeCompare(b.path));
		},
		async getText(folderPath, relPath) {
			return files.get(keyOf(folderPath, relPath))?.content ?? null;
		},
		async putText(folderPath, relPath, content) {
			if (!validateSyncRelPath(relPath)) {
				throw new Error(`Ruta inválida: ${relPath}`);
			}
			const mtime = Date.now();
			files.set(keyOf(folderPath, relPath), {
				content,
				mtime,
				etag: `${content.length}:${++seq}`,
			});
		},
		async deleteFile(folderPath, relPath) {
			files.delete(keyOf(folderPath, relPath));
		},
	};
	return { backend, files };
}

function createMockWebDavFetch(options: { expectedUser: string; expectedPass: string; rootPrefix: string }) {
	const expectedAuth = `Basic ${btoa(`${options.expectedUser}:${options.expectedPass}`)}`;
	const dirs = new Set<string>([options.rootPrefix]);
	const files = new Map<string, { body: string; etag: string; modified: string }>();
	let etagSeq = 0;

	const fetchFn: typeof fetch = async (input, init) => {
		const url = new URL(typeof input === 'string' ? input : input.toString());
		const method = (init?.method ?? 'GET').toUpperCase();
		const headers = new Headers(init?.headers);
		if (headers.get('Authorization') !== expectedAuth) {
			return new Response('Unauthorized', { status: 401 });
		}

		const pathname = decodeURIComponent(url.pathname);
		const trimmed = pathname.endsWith('/') && pathname.length > 1 ? pathname.slice(0, -1) : pathname;

		if (method === 'PROPFIND') {
			const depth = headers.get('Depth') ?? '0';
			if (depth === '0') {
				return new Response('<d:multistatus xmlns:d="DAV:"><d:response/></d:multistatus>', {
					status: 207,
				});
			}
			if (!dirs.has(trimmed)) {
				return new Response('Not Found', { status: 404 });
			}
			const responses: string[] = [
				`<d:response><d:href>${encodeURI(trimmed)}/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop></d:propstat></d:response>`,
			];
			const prefix = `${trimmed}/`;
			for (const [fPath, data] of files.entries()) {
				if (!fPath.startsWith(prefix)) continue;
				const rest = fPath.slice(prefix.length);
				if (rest.includes('/')) continue;
				responses.push(
					`<d:response><d:href>${encodeURI(fPath)}</d:href><d:propstat><d:prop><d:resourcetype/><d:getetag>"${data.etag}"</d:getetag><d:getcontentlength>${data.body.length}</d:getcontentlength><d:getlastmodified>${data.modified}</d:getlastmodified></d:prop></d:propstat></d:response>`,
				);
			}
			return new Response(
				`<?xml version="1.0"?><d:multistatus xmlns:d="DAV:">${responses.join('')}</d:multistatus>`,
				{ status: 207, headers: { 'Content-Type': 'application/xml' } },
			);
		}

		if (method === 'MKCOL') {
			if (dirs.has(trimmed)) {
				return new Response('Already exists', { status: 405 });
			}
			dirs.add(trimmed);
			return new Response('', { status: 201 });
		}

		if (method === 'PUT') {
			const lastSlash = trimmed.lastIndexOf('/');
			const parentDir = lastSlash > 0 ? trimmed.slice(0, lastSlash) : '/';
			if (!dirs.has(parentDir)) {
				return new Response('Conflict: missing collection', { status: 409 });
			}
			const body = typeof init?.body === 'string' ? init.body : String(init?.body ?? '');
			files.set(trimmed, {
				body,
				etag: `wd-${++etagSeq}`,
				modified: new Date().toUTCString(),
			});
			return new Response('', { status: 201 });
		}

		if (method === 'GET') {
			const entry = files.get(trimmed);
			if (!entry) return new Response('Not Found', { status: 404 });
			return new Response(entry.body, { status: 200 });
		}

		if (method === 'DELETE') {
			if (!files.has(trimmed)) return new Response('Not Found', { status: 404 });
			files.delete(trimmed);
			return new Response('', { status: 204 });
		}

		return new Response('Method Not Allowed', { status: 405 });
	};

	return { fetchFn, files, dirs };
}

beforeEach(() => {
	localStorage.clear();
});

afterEach(() => {
	vi.restoreAllMocks();
});

describe('LocalFolderAdapter (Syncthing / carpeta local)', () => {
	it('syncs encrypted notes, attachments and calendar items between two devices', async () => {
		const { backend, files } = createMockLocalBackend();
		const sharedPath = 'C:\\Users\\ana\\Syncthing\\AoniKeep - Personal';
		const adapterA = new LocalFolderAdapter(sharedPath, true, backend);
		const adapterB = new LocalFolderAdapter(sharedPath, true, backend);

		const dbA = new VaultDb(`local-a-${crypto.randomUUID()}`);
		const dbB = new VaultDb(`local-b-${crypto.randomUUID()}`);
		const { meta, key: keyA } = await createVaultMeta('clave-local-123', { iterations: 1000 });
		await dbA.putVaultMeta(meta);
		await dbB.putVaultMeta(meta);
		const keyB = await verifyAndUnlockVault(meta, 'clave-local-123');

		const now = Date.now();
		const noteMeta: NodeMeta = {
			id: 'note-local-1',
			parentId: null,
			order: 0,
			title: 'Nota Syncthing Secreta',
			icon: null,
			color: null,
			isReadOnly: false,
			isProtected: false,
			attachmentIds: ['att-local-1'],
			createdAt: now,
			updatedAt: now,
			deletedAt: null,
			rev: 1,
		};
		const noteBody: NodeBody = {
			id: 'note-local-1',
			content: 'Contenido cifrado offline-first',
			updatedAt: now,
			rev: 1,
		};
		const attMeta: AttachmentMeta = {
			id: 'att-local-1',
			nodeId: 'note-local-1',
			name: 'comprobante.txt',
			mimeType: 'text/plain',
			size: 10,
			sha256: 'deadbeef',
			createdAt: now,
		};
		const calItem: CalendarItem = {
			id: 'cal-local-1',
			kind: 'event',
			title: 'Reunión privada',
			description: '',
			date: '2026-12-22',
			allDay: false,
			startTime: '10:00',
			endTime: null,
			completed: false,
			color: null,
			linkedNodeId: null,
			reminderMinutesBefore: 15,
			reminderAt: now + 900_000,
			createdAt: now,
			updatedAt: now,
			deletedAt: null,
			rev: 1,
		};

		await dbA.saveNodeMeta(keyA, noteMeta, true);
		await dbA.saveNodeBody(keyA, noteBody, true);
		await dbA.saveAttachment(keyA, attMeta, new Uint8Array([104, 111, 108, 97, 32, 115, 121, 110, 99, 33]), true);
		await dbA.saveCalendarItem(keyA, calItem, true);

		const resA = await syncVault(dbA, keyA, adapterA, {}, {});
		expect(resA.summary.pushedNodes).toBe(1);
		expect(resA.summary.pushedBlobs).toBe(1);
		expect(resA.summary.pushedCalendar).toBe(1);

		// Verify zero plaintext leaked to the shared folder
		for (const entry of files.values()) {
			expect(entry.content).not.toContain('Nota Syncthing Secreta');
			expect(entry.content).not.toContain('Contenido cifrado offline-first');
			expect(entry.content).not.toContain('Reunión privada');
		}

		const resB = await syncVault(dbB, keyB, adapterB, {}, {});
		expect(resB.summary.pulledNodes).toBe(1);
		expect(resB.summary.pulledBlobs).toBe(1);
		expect(resB.summary.pulledCalendar).toBe(1);

		const pulledMetas = await dbB.getAllNodeMeta(keyB);
		expect(pulledMetas.find((m) => m.id === 'note-local-1')?.title).toBe('Nota Syncthing Secreta');
		const pulledBody = await dbB.getNodeBody(keyB, 'note-local-1');
		expect(pulledBody?.content).toBe('Contenido cifrado offline-first');
		const pulledCal = await dbB.getAllCalendarItems(keyB);
		expect(pulledCal.find((c) => c.id === 'cal-local-1')?.title).toBe('Reunión privada');
	});

	it('Bug 3a: detects same-rev replacement by Syncthing via writeId, converges both devices, and saves loser in Conflictos', async () => {
		const { backend, files } = createMockLocalBackend();
		const dirA = 'C:\\SyncthingA';
		const dirB = 'C:\\SyncthingB';
		const adapterA = new LocalFolderAdapter(dirA, true, backend);
		const adapterB = new LocalFolderAdapter(dirB, true, backend);

		const dbA = new VaultDb(`st3a-a-${crypto.randomUUID()}`);
		const dbB = new VaultDb(`st3a-b-${crypto.randomUUID()}`);
		const { meta, key: keyA } = await createVaultMeta('syncthing-pass', { iterations: 1000 });
		await dbA.putVaultMeta(meta);
		await dbB.putVaultMeta(meta);
		const keyB = await verifyAndUnlockVault(meta, 'syncthing-pass');

		const now = Date.now();
		const baseMeta: NodeMeta = {
			id: 'note-sync-1',
			parentId: null,
			order: 0,
			title: 'Nota compartida',
			icon: null,
			color: null,
			isReadOnly: false,
			isProtected: false,
			attachmentIds: [],
			createdAt: now,
			updatedAt: now,
			deletedAt: null,
			rev: 1,
		};
		await dbA.saveNodeMeta(keyA, baseMeta, true);
		await dbA.saveNodeBody(keyA, { id: 'note-sync-1', content: 'v1', updatedAt: now, rev: 1 }, true);
		const a0 = await syncVault(dbA, keyA, adapterA, {});

		// Replicate initial state from dirA -> dirB
		for (const [k, v] of Array.from(files.entries())) {
			if (k.startsWith(`${dirA}::`)) {
				files.set(`${dirB}::${k.slice(dirA.length + 2)}`, { ...v });
			}
		}
		const b0 = await syncVault(dbB, keyB, adapterB, {});

		// Both A and B edit offline and sync into their own folder copy (BOTH produce rev=2 with different writeIds!)
		await dbA.saveNodeMeta(keyA, { ...baseMeta, rev: 2, updatedAt: now + 1000 }, true);
		await dbA.saveNodeBody(keyA, { id: 'note-sync-1', content: 'texto-de-A', updatedAt: now + 1000, rev: 2 }, true);
		const a1 = await syncVault(dbA, keyA, adapterA, a0.syncedNodeRevs, {
			prevSyncedEtags: a0.syncedFileEtags,
		});

		await dbB.saveNodeMeta(keyB, { ...baseMeta, rev: 2, updatedAt: now + 2000 }, true);
		await dbB.saveNodeBody(keyB, { id: 'note-sync-1', content: 'texto-de-B', updatedAt: now + 2000, rev: 2 }, true);
		const b1 = await syncVault(dbB, keyB, adapterB, b0.syncedNodeRevs, {
			prevSyncedEtags: b0.syncedFileEtags,
		});

		// Syncthing replaces A's file with B's file (rev=2 wins the filesystem race)
		const bNodeFile = files.get(`${dirB}::nodes/note-sync-1.enc`)!;
		files.set(`${dirA}::nodes/note-sync-1.enc`, { ...bNodeFile, etag: 'syncthing-replaced-etag' });

		// A syncs (re-reads note-sync-1.enc -> rev is still 2, writeId differs!)
		const a2 = await syncVault(dbA, keyA, adapterA, a1.syncedNodeRevs, {
			prevSyncedEtags: a1.syncedFileEtags,
			prevSyncedWriteIds: a1.syncedNodeWriteIds,
		});

		// Replicate A's folder back to B's folder
		for (const [k, v] of Array.from(files.entries())) {
			if (k.startsWith(`${dirA}::`)) {
				files.set(`${dirB}::${k.slice(dirA.length + 2)}`, { ...v, etag: `rep-${v.etag}` });
			}
		}
		await syncVault(dbB, keyB, adapterB, b1.syncedNodeRevs, {
			prevSyncedEtags: b1.syncedFileEtags,
			prevSyncedWriteIds: b1.syncedNodeWriteIds,
		});

		expect(a2.summary.conflicts).toBe(1);
		expect((await dbA.getNodeBody(keyA, 'note-sync-1'))?.content).toBe('texto-de-B');
		expect((await dbB.getNodeBody(keyB, 'note-sync-1'))?.content).toBe('texto-de-B');

		const aConflicts = (await dbA.getAllNodeMeta(keyA)).filter(
			(n) => n.deletedAt === null && n.title.includes('(Conflicto'),
		);
		const bConflicts = (await dbB.getAllNodeMeta(keyB)).filter(
			(n) => n.deletedAt === null && n.title.includes('(Conflicto'),
		);
		expect(aConflicts).toHaveLength(1);
		expect(bConflicts).toHaveLength(1);
		expect((await dbA.getNodeBody(keyA, aConflicts[0].id))?.content).toBe('texto-de-A');
		expect((await dbB.getNodeBody(keyB, bConflicts[0].id))?.content).toBe('texto-de-A');
	});

	it('Bug 3b: processes Syncthing .sync-conflict-* files into Conflictos without duplicating across devices', async () => {
		const { backend, files } = createMockLocalBackend();
		const dirA = 'C:\\SyncthingConfA';
		const dirB = 'C:\\SyncthingConfB';
		const adapterA = new LocalFolderAdapter(dirA, true, backend);
		const adapterB = new LocalFolderAdapter(dirB, true, backend);

		const dbA = new VaultDb(`st3b-a-${crypto.randomUUID()}`);
		const dbB = new VaultDb(`st3b-b-${crypto.randomUUID()}`);
		const { meta, key: keyA } = await createVaultMeta('syncthing-pass', { iterations: 1000 });
		await dbA.putVaultMeta(meta);
		await dbB.putVaultMeta(meta);
		const keyB = await verifyAndUnlockVault(meta, 'syncthing-pass');

		const now = Date.now();
		const baseMeta: NodeMeta = {
			id: 'note-sc-1',
			parentId: null,
			order: 0,
			title: 'Nota SC',
			icon: null,
			color: null,
			isReadOnly: false,
			isProtected: false,
			attachmentIds: [],
			createdAt: now,
			updatedAt: now,
			deletedAt: null,
			rev: 1,
		};
		await dbA.saveNodeMeta(keyA, baseMeta, true);
		await dbA.saveNodeBody(keyA, { id: 'note-sc-1', content: 'v1', updatedAt: now, rev: 1 }, true);
		const a0 = await syncVault(dbA, keyA, adapterA, {});

		// B creates its own v2 on the same file
		await dbB.saveNodeMeta(keyB, { ...baseMeta, rev: 2, updatedAt: now + 2000 }, true);
		await dbB.saveNodeBody(keyB, { id: 'note-sc-1', content: 'version-en-principal-B', updatedAt: now + 2000, rev: 2 }, true);
		const b0 = await syncVault(dbB, keyB, adapterB, {});

		// A edits v2 into dirA to obtain a valid encrypted bundle
		await dbA.saveNodeMeta(keyA, { ...baseMeta, rev: 2, updatedAt: now + 1000 }, true);
		await dbA.saveNodeBody(keyA, { id: 'note-sc-1', content: 'version-en-sync-conflict-A', updatedAt: now + 1000, rev: 2 }, true);
		const a1 = await syncVault(dbA, keyA, adapterA, a0.syncedNodeRevs);

		// Simulate Syncthing leaving BOTH devices with the exact same .sync-conflict-* file AND main B file
		const conflictRel = 'nodes/note-sc-1.sync-conflict-20261222-220000-DEVA.enc';
		const mainB = files.get(`${dirB}::nodes/note-sc-1.enc`)!;
		const conflictA = files.get(`${dirA}::nodes/note-sc-1.enc`)!;
		const metaJson = files.get(`${dirB}::vault.meta.json`)!;

		files.set(`${dirA}::vault.meta.json`, { ...metaJson });
		files.set(`${dirA}::nodes/note-sc-1.enc`, { ...mainB, etag: 'main-b-1' });
		files.set(`${dirA}::${conflictRel}`, { ...conflictA, etag: 'sc-a-1' });

		files.set(`${dirB}::nodes/note-sc-1.enc`, { ...mainB, etag: 'main-b-1' });
		files.set(`${dirB}::${conflictRel}`, { ...conflictA, etag: 'sc-a-1' });

		// Both A and B process the .sync-conflict-* file BEFORE either replicates its deletion
		const a2 = await syncVault(dbA, keyA, adapterA, a1.syncedNodeRevs);
		const b1 = await syncVault(dbB, keyB, adapterB, b0.syncedNodeRevs);

		// Replicate A's newly created conflict copy to dirB and sync B again
		for (const [k, v] of Array.from(files.entries())) {
			if (k.startsWith(`${dirA}::`) && !k.includes('.sync-conflict-')) {
				const rel = k.slice(dirA.length + 2);
				if (rel !== 'nodes/note-sc-1.enc') {
					files.set(`${dirB}::${rel}`, { ...v });
				}
			}
		}
		await syncVault(dbB, keyB, adapterB, b1.syncedNodeRevs, {
			prevSyncedWriteIds: b1.syncedNodeWriteIds,
		});
		// And replicate B back to A
		for (const [k, v] of Array.from(files.entries())) {
			if (k.startsWith(`${dirB}::`) && !k.includes('.sync-conflict-')) {
				files.set(`${dirA}::${k.slice(dirB.length + 2)}`, { ...v });
			}
		}
		await syncVault(dbA, keyA, adapterA, a2.syncedNodeRevs, {
			prevSyncedWriteIds: a2.syncedNodeWriteIds,
		});

		// The .sync-conflict-* file must have been deleted on both folders
		expect(files.has(`${dirA}::${conflictRel}`)).toBe(false);
		expect(files.has(`${dirB}::${conflictRel}`)).toBe(false);

		const aConflicts = (await dbA.getAllNodeMeta(keyA)).filter(
			(n) => n.deletedAt === null && n.title.includes('(Conflicto'),
		);
		const bConflicts = (await dbB.getAllNodeMeta(keyB)).filter(
			(n) => n.deletedAt === null && n.title.includes('(Conflicto'),
		);
		const aRoots = (await dbA.getAllNodeMeta(keyA)).filter(
			(n) => n.deletedAt === null && n.parentId === null && n.title === 'Conflictos',
		);
		const bRoots = (await dbB.getAllNodeMeta(keyB)).filter(
			(n) => n.deletedAt === null && n.parentId === null && n.title === 'Conflictos',
		);
		expect(aRoots).toHaveLength(1);
		expect(bRoots).toHaveLength(1);
		expect(aConflicts).toHaveLength(1);
		expect(bConflicts).toHaveLength(1);
		expect((await dbA.getNodeBody(keyA, aConflicts[0].id))?.content).toBe('version-en-sync-conflict-A');
		expect((await dbB.getNodeBody(keyB, bConflicts[0].id))?.content).toBe('version-en-sync-conflict-A');
	});
});

describe('WebDavAdapter helpers & RFC 4918 Web transport', () => {
	it('parses Nextcloud and Apache PROPFIND XML safely', () => {
		const xml = `<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:">
  <d:response>
    <d:href>/remote.php/dav/files/ana/AoniKeep%20-%20Personal/nodes/</d:href>
    <d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop></d:propstat>
  </d:response>
  <d:response>
    <d:href>/remote.php/dav/files/ana/AoniKeep%20-%20Personal/nodes/n-42.enc</d:href>
    <d:propstat><d:prop>
      <d:resourcetype/>
      <d:getetag>W/"etag-42"</d:getetag>
      <d:getcontentlength>321</d:getcontentlength>
    </d:prop></d:propstat>
  </d:response>
  <d:response>
    <d:href>/remote.php/dav/files/ana/AoniKeep%20-%20Personal/nodes/n-42.sync-conflict-20261222.enc</d:href>
    <d:propstat><d:prop><d:resourcetype/><d:getetag>"bad"</d:getetag></d:prop></d:propstat>
  </d:response>
</d:multistatus>`;
		const parsed = parseWebDavPropfindXml(xml, 'nodes');
		expect(parsed).toHaveLength(1);
		expect(parsed[0].path).toBe('nodes/n-42.enc');
		expect(parsed[0].etag).toBe('etag-42');
		expect(parsed[0].size).toBe(321);
	});

	it('normalizes URLs and rejects invalid schemes and traversal', () => {
		const url = normalizeWebDavUrl(
			'https://cloud.example.com/remote.php/dav/files/ana',
			'AoniKeep - Personal',
			'nodes/abc.enc',
		);
		expect(url).toBe(
			'https://cloud.example.com/remote.php/dav/files/ana/AoniKeep%20-%20Personal/nodes/abc.enc',
		);
		expect(() => normalizeWebDavUrl('file:///etc/passwd', '')).toThrow(/https/i);
		expect(() => normalizeWebDavUrl('https://cloud.example.com/dav', '../evil')).toThrow(/\.\./);
		expect(() => normalizeWebDavUrl('https://cloud.example.com/dav', 'ok', 'nodes/../x.enc')).toThrow(
			/inválida/i,
		);
	});

	it('completes a 2-device E2EE sync over mock WebDAV with auto-MKCOL and handles 401', async () => {
		const server = createMockWebDavFetch({
			expectedUser: 'ana',
			expectedPass: 'app-pass-xyz',
			rootPrefix: '/remote.php/dav/files/ana',
		});
		const adapterA = new WebDavAdapter({
			baseUrl: 'https://cloud.example.com/remote.php/dav/files/ana',
			basePath: 'AoniKeep - Trabajo',
			username: 'ana',
			containerId: 'c1',
			password: 'app-pass-xyz',
			fetchFn: server.fetchFn,
			forceWebFetch: true,
		});
		const adapterB = new WebDavAdapter({
			baseUrl: 'https://cloud.example.com/remote.php/dav/files/ana',
			basePath: 'AoniKeep - Trabajo',
			username: 'ana',
			containerId: 'c2',
			password: 'app-pass-xyz',
			fetchFn: server.fetchFn,
			forceWebFetch: true,
		});

		await adapterA.testConnection();

		const dbA = new VaultDb(`wd-a-${crypto.randomUUID()}`);
		const dbB = new VaultDb(`wd-b-${crypto.randomUUID()}`);
		const { meta, key: keyA } = await createVaultMeta('clave-webdav-123', { iterations: 1000 });
		await dbA.putVaultMeta(meta);
		await dbB.putVaultMeta(meta);
		const keyB = await verifyAndUnlockVault(meta, 'clave-webdav-123');

		const now = Date.now();
		await dbA.saveNodeMeta(
			keyA,
			{
				id: 'wd-note-1',
				parentId: null,
				order: 0,
				title: 'Nota Nextcloud',
				icon: null,
				color: null,
				isReadOnly: false,
				isProtected: false,
				attachmentIds: [],
				createdAt: now,
				updatedAt: now,
				deletedAt: null,
				rev: 1,
			},
			true,
		);
		await dbA.saveNodeBody(
			keyA,
			{ id: 'wd-note-1', content: 'Cuerpo cifrado en Nextcloud', updatedAt: now, rev: 1 },
			true,
		);

		const resA = await syncVault(dbA, keyA, adapterA, {}, {});
		expect(resA.summary.pushedNodes).toBe(1);
		expect(server.dirs.has('/remote.php/dav/files/ana/AoniKeep - Trabajo/nodes')).toBe(true);

		const resB = await syncVault(dbB, keyB, adapterB, {}, {});
		expect(resB.summary.pulledNodes).toBe(1);
		const bodyB = await dbB.getNodeBody(keyB, 'wd-note-1');
		expect(bodyB?.content).toBe('Cuerpo cifrado en Nextcloud');

		// 401 disconnects the adapter
		const badAdapter = new WebDavAdapter({
			baseUrl: 'https://cloud.example.com/remote.php/dav/files/ana',
			basePath: 'AoniKeep - Trabajo',
			username: 'ana',
			containerId: 'c3',
			password: 'wrong',
			fetchFn: server.fetchFn,
			forceWebFetch: true,
		});
		await expect(badAdapter.listFiles()).rejects.toThrow(/rechazada/i);
		expect(badAdapter.isConnected()).toBe(false);
	});
});

describe('SyncManager multi-provider lock isolation & offline local sync', () => {
	it('allows local-folder sync offline while unlocked and blocks when locked', async () => {
		const { backend } = createMockLocalBackend();
		const sync = new SyncManager({
			localBackend: backend,
			isDesktop: () => true,
		});
		sync.online = false;

		const vault = new VaultStore(new VaultDb(`mgr-local-${crypto.randomUUID()}`));
		await vault.createVault('pass-local-123');
		await vault.createNode(null, 'Nota offline');

		await sync.connectLocalFolder('c-local', 'Personal', 'C:\\Sync\\AoniKeep', vault);
		expect(sync.isConnected('c-local')).toBe(true);
		expect(sync.requiresNetwork('c-local')).toBe(false);
		expect(sync.getStatus('c-local')).not.toBe('offline');

		const summary = await sync.syncNow('c-local', 'Personal', vault);
		expect(summary?.pushedNodes).toBeGreaterThanOrEqual(1);

		vault.lock();
		sync.suspendSession('c-local');
		expect(sync.isConnected('c-local')).toBe(false);
		await expect(sync.syncNow('c-local', 'Personal', vault)).rejects.toThrow(
			/Desbloqueá el contenedor/i,
		);
	});

	it('never stores WebDAV password in localStorage and wipes credentials on lock', async () => {
		const server = createMockWebDavFetch({
			expectedUser: 'juan',
			expectedPass: 'super-secret-dav-pass',
			rootPrefix: '/dav',
		});
		const sync = new SyncManager({
			webdavFetch: server.fetchFn,
			forceWebFetch: true,
			isDesktop: () => false,
		});

		const vault = new VaultStore(new VaultDb(`mgr-dav-${crypto.randomUUID()}`));
		await vault.createVault('pass-dav-123');

		await sync.connectWebDav(
			'c-dav',
			'Trabajo',
			{
				url: 'https://cloud.example.com/dav',
				basePath: 'AoniKeep - Trabajo',
				username: 'juan',
				password: 'super-secret-dav-pass',
			},
			vault,
		);

		expect(sync.isConnected('c-dav')).toBe(true);
		const storedRaw = localStorage.getItem('aonikeep-sync-cfg-c-dav') ?? '';
		expect(storedRaw).toContain('"provider":"webdav"');
		expect(storedRaw).not.toContain('super-secret-dav-pass');

		sync.suspendSession('c-dav');
		expect(sync.isConnected('c-dav')).toBe(false);

		await expect(sync.syncNow('c-dav', 'Trabajo', vault)).rejects.toThrow(/Conectá WebDAV/i);
	});
});
