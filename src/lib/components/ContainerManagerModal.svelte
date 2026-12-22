<script lang="ts">
	import { onMount } from 'svelte';
	import { verifyAndUnlockVault } from '../crypto/vaultCrypto.js';
	import { containers, type ContainerEntry } from '../stores/containers.svelte.js';
	import { autoBackupManager } from '../stores/autoBackup.svelte.js';
	import { reminderManager } from '../stores/reminders.svelte.js';
	import { syncManager } from '../stores/sync.svelte.js';
	import { isTauriDesktop } from '../sync/googleAuth.js';
	import { pickLocalSyncFolder } from '../sync/localFolderAdapter.js';
	import type { GoogleDriveSpace, SyncProvider } from '../sync/types.js';

	interface Props {
		onclose: () => void;
	}

	let { onclose }: Props = $props();

	const ICONS = ['🌲', '💼', '🏠', '📚', '💻', '💰', '🔐', '🧪', '🎯', '📁'];

	let mode = $state<'create' | 'link'>('create');

	// Create local container state
	let newName = $state('');
	let newIcon = $state('💼');
	let nameInput = $state<HTMLInputElement>();

	// Link existing container from remote sync / local folder state
	const desktopMode = isTauriDesktop();
	let linkProvider = $state<Exclude<SyncProvider, 'none'>>('google-drive');
	let linkName = $state('');
	let linkIcon = $state('☁️');
	let linkSpace = $state<GoogleDriveSpace>('appDataFolder');
	let linkFolder = $state('');
	let linkClientId = $state('');
	let linkManualToken = $state('');
	let linkLocalPath = $state('');
	let linkWebDavUrl = $state('');
	let linkWebDavBasePath = $state('');
	let linkWebDavUser = $state('');
	let linkWebDavPass = $state('');
	let linkPassword = $state('');
	let linking = $state(false);
	let linkError = $state<string | null>(null);

	onMount(() => {
		nameInput?.focus();
	});

	async function handleCreate(e: SubmitEvent) {
		e.preventDefault();
		if (!newName.trim()) return;
		await containers.createContainer(newName.trim(), newIcon);
		newName = '';
		onclose();
	}

	async function handlePickLinkFolder() {
		linkError = null;
		const selected = await pickLocalSyncFolder();
		if (selected) linkLocalPath = selected;
	}

	async function handleLinkRemote(e: SubmitEvent) {
		e.preventDefault();
		linkError = null;
		if (!linkPassword) {
			linkError = 'Ingresá la clave maestra del contenedor.';
			return;
		}
		linking = true;
		let pendingAccessToken: string | null = null;
		let attached = false;
		try {
			if (linkProvider === 'local-folder') {
				const folder = linkLocalPath.trim();
				if (!folder) {
					linkError = 'Elegí o ingresá la carpeta local / Syncthing.';
					return;
				}
				const vaultMeta = await syncManager.fetchRemoteVaultMetaFromLocalFolder(folder);
				await verifyAndUnlockVault(vaultMeta, linkPassword);
				const tabName =
					linkName.trim() ||
					folder
						.split(/[\\/]/)
						.filter(Boolean)
						.pop()
						?.replace(/^AoniKeep\s*-\s*/i, '') ||
					'Contenedor local';
				const { entry, store } = await containers.linkRemoteContainer(
					tabName,
					'📁',
					vaultMeta,
					linkPassword,
				);
				await syncManager.connectLocalFolder(entry.id, entry.name, folder, store);
				await syncManager.syncNow(entry.id, entry.name, store);
			} else if (linkProvider === 'webdav') {
				const url = linkWebDavUrl.trim();
				const user = linkWebDavUser.trim();
				const basePath = linkWebDavBasePath.trim();
				if (!url || !user || !linkWebDavPass) {
					linkError = 'Completá URL WebDAV, usuario y contraseña.';
					return;
				}
				const vaultMeta = await syncManager.fetchRemoteVaultMetaFromWebDav({
					url,
					basePath,
					username: user,
					password: linkWebDavPass,
				});
				await verifyAndUnlockVault(vaultMeta, linkPassword);
				const tabName =
					linkName.trim() || basePath.replace(/^AoniKeep\s*-\s*/i, '') || 'Contenedor WebDAV';
				const { entry, store } = await containers.linkRemoteContainer(
					tabName,
					'🌐',
					vaultMeta,
					linkPassword,
				);
				await syncManager.connectWebDav(
					entry.id,
					entry.name,
					{ url, basePath, username: user, password: linkWebDavPass },
					store,
				);
				await syncManager.syncNow(entry.id, entry.name, store);
			} else {
				if (!linkFolder.trim()) {
					linkError = 'Completá el nombre de la carpeta en Drive.';
					return;
				}
				const { vaultMeta, session } = await syncManager.fetchRemoteVaultMetaFromGoogleDrive({
					folderName: linkFolder.trim(),
					space: linkSpace,
					googleClientId: linkClientId.trim(),
					manualToken: linkManualToken.trim() || undefined,
				});
				pendingAccessToken = session.accessToken;

				// Verify master password before creating the local container
				await verifyAndUnlockVault(vaultMeta, linkPassword);

				const tabName = linkName.trim() || linkFolder.trim().replace(/^AoniKeep\s*-\s*/i, '');
				const { entry, store } = await containers.linkRemoteContainer(
					tabName,
					linkIcon,
					vaultMeta,
					linkPassword,
				);

				syncManager.updateConfig(entry.id, entry.name, {
					provider: 'google-drive',
					googleClientId: linkClientId.trim(),
					googleDriveSpace: linkSpace,
					folderName: linkFolder.trim(),
					autoSync: true,
				});
				await syncManager.attachLinkedSession(entry.id, entry.name, session, store);
				attached = true;
				await syncManager.syncNow(entry.id, entry.name, store);
			}

			linkManualToken = '';
			onclose();
		} catch (err) {
			if (!attached && pendingAccessToken) {
				await syncManager.cleanupPendingLinkSession(pendingAccessToken);
			}
			linkError = err instanceof Error ? err.message : 'No se pudo vincular el contenedor.';
		} finally {
			linkPassword = '';
			linkWebDavPass = '';
			linking = false;
		}
	}

	async function handleOpen(entry: ContainerEntry) {
		await containers.selectTab(entry.id);
		onclose();
	}

	function handleRename(entry: ContainerEntry) {
		const updated = window.prompt('Nuevo nombre del contenedor:', entry.name);
		if (updated && updated.trim()) {
			containers.renameContainer(entry.id, updated.trim());
		}
	}

	async function handleDelete(entry: ContainerEntry) {
		if (containers.containers.length <= 1) {
			window.alert('Debe quedar al menos un contenedor.');
			return;
		}
		const ok = window.confirm(
			`¿Eliminar permanentemente el contenedor "${entry.name}" y TODAS sus notas cifradas locales?`,
		);
		if (ok) {
			await syncManager.disconnect(entry.id).catch(() => {});
			reminderManager.clearContainer(entry.id);
			autoBackupManager.clearContainer(entry.id);
			await containers.deleteContainer(entry.id);
		}
	}
</script>

<!-- svelte-ignore a11y_click_events_have_key_events -->
<!-- svelte-ignore a11y_no_static_element_interactions -->
<div class="modal-backdrop" onclick={onclose}>
	<div
		class="modal-card"
		role="dialog"
		aria-modal="true"
		aria-label="Contenedores de AoniKeep"
		tabindex="-1"
		onclick={(e) => e.stopPropagation()}
		onkeydown={(e) => {
			if (e.key === 'Escape') onclose();
		}}>
		<header class="modal-header">
			<div>
				<strong>Contenedores independientes</strong>
				<div class="mode-tabs">
					<button
						type="button"
						class="mode-btn"
						class:active={mode === 'create'}
						onclick={() => (mode = 'create')}>
						+ Nuevo contenedor
					</button>
					<button
						type="button"
						class="mode-btn"
						class:active={mode === 'link'}
						onclick={() => (mode = 'link')}>
						☁️ Abrir existente
					</button>
				</div>
			</div>
			<button type="button" class="close-btn" aria-label="Cerrar" onclick={onclose}>×</button>
		</header>

		{#if mode === 'create'}
			<form class="create-box" onsubmit={handleCreate}>
				<div class="section-label">Crear nuevo contenedor (bóveda y clave independientes)</div>
				<div class="icon-row">
					{#each ICONS as icon}
						<button
							type="button"
							class="icon-opt"
							class:chosen={newIcon === icon}
							onclick={() => (newIcon = icon)}>
							{icon}
						</button>
					{/each}
				</div>
				<div class="input-row">
					<input
						bind:this={nameInput}
						type="text"
						bind:value={newName}
						placeholder="Ej: Trabajo, Personal, Finanzas…"
						required />
					<button type="submit" class="primary-btn">Crear</button>
				</div>
			</form>
		{:else}
			<form class="create-box" onsubmit={handleLinkRemote}>
				<div class="section-label">
					Abrir un contenedor existente sincronizado (con la misma clave maestra)
				</div>
				<div class="field-grid">
					<select bind:value={linkProvider} disabled={linking}>
						<option value="google-drive">☁️ Google Drive</option>
						{#if desktopMode}
							<option value="local-folder">📁 Carpeta local / Syncthing</option>
						{/if}
						<option value="webdav">🌐 WebDAV / Nextcloud</option>
					</select>

					{#if linkProvider === 'local-folder'}
						<div class="inline-picker">
							<input
								type="text"
								bind:value={linkLocalPath}
								placeholder="Ruta de carpeta Syncthing / local"
								required
								disabled={linking} />
							<button type="button" class="sec-btn" disabled={linking} onclick={() => void handlePickLinkFolder()}>
								📂
							</button>
						</div>
					{:else if linkProvider === 'webdav'}
						<input
							type="url"
							bind:value={linkWebDavUrl}
							placeholder="URL WebDAV (https://...)"
							required
							disabled={linking} />
						<input
							type="text"
							bind:value={linkWebDavBasePath}
							placeholder="Subcarpeta (ej: AoniKeep - Personal)"
							disabled={linking} />
						<input
							type="text"
							bind:value={linkWebDavUser}
							placeholder="Usuario WebDAV"
							required
							disabled={linking} />
						<input
							type="password"
							bind:value={linkWebDavPass}
							placeholder="Contraseña / App password WebDAV"
							required
							disabled={linking} />
					{:else}
						<select bind:value={linkSpace} disabled={linking}>
							<option value="appDataFolder">🔒 Oculto en Drive (appDataFolder)</option>
							<option value="drive">📁 Carpeta visible en "Mi unidad"</option>
						</select>
						<input
							type="text"
							bind:value={linkFolder}
							placeholder="Carpeta en Drive (ej: AoniKeep - Personal)"
							required
							disabled={linking} />
					{/if}

					<input
						type="text"
						bind:value={linkName}
						placeholder="Nombre de la pestaña (opcional)"
						disabled={linking} />
					<input
						type="password"
						bind:value={linkPassword}
						placeholder="Clave maestra del contenedor"
						required
						disabled={linking} />
				</div>

				{#if linkProvider === 'google-drive'}
					<details class="advanced-box">
						<summary>Opciones avanzadas</summary>
						<div class="advanced-body">
							<input
								type="text"
								class="full-input"
								bind:value={linkClientId}
								placeholder="Google OAuth Client ID personalizado (opcional)"
								disabled={linking} />
							<input
								type="password"
								class="full-input"
								bind:value={linkManualToken}
								placeholder="O pegar OAuth Bearer Token manual…"
								disabled={linking} />
						</div>
					</details>
				{/if}

				{#if linkError}
					<p class="error" role="alert">{linkError}</p>
				{/if}

				<div class="link-actions">
					<button type="submit" class="primary-btn" disabled={linking}>
						{#if linking}
							Conectando y descargando…
						{:else if linkProvider === 'local-folder'}
							📁 Conectar y abrir desde carpeta
						{:else if linkProvider === 'webdav'}
							🌐 Conectar y abrir desde WebDAV
						{:else}
							☁️ Conectar y abrir desde Drive
						{/if}
					</button>
				</div>
			</form>
		{/if}

		<div class="list-box">
			<div class="section-label">Tus contenedores ({containers.containers.length})</div>
			{#each containers.containers as entry (entry.id)}
				{@const isOpen = containers.openTabIds.includes(entry.id)}
				{@const store = containers.getStore(entry.id)}
				{@const statusLabel = !isOpen
					? 'Cerrado'
					: store?.status === 'unlocked'
						? '🔓 Desbloqueado'
						: store?.status === 'uninitialized'
							? 'Sin configurar'
							: '🔒 Bloqueado'}
				<div class="entry-row">
					<button type="button" class="entry-main" onclick={() => void handleOpen(entry)}>
						<span>{entry.icon}</span>
						<span class="entry-name">{entry.name}</span>
						<span class="entry-badge">{statusLabel}</span>
					</button>
					<button
						type="button"
						class="small-btn"
						title="Renombrar"
						onclick={() => handleRename(entry)}>
						✏️
					</button>
					<button
						type="button"
						class="small-btn danger"
						title="Eliminar contenedor"
						disabled={containers.containers.length <= 1}
						onclick={() => void handleDelete(entry)}>
						🗑️
					</button>
				</div>
			{/each}
		</div>
	</div>
</div>

<style>
	.modal-backdrop {
		position: fixed;
		inset: 0;
		z-index: 80;
		background: rgba(0, 0, 0, 0.58);
		display: grid;
		place-items: center;
		padding: 16px;
	}

	.modal-card {
		width: 100%;
		max-width: 520px;
		max-height: 85vh;
		display: flex;
		flex-direction: column;
		background: var(--bg-sidebar);
		border: 1px solid var(--border-strong);
		border-radius: 14px;
		box-shadow: var(--shadow-md);
		overflow: hidden;
	}

	.modal-header {
		display: flex;
		align-items: flex-start;
		justify-content: space-between;
		padding: 12px 16px;
		border-bottom: 1px solid var(--border-subtle);
	}

	.mode-tabs {
		display: flex;
		gap: 6px;
		margin-top: 8px;
	}

	.mode-btn {
		padding: 4px 10px;
		border-radius: 7px;
		border: 1px solid var(--border-subtle);
		background: var(--bg-surface);
		color: var(--fg-secondary);
		font-size: 0.78rem;
		cursor: pointer;
	}

	.mode-btn.active {
		border-color: var(--accent);
		color: var(--accent);
		background: var(--bg-selected);
	}

	.close-btn {
		border: none;
		background: transparent;
		color: var(--fg-secondary);
		font-size: 1.3rem;
		cursor: pointer;
	}

	.create-box {
		padding: 14px 16px;
		border-bottom: 1px solid var(--border-subtle);
		display: flex;
		flex-direction: column;
		gap: 10px;
	}

	.section-label {
		font-size: 0.78rem;
		color: var(--fg-muted);
	}

	.icon-row {
		display: flex;
		flex-wrap: wrap;
		gap: 4px;
	}

	.icon-opt {
		padding: 4px 7px;
		border-radius: 6px;
		border: 1px solid var(--border-subtle);
		background: var(--bg-surface);
		cursor: pointer;
		font-size: 0.92rem;
	}

	.icon-opt.chosen {
		border-color: var(--accent);
		background: var(--bg-selected);
	}

	.input-row,
	.link-actions {
		display: flex;
		gap: 8px;
	}

	.field-grid {
		display: flex;
		flex-direction: column;
		gap: 7px;
	}

	.input-row input,
	.field-grid input,
	.field-grid select,
	.full-input {
		flex: 1;
		padding: 8px 10px;
		border-radius: 8px;
		border: 1px solid var(--border-strong);
		background: var(--bg-app);
		color: var(--fg-primary);
		font-size: 0.88rem;
	}

	.primary-btn {
		padding: 8px 14px;
		border: none;
		border-radius: 8px;
		background: var(--accent-strong);
		color: #fff;
		font-weight: 600;
		font-size: 0.86rem;
		cursor: pointer;
	}

	.primary-btn:disabled {
		opacity: 0.55;
		cursor: wait;
	}

	.inline-picker {
		display: flex;
		gap: 6px;
	}

	.inline-picker input {
		flex: 1;
		min-width: 0;
	}

	.sec-btn {
		padding: 7px 10px;
		border-radius: 8px;
		border: 1px solid var(--border-subtle);
		background: var(--bg-surface);
		color: var(--fg-primary);
		cursor: pointer;
	}

	.advanced-box {
		border: 1px solid var(--border-subtle);
		border-radius: 8px;
		padding: 7px 10px;
		background: var(--bg-surface);
	}

	.advanced-box summary {
		cursor: pointer;
		font-size: 0.78rem;
		color: var(--fg-muted);
		user-select: none;
	}

	.advanced-body {
		display: flex;
		flex-direction: column;
		gap: 7px;
		margin-top: 8px;
	}

	.error {
		margin: 0;
		padding: 7px 10px;
		border-radius: 8px;
		background: color-mix(in srgb, var(--danger) 14%, transparent);
		color: var(--danger);
		font-size: 0.8rem;
	}

	.list-box {
		padding: 12px 16px 16px;
		overflow-y: auto;
		display: flex;
		flex-direction: column;
		gap: 6px;
	}

	.entry-row {
		display: flex;
		align-items: center;
		gap: 6px;
	}

	.entry-main {
		flex: 1;
		display: flex;
		align-items: center;
		gap: 8px;
		padding: 8px 10px;
		border-radius: 8px;
		border: 1px solid var(--border-subtle);
		background: var(--bg-surface);
		color: var(--fg-primary);
		cursor: pointer;
		text-align: left;
	}

	.entry-main:hover {
		background: var(--bg-hover);
	}

	.entry-name {
		flex: 1;
		font-weight: 500;
	}

	.entry-badge {
		font-size: 0.72rem;
		color: var(--fg-muted);
	}

	.small-btn {
		padding: 7px 8px;
		border-radius: 8px;
		border: 1px solid var(--border-subtle);
		background: var(--bg-surface);
		cursor: pointer;
	}

	.small-btn:disabled {
		opacity: 0.4;
		cursor: not-allowed;
	}
</style>
