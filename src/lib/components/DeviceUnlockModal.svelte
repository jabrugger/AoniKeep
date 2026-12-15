<script lang="ts">
	import { onMount } from 'svelte';
	import { isBiometricPlatformAvailable } from '../crypto/biometricUnlock.js';
	import type { VaultStore } from '../stores/vault.svelte.js';

	interface Props {
		vault: VaultStore;
		containerName: string;
		onclose: () => void;
	}

	let { vault, containerName, onclose }: Props = $props();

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

	$effect(() => {
		if (vault.status !== 'unlocked') {
			onclose();
			return;
		}
		requirePasswordOnRestart = vault.devicePinRequirePasswordOnRestart;
	});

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
			<p class="intro-note">
				🔐 Configuración <strong>exclusiva de esta instalación</strong> (nunca se sincroniza a Google Drive). Tu clave maestra sigue siendo la llave principal y siempre podés usarla como respaldo.
			</p>

			<section class="card-section">
				<div class="section-head">
					<h4>PIN rápido (estilo Bitwarden)</h4>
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
							placeholder="••••••••••••"
							required />
					</label>

					<div class="row-2">
						<label class="field">
							<span>{vault.hasDevicePin ? 'Nuevo PIN' : 'PIN (mín. 4 caracteres)'}</span>
							<input
								type="password"
								bind:value={newPin}
								autocomplete="off"
								placeholder="••••"
								minlength="4"
								required />
						</label>
						<label class="field">
							<span>Confirmar PIN</span>
							<input
								type="password"
								bind:value={confirmPin}
								autocomplete="off"
								placeholder="••••"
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
								placeholder="••••••••••••"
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

	.field input {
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
