<script lang="ts">
	import { untrack } from 'svelte';
	import { getSyncProviderLabel, syncManager } from '../stores/sync.svelte.js';
	import type { VaultStore } from '../stores/vault.svelte.js';
	import { isTauriDesktop } from '../sync/googleAuth.js';
	import { pickLocalSyncFolder } from '../sync/localFolderAdapter.js';
	import type { SyncProvider } from '../sync/types.js';

	interface Props {
		containerId: string;
		containerName: string;
		vault: VaultStore;
		onclose: () => void;
	}

	let { containerId, containerName, vault, onclose }: Props = $props();

	let cfg = $state(syncManager.getConfig('', ''));
	let webdavPassword = $state('');
	let relinkOldPassword = $state('');
	let relinkNewPassword = $state('');
	let relinking = $state(false);
	let relinkSuccess = $state<string | null>(null);
	let mergeOldPassword = $state('');
	let mergingRotation = $state(false);
	let mergeRotationSuccess = $state<string | null>(null);
	let pickingFolder = $state(false);
	let busy = $state(false);
	let disconnecting = $state(false);
	let localError = $state<string | null>(null);
	const desktopMode = isTauriDesktop();

	$effect(() => {
		const status = vault.status;
		const cid = containerId;
		const cname = containerName;
		untrack(() => {
			if (status !== 'unlocked') {
				syncManager.suspendSession(cid);
				onclose();
				return;
			}
			cfg = syncManager.getConfig(cid, cname);
			void syncManager.restoreSession(cid, cname, vault);
		});
	});

	const connected = $derived(syncManager.isConnected(containerId));
	const sessionExpired = $derived(syncManager.isSessionExpired(containerId));
	const keyRotationRequired = $derived(syncManager.keyRotationRequiredByContainer[containerId] ?? null);
	const rotationRecoveryRequired = $derived(
		syncManager.rotationRecoveryRequiredByContainer[containerId] ?? null,
	);
	const status = $derived(syncManager.getStatus(containerId));
	const summary = $derived(syncManager.summaryByContainer[containerId] ?? null);
	const syncError = $derived(localError ?? syncManager.errorByContainer[containerId] ?? null);
	const selectedProvider = $derived<Exclude<SyncProvider, 'none'>>(
		cfg.provider === 'none' ? 'google-drive' : cfg.provider,
	);
	const providerLabel = $derived(getSyncProviderLabel(selectedProvider));
	const needsNetwork = $derived(selectedProvider !== 'local-folder');
	const isInsecureWebDav = $derived(
		selectedProvider === 'webdav' && (cfg.webdavUrl ?? '').trim().toLowerCase().startsWith('http://'),
	);

	function saveFields() {
		cfg = syncManager.updateConfig(containerId, containerName, {
			provider: cfg.provider,
			googleDriveSpace: cfg.googleDriveSpace,
			folderName: cfg.folderName,
			localFolderPath: cfg.localFolderPath,
			webdavUrl: cfg.webdavUrl,
			webdavUsername: cfg.webdavUsername,
			webdavBasePath: cfg.webdavBasePath,
			autoSync: cfg.autoSync,
		});
	}

	function handleProviderChange(e: Event) {
		const nextProvider = (e.currentTarget as HTMLSelectElement).value as SyncProvider;
		localError = null;
		webdavPassword = '';
		cfg = syncManager.updateConfig(containerId, containerName, {
			provider: nextProvider,
		});
	}

	async function handlePickLocalFolder() {
		localError = null;
		pickingFolder = true;
		try {
			const selected = await pickLocalSyncFolder();
			if (selected) {
				cfg.localFolderPath = selected;
				saveFields();
			}
		} catch (err) {
			localError = err instanceof Error ? err.message : 'No se pudo abrir el selector de carpetas.';
		} finally {
			pickingFolder = false;
		}
	}

	async function handleConnectGoogle() {
		localError = null;
		saveFields();
		busy = true;
		try {
			await syncManager.connectGoogleDrive(containerId, containerName, vault);
			cfg = syncManager.getConfig(containerId, containerName);
		} catch (err) {
			localError = err instanceof Error ? err.message : 'No se pudo conectar con Google Drive.';
		} finally {
			busy = false;
		}
	}

	async function handleConnectLocalFolder() {
		localError = null;
		saveFields();
		busy = true;
		try {
			await syncManager.connectLocalFolder(
				containerId,
				containerName,
				cfg.localFolderPath ?? '',
				vault,
			);
			cfg = syncManager.getConfig(containerId, containerName);
		} catch (err) {
			localError = err instanceof Error ? err.message : 'No se pudo conectar la carpeta local.';
		} finally {
			busy = false;
		}
	}

	async function handleConnectWebDav() {
		localError = null;
		saveFields();
		busy = true;
		try {
			await syncManager.connectWebDav(
				containerId,
				containerName,
				{
					url: cfg.webdavUrl ?? '',
					basePath: cfg.webdavBasePath ?? `AoniKeep - ${containerName}`,
					username: cfg.webdavUsername ?? '',
					password: webdavPassword,
				},
				vault,
			);
			webdavPassword = '';
			cfg = syncManager.getConfig(containerId, containerName);
		} catch (err) {
			localError = err instanceof Error ? err.message : 'No se pudo conectar al servidor WebDAV.';
		} finally {
			busy = false;
		}
	}

	async function handleDisconnect() {
		localError = null;
		webdavPassword = '';
		disconnecting = true;
		try {
			await syncManager.disconnect(containerId);
		} catch (err) {
			localError = err instanceof Error ? err.message : 'No se pudo desconectar.';
		} finally {
			disconnecting = false;
		}
	}

	async function handleSyncNow() {
		localError = null;
		relinkSuccess = null;
		saveFields();
		busy = true;
		try {
			await syncManager.syncNow(containerId, containerName, vault);
			cfg = syncManager.getConfig(containerId, containerName);
		} catch (err) {
			localError = err instanceof Error ? err.message : 'Error al sincronizar.';
		} finally {
			busy = false;
		}
	}

	async function handleRelinkRotatedKey(e: SubmitEvent) {
		e.preventDefault();
		localError = null;
		relinkSuccess = null;
		if (!relinkOldPassword || !relinkNewPassword) {
			localError = 'Ingresá la clave maestra anterior y la nueva.';
			return;
		}
		relinking = true;
		try {
			const res = await syncManager.relinkAfterRemoteKeyRotation(
				containerId,
				containerName,
				vault,
				relinkOldPassword,
				relinkNewPassword,
			);
			relinkOldPassword = '';
			relinkNewPassword = '';
			cfg = syncManager.getConfig(containerId, containerName);
			relinkSuccess = `Contenedor revinculado con llave v${res.keyGeneration}. Se conservaron tus cambios pendientes y se desactivaron el PIN/huella locales.`;
		} catch (err) {
			localError = err instanceof Error ? err.message : 'No se pudo revincular el contenedor.';
		} finally {
			relinking = false;
		}
	}

	async function handleMergeRotation(e: SubmitEvent) {
		e.preventDefault();
		localError = null;
		mergeRotationSuccess = null;
		if (!rotationRecoveryRequired?.canAutoMerge && !mergeOldPassword) {
			localError = 'Ingresá la clave maestra anterior para fusionar los cambios remotos.';
			return;
		}
		mergingRotation = true;
		try {
			await syncManager.mergeAndResumeKeyRotation(
				containerId,
				containerName,
				vault,
				rotationRecoveryRequired?.canAutoMerge ? undefined : mergeOldPassword,
			);
			mergeOldPassword = '';
			cfg = syncManager.getConfig(containerId, containerName);
			mergeRotationSuccess =
				'Cambios remotos fusionados y rotación de clave maestra completada correctamente.';
		} catch (err) {
			localError =
				err instanceof Error
					? err.message
					: 'No se pudo fusionar y completar la rotación de clave maestra.';
		} finally {
			mergingRotation = false;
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
		aria-label="Sincronización del contenedor"
		tabindex="-1"
		onclick={(e) => e.stopPropagation()}
		onkeydown={(e) => {
			if (e.key === 'Escape') onclose();
		}}>
		<header class="modal-header">
			<strong>🔄 Sincronización — {containerName}</strong>
			<button type="button" class="close-btn" aria-label="Cerrar" onclick={onclose}>×</button>
		</header>

		<div class="modal-body">
			<div class="e2ee-note">
				🔐 Todo se cifra con <strong>AES-256-GCM</strong> antes de salir de tu dispositivo. El destino solo almacena sobres cifrados opacos.
			</div>

			<label class="field">
				<span>Proveedor de sincronización</span>
				<select
					value={selectedProvider}
					disabled={connected || busy || disconnecting}
					onchange={handleProviderChange}>
					<option value="google-drive">☁️ Google Drive</option>
					<option value="local-folder">📁 Carpeta local / Syncthing (Windows)</option>
					<option value="webdav">🌐 WebDAV / Nextcloud</option>
				</select>
				{#if connected}
					<small class="space-hint">
						Desconectá {providerLabel} si querés cambiar de proveedor para este contenedor.
					</small>
				{/if}
			</label>

			{#if cfg.provider === 'local-folder'}
				{#if !desktopMode}
					<div class="warn-banner">
						La sincronización por carpeta local / Syncthing solo está disponible en la app de escritorio Windows. En navegador usá <strong>Google Drive</strong> o <strong>WebDAV / Nextcloud</strong>.
					</div>
				{:else}
					<div class="field">
						<span>Carpeta sincronizada (Syncthing, NAS, USB o nube local)</span>
						<div class="picker-row">
							<input
								type="text"
								bind:value={cfg.localFolderPath}
								onblur={saveFields}
								placeholder="C:\Users\vos\Syncthing\AoniKeep - Personal"
								disabled={busy || connected} />
							<button
								type="button"
								class="sec-btn"
								disabled={busy || connected || pickingFolder}
								onclick={() => void handlePickLocalFolder()}>
								{pickingFolder ? 'Abriendo…' : '📂 Elegir…'}
							</button>
						</div>
						<small class="space-hint">
							Funciona 100% offline. AoniKeep escribe archivos cifrados de forma atómica, ignora archivos temporales y procesa automáticamente los archivos <code>.sync-conflict-</code> de Syncthing en <strong>Conflictos</strong>.
						</small>
					</div>
				{/if}
			{:else if cfg.provider === 'webdav'}
				<label class="field">
					<span>URL del servidor WebDAV</span>
					<input
						type="url"
						bind:value={cfg.webdavUrl}
						onblur={saveFields}
						placeholder="https://nube.ejemplo.com/remote.php/dav/files/usuario"
						disabled={busy || connected} />
				</label>

				{#if isInsecureWebDav}
					<div class="warn-banner">
						⚠️ Esta URL usa <strong>http://</strong> sin cifrado TLS. Recomendamos usar <strong>https://</strong> salvo en redes locales de confianza.
					</div>
				{/if}

				<label class="field">
					<span>Subcarpeta remota (independiente para este contenedor)</span>
					<input
						type="text"
						bind:value={cfg.webdavBasePath}
						onblur={saveFields}
						placeholder={`AoniKeep - ${containerName}`}
						disabled={busy || connected} />
				</label>

				<div class="two-col">
					<label class="field">
						<span>Usuario</span>
						<input
							type="text"
							bind:value={cfg.webdavUsername}
							onblur={saveFields}
							autocomplete="username"
							placeholder="tu-usuario"
							disabled={busy || connected} />
					</label>

					{#if !connected}
						<label class="field">
							<span>Contraseña / App password</span>
							<input
								type="password"
								bind:value={webdavPassword}
								autocomplete="current-password"
								placeholder="Ingresá la contraseña"
								disabled={busy} />
						</label>
					{/if}
				</div>

				<small class="space-hint">
					{#if desktopMode}
						En Windows, la contraseña se guarda en el Administrador de credenciales del sistema (nunca en <code>localStorage</code>) y solo se usa mientras este contenedor está desbloqueado. Las peticiones pasan por el backend nativo sin restricciones de CORS.
					{:else}
						En navegador, la contraseña solo vive en RAM mientras el contenedor está desbloqueado (se borra al bloquear). Tu servidor WebDAV debe habilitar CORS para este origen; si no, usá la app Windows.
					{/if}
				</small>
			{:else}
				<label class="field">
					<span>Ubicación en Google Drive</span>
					<select
						bind:value={cfg.googleDriveSpace}
						disabled={connected}
						onchange={saveFields}>
						<option value="appDataFolder">🔒 Oculto (appDataFolder — no aparece en "Mi unidad")</option>
						<option value="drive">📁 Carpeta visible en "Mi unidad"</option>
					</select>
					{#if cfg.googleDriveSpace === 'appDataFolder'}
						<small class="space-hint">
							En modo oculto no podés copiar la carpeta a mano desde Drive, y Google la borra si revocás el acceso de la app desde tu cuenta (tus datos locales y backups `.aonikeep` siguen intactos).
						</small>
					{/if}
				</label>

				<label class="field">
					<span>Carpeta en Google Drive (independiente para este contenedor)</span>
					<input
						type="text"
						bind:value={cfg.folderName}
						onblur={saveFields}
						placeholder={`AoniKeep - ${containerName}`} />
				</label>
			{/if}

			<label class="checkbox-row">
				<input type="checkbox" bind:checked={cfg.autoSync} onchange={saveFields} />
				<span>
					{needsNetwork
						? 'Sincronizar automáticamente al iniciar, al reconectar y cada pocos minutos'
						: 'Sincronizar automáticamente al iniciar y cada pocos minutos'}
				</span>
			</label>

			{#if keyRotationRequired}
				<form class="relink-box" onsubmit={handleRelinkRotatedKey}>
					<strong>🔄 La clave maestra se cambió en otro dispositivo</strong>
					<small>
						Generación remota: v{keyRotationRequired.remoteKeyGen} (local: v{keyRotationRequired.localKeyGen}).
						Ingresá tu clave anterior y la nueva para re-cifrar este equipo sin perder cambios pendientes. Se desactivarán el PIN y la biometría locales.
					</small>
					<label class="field">
						<span>Clave maestra anterior (local)</span>
						<input
							type="password"
							bind:value={relinkOldPassword}
							autocomplete="current-password"
							placeholder="Clave anterior de este equipo"
							required
							disabled={relinking} />
					</label>
					<label class="field">
						<span>Nueva clave maestra (remota)</span>
						<input
							type="password"
							bind:value={relinkNewPassword}
							autocomplete="new-password"
							placeholder="Nueva clave definida en el otro equipo"
							required
							disabled={relinking} />
					</label>
					<button type="submit" class="primary-btn" disabled={relinking}>
						{relinking ? 'Revinculando y re-cifrando…' : 'Revincular con la nueva clave'}
					</button>
				</form>
			{/if}

			{#if relinkSuccess}
				<div class="ok-banner" role="status">{relinkSuccess}</div>
			{/if}

			{#if rotationRecoveryRequired}
				<form class="relink-box" onsubmit={handleMergeRotation}>
					<strong>🔄 Rotación de clave pendiente con cambios remotos</strong>
					<small>
						Otro dispositivo modificó {rotationRecoveryRequired.changedPaths.length === 1
							? '1 archivo'
							: `${rotationRecoveryRequired.changedPaths.length} archivos`} mientras se completaba el cambio de clave maestra. Podés fusionarlos y terminar de publicar la nueva clave sin perder nada.
					</small>
					{#if !rotationRecoveryRequired.canAutoMerge}
						<label class="field">
							<span>Clave maestra anterior</span>
							<input
								type="password"
								bind:value={mergeOldPassword}
								autocomplete="current-password"
								placeholder="Ingresá la clave anterior para descifrar los cambios remotos"
								required
								disabled={mergingRotation} />
						</label>
					{/if}
					<button type="submit" class="primary-btn" disabled={mergingRotation}>
						{mergingRotation
							? 'Fusionando y publicando…'
							: 'Fusionar cambios remotos y completar rotación'}
					</button>
				</form>
			{/if}

			{#if mergeRotationSuccess}
				<div class="ok-banner" role="status">{mergeRotationSuccess}</div>
			{/if}

			{#if sessionExpired && !connected}
				<div class="expired-banner">
					La sesión de {providerLabel} venció o fue rechazada. Volvé a conectar para continuar sincronizando.
				</div>
			{/if}

			{#if connected && vault.pendingSyncCount > 0}
				<div class="warn-banner" role="status">
					🟡 Hay {vault.pendingSyncCount === 1
						? '1 cambio local pendiente'
						: `${vault.pendingSyncCount} cambios locales pendientes`} de sincronizar.
				</div>
			{/if}

			<div class="actions-row">
				{#if !connected}
					{#if cfg.provider === 'local-folder'}
						<button
							type="button"
							class="primary-btn"
							disabled={busy || !desktopMode || !(cfg.localFolderPath ?? '').trim()}
							onclick={() => void handleConnectLocalFolder()}>
							{busy ? 'Verificando carpeta…' : 'Conectar carpeta local'}
						</button>
					{:else if cfg.provider === 'webdav'}
						<button
							type="button"
							class="primary-btn"
							disabled={busy || !(cfg.webdavUrl ?? '').trim() || !(cfg.webdavUsername ?? '').trim() || !webdavPassword}
							onclick={() => void handleConnectWebDav()}>
							{busy ? 'Verificando servidor…' : sessionExpired ? 'Reconectar WebDAV' : 'Conectar WebDAV'}
						</button>
					{:else}
						<button
							type="button"
							class="primary-btn"
							disabled={busy}
							onclick={() => void handleConnectGoogle()}>
							{#if busy}
								{desktopMode ? 'Esperando autorización en el navegador…' : 'Conectando…'}
							{:else}
								{sessionExpired ? 'Reconectar Google Drive' : 'Conectar Google Drive'}
							{/if}
						</button>
					{/if}
				{:else}
					<button
						type="button"
						class="primary-btn"
						disabled={busy || disconnecting || status === 'syncing' || (needsNetwork && !syncManager.online)}
						onclick={() => void handleSyncNow()}>
						{status === 'syncing' ? 'Sincronizando…' : '🔄 Sincronizar ahora'}
					</button>
					<button
						type="button"
						class="sec-btn"
						disabled={busy || disconnecting}
						onclick={() => void handleDisconnect()}>
						{disconnecting ? 'Desconectando…' : 'Desconectar'}
					</button>
				{/if}
			</div>

			{#if syncError}
				<p class="error" role="alert">{syncError}</p>
			{/if}

			{#if summary}
				<div class="summary-box">
					<div><strong>Última sincronización:</strong> {new Date(summary.timestamp).toLocaleString()}</div>
					<div class="stats">
						<span>↑ {summary.pushedNodes} nodo(s)</span>
						<span>↓ {summary.pulledNodes} nodo(s)</span>
						<span>📎 ↑{summary.pushedBlobs} / ↓{summary.pulledBlobs}</span>
						{#if summary.conflicts > 0}
							<span class="warn">⚠️ {summary.conflicts} conflicto(s) en rama Conflictos</span>
						{/if}
						{#if (summary.skippedUnreadable ?? 0) > 0}
							<span class="warn">
								⚠️ {summary.skippedUnreadable} archivo(s) remoto(s) no se pudieron descifrar y fueron omitidos
							</span>
						{/if}
					</div>
				</div>
			{:else if cfg.lastSyncAt}
				<div class="summary-box">
					Última sincronización: {new Date(cfg.lastSyncAt).toLocaleString()}
				</div>
			{/if}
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
		max-height: 92vh;
		overflow-y: auto;
		background: var(--bg-sidebar);
		border: 1px solid var(--border-strong);
		border-radius: 14px;
		box-shadow: var(--shadow-md);
	}

	.modal-header {
		display: flex;
		align-items: center;
		justify-content: space-between;
		padding: 12px 16px;
		border-bottom: 1px solid var(--border-subtle);
	}

	.close-btn {
		border: none;
		background: transparent;
		font-size: 1.3rem;
		color: var(--fg-secondary);
		cursor: pointer;
	}

	.modal-body {
		padding: 16px;
		display: flex;
		flex-direction: column;
		gap: 12px;
	}

	.e2ee-note {
		font-size: 0.82rem;
		line-height: 1.45;
		padding: 10px 12px;
		border-radius: 9px;
		background: var(--bg-selected);
		border: 1px solid color-mix(in srgb, var(--accent) 30%, transparent);
		color: var(--fg-primary);
	}

	.field {
		display: flex;
		flex-direction: column;
		gap: 5px;
		font-size: 0.82rem;
		color: var(--fg-secondary);
	}

	.field input,
	.field select {
		padding: 8px 10px;
		border-radius: 8px;
		border: 1px solid var(--border-strong);
		background: var(--bg-app);
		color: var(--fg-primary);
		font-size: 0.88rem;
	}

	.picker-row {
		display: flex;
		gap: 8px;
	}

	.picker-row input {
		flex: 1;
		min-width: 0;
	}

	.two-col {
		display: grid;
		grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
		gap: 10px;
	}

	.space-hint {
		font-size: 0.76rem;
		line-height: 1.4;
		color: var(--fg-muted);
	}

	.checkbox-row {
		display: flex;
		align-items: center;
		gap: 8px;
		font-size: 0.84rem;
		color: var(--fg-secondary);
	}

	.actions-row {
		display: flex;
		flex-wrap: wrap;
		gap: 8px;
		margin-top: 2px;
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
		cursor: not-allowed;
	}

	.sec-btn {
		padding: 8px 12px;
		border-radius: 8px;
		border: 1px solid var(--border-subtle);
		background: var(--bg-surface);
		color: var(--fg-primary);
		font-size: 0.84rem;
		cursor: pointer;
		white-space: nowrap;
	}

	.sec-btn:disabled {
		opacity: 0.55;
		cursor: not-allowed;
	}

	.expired-banner,
	.warn-banner {
		padding: 8px 10px;
		border-radius: 8px;
		background: color-mix(in srgb, var(--warning) 15%, transparent);
		border: 1px solid color-mix(in srgb, var(--warning) 40%, transparent);
		color: var(--fg-primary);
		font-size: 0.8rem;
		line-height: 1.4;
	}

	.ok-banner {
		padding: 8px 10px;
		border-radius: 8px;
		background: color-mix(in srgb, #10b981 15%, transparent);
		border: 1px solid color-mix(in srgb, #10b981 40%, transparent);
		color: var(--fg-primary);
		font-size: 0.8rem;
		line-height: 1.4;
	}

	.relink-box {
		display: flex;
		flex-direction: column;
		gap: 8px;
		padding: 12px;
		border-radius: 10px;
		background: color-mix(in srgb, var(--warning) 12%, var(--bg-surface));
		border: 1px solid color-mix(in srgb, var(--warning) 45%, transparent);
		font-size: 0.82rem;
	}

	.relink-box small {
		color: var(--fg-secondary);
		line-height: 1.4;
	}

	.error {
		margin: 0;
		padding: 8px 10px;
		border-radius: 8px;
		background: color-mix(in srgb, var(--danger) 14%, transparent);
		color: var(--danger);
		font-size: 0.82rem;
	}

	.summary-box {
		padding: 10px 12px;
		border-radius: 9px;
		background: var(--bg-surface);
		border: 1px solid var(--border-subtle);
		font-size: 0.8rem;
		color: var(--fg-secondary);
		display: flex;
		flex-direction: column;
		gap: 6px;
	}

	.stats {
		display: flex;
		flex-wrap: wrap;
		gap: 10px;
	}

	.warn {
		color: var(--warning);
		font-weight: 600;
	}
</style>
