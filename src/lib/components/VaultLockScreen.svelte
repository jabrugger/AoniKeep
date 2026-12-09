<script lang="ts">
	import type { VaultStore } from '../stores/vault.svelte.js';

	interface Props {
		vault: VaultStore;
		containerName?: string;
		containerIcon?: string;
		pendingNotificationsCount?: number;
	}

	let {
		vault,
		containerName = 'AoniKeep',
		containerIcon = '🌲',
		pendingNotificationsCount = 0,
	}: Props = $props();

	let password = $state('');
	let confirmPassword = $state('');
	let protectedPin = $state('');
	let busy = $state(false);
	let errorMsg = $state<string | null>(null);

	const isSetup = $derived(vault.status === 'uninitialized');

	async function handleSubmit(e: SubmitEvent) {
		e.preventDefault();
		errorMsg = null;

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
				});
			} else {
				await vault.unlock(password);
			}
			password = '';
			confirmPassword = '';
			protectedPin = '';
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

		{#if !isSetup && pendingNotificationsCount > 0}
			<div class="pending-notif-banner" role="status">
				🔔 {pendingNotificationsCount === 1
					? 'Hay una notificación pendiente en este contenedor.'
					: `Hay ${pendingNotificationsCount} notificaciones pendientes en este contenedor.`} Desbloquealo para ver el detalle.
			</div>
		{/if}

		<form class="lock-form" onsubmit={handleSubmit}>
			<label class="field">
				<span>Clave maestra</span>
				<input
					type="password"
					bind:value={password}
					autocomplete={isSetup ? 'new-password' : 'current-password'}
					placeholder="••••••••••••"
					required
					disabled={busy} />
			</label>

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

			{#if errorMsg}
				<p class="error" role="alert">{errorMsg}</p>
			{/if}

			<button type="submit" class="primary-btn" disabled={busy}>
				{#if busy}
					{isSetup ? 'Creando bóveda cifrada…' : 'Descifrando bóveda…'}
				{:else}
					{isSetup ? 'Crear bóveda cifrada' : 'Desbloquear'}
				{/if}
			</button>
		</form>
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
</style>
