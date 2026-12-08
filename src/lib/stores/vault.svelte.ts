import {
	createVaultMeta,
	verifyAndUnlockVault,
	verifyPin,
} from '../crypto/vaultCrypto.js';
import { VaultDb } from '../storage/vaultDb.js';
import {
	canMoveNode,
	computeMoveUpdates,
	flattenVisibleTree,
	getBreadcrumb,
	getSubtreeIds,
	type FlatTreeItem,
} from '../tree/treeUtils.js';
import type { NodeBody, NodeMeta, SortMode, VaultMeta } from '../types.js';

export type VaultStatus = 'loading' | 'uninitialized' | 'locked' | 'unlocked';

const MAX_BODY_CACHE = 100;

export class VaultStore {
	status = $state<VaultStatus>('loading');
	vaultMeta = $state<VaultMeta | null>(null);
	nodes = $state<NodeMeta[]>([]);
	selectedNodeId = $state<string | null>(null);
	selectedBody = $state<NodeBody | null>(null);
	loadingBody = $state(false);
	expandedIds = $state<Set<string>>(new Set());
	sortMode = $state<SortMode>('manual');
	unlockedProtectedIds = $state<Set<string>>(new Set());
	error = $state<string | null>(null);

	private db: VaultDb;
	private key: CryptoKey | null = null;
	private bodyCache = new Map<string, NodeBody>();
	private autoLockTimer: ReturnType<typeof setTimeout> | null = null;

	visibleTree = $derived<FlatTreeItem[]>(
		flattenVisibleTree(this.nodes, this.expandedIds, this.sortMode),
	);

	selectedNode = $derived<NodeMeta | null>(
		this.selectedNodeId
			? (this.nodes.find((n) => n.id === this.selectedNodeId && n.deletedAt === null) ?? null)
			: null,
	);

	selectedBreadcrumb = $derived<NodeMeta[]>(
		this.selectedNodeId ? getBreadcrumb(this.nodes, this.selectedNodeId) : [],
	);

	isSelectedProtectedLocked = $derived<boolean>(
		Boolean(
			this.selectedNode &&
				this.selectedNode.isProtected &&
				!this.unlockedProtectedIds.has(this.selectedNode.id),
		),
	);

	constructor(db?: VaultDb) {
		this.db = db ?? new VaultDb();
	}

	async init(): Promise<void> {
		this.status = 'loading';
		this.error = null;
		const meta = await this.db.getVaultMeta();
		if (!meta) {
			this.vaultMeta = null;
			this.status = 'uninitialized';
			return;
		}
		this.vaultMeta = meta;
		this.status = 'locked';
	}

	async createVault(
		password: string,
		options?: { protectedPin?: string; autoLockMinutes?: number },
	): Promise<void> {
		this.error = null;
		const { meta, key } = await createVaultMeta(password, options);
		await this.db.putVaultMeta(meta);
		this.vaultMeta = meta;
		this.key = key;
		this.nodes = [];
		this.bodyCache.clear();
		this.unlockedProtectedIds = new Set();
		this.status = 'unlocked';
		this.resetAutoLock();

		// Create a welcoming root node so the user starts with something immediately usable.
		const welcome = await this.createNode(null, 'Bienvenido a AoniKeep', {
			icon: '🌲',
			initialContent:
				'# Bienvenido a AoniKeep\n\nTu bóveda cifrada de extremo a extremo está lista.\n\n- Creá sub-nodos infinitos desde el árbol lateral (estilo CherryTree).\n- Marcá notas sensibles como **Protegidas** para bloquear su vista previa.\n- Todo se cifra localmente antes de guardarse.',
		});
		await this.selectNode(welcome.id);
	}

	async unlock(password: string): Promise<void> {
		if (!this.vaultMeta) throw new Error('No hay bóveda inicializada');
		this.error = null;
		const key = await verifyAndUnlockVault(this.vaultMeta, password);
		const allMetas = await this.db.getAllNodeMeta(key);
		this.key = key;
		this.nodes = allMetas.filter((n) => n.deletedAt === null);
		this.bodyCache.clear();
		this.unlockedProtectedIds = new Set();
		this.status = 'unlocked';
		this.resetAutoLock();

		if (this.nodes.length > 0) {
			const first = this.visibleTree[0]?.node;
			if (first) {
				await this.selectNode(first.id);
			}
		} else {
			this.selectedNodeId = null;
			this.selectedBody = null;
		}
	}

	lock(): void {
		this.clearAutoLock();
		this.key = null;
		this.nodes = [];
		this.selectedNodeId = null;
		this.selectedBody = null;
		this.bodyCache.clear();
		this.unlockedProtectedIds = new Set();
		this.status = this.vaultMeta ? 'locked' : 'uninitialized';
	}

	touchActivity(): void {
		if (this.status === 'unlocked') {
			this.resetAutoLock();
		}
	}

	private clearAutoLock(): void {
		if (this.autoLockTimer) {
			clearTimeout(this.autoLockTimer);
			this.autoLockTimer = null;
		}
	}

	private resetAutoLock(): void {
		this.clearAutoLock();
		const mins = this.vaultMeta?.autoLockMinutes ?? 15;
		if (mins <= 0) return;
		this.autoLockTimer = setTimeout(() => {
			this.lock();
		}, mins * 60_000);
	}

	toggleExpand(id: string): void {
		const next = new Set(this.expandedIds);
		if (next.has(id)) next.delete(id);
		else next.add(id);
		this.expandedIds = next;
	}

	expandNode(id: string): void {
		if (this.expandedIds.has(id)) return;
		const next = new Set(this.expandedIds);
		next.add(id);
		this.expandedIds = next;
	}

	async selectNode(id: string | null): Promise<void> {
		this.selectedNodeId = id;
		if (!id || !this.key) {
			this.selectedBody = null;
			return;
		}
		const node = this.nodes.find((n) => n.id === id);
		if (!node) {
			this.selectedBody = null;
			return;
		}
		// Never decrypt or expose body of a locked protected node until explicitly unlocked.
		if (node.isProtected && !this.unlockedProtectedIds.has(id)) {
			this.selectedBody = null;
			return;
		}
		await this.loadSelectedBody(id);
	}

	private async loadSelectedBody(id: string): Promise<void> {
		if (!this.key) return;
		const cached = this.bodyCache.get(id);
		if (cached) {
			this.selectedBody = cached;
			return;
		}
		this.loadingBody = true;
		try {
			const loaded = await this.db.getNodeBody(this.key, id);
			const body: NodeBody = loaded ?? { id, content: '', updatedAt: Date.now(), rev: 1 };
			this.putBodyCache(body);
			if (this.selectedNodeId === id) {
				this.selectedBody = body;
			}
		} finally {
			this.loadingBody = false;
		}
	}

	private putBodyCache(body: NodeBody): void {
		if (this.bodyCache.has(body.id)) {
			this.bodyCache.delete(body.id);
		} else if (this.bodyCache.size >= MAX_BODY_CACHE) {
			const oldest = this.bodyCache.keys().next().value;
			if (oldest) this.bodyCache.delete(oldest);
		}
		this.bodyCache.set(body.id, body);
	}

	async createNode(
		parentId: string | null,
		title = 'Nueva nota',
		options?: { icon?: string | null; color?: string | null; initialContent?: string },
	): Promise<NodeMeta> {
		if (!this.key) throw new Error('Bóveda bloqueada');
		const now = Date.now();
		const siblings = this.nodes.filter((n) => n.parentId === parentId && n.deletedAt === null);
		const maxOrder = siblings.reduce((max, n) => Math.max(max, n.order), -1);

		const meta: NodeMeta = {
			id: globalThis.crypto.randomUUID(),
			parentId,
			order: maxOrder + 1,
			title,
			icon: options?.icon ?? null,
			color: options?.color ?? null,
			isReadOnly: false,
			isProtected: false,
			attachmentIds: [],
			createdAt: now,
			updatedAt: now,
			deletedAt: null,
			rev: 1,
		};
		const body: NodeBody = {
			id: meta.id,
			content: options?.initialContent ?? '',
			updatedAt: now,
			rev: 1,
		};

		await Promise.all([
			this.db.saveNodeMeta(this.key, meta),
			this.db.saveNodeBody(this.key, body),
		]);

		this.nodes = [...this.nodes, meta];
		this.putBodyCache(body);
		if (parentId) this.expandNode(parentId);
		return meta;
	}

	async updateNodeMeta(
		id: string,
		patch: Partial<Pick<NodeMeta, 'title' | 'icon' | 'color' | 'isReadOnly' | 'isProtected'>>,
	): Promise<void> {
		if (!this.key) return;
		const idx = this.nodes.findIndex((n) => n.id === id);
		if (idx === -1) return;
		const current = this.nodes[idx];
		const updated: NodeMeta = {
			...current,
			...patch,
			updatedAt: Date.now(),
			rev: current.rev + 1,
		};
		await this.db.saveNodeMeta(this.key, updated);
		const copy = [...this.nodes];
		copy[idx] = updated;
		this.nodes = copy;

		if (patch.isProtected === true) {
			// Newly protected node starts unlocked in current session so user doesn't get kicked out immediately,
			// or can be re-locked with one click.
			const next = new Set(this.unlockedProtectedIds);
			next.add(id);
			this.unlockedProtectedIds = next;
		}
	}

	async saveNodeContent(id: string, content: string): Promise<void> {
		if (!this.key) return;
		const node = this.nodes.find((n) => n.id === id);
		if (!node || node.isReadOnly) return;
		const now = Date.now();
		const prevBody = this.bodyCache.get(id);
		const nextBody: NodeBody = {
			id,
			content,
			updatedAt: now,
			rev: (prevBody?.rev ?? node.rev) + 1,
		};
		this.putBodyCache(nextBody);
		if (this.selectedNodeId === id) {
			this.selectedBody = nextBody;
		}
		await this.db.saveNodeBody(this.key, nextBody);
	}

	async deleteNode(id: string): Promise<void> {
		if (!this.key) return;
		const subtreeIds = getSubtreeIds(this.nodes, id);
		const now = Date.now();
		const tombstones: NodeMeta[] = [];
		const remaining: NodeMeta[] = [];

		for (const node of this.nodes) {
			if (subtreeIds.has(node.id)) {
				tombstones.push({ ...node, deletedAt: now, updatedAt: now, rev: node.rev + 1 });
				this.bodyCache.delete(node.id);
			} else {
				remaining.push(node);
			}
		}

		await this.db.saveNodeMetaBatch(this.key, tombstones);
		this.nodes = remaining;

		if (this.selectedNodeId && subtreeIds.has(this.selectedNodeId)) {
			const fallback = this.visibleTree[0]?.node.id ?? null;
			await this.selectNode(fallback);
		}
	}

	async moveNode(nodeId: string, targetParentId: string | null, targetIndex: number): Promise<boolean> {
		if (!this.key) return false;
		if (!canMoveNode(this.nodes, nodeId, targetParentId)) return false;
		const updates = computeMoveUpdates(this.nodes, nodeId, targetParentId, targetIndex);
		if (updates.length === 0) return false;

		await this.db.saveNodeMetaBatch(this.key, updates);
		const updateMap = new Map(updates.map((u) => [u.id, u]));
		this.nodes = this.nodes.map((n) => updateMap.get(n.id) ?? n);
		if (targetParentId) this.expandNode(targetParentId);
		this.sortMode = 'manual';
		return true;
	}

	async unlockProtectedNode(id: string, secret: string): Promise<boolean> {
		if (!this.vaultMeta) return false;
		let ok = false;
		if (this.vaultMeta.protectedPinSalt && this.vaultMeta.protectedPinHash) {
			ok = await verifyPin(secret, this.vaultMeta.protectedPinSalt, this.vaultMeta.protectedPinHash);
		}
		if (!ok) {
			try {
				await verifyAndUnlockVault(this.vaultMeta, secret);
				ok = true;
			} catch {
				ok = false;
			}
		}
		if (!ok) return false;

		const next = new Set(this.unlockedProtectedIds);
		next.add(id);
		this.unlockedProtectedIds = next;
		if (this.selectedNodeId === id) {
			await this.loadSelectedBody(id);
		}
		return true;
	}

	relockProtectedNode(id: string): void {
		const next = new Set(this.unlockedProtectedIds);
		next.delete(id);
		this.unlockedProtectedIds = next;
		this.bodyCache.delete(id);
		if (this.selectedNodeId === id) {
			this.selectedBody = null;
		}
	}
}

export const vault = new VaultStore();
