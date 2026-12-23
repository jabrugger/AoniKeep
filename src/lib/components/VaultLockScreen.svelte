<script lang="ts">
	import { updateStore } from '../stores/update.svelte.js';
	import type { VaultStore } from '../stores/vault.svelte.js';

	interface Props {
		vault: VaultStore;
		containerName?: string;
		containerIcon?: string;
		pendingNotificationsCount?: number;
		blindSyncing?: boolean;
		stagedCount?: number;
		keyRotationRequired?: { remoteKeyGen: number; localKeyGen: number } | null;
		onrelink?: (oldPassword: string, newPassword: string) => Promise<void>;
	}

	let {
		vault,
		containerName = 'AoniKeep',
		containerIcon = '🌲',
		pendingNotificationsCount = 0,
		blindSyncing = false,
		stagedCount = 0,
		keyRotationRequired = null,
		onrelink,
	}: Props = $props();

	let password = $state('');
	let confirmPassword = $state('');
	let protectedPin = $state('');
	let devicePin = $state('');
	let relinkOldPassword = $state('');
	let relinkNewPassword = $state('');
	let relinking = $state(false);
	let rememberOnDevice = $state(false);
	let unlockMode = $state<'pin' | 'password'>('password');
	let busy = $state(false);
	let bioBusy = $state(false);
	let remBusy = $state(false);
	let errorMsg = $state<string | null>(null);

	const isSetup = $derived(vault.status === 'uninitialized');

	$effect(() => {
		if (isSetup || !vault.hasDevicePin) {
			unlockMode = 'password';
		} else {
			unlockMode = 'pin';
		}
	});

	async function handleBiometricUnlock() {
		errorMsg = null;
		bioBusy = true;
		try {
			await vault.unlockWithBiometric();
		} catch (err) {
			errorMsg =
				err instanceof Error ? err.message : 'No se pudo desbloquear con huella / biometría.';
		} finally {
			bioBusy = false;
		}
	}

	async function handleRememberedUnlock() {
		errorMsg = null;
		remBusy = true;
		try {
			await vault.unlockWithRememberedKey();
		} catch (err) {
			errorMsg =
				err instanceof Error ? err.message : 'No se pudo abrir con la llave guardada en este equipo.';
		} finally {
			remBusy = false;
		}
	}

	async function handleRelink(e: SubmitEvent) {
		e.preventDefault();
		if (!onrelink) return;
		errorMsg = null;
		if (!relinkOldPassword || !relinkNewPassword) {
			errorMsg = 'Ingresá la clave maestra anterior y la nueva.';
			return;
		}
		relinking = true;
		try {
			await onrelink(relinkOldPassword, relinkNewPassword);
			relinkOldPassword = '';
			relinkNewPassword = '';
		} catch (err) {
			errorMsg = err instanceof Error ? err.message : 'No se pudo revincular el contenedor.';
		} finally {
			relinking = false;
		}
	}

	async function handleSubmit(e: SubmitEvent) {
		e.preventDefault();
		errorMsg = null;

		if (!isSetup && unlockMode === 'pin' && vault.hasDevicePin) {
			if (devicePin.trim().length === 0) {
				errorMsg = 'Ingresá tu PIN de este dispositivo.';
				return;
			}
			busy = true;
			try {
				await vault.unlockWithPin(devicePin);
				devicePin = '';
			} catch (err) {
				devicePin = '';
				errorMsg = err instanceof Error ? err.message : 'PIN incorrecto.';
			} finally {
				busy = false;
			}
			return;
		}

		if (isSetup && password.length < 8) {
			errorMsg = 'La clave maestra debe tener al menos 8 caracteres.';
			return;
		}
		if (!isSetup && password.length === 0) {
			errorMsg = 'Ingresá tu clave maestra.';
			return;
		}

		if (isSetup && password !== confirmPassword) {
			errorMsg = 'Las claves no coinciden.';
			return;
		}

		busy = true;
		try {
			if (isSetup) {
				await vault.createVault(password, {
					protectedPin: protectedPin.trim() || undefined,
					rememberOnDevice,
				});
			} else {
				await vault.unlock(password, { rememberOnDevice });
			}
			password = '';
			confirmPassword = '';
			protectedPin = '';
			rememberOnDevice = false;
		} catch (err) {
			errorMsg = err instanceof Error ? err.message : 'No se pudo abrir la bóveda.';
		} finally {
			busy = false;
		}
	}
</script>

<main class="lock-shell">
	<section class="lock-card">
		<header class="lock-header">
			<div class="logo" aria-hidden="true">{containerIcon}</div>
			<h1>{containerName}</h1>
			<p class="subtitle">
				{#if isSetup}
					Creá la bóveda cifrada E2EE para este contenedor. Su clave maestra es independiente y nunca sale de tu dispositivo.
				{:else}
					Ingresá la clave maestra de <strong>{containerName}</strong> para descifrar sus notas.
				{/if}
			</p>
		</header>

		{#if vault.upgradeRequiredError}
			<div class="upgrade-banner" role="alert">
				<strong>⬆️ Actualización de AoniKeep requerida</strong>
				<p>{vault.upgradeRequiredError}</p>
				<button type="button" class="primary-btn" onclick={() => void updateStore.openDialog()}>
					Buscar actualización
				</button>
			</div>
		{:else if !isSetup && keyRotationRequired && onrelink}
			<div class="pending-notif-banner" role="alert">
				🔄 La clave maestra se rotó en otro dispositivo (remota v{keyRotationRequired.remoteKeyGen}, local v{keyRotationRequired.localKeyGen}). Ingresá la clave anterior y la nueva para revincular este equipo sin perder cambios pendientes. Se desactivarán el PIN y la biometría locales.
			</div>
			<form class="lock-form" onsubmit={handleRelink}>
				<label class="field">
					<span>Clave maestra anterior (de este equipo)</span>
					<input
						type="password"
						bind:value={relinkOldPassword}
						autocomplete="current-password"
						placeholder="Ingresá la clave anterior"
						required
						disabled={relinking} />
				</label>
				<label class="field">
					<span>Nueva clave maestra (remota)</span>
					<input
						type="password"
						bind:value={relinkNewPassword}
						autocomplete="new-password"
						placeholder="Ingresá la clave nueva"
						required
						disabled={relinking} />
				</label>
				{#if errorMsg}
					<p class="error" role="alert">{errorMsg}</p>
				{/if}
				<button type="submit" class="primary-btn" disabled={relinking}>
					{relinking ? 'Revinculando y re-cifrando…' : 'Revincular con nueva clave'}
				</button>
			</form>
		{:else}
		{#if !isSetup && pendingNotificationsCount > 0}
			<div class="pending-notif-banner" role="status">
				🔔 {pendingNotificationsCount === 1
					? 'Hay una notificación pendiente en este contenedor.'
					: `Hay ${pendingNotificationsCount} notificaciones pendientes en este contenedor.`} Desbloquealo para ver el detalle.
			</div>
		{/if}

		{#if !isSetup && vault.hasRememberedKey}
			<button
				type="button"
				class="bio-btn"
				disabled={busy || bioBusy || remBusy}
				onclick={() => void handleRememberedUnlock()}>
				{remBusy ? 'Abriendo contenedor…' : '🔓 Abrir con llave guardada en este equipo'}
			</button>
			<div class="divider"><span>o</span></div>
		{/if}

		{#if !isSetup && vault.hasDeviceBiometric}
			<button
				type="button"
				class="bio-btn"
				disabled={busy || bioBusy}
				onclick={() => void handleBiometricUnlock()}>
				{bioBusy ? 'Esperando huella / biometría…' : '👆 Desbloquear con huella / biometría'}
			</button>
			<div class="divider"><span>o</span></div>
		{/if}

		<form class="lock-form" onsubmit={handleSubmit}>
			{#if !isSetup && unlockMode === 'pin' && vault.hasDevicePin}
				<label class="field">
					<span>PIN de este dispositivo</span>
					<input
						type="password"
						bind:value={devicePin}
						autocomplete="off"
						placeholder="Ingresá tu PIN"
						required
						disabled={busy || bioBusy} />
				</label>
			{:else}
				<label class="field">
					<span>Clave maestra</span>
					<input
						type="password"
						bind:value={password}
						autocomplete={isSetup ? 'new-password' : 'current-password'}
						placeholder={isSetup ? 'Escribí una clave maestra (mín. 8 caracteres)' : 'Ingresá tu clave maestra'}
						required
						disabled={busy || bioBusy} />
				</label>
			{/if}

			{#if isSetup}
				<label class="field">
					<span>Confirmar clave maestra</span>
					<input
						type="password"
						bind:value={confirmPassword}
						autocomplete="new-password"
						placeholder="Repetí la clave maestra"
						required
						disabled={busy} />
				</label>

				<label class="field">
					<span>PIN para notas protegidas <small>(opcional)</small></span>
					<input
						type="password"
						bind:value={protectedPin}
						autocomplete="off"
						placeholder="Si lo dejás vacío, usará tu clave maestra"
						disabled={busy} />
				</label>
			{/if}

			{#if vault.supportsRememberOnDevice && (isSetup || unlockMode === 'password')}
				<label class="remember-row">
					<input type="checkbox" bind:checked={rememberOnDevice} disabled={busy || bioBusy || remBusy} />
					<span>Recordar en este equipo (Administrador de credenciales de Windows)</span>
				</label>
			{/if}

			{#if errorMsg}
				<p class="error" role="alert">{errorMsg}</p>
			{/if}

			<button type="submit" class="primary-btn" disabled={busy || bioBusy || remBusy}>
				{#if busy}
					{isSetup ? 'Creando bóveda cifrada…' : 'Descifrando bóveda…'}
				{:else if !isSetup && unlockMode === 'pin' && vault.hasDevicePin}
					Desbloquear con PIN
				{:else}
					{isSetup ? 'Crear bóveda cifrada' : 'Desbloquear'}
				{/if}
			</button>

			{#if !isSetup && vault.hasDevicePin}
				<button
					type="button"
					class="mode-switch-btn"
					disabled={busy || bioBusy}
					onclick={() => {
						errorMsg = null;
						unlockMode = unlockMode === 'pin' ? 'password' : 'pin';
					}}>
					{unlockMode === 'pin' ? 'Usar clave maestra' : 'Usar PIN de este dispositivo'}
				</button>
			{/if}
		</form>
		{/if}

		{#if !isSetup && (blindSyncing || stagedCount > 0)}
			<div class="blind-sync-pill" role="status">
				{#if blindSyncing}
					🔄 Sincronizando sobres cifrados…
				{:else}
					☁️ {stagedCount} {stagedCount === 1 ? 'cambio cifrado descargado' : 'cambios cifrados descargados'} — se aplican al desbloquear
				{/if}
			</div>
		{/if}
	</section>
</main>

<style>
	.lock-shell {
		height: 100%;
		width: 100%;
		display: grid;
		place-items: center;
		padding: 20px;
		background: radial-gradient(circle at top, color-mix(in srgb, var(--accent) 12%, var(--bg-app)), var(--bg-app));
	}

	.lock-card {
		width: 100%;
		max-width: 420px;
		background: var(--bg-sidebar);
		border: 1px solid var(--border-subtle);
		border-radius: 16px;
		padding: 28px;
		box-shadow: var(--shadow-md);
	}

	.lock-header {
		text-align: center;
		margin-bottom: 24px;
	}

	.logo {
		font-size: 2.2rem;
		margin-bottom: 8px;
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
		line-height: 1.45;
	}

	.pending-notif-banner {
		margin-bottom: 16px;
		padding: 10px 12px;
		border-radius: 8px;
		border: 1px solid color-mix(in srgb, var(--accent, #2563eb) 45%, var(--border-subtle));
		background: color-mix(in srgb, var(--accent, #2563eb) 12%, var(--bg-surface));
		color: var(--fg-primary);
		font-size: 0.84rem;
		line-height: 1.4;
	}

	.upgrade-banner {
		display: flex;
		flex-direction: column;
		gap: 10px;
		padding: 14px;
		border-radius: 10px;
		border: 1px solid #f59e0b;
		background: color-mix(in srgb, #f59e0b 12%, var(--bg-surface));
		color: var(--fg-primary);
		font-size: 0.86rem;
		line-height: 1.45;
	}

	.upgrade-banner p {
		margin: 0;
		color: var(--fg-secondary);
	}

	.bio-btn {
		width: 100%;
		padding: 11px 14px;
		border-radius: 10px;
		border: 1px solid color-mix(in srgb, var(--accent, #2563eb) 55%, var(--border-subtle));
		background: color-mix(in srgb, var(--accent, #2563eb) 14%, var(--bg-surface));
		color: var(--fg-primary);
		font-size: 0.92rem;
		font-weight: 600;
		cursor: pointer;
	}

	.bio-btn:disabled {
		opacity: 0.65;
		cursor: not-allowed;
	}

	.divider {
		display: flex;
		align-items: center;
		gap: 10px;
		margin: 14px 0;
		color: var(--fg-secondary);
		font-size: 0.78rem;
	}

	.divider::before,
	.divider::after {
		content: '';
		flex: 1;
		height: 1px;
		background: var(--border-subtle);
	}

	.mode-switch-btn {
		background: transparent;
		border: none;
		color: var(--accent, #2563eb);
		font-size: 0.84rem;
		cursor: pointer;
		padding: 4px;
		text-align: center;
	}

	.lock-form {
		display: flex;
		flex-direction: column;
		gap: 14px;
	}

	.field {
		display: flex;
		flex-direction: column;
		gap: 6px;
		font-size: 0.85rem;
		color: var(--fg-secondary);
	}

	.field small {
		color: var(--fg-muted);
	}

	.field input {
		width: 100%;
		padding: 10px 12px;
		border-radius: 10px;
		border: 1px solid var(--border-strong);
		background: var(--bg-app);
		color: var(--fg-primary);
		font-size: 0.95rem;
	}

	.error {
		margin: 0;
		padding: 8px 10px;
		border-radius: 8px;
		background: color-mix(in srgb, var(--danger) 14%, transparent);
		color: var(--danger);
		font-size: 0.85rem;
	}

	.primary-btn {
		margin-top: 4px;
		padding: 11px 16px;
		border-radius: 10px;
		border: none;
		background: var(--accent-strong);
		color: #fff;
		font-weight: 600;
		font-size: 0.95rem;
		cursor: pointer;
		transition: filter 0.15s;
	}

	.primary-btn:hover:not(:disabled) {
		filter: brightness(1.08);
	}

	.primary-btn:disabled {
		opacity: 0.65;
		cursor: wait;
	}

	.blind-sync-pill {
		margin-top: 12px;
		padding: 7px 10px;
		border-radius: 8px;
		border: 1px solid var(--border-subtle);
		background: var(--bg-surface);
		color: var(--fg-secondary);
		font-size: 0.78rem;
		text-align: center;
	}

	.remember-row {
		display: flex;
		align-items: center;
		gap: 8px;
		font-size: 0.8rem;
		color: var(--fg-secondary);
		cursor: pointer;
	}
</style>
