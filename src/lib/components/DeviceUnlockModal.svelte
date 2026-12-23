<script lang="ts">
	import { onMount } from 'svelte';
	import { isBiometricPlatformAvailable } from '../crypto/biometricUnlock.js';
	import { generatePassword } from '../crypto/secretsCrypto.js';
	import { reminderManager } from '../stores/reminders.svelte.js';
	import { getSyncProviderLabel, syncManager } from '../stores/sync.svelte.js';
	import type { VaultStore } from '../stores/vault.svelte.js';
	import { isTauriDesktop } from '../sync/googleAuth.js';

	interface Props {
		vault: VaultStore;
		containerId?: string;
		containerName: string;
		onclose: () => void;
	}

	let { vault, containerId = '', containerName, onclose }: Props = $props();

	const desktopMode = isTauriDesktop();
	const AUTO_LOCK_OPTIONS = [
		{ label: '1 minuto', value: 1 },
		{ label: '5 minutos', value: 5 },
		{ label: '15 minutos', value: 15 },
		{ label: '30 minutos', value: 30 },
		{ label: '1 hora', value: 60 },
		{ label: 'Nunca', value: 0 },
	];

	let autoLockMinutes = $state(15);
	let autoLockMsg = $state<string | null>(null);
	let autoLockErr = $state<string | null>(null);
	let savingTrayLock = $state(false);

	let pinMasterPassword = $state('');
	let newPin = $state('');
	let confirmPin = $state('');
	let requirePasswordOnRestart = $state(false);
	let pinBusy = $state(false);
	let pinSuccess = $state<string | null>(null);
	let pinError = $state<string | null>(null);

	let bioAvailable = $state(false);
	let bioChecked = $state(false);
	let bioMasterPassword = $state('');
	let bioBusy = $state(false);
	let bioSuccess = $state<string | null>(null);
	let bioError = $state<string | null>(null);

	let remMasterPassword = $state('');
	let remBusy = $state(false);
	let remSuccess = $state<string | null>(null);
	let remError = $state<string | null>(null);

	let rotOpen = $state(false);
	let rotCurrent = $state('');
	let rotNew = $state('');
	let rotConfirm = $state('');
	let rotShowNew = $state(false);
	let rotBusy = $state(false);
	let rotSuccess = $state<string | null>(null);
	let rotError = $state<string | null>(null);

	const rotSyncProvider = $derived(
		containerId ? syncManager.getProvider(containerId, containerName) : 'none',
	);
	const rotProviderLabel = $derived(getSyncProviderLabel(rotSyncProvider));
	const rotRequiresSyncOnline = $derived(
		rotSyncProvider !== 'none' && rotSyncProvider !== 'local-folder',
	);
	const rotBlockedReason = $derived(
		rotSyncProvider === 'none'
			? null
			: rotRequiresSyncOnline && !syncManager.online
				? `Sin conexión: conectate antes de cambiar la clave maestra para no sobrescribir cambios en ${rotProviderLabel}.`
				: !syncManager.isConnected(containerId)
					? `Conectá ${rotProviderLabel} antes de cambiar la clave maestra para sincronizar primero los cambios remotos.`
					: syncManager.getStatus(containerId) === 'syncing'
						? 'Esperá a que termine la sincronización en curso.'
						: null,
	);

	$effect(() => {
		if (vault.status !== 'unlocked') {
			onclose();
			return;
		}
		requirePasswordOnRestart = vault.devicePinRequirePasswordOnRestart;
		autoLockMinutes = vault.vaultMeta?.autoLockMinutes ?? 15;
	});

	async function handleAutoLockChange(e: Event) {
		const value = Number((e.currentTarget as HTMLSelectElement).value);
		autoLockMsg = null;
		autoLockErr = null;
		try {
			await vault.setAutoLockMinutes(value);
			autoLockMinutes = value;
			autoLockMsg =
				value === 0
					? 'Auto-bloqueo por inactividad desactivado.'
					: `El contenedor se bloqueará tras ${value} min de inactividad.`;
		} catch (err) {
			autoLockErr = err instanceof Error ? err.message : 'No se pudo guardar el auto-bloqueo.';
		}
	}

	async function handleToggleLockOnMinimize(e: Event) {
		const checked = (e.currentTarget as HTMLInputElement).checked;
		savingTrayLock = true;
		autoLockMsg = null;
		autoLockErr = null;
		try {
			await reminderManager.updateDesktopResidentSettings({
				lockOnMinimizeToTray: checked,
			});
			autoLockMsg = checked
				? 'Los contenedores se bloquearán automáticamente al minimizar o cerrar a la bandeja.'
				: 'Los contenedores permanecerán en su estado actual al minimizar.';
		} catch (err) {
			autoLockErr = err instanceof Error ? err.message : 'No se pudo actualizar la opción.';
		} finally {
			savingTrayLock = false;
		}
	}

	onMount(async () => {
		bioAvailable = await isBiometricPlatformAvailable();
		bioChecked = true;
	});

	async function handleSavePin(e: SubmitEvent) {
		e.preventDefault();
		pinError = null;
		pinSuccess = null;

		if (newPin.trim().length < 4) {
			pinError = 'El PIN debe tener al menos 4 caracteres.';
			return;
		}
		if (newPin !== confirmPin) {
			pinError = 'Los PIN no coinciden.';
			return;
		}
		pinBusy = true;
		try {
			await vault.enableDevicePin(pinMasterPassword, newPin, {
				requirePasswordOnRestart,
			});
			pinMasterPassword = '';
			newPin = '';
			confirmPin = '';
			pinSuccess = 'PIN local guardado para esta instalación.';
		} catch (err) {
			pinError = err instanceof Error ? err.message : 'No se pudo configurar el PIN.';
		} finally {
			pinBusy = false;
		}
	}

	function handleDisablePin() {
		vault.disableDevicePin();
		pinError = null;
		pinSuccess = 'Se quitó el PIN de esta instalación.';
	}

	async function handleEnableBiometric(e: SubmitEvent) {
		e.preventDefault();
		bioError = null;
		bioSuccess = null;
		bioBusy = true;
		try {
			await vault.enableDeviceBiometric(bioMasterPassword, containerName);
			bioMasterPassword = '';
			bioSuccess = 'Desbloqueo por huella / biometría activado en este dispositivo.';
		} catch (err) {
			bioError = err instanceof Error ? err.message : 'No se pudo activar la biometría.';
		} finally {
			bioBusy = false;
		}
	}

	function handleDisableBiometric() {
		vault.disableDeviceBiometric();
		bioError = null;
		bioSuccess = 'Se quitó el desbloqueo biométrico de este dispositivo.';
	}

	async function handleEnableRememberOnDevice(e: SubmitEvent) {
		e.preventDefault();
		remError = null;
		remSuccess = null;
		remBusy = true;
		try {
			await vault.enableRememberOnDevice(remMasterPassword);
			remMasterPassword = '';
			remSuccess = 'Llave guardada en el Administrador de credenciales de Windows. Al reiniciar abrirá directo.';
		} catch (err) {
			remError = err instanceof Error ? err.message : 'No se pudo activar Recordar en este equipo.';
		} finally {
			remBusy = false;
		}
	}

	async function handleDisableRememberOnDevice() {
		remError = null;
		remSuccess = null;
		remBusy = true;
		try {
			await vault.disableRememberOnDevice();
			remSuccess = 'Se quitó la llave guardada de este equipo. Al reiniciar volverá a pedir la clave maestra.';
		} catch (err) {
			remError = err instanceof Error ? err.message : 'No se pudo quitar la llave de este equipo.';
		} finally {
			remBusy = false;
		}
	}

	function handleGenerateRotatedPassword() {
		const generated = generatePassword({ length: 20 });
		rotNew = generated;
		rotConfirm = generated;
		rotShowNew = true;
		rotError = null;
	}

	async function handleCopyRotatedPassword() {
		if (!rotNew || !navigator.clipboard?.writeText) return;
		await navigator.clipboard.writeText(rotNew).catch(() => {});
	}

	async function handleRotateMasterPassword(e: SubmitEvent) {
		e.preventDefault();
		rotError = null;
		rotSuccess = null;

		if (rotNew.length < 8) {
			rotError = 'La nueva clave maestra debe tener al menos 8 caracteres.';
			return;
		}
		if (rotNew !== rotConfirm) {
			rotError = 'La nueva clave y su confirmación no coinciden.';
			return;
		}
		if (rotNew === rotCurrent) {
			rotError = 'La nueva clave maestra debe ser distinta a la actual.';
			return;
		}

		rotBusy = true;
		try {
			const res = await syncManager.rotateMasterPasswordWithSync(
				containerId,
				containerName,
				vault,
				rotCurrent,
				rotNew,
			);
			rotCurrent = '';
			rotNew = '';
			rotConfirm = '';
			rotShowNew = false;

			if (res.synced) {
				rotSuccess = `Clave maestra rotada (llave v${res.keyGeneration}: ${res.nodeCount} nodos, ${res.attachmentCount} adjuntos, ${res.calendarCount} eventos) y sincronizada con ${rotProviderLabel}. Recordá volver a configurar tu PIN/huella.`;
			} else {
				rotSuccess = `Clave maestra rotada localmente (llave v${res.keyGeneration}: ${res.nodeCount} nodos, ${res.attachmentCount} adjuntos, ${res.calendarCount} eventos). Recordá volver a configurar tu PIN/huella.`;
			}
		} catch (err) {
			rotError = err instanceof Error ? err.message : 'No se pudo cambiar la clave maestra.';
		} finally {
			rotBusy = false;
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
		aria-label="Acceso rápido en este dispositivo"
		tabindex="-1"
		onclick={(e) => e.stopPropagation()}
		onkeydown={(e) => {
			if (e.key === 'Escape') onclose();
		}}>
		<header class="modal-header">
			<strong>🔑 Acceso rápido — {containerName}</strong>
			<button type="button" class="close-btn" aria-label="Cerrar" onclick={onclose}>×</button>
		</header>

		<div class="modal-body">
			<section class="card-section">
				<div class="section-head">
					<h4>⏱️ Bloqueo automático</h4>
					<span class="badge active">Ctrl+Shift+L</span>
				</div>
				<label class="field">
					<span>Bloquear este contenedor por inactividad</span>
					<select value={String(autoLockMinutes)} onchange={handleAutoLockChange}>
						{#each AUTO_LOCK_OPTIONS as opt}
							<option value={String(opt.value)}>{opt.label}</option>
						{/each}
					</select>
				</label>
				{#if desktopMode}
					<label class="checkbox-row">
						<input
							type="checkbox"
							checked={reminderManager.desktopSettings.lockOnMinimizeToTray}
							disabled={savingTrayLock}
							onchange={handleToggleLockOnMinimize} />
						<span>Bloquear automáticamente al minimizar o cerrar a la bandeja (Windows)</span>
					</label>
				{/if}
				<p class="hint">
					Atajo rápido: presioná <strong>Ctrl+Shift+L</strong> en cualquier momento para bloquear el contenedor activo al instante.
				</p>
				{#if autoLockErr}
					<div class="msg err" role="alert">{autoLockErr}</div>
				{/if}
				{#if autoLockMsg}
					<div class="msg ok" role="status">{autoLockMsg}</div>
				{/if}
			</section>

			<p class="intro-note">
				🔐 Configuración <strong>exclusiva de esta instalación</strong> (nunca sale de este equipo ni se sincroniza). Tu clave maestra sigue siendo la llave principal y siempre podés usarla como respaldo.
			</p>

			{#if desktopMode}
				<section class="card-section">
					<div class="section-head">
						<h4>💻 Recordar en este equipo</h4>
						<span class="badge" class:active={vault.hasRememberedKey}>
							{vault.hasRememberedKey ? 'Activo' : 'Desactivado'}
						</span>
					</div>
					<p class="hint">
						El contenedor sigue <strong>100% cifrado E2EE</strong> en disco y al sincronizar. En esta PC de confianza guarda la llave derivada en el Administrador de credenciales de Windows para abrir directo al iniciar sin escribir la clave cada vez.
					</p>
					<form class="form" onsubmit={handleEnableRememberOnDevice}>
						<label class="field">
							<span>Clave maestra actual (para autorizar)</span>
							<input
								type="password"
								bind:value={remMasterPassword}
								autocomplete="current-password"
								placeholder="Ingresá tu clave maestra actual"
								required
								disabled={remBusy} />
						</label>
						{#if remError}
							<div class="msg err" role="alert">{remError}</div>
						{/if}
						{#if remSuccess}
							<div class="msg ok" role="status">{remSuccess}</div>
						{/if}
						<div class="btn-row">
							<button type="submit" class="primary-btn" disabled={remBusy}>
								{remBusy ? 'Guardando…' : vault.hasRememberedKey ? 'Actualizar llave guardada' : 'Activar'}
							</button>
							{#if vault.hasRememberedKey}
								<button type="button" class="danger-btn" disabled={remBusy} onclick={() => void handleDisableRememberOnDevice()}>
									Quitar de este equipo
								</button>
							{/if}
						</div>
					</form>
				</section>
			{/if}

			<section class="card-section">
				<div class="section-head">
					<h4>PIN rápido</h4>
					<span class="badge" class:active={vault.hasDevicePin}>
						{vault.hasDevicePin ? 'Activo' : 'Desactivado'}
					</span>
				</div>
				<p class="hint">
					Desbloqueá este contenedor sin tipear la clave maestra completa. Tras 5 intentos fallidos, el PIN se borra automáticamente y se exige la clave maestra.
				</p>

				<form class="form" onsubmit={handleSavePin}>
					<label class="field">
						<span>Clave maestra actual (para autorizar)</span>
						<input
							type="password"
							bind:value={pinMasterPassword}
							autocomplete="current-password"
							placeholder="Ingresá tu clave maestra actual"
							required />
					</label>

					<div class="row-2">
						<label class="field">
							<span>{vault.hasDevicePin ? 'Nuevo PIN' : 'PIN (mín. 4 caracteres)'}</span>
							<input
								type="password"
								bind:value={newPin}
								autocomplete="off"
								placeholder="Elegí un PIN"
								minlength="4"
								required />
						</label>
						<label class="field">
							<span>Confirmar PIN</span>
							<input
								type="password"
								bind:value={confirmPin}
								autocomplete="off"
								placeholder="Repetí el PIN"
								minlength="4"
								required />
						</label>
					</div>

					<label class="checkbox-row">
						<input type="checkbox" bind:checked={requirePasswordOnRestart} />
						<span>Pedir clave maestra al reiniciar la app (solo recordar PIN en esta sesión)</span>
					</label>

					{#if pinError}
						<div class="msg err" role="alert">{pinError}</div>
					{/if}
					{#if pinSuccess}
						<div class="msg ok" role="status">{pinSuccess}</div>
					{/if}

					<div class="btn-row">
						<button type="submit" class="primary-btn" disabled={pinBusy}>
							{pinBusy ? 'Guardando…' : vault.hasDevicePin ? 'Cambiar PIN' : 'Activar PIN'}
						</button>
						{#if vault.hasDevicePin}
							<button type="button" class="danger-btn" onclick={handleDisablePin}>
								Quitar PIN
							</button>
						{/if}
					</div>
				</form>
			</section>

			<section class="card-section">
				<div class="section-head">
					<h4>👆 Huella / Biometría (Celular / Windows Hello)</h4>
					<span class="badge" class:active={vault.hasDeviceBiometric}>
						{vault.hasDeviceBiometric ? 'Activo' : 'Desactivado'}
					</span>
				</div>

				{#if !bioChecked}
					<p class="hint">Verificando sensor biométrico del dispositivo…</p>
				{:else if !bioAvailable}
					<p class="hint">
						No se detectó un autenticador biométrico disponible en este navegador/dispositivo (requiere huella, Face ID o Windows Hello en contexto seguro HTTPS/localhost). Podés usar el PIN rápido arriba.
					</p>
				{:else}
					<p class="hint">
						Usa la huella o biometría del dispositivo con cifrado por hardware (WebAuthn PRF).
					</p>
					<form class="form" onsubmit={handleEnableBiometric}>
						<label class="field">
							<span>Clave maestra actual (para autorizar)</span>
							<input
								type="password"
								bind:value={bioMasterPassword}
								autocomplete="current-password"
								placeholder="Ingresá tu clave maestra actual"
								required />
						</label>

						{#if bioError}
							<div class="msg err" role="alert">{bioError}</div>
						{/if}
						{#if bioSuccess}
							<div class="msg ok" role="status">{bioSuccess}</div>
						{/if}

						<div class="btn-row">
							<button type="submit" class="primary-btn" disabled={bioBusy}>
								{bioBusy
									? 'Esperando huella…'
									: vault.hasDeviceBiometric
										? 'Volver a registrar huella'
										: 'Activar con huella / biometría'}
							</button>
							{#if vault.hasDeviceBiometric}
								<button type="button" class="danger-btn" onclick={handleDisableBiometric}>
									Quitar biometría
								</button>
							{/if}
						</div>
					</form>
				{/if}
			</section>

			<section class="card-section">
				<div class="section-head">
					<h4>🔄 Cambiar clave maestra (rotación de llaves)</h4>
					<span class="badge">Llave v{vault.vaultMeta?.keyGeneration ?? 1}</span>
				</div>
				<p class="hint">
					Re-cifra todas las notas, adjuntos, historial y calendario con una nueva clave y un nuevo <code>salt</code>. Borra el PIN/huella de este dispositivo para que los vuelvas a configurar. Si tenés un proveedor de sincronización conectado, sube automáticamente los sobres re-cifrados (los demás dispositivos deberán usar la nueva clave).
				</p>

				{#if !rotOpen}
					<div class="btn-row">
						<button type="button" class="secondary-btn" onclick={() => (rotOpen = true)}>
							Cambiar clave maestra…
						</button>
					</div>
				{:else}
					<form class="form" onsubmit={handleRotateMasterPassword}>
						<label class="field">
							<span>Clave maestra actual</span>
							<input
								type="password"
								bind:value={rotCurrent}
								autocomplete="current-password"
								placeholder="Ingresá tu clave maestra actual"
								required
								disabled={rotBusy} />
						</label>

						<label class="field">
							<span>Nueva clave maestra (mín. 8 caracteres)</span>
							<div class="inline-field">
								<input
									type={rotShowNew ? 'text' : 'password'}
									bind:value={rotNew}
									autocomplete="new-password"
									placeholder="Escribí la nueva clave maestra"
									minlength="8"
									required
									disabled={rotBusy} />
								<button
									type="button"
									class="secondary-btn"
									title="Generar clave fuerte aleatoria"
									disabled={rotBusy}
									onclick={handleGenerateRotatedPassword}>
									🎲 Generar
								</button>
								{#if rotNew}
									<button
										type="button"
										class="secondary-btn"
										title="Mostrar/ocultar nueva clave"
										onclick={() => (rotShowNew = !rotShowNew)}>
										{rotShowNew ? '🙈' : '👁️'}
									</button>
									<button
										type="button"
										class="secondary-btn"
										title="Copiar nueva clave"
										onclick={() => void handleCopyRotatedPassword()}>
										📋
									</button>
								{/if}
							</div>
						</label>

						<label class="field">
							<span>Confirmar nueva clave maestra</span>
							<input
								type={rotShowNew ? 'text' : 'password'}
								bind:value={rotConfirm}
								autocomplete="new-password"
								placeholder="Repetí la nueva clave maestra"
								minlength="8"
								required
								disabled={rotBusy} />
						</label>

						{#if rotBlockedReason}
							<div class="msg err" role="alert">{rotBlockedReason}</div>
						{/if}
						{#if rotError}
							<div class="msg err" role="alert">{rotError}</div>
						{/if}
						{#if rotSuccess}
							<div class="msg ok" role="status">{rotSuccess}</div>
						{/if}

						<div class="btn-row">
							<button type="submit" class="primary-btn" disabled={rotBusy || Boolean(rotBlockedReason)}>
								{rotBusy ? 'Sincronizando y re-cifrando…' : 'Rotar llave y guardar'}
							</button>
							<button
								type="button"
								class="secondary-btn"
								disabled={rotBusy}
								onclick={() => {
									rotOpen = false;
									rotCurrent = '';
									rotNew = '';
									rotConfirm = '';
									rotShowNew = false;
									rotError = null;
								}}>
								Cancelar
							</button>
						</div>
					</form>
				{/if}
			</section>
		</div>
	</div>
</div>

<style>
	.modal-backdrop {
		position: fixed;
		inset: 0;
		background: rgba(0, 0, 0, 0.5);
		display: grid;
		place-items: center;
		z-index: 95;
		padding: 1rem;
	}

	.modal-card {
		width: min(520px, 100%);
		max-height: 90vh;
		display: flex;
		flex-direction: column;
		background: var(--bg-surface);
		border: 1px solid var(--border-subtle, var(--border));
		border-radius: 12px;
		box-shadow: 0 18px 40px rgba(0, 0, 0, 0.35);
		overflow: hidden;
	}

	.modal-header {
		display: flex;
		align-items: center;
		justify-content: space-between;
		padding: 0.85rem 1rem;
		border-bottom: 1px solid var(--border-subtle, var(--border));
	}

	.close-btn {
		background: transparent;
		border: none;
		font-size: 1.25rem;
		color: var(--fg-secondary);
		cursor: pointer;
	}

	.modal-body {
		padding: 1rem;
		overflow-y: auto;
		display: flex;
		flex-direction: column;
		gap: 0.9rem;
	}

	.intro-note {
		margin: 0;
		font-size: 0.82rem;
		color: var(--fg-secondary);
		line-height: 1.45;
	}

	.card-section {
		background: var(--bg-elevated, var(--bg-sidebar));
		border: 1px solid var(--border-subtle, var(--border));
		border-radius: 10px;
		padding: 0.85rem;
		display: flex;
		flex-direction: column;
		gap: 0.65rem;
	}

	.section-head {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 0.5rem;
	}

	.section-head h4 {
		margin: 0;
		font-size: 0.9rem;
		color: var(--fg-primary);
	}

	.badge {
		font-size: 0.72rem;
		padding: 0.15rem 0.5rem;
		border-radius: 999px;
		border: 1px solid var(--border-subtle, var(--border));
		color: var(--fg-secondary);
	}

	.badge.active {
		border-color: #10b981;
		background: color-mix(in srgb, #10b981 18%, transparent);
		color: #10b981;
		font-weight: 600;
	}

	.hint {
		margin: 0;
		font-size: 0.8rem;
		color: var(--fg-secondary);
		line-height: 1.4;
	}

	.form {
		display: flex;
		flex-direction: column;
		gap: 0.65rem;
	}

	.row-2 {
		display: grid;
		grid-template-columns: 1fr 1fr;
		gap: 0.55rem;
	}

	.field {
		display: flex;
		flex-direction: column;
		gap: 0.25rem;
		font-size: 0.8rem;
		color: var(--fg-secondary);
	}

	.field input,
	.field select {
		padding: 0.45rem 0.6rem;
		border-radius: 6px;
		border: 1px solid var(--border-subtle, var(--border));
		background: var(--bg-surface);
		color: var(--fg-primary);
		font-size: 0.88rem;
	}

	.checkbox-row {
		display: flex;
		align-items: center;
		gap: 0.45rem;
		font-size: 0.8rem;
		color: var(--fg-primary);
		cursor: pointer;
	}

	.btn-row {
		display: flex;
		gap: 0.5rem;
		flex-wrap: wrap;
	}

	.primary-btn,
	.secondary-btn,
	.danger-btn {
		border-radius: 6px;
		padding: 0.42rem 0.75rem;
		font-size: 0.83rem;
		cursor: pointer;
		font-weight: 500;
	}

	.primary-btn {
		background: var(--accent, #2563eb);
		border: 1px solid var(--accent, #2563eb);
		color: #fff;
	}

	.secondary-btn {
		background: var(--bg-surface);
		border: 1px solid var(--border-subtle, var(--border));
		color: var(--fg-primary);
	}

	.inline-field {
		display: flex;
		gap: 0.4rem;
		align-items: center;
	}

	.inline-field input {
		flex: 1;
		min-width: 0;
	}

	.danger-btn {
		background: transparent;
		border: 1px solid #ef4444;
		color: #ef4444;
	}

	.msg {
		font-size: 0.8rem;
		padding: 0.45rem 0.6rem;
		border-radius: 6px;
	}

	.msg.ok {
		background: color-mix(in srgb, #10b981 16%, transparent);
		color: var(--fg-primary);
	}

	.msg.err {
		background: color-mix(in srgb, #ef4444 16%, transparent);
		color: #ef4444;
	}
</style>
