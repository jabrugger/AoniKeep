<script lang="ts">
	import { syncManager } from '../stores/sync.svelte.js';
	import type { VaultStore } from '../stores/vault.svelte.js';
	import { isTauriDesktop } from '../sync/googleAuth.js';

	interface Props {
		containerId: string;
		containerName: string;
		vault: VaultStore;
		onclose: () => void;
	}

	let { containerId, containerName, vault, onclose }: Props = $props();

	let cfg = $state(syncManager.getConfig('', ''));
	let manualToken = $state('');
	let busy = $state(false);
	let disconnecting = $state(false);
	let localError = $state<string | null>(null);
	const desktopMode = isTauriDesktop();

	$effect(() => {
		if (vault.status !== 'unlocked') {
			syncManager.suspendSession(containerId);
			onclose();
			return;
		}
		cfg = syncManager.getConfig(containerId, containerName);
		void syncManager.restoreSession(containerId, containerName, vault);
	});

	const connected = $derived(syncManager.isConnected(containerId));
	const sessionExpired = $derived(syncManager.isSessionExpired(containerId));
	const status = $derived(syncManager.getStatus(containerId));
	const summary = $derived(syncManager.summaryByContainer[containerId] ?? null);
	const syncError = $derived(localError ?? syncManager.errorByContainer[containerId] ?? null);

	function saveFields() {
		cfg = syncManager.updateConfig(containerId, containerName, {
			googleClientId: cfg.googleClientId,
			googleDriveSpace: cfg.googleDriveSpace,
			folderName: cfg.folderName,
			autoSync: cfg.autoSync,
		});
	}

	async function handleConnect() {
		localError = null;
		saveFields();
		busy = true;
		try {
			await syncManager.connectGoogleDrive(containerId, containerName, vault);
		} catch (err) {
			localError = err instanceof Error ? err.message : 'No se pudo conectar con Google Drive.';
		} finally {
			busy = false;
		}
	}

	function handleApplyManualToken() {
		localError = null;
		saveFields();
		try {
			syncManager.setManualToken(containerId, containerName, manualToken, vault);
			manualToken = '';
		} catch (err) {
			localError = err instanceof Error ? err.message : 'No se pudo aplicar el token.';
		}
	}

	async function handleDisconnect() {
		localError = null;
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
</script>

<!-- svelte-ignore a11y_click_events_have_key_events -->
<!-- svelte-ignore a11y_no_static_element_interactions -->
<div class="modal-backdrop" onclick={onclose}>
	<div
		class="modal-card"
		role="dialog"
		aria-modal="true"
		aria-label="Sincronización en la nube"
		tabindex="-1"
		onclick={(e) => e.stopPropagation()}
		onkeydown={(e) => {
			if (e.key === 'Escape') onclose();
		}}>
		<header class="modal-header">
			<strong>☁️ Sincronización — {containerName}</strong>
			<button type="button" class="close-btn" aria-label="Cerrar" onclick={onclose}>×</button>
		</header>

		<div class="modal-body">
			<div class="e2ee-note">
				🔐 Todo se cifra con <strong>AES-256-GCM</strong> antes de salir de tu dispositivo. Google Drive solo almacena sobres cifrados opacos.
			</div>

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

			<label class="checkbox-row">
				<input type="checkbox" bind:checked={cfg.autoSync} onchange={saveFields} />
				<span>Sincronizar automáticamente al reconectar</span>
			</label>

			{#if sessionExpired && !connected}
				<div class="expired-banner">
					La sesión de Google Drive venció. Hacé clic abajo para reconectar con tu cuenta.
				</div>
			{/if}

			<div class="actions-row">
				{#if !connected}
					<button
						type="button"
						class="primary-btn"
						disabled={busy}
						onclick={() => void handleConnect()}>
						{#if busy}
							{desktopMode ? 'Esperando autorización en el navegador…' : 'Conectando…'}
						{:else}
							{sessionExpired ? 'Reconectar Google Drive' : 'Conectar Google Drive'}
						{/if}
					</button>
				{:else}
					<button
						type="button"
						class="primary-btn"
						disabled={busy || disconnecting || status === 'syncing' || !syncManager.online}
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

			<details class="advanced-box">
				<summary>Opciones avanzadas</summary>
				<div class="advanced-body">
					<label class="field">
						<span>
							Google OAuth Client ID personalizado
							<small>(opcional — alcance <code>{cfg.googleDriveSpace === 'appDataFolder' ? 'drive.appdata' : 'drive.file'}</code>)</small>
						</span>
						<input
							type="text"
							bind:value={cfg.googleClientId}
							onblur={saveFields}
							placeholder="Dejá vacío para usar el Client ID incluido" />
					</label>

					{#if !connected}
						<div class="manual-box">
							<input
								type="password"
								bind:value={manualToken}
								placeholder="Pegar OAuth Bearer Access Token…" />
							<button type="button" class="sec-btn" onclick={handleApplyManualToken}>
								Usar token
							</button>
						</div>
					{/if}
				</div>
			</details>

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
		max-width: 500px;
		background: var(--bg-sidebar);
		border: 1px solid var(--border-strong);
		border-radius: 14px;
		box-shadow: var(--shadow-md);
		overflow: hidden;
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
	}

	.expired-banner {
		padding: 8px 10px;
		border-radius: 8px;
		background: color-mix(in srgb, var(--warning) 15%, transparent);
		border: 1px solid color-mix(in srgb, var(--warning) 40%, transparent);
		color: var(--fg-primary);
		font-size: 0.82rem;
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

	.manual-box {
		display: flex;
		gap: 6px;
	}

	.manual-box input {
		flex: 1;
		padding: 7px 10px;
		border-radius: 8px;
		border: 1px solid var(--border-strong);
		background: var(--bg-app);
		color: var(--fg-primary);
		font-size: 0.84rem;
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
