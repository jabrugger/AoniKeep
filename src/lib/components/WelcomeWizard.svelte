<script lang="ts">
	import { verifyAndUnlockVault } from '../crypto/vaultCrypto.js';
	import {
		flatBackupToImportedTree,
		insertImportedTreeIntoVault,
		parseAoniKeepBackup,
		type ExportedAttachmentRecord,
		type ImportedTreeNode,
	} from '../portability/aonikeepBackup.js';
	import {
		parseCherryTreeCtd,
		parseJoplinJex,
		parseStandardNotesJson,
	} from '../portability/importers.js';
	import { containers } from '../stores/containers.svelte.js';
	import { syncManager } from '../stores/sync.svelte.js';
	import { isTauriDesktop } from '../sync/googleAuth.js';
	import { pickLocalSyncFolder } from '../sync/localFolderAdapter.js';
	import type { GoogleDriveSpace, SyncProvider } from '../sync/types.js';

	type Step = 'choose' | 'create' | 'drive' | 'import';

	const ICONS = ['🌲', '💼', '🏠', '📚', '💻', '💰', '🔐', '🎯'];

	let step = $state<Step>('choose');
	let busy = $state(false);
	let errorMsg = $state<string | null>(null);

	// 1. Create new container
	let newName = $state('Personal');
	let newIcon = $state('🌲');
	let newPassword = $state('');
	let newConfirm = $state('');
	let newPin = $state('');
	let newRememberOnDevice = $state(false);

	// 2. Open from sync provider (Google Drive, Local Folder/Syncthing, WebDAV/Nextcloud)
	const desktopMode = isTauriDesktop();
	let linkProvider = $state<Exclude<SyncProvider, 'none'>>('google-drive');
	let driveSpace = $state<GoogleDriveSpace>('appDataFolder');
	let driveFolder = $state('AoniKeep - Personal');
	let driveTabName = $state('');
	let driveClientId = $state('');
	let driveManualToken = $state('');
	let localFolderPath = $state('');
	let webdavUrl = $state('');
	let webdavBasePath = $state('AoniKeep - Personal');
	let webdavUser = $state('');
	let webdavPass = $state('');
	let drivePassword = $state('');

	// 3. Import from offline backup
	let importFile = $state<File | null>(null);
	let importBackupPass = $state('');
	let importContainerName = $state('');
	let importIcon = $state('📦');
	let importMasterPass = $state('');
	let importMasterConfirm = $state('');

	function goStep(next: Step) {
		errorMsg = null;
		step = next;
	}

	async function handleCreate(e: SubmitEvent) {
		e.preventDefault();
		errorMsg = null;
		if (!newName.trim()) {
			errorMsg = 'Elegí un nombre para el contenedor (ej. Personal o Trabajo).';
			return;
		}
		if (newPassword.length < 8) {
			errorMsg = 'La clave maestra debe tener al menos 8 caracteres.';
			return;
		}
		if (newPassword !== newConfirm) {
			errorMsg = 'Las claves no coinciden.';
			return;
		}

		busy = true;
		try {
			await containers.createInitializedContainer(newName.trim(), newIcon, newPassword, {
				protectedPin: newPin.trim() || undefined,
				rememberOnDevice: newRememberOnDevice,
			});
			newPassword = '';
			newConfirm = '';
			newPin = '';
			newRememberOnDevice = false;
		} catch (err) {
			errorMsg = err instanceof Error ? err.message : 'No se pudo crear el contenedor.';
		} finally {
			busy = false;
		}
	}

	async function handlePickLocalFolder() {
		errorMsg = null;
		const selected = await pickLocalSyncFolder();
		if (selected) localFolderPath = selected;
	}

	async function handleOpenFromDrive(e: SubmitEvent) {
		e.preventDefault();
		errorMsg = null;
		if (!drivePassword) {
			errorMsg = 'Ingresá la clave maestra del contenedor.';
			return;
		}

		busy = true;
		let pendingAccessToken: string | null = null;
		let attached = false;
		try {
			if (linkProvider === 'local-folder') {
				const folder = localFolderPath.trim();
				if (!folder) {
					errorMsg = 'Elegí o ingresá la carpeta local / Syncthing.';
					return;
				}
				const vaultMeta = await syncManager.fetchRemoteVaultMetaFromLocalFolder(folder);
				await verifyAndUnlockVault(vaultMeta, drivePassword);
				const name =
					driveTabName.trim() ||
					folder
						.split(/[\\/]/)
						.filter(Boolean)
						.pop()
						?.replace(/^AoniKeep\s*-\s*/i, '') ||
					'Personal';
				const { entry, store } = await containers.linkRemoteContainer(
					name,
					'📁',
					vaultMeta,
					drivePassword,
				);
				await syncManager.connectLocalFolder(entry.id, entry.name, folder, store);
				await syncManager.syncNow(entry.id, entry.name, store);
			} else if (linkProvider === 'webdav') {
				const url = webdavUrl.trim();
				const user = webdavUser.trim();
				const basePath = webdavBasePath.trim();
				if (!url || !user || !webdavPass) {
					errorMsg = 'Completá la URL WebDAV, usuario y contraseña.';
					return;
				}
				const vaultMeta = await syncManager.fetchRemoteVaultMetaFromWebDav({
					url,
					basePath,
					username: user,
					password: webdavPass,
				});
				await verifyAndUnlockVault(vaultMeta, drivePassword);
				const name =
					driveTabName.trim() || basePath.replace(/^AoniKeep\s*-\s*/i, '') || 'Personal';
				const { entry, store } = await containers.linkRemoteContainer(
					name,
					'🌐',
					vaultMeta,
					drivePassword,
				);
				await syncManager.connectWebDav(
					entry.id,
					entry.name,
					{ url, basePath, username: user, password: webdavPass },
					store,
				);
				await syncManager.syncNow(entry.id, entry.name, store);
			} else {
				if (!driveFolder.trim()) {
					errorMsg = 'Completá la carpeta de Google Drive.';
					return;
				}
				const { vaultMeta, session } = await syncManager.fetchRemoteVaultMetaFromGoogleDrive({
					folderName: driveFolder.trim(),
					space: driveSpace,
					googleClientId: driveClientId.trim(),
					manualToken: driveManualToken.trim() || undefined,
				});
				pendingAccessToken = session.accessToken;
				await verifyAndUnlockVault(vaultMeta, drivePassword);

				const name = driveTabName.trim() || driveFolder.trim().replace(/^AoniKeep\s*-\s*/i, '');
				const { entry, store } = await containers.linkRemoteContainer(
					name,
					'☁️',
					vaultMeta,
					drivePassword,
				);

				syncManager.updateConfig(entry.id, entry.name, {
					provider: 'google-drive',
					googleClientId: driveClientId.trim(),
					googleDriveSpace: driveSpace,
					folderName: driveFolder.trim(),
					autoSync: true,
				});
				await syncManager.attachLinkedSession(entry.id, entry.name, session, store);
				attached = true;
				await syncManager.syncNow(entry.id, entry.name, store);
			}

			driveManualToken = '';
		} catch (err) {
			if (!attached && pendingAccessToken) {
				await syncManager.cleanupPendingLinkSession(pendingAccessToken);
			}
			errorMsg = err instanceof Error ? err.message : 'No se pudo abrir el contenedor.';
		} finally {
			drivePassword = '';
			webdavPass = '';
			busy = false;
		}
	}

	function onPickImportFile(e: Event) {
		const input = e.currentTarget as HTMLInputElement;
		const file = input.files?.[0] ?? null;
		importFile = file;
		if (file && !importContainerName.trim()) {
			importContainerName = file.name.replace(/\.(aonikeep|ctd|jex|json|md|txt)$/i, '');
		}
	}

	async function handleImportBackup(e: SubmitEvent) {
		e.preventDefault();
		errorMsg = null;
		if (!importFile) {
			errorMsg = 'Elegí un archivo de backup para importar.';
			return;
		}
		if (importMasterPass.length < 8) {
			errorMsg = 'La clave maestra para tu nuevo contenedor local debe tener al menos 8 caracteres.';
			return;
		}
		if (importMasterPass !== importMasterConfirm) {
			errorMsg = 'Las claves maestras no coinciden.';
			return;
		}

		busy = true;
		try {
			const lower = importFile.name.toLowerCase();
			let importedRoots: ImportedTreeNode[] = [];
			let importedAttachments: ExportedAttachmentRecord[] = [];
			let suggestedName = importContainerName.trim();

			if (lower.endsWith('.aonikeep')) {
				const raw = await importFile.text();
				const payload = await parseAoniKeepBackup(raw, importBackupPass || undefined);
				importedRoots = flatBackupToImportedTree(payload.nodes);
				importedAttachments = payload.attachments ?? [];
				if (!suggestedName && payload.containerName) suggestedName = payload.containerName;
			} else if (lower.endsWith('.ctd')) {
				importedRoots = parseCherryTreeCtd(await importFile.text());
			} else if (lower.endsWith('.jex')) {
				importedRoots = parseJoplinJex(new Uint8Array(await importFile.arrayBuffer()));
			} else if (lower.endsWith('.json')) {
				importedRoots = parseStandardNotesJson(await importFile.text());
			} else if (lower.endsWith('.md') || lower.endsWith('.txt')) {
				importedRoots = [
					{
						title: importFile.name.replace(/\.(md|txt)$/i, ''),
						content: await importFile.text(),
						children: [],
					},
				];
			} else {
				throw new Error(
					'Formato no soportado. Usá .aonikeep, .ctd (CherryTree), .jex (Joplin), .json (Standard Notes) o .md.',
				);
			}

			await containers.createInitializedContainer(
				suggestedName || 'Importado',
				importIcon,
				importMasterPass,
				{
					afterCreate: async (store) => {
						// Remove the auto-welcome note if we imported real notes so the tree stays clean
						if (importedRoots.length > 0 && store.nodes.length === 1) {
							await store.deleteNode(store.nodes[0].id);
						}
						await insertImportedTreeIntoVault(store, importedRoots, null, importedAttachments);
						const first = store.visibleTree[0]?.node;
						if (first) await store.selectNode(first.id);
					},
				},
			);

			importBackupPass = '';
			importMasterPass = '';
			importMasterConfirm = '';
		} catch (err) {
			if (err instanceof Error && err.message === 'PASSWORD_REQUIRED') {
				errorMsg = 'Este archivo .aonikeep está cifrado: ingresá su contraseña arriba.';
			} else {
				errorMsg = err instanceof Error ? err.message : 'No se pudo importar el backup.';
			}
		} finally {
			busy = false;
		}
	}
</script>

<main class="wizard-shell">
	<section class="wizard-card">
		<header class="wizard-header">
			<div class="logo" aria-hidden="true">🌲</div>
			<h1>Bienvenido a AoniKeep</h1>
			<p class="subtitle">
				Organizá tus notas en <strong>contenedores independientes</strong> (como archivos separados en pestañas: Personal, Trabajo, etc.), cifrados de extremo a extremo.
			</p>
		</header>

		{#if step === 'choose'}
			<div class="choices">
				<button type="button" class="choice-card" onclick={() => goStep('create')}>
					<span class="choice-icon" aria-hidden="true">✨</span>
					<div class="choice-text">
						<strong>Crear un contenedor nuevo</strong>
						<span>Empezá desde cero eligiendo nombre, clave maestra y PIN opcional.</span>
					</div>
				</button>

				<button type="button" class="choice-card" onclick={() => goStep('drive')}>
					<span class="choice-icon" aria-hidden="true">☁️</span>
					<div class="choice-text">
						<strong>Abrir contenedor sincronizado</strong>
						<span>Conectá un contenedor desde Google Drive, WebDAV / Nextcloud o carpeta local / Syncthing.</span>
					</div>
				</button>

				<button type="button" class="choice-card" onclick={() => goStep('import')}>
					<span class="choice-icon" aria-hidden="true">📦</span>
					<div class="choice-text">
						<strong>Importar desde un backup (offline)</strong>
						<span>Abrí un archivo <code>.aonikeep</code>, CherryTree (<code>.ctd</code>), Joplin (<code>.jex</code>) o Standard Notes (<code>.json</code>) sin internet.</span>
					</div>
				</button>
			</div>
		{:else if step === 'create'}
			<form class="wizard-form" onsubmit={handleCreate}>
				<div class="step-head">
					<button type="button" class="back-btn" onclick={() => goStep('choose')}>← Volver</button>
					<strong>Crear contenedor nuevo</strong>
				</div>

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

				<label class="field">
					<span>Nombre del contenedor</span>
					<input type="text" bind:value={newName} placeholder="Ej: Personal, Trabajo…" required disabled={busy} />
				</label>

				<label class="field">
					<span>Clave maestra <small>(mín. 8 caracteres — cifra todo el contenedor)</small></span>
					<input type="password" bind:value={newPassword} autocomplete="new-password" placeholder="Escribí una clave maestra" required disabled={busy} />
				</label>

				<label class="field">
					<span>Confirmar clave maestra</span>
					<input type="password" bind:value={newConfirm} autocomplete="new-password" placeholder="Repetí la clave maestra" required disabled={busy} />
				</label>

				<label class="field">
					<span>PIN para notas protegidas <small>(opcional)</small></span>
					<input type="password" bind:value={newPin} autocomplete="off" placeholder="Si lo dejás vacío, usará tu clave maestra" disabled={busy} />
				</label>

				{#if desktopMode}
					<label class="checkbox-row">
						<input type="checkbox" bind:checked={newRememberOnDevice} disabled={busy} />
						<span>Recordar en este equipo (abrir sin pedir clave al iniciar)</span>
					</label>
				{/if}

				{#if errorMsg}
					<p class="error" role="alert">{errorMsg}</p>
				{/if}

				<button type="submit" class="primary-btn" disabled={busy}>
					{busy ? 'Creando contenedor cifrado…' : 'Crear y empezar'}
				</button>
			</form>
		{:else if step === 'drive'}
			<form class="wizard-form" onsubmit={handleOpenFromDrive}>
				<div class="step-head">
					<button type="button" class="back-btn" onclick={() => goStep('choose')}>← Volver</button>
					<strong>Abrir contenedor sincronizado</strong>
				</div>

				<label class="field">
					<span>Origen de sincronización</span>
					<select bind:value={linkProvider} disabled={busy}>
						<option value="google-drive">☁️ Google Drive</option>
						{#if desktopMode}
							<option value="local-folder">📁 Carpeta local / Syncthing</option>
						{/if}
						<option value="webdav">🌐 WebDAV / Nextcloud</option>
					</select>
				</label>

				{#if linkProvider === 'local-folder'}
					<label class="field">
						<span>Carpeta local / Syncthing</span>
						<div style="display:flex;gap:8px">
							<input
								type="text"
								style="flex:1;min-width:0"
								bind:value={localFolderPath}
								placeholder="C:\Users\vos\Syncthing\AoniKeep - Personal"
								required
								disabled={busy} />
							<button type="button" class="back-btn" disabled={busy} onclick={() => void handlePickLocalFolder()}>
								📂 Elegir
							</button>
						</div>
					</label>
				{:else if linkProvider === 'webdav'}
					<label class="field">
						<span>URL del servidor WebDAV</span>
						<input type="url" bind:value={webdavUrl} placeholder="https://nube.ejemplo.com/remote.php/dav/files/usuario" required disabled={busy} />
					</label>
					<label class="field">
						<span>Subcarpeta remota</span>
						<input type="text" bind:value={webdavBasePath} placeholder="AoniKeep - Personal" disabled={busy} />
					</label>
					<label class="field">
						<span>Usuario WebDAV</span>
						<input type="text" bind:value={webdavUser} autocomplete="username" required disabled={busy} />
					</label>
					<label class="field">
						<span>Contraseña / App password WebDAV</span>
						<input type="password" bind:value={webdavPass} autocomplete="current-password" required disabled={busy} />
					</label>
				{:else}
					<label class="field">
						<span>Ubicación en Google Drive</span>
						<select bind:value={driveSpace} disabled={busy}>
							<option value="appDataFolder">🔒 Oculto en Drive (appDataFolder)</option>
							<option value="drive">📁 Carpeta visible en "Mi unidad"</option>
						</select>
					</label>

					<label class="field">
						<span>Carpeta en Google Drive</span>
						<input type="text" bind:value={driveFolder} placeholder="AoniKeep - Personal" required disabled={busy} />
					</label>
				{/if}

				<label class="field">
					<span>Nombre de la pestaña <small>(opcional)</small></span>
					<input type="text" bind:value={driveTabName} placeholder="Personal" disabled={busy} />
				</label>

				<label class="field">
					<span>Clave maestra del contenedor</span>
					<input type="password" bind:value={drivePassword} autocomplete="current-password" placeholder="Ingresá la clave maestra" required disabled={busy} />
				</label>

				{#if linkProvider === 'google-drive'}
					<details class="advanced-box">
						<summary>Opciones avanzadas</summary>
						<div class="advanced-body">
							<label class="field">
								<span>Google OAuth Client ID personalizado <small>(opcional)</small></span>
								<input type="text" bind:value={driveClientId} placeholder="Dejá vacío para usar el Client ID incluido" disabled={busy} />
							</label>
							<label class="field">
								<span>Token manual (OAuth Bearer)</span>
								<input type="password" bind:value={driveManualToken} placeholder="Pegar access token…" disabled={busy} />
							</label>
						</div>
					</details>
				{/if}

				{#if errorMsg}
					<p class="error" role="alert">{errorMsg}</p>
				{/if}

				<div class="btn-row">
					<button type="submit" class="primary-btn" disabled={busy}>
						{#if busy}
							Conectando y descifrando…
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
		{:else if step === 'import'}
			<form class="wizard-form" onsubmit={handleImportBackup}>
				<div class="step-head">
					<button type="button" class="back-btn" onclick={() => goStep('choose')}>← Volver</button>
					<strong>Importar desde backup (offline)</strong>
				</div>

				<label class="file-picker">
					<input
						type="file"
						accept=".aonikeep,.ctd,.jex,.json,.md,.txt"
						disabled={busy}
						onchange={onPickImportFile} />
					<span>{importFile ? `📄 ${importFile.name}` : '📂 Elegir archivo (.aonikeep, .ctd, .jex, .json, .md)'}</span>
				</label>

				{#if importFile?.name.toLowerCase().endsWith('.aonikeep')}
					<label class="field">
						<span>Contraseña del backup .aonikeep <small>(si está cifrado)</small></span>
						<input type="password" bind:value={importBackupPass} placeholder="Contraseña del archivo…" disabled={busy} />
					</label>
				{/if}

				<label class="field">
					<span>Nombre del contenedor local</span>
					<input type="text" bind:value={importContainerName} placeholder="Ej: Personal" required disabled={busy} />
				</label>

				<label class="field">
					<span>Nueva clave maestra local <small>(mín. 8 caracteres)</small></span>
					<input type="password" bind:value={importMasterPass} autocomplete="new-password" placeholder="Escribí una clave maestra" required disabled={busy} />
				</label>

				<label class="field">
					<span>Confirmar clave maestra</span>
					<input type="password" bind:value={importMasterConfirm} autocomplete="new-password" placeholder="Repetí la clave maestra" required disabled={busy} />
				</label>

				{#if errorMsg}
					<p class="error" role="alert">{errorMsg}</p>
				{/if}

				<button type="submit" class="primary-btn" disabled={busy || !importFile}>
					{busy ? 'Importando y cifrando…' : '📦 Importar y abrir'}
				</button>
			</form>
		{/if}
	</section>
</main>

<style>
	.wizard-shell {
		height: 100%;
		width: 100%;
		display: grid;
		place-items: center;
		padding: 20px;
		overflow-y: auto;
		background: radial-gradient(circle at top, color-mix(in srgb, var(--accent) 12%, var(--bg-app)), var(--bg-app));
	}

	.wizard-card {
		width: 100%;
		max-width: 520px;
		background: var(--bg-sidebar);
		border: 1px solid var(--border-subtle);
		border-radius: 16px;
		padding: 28px;
		box-shadow: var(--shadow-md);
	}

	.wizard-header {
		text-align: center;
		margin-bottom: 22px;
	}

	.logo {
		font-size: 2.3rem;
		margin-bottom: 6px;
	}

	h1 {
		margin: 0 0 8px;
		font-size: 1.5rem;
		letter-spacing: -0.02em;
	}

	.subtitle {
		margin: 0;
		color: var(--fg-secondary);
		font-size: 0.9rem;
		line-height: 1.5;
	}

	.choices {
		display: flex;
		flex-direction: column;
		gap: 10px;
	}

	.choice-card {
		width: 100%;
		display: flex;
		align-items: flex-start;
		gap: 14px;
		padding: 14px 16px;
		text-align: left;
		border-radius: 12px;
		border: 1px solid var(--border-subtle);
		background: var(--bg-surface);
		color: var(--fg-primary);
		cursor: pointer;
		transition: border-color 0.14s, background 0.14s;
	}

	.choice-card:hover {
		border-color: var(--accent);
		background: var(--bg-hover);
	}

	.choice-icon {
		font-size: 1.45rem;
		line-height: 1.2;
		flex-shrink: 0;
	}

	.choice-text {
		display: flex;
		flex-direction: column;
		gap: 4px;
	}

	.choice-text strong {
		font-size: 0.96rem;
	}

	.choice-text span {
		font-size: 0.82rem;
		color: var(--fg-secondary);
		line-height: 1.4;
	}

	.wizard-form {
		display: flex;
		flex-direction: column;
		gap: 12px;
	}

	.step-head {
		display: flex;
		align-items: center;
		gap: 10px;
		margin-bottom: 4px;
	}

	.back-btn {
		padding: 4px 8px;
		border-radius: 7px;
		border: 1px solid var(--border-subtle);
		background: var(--bg-surface);
		color: var(--fg-secondary);
		font-size: 0.8rem;
		cursor: pointer;
	}

	.icon-row {
		display: flex;
		flex-wrap: wrap;
		gap: 5px;
	}

	.icon-opt {
		padding: 4px 8px;
		border-radius: 7px;
		border: 1px solid var(--border-subtle);
		background: var(--bg-surface);
		cursor: pointer;
		font-size: 0.95rem;
	}

	.icon-opt.chosen {
		border-color: var(--accent);
		background: var(--bg-selected);
	}

	.field {
		display: flex;
		flex-direction: column;
		gap: 5px;
		font-size: 0.83rem;
		color: var(--fg-secondary);
	}

	.field small {
		color: var(--fg-muted);
	}

	.checkbox-row {
		display: flex;
		align-items: center;
		gap: 8px;
		font-size: 0.82rem;
		color: var(--fg-secondary);
		cursor: pointer;
	}

	.field input,
	.field select {
		width: 100%;
		padding: 9px 11px;
		border-radius: 9px;
		border: 1px solid var(--border-strong);
		background: var(--bg-app);
		color: var(--fg-primary);
		font-size: 0.92rem;
	}

	.file-picker {
		display: grid;
		place-items: center;
		padding: 16px;
		border-radius: 10px;
		border: 2px dashed var(--border-strong);
		color: var(--accent);
		font-size: 0.88rem;
		cursor: pointer;
		text-align: center;
	}

	.file-picker input {
		display: none;
	}

	.advanced-box {
		border: 1px solid var(--border-subtle);
		border-radius: 9px;
		padding: 8px 10px;
		background: var(--bg-surface);
	}

	.advanced-box summary {
		cursor: pointer;
		font-size: 0.8rem;
		color: var(--fg-muted);
		user-select: none;
	}

	.advanced-body {
		display: flex;
		flex-direction: column;
		gap: 10px;
		margin-top: 10px;
	}

	.btn-row {
		display: flex;
		gap: 8px;
	}

	.primary-btn {
		flex: 1;
		padding: 10px 16px;
		border-radius: 10px;
		border: none;
		background: var(--accent-strong);
		color: #fff;
		font-weight: 600;
		font-size: 0.92rem;
		cursor: pointer;
	}

	.primary-btn:disabled {
		opacity: 0.55;
		cursor: not-allowed;
	}

	.error {
		margin: 0;
		padding: 8px 10px;
		border-radius: 8px;
		background: color-mix(in srgb, var(--danger) 14%, transparent);
		color: var(--danger);
		font-size: 0.84rem;
	}
</style>
