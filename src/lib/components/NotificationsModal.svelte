<script lang="ts">
	import { formatTimeRange } from '../calendar/calendarUtils.js';
	import { containers } from '../stores/containers.svelte.js';
	import { reminderManager, type FiredReminderAlert } from '../stores/reminders.svelte.js';
	import { isTauriDesktop } from '../sync/googleAuth.js';
	import type { CalendarItem } from '../types.js';

	interface Props {
		onclose: () => void;
		onopenitem?: (containerId: string, dateKey: string) => void;
	}

	let { onclose, onopenitem }: Props = $props();

	const desktopMode = isTauriDesktop();
	const HOTKEY_PRESETS = [
		{ value: 'Ctrl+Alt+K', label: 'Ctrl+Alt+K (predeterminado)' },
		{ value: 'Ctrl+Alt+N', label: 'Ctrl+Alt+N' },
		{ value: 'Ctrl+Shift+Space', label: 'Ctrl+Shift+Space' },
		{ value: 'Ctrl+Alt+A', label: 'Ctrl+Alt+A' },
		{ value: '', label: 'Desactivado' },
	];
	let savingDesktop = $state(false);
	let statusMessage = $state<string | null>(null);
	let errorMessage = $state<string | null>(null);

	const hotkeyOptions = $derived(
		HOTKEY_PRESETS.some((o) => o.value === reminderManager.desktopSettings.globalHotkey)
			? HOTKEY_PRESETS
			: [
					{
						value: reminderManager.desktopSettings.globalHotkey,
						label: reminderManager.desktopSettings.globalHotkey,
					},
					...HOTKEY_PRESETS,
				],
	);

	function resolveItemIfUnlocked(alert: FiredReminderAlert): CalendarItem | null {
		const store = containers.getStore(alert.containerId);
		if (!store || store.status !== 'unlocked') return null;
		return store.calendarItems.find((i) => i.id === alert.itemId) ?? null;
	}

	function formatFiredTime(ts: number): string {
		return new Date(ts).toLocaleString('es-AR', {
			day: '2-digit',
			month: '2-digit',
			hour: '2-digit',
			minute: '2-digit',
		});
	}

	async function handleToggleStartMinimized(e: Event) {
		const checked = (e.currentTarget as HTMLInputElement).checked;
		savingDesktop = true;
		errorMessage = null;
		statusMessage = null;
		try {
			await reminderManager.updateDesktopResidentSettings({
				startMinimizedWithWindows: checked,
				// Keep resident in tray when starting minimized with Windows
				keepInTrayOnClose: checked ? true : reminderManager.desktopSettings.keepInTrayOnClose,
			});
			statusMessage = checked
				? 'AoniKeep iniciará minimizada en la bandeja con Windows.'
				: 'Se desactivó el inicio automático con Windows.';
		} catch (err) {
			errorMessage = err instanceof Error ? err.message : 'No se pudo actualizar la configuración.';
		} finally {
			savingDesktop = false;
		}
	}

	async function handleToggleKeepInTray(e: Event) {
		const checked = (e.currentTarget as HTMLInputElement).checked;
		savingDesktop = true;
		errorMessage = null;
		statusMessage = null;
		try {
			await reminderManager.updateDesktopResidentSettings({
				keepInTrayOnClose: checked,
			});
			statusMessage = checked
				? 'Al cerrar la ventana, AoniKeep quedará residente en la bandeja para mostrar notificaciones.'
				: 'Al cerrar la ventana, AoniKeep se cerrará por completo.';
		} catch (err) {
			errorMessage = err instanceof Error ? err.message : 'No se pudo actualizar la configuración.';
		} finally {
			savingDesktop = false;
		}
	}

	async function handleChangeGlobalHotkey(e: Event) {
		const select = e.currentTarget as HTMLSelectElement;
		const nextHotkey = select.value;
		savingDesktop = true;
		errorMessage = null;
		statusMessage = null;
		try {
			const saved = await reminderManager.updateDesktopResidentSettings({
				globalHotkey: nextHotkey,
			});
			statusMessage = saved.globalHotkey
				? `Atajo global activado: ${saved.globalHotkey}`
				: 'Atajo global desactivado.';
		} catch (err) {
			select.value = reminderManager.desktopSettings.globalHotkey;
			errorMessage = err instanceof Error ? err.message : 'No se pudo actualizar el atajo global.';
		} finally {
			savingDesktop = false;
		}
	}

	async function handleEnableWebNotifications() {
		errorMessage = null;
		const perm = await reminderManager.requestWebPermission();
		if (perm === 'granted') {
			statusMessage = 'Notificaciones del navegador activadas (funcionan mientras la web esté abierta).';
		} else if (perm === 'denied') {
			errorMessage = 'El navegador bloqueó las notificaciones. Podés habilitarlas en la configuración del sitio.';
		}
	}

	async function handleTestNotification() {
		errorMessage = null;
		await reminderManager.sendTestNotification();
		statusMessage = 'Notificación de prueba enviada.';
	}
</script>

<!-- svelte-ignore a11y_click_events_have_key_events -->
<!-- svelte-ignore a11y_no_static_element_interactions -->
<div class="modal-backdrop" onclick={onclose}>
	<div
		class="modal-card"
		role="dialog"
		aria-modal="true"
		aria-label="Notificaciones y recordatorios"
		tabindex="-1"
		onclick={(e) => e.stopPropagation()}
		onkeydown={(e) => {
			if (e.key === 'Escape') onclose();
		}}>
		<header class="modal-header">
			<strong>🔔 Notificaciones y recordatorios</strong>
			<button type="button" class="close-btn" aria-label="Cerrar" onclick={onclose}>×</button>
		</header>

		<div class="modal-body">
			<section class="settings-box">
				{#if desktopMode}
					<h4>App de escritorio (Windows)</h4>
					<label class="toggle-row">
						<input
							type="checkbox"
							checked={reminderManager.desktopSettings.startMinimizedWithWindows}
							disabled={savingDesktop}
							onchange={handleToggleStartMinimized} />
						<span>
							<strong>Iniciar minimizada con Windows</strong>
							<small>Queda residente en la bandeja del sistema para disparar recordatorios.</small>
						</span>
					</label>
					<label class="toggle-row">
						<input
							type="checkbox"
							checked={reminderManager.desktopSettings.keepInTrayOnClose}
							disabled={savingDesktop}
							onchange={handleToggleKeepInTray} />
						<span>
							<strong>Mantener en bandeja al cerrar la ventana</strong>
							<small>Para salir completamente usá clic derecho en el ícono de bandeja → "Salir".</small>
						</span>
					</label>
					<label class="select-row">
						<span>
							<strong>Atajo global para abrir / ocultar</strong>
							<small>Presionalo desde cualquier programa de Windows para traer AoniKeep al frente o volver a ocultarlo en la bandeja.</small>
						</span>
						<select
							value={reminderManager.desktopSettings.globalHotkey}
							disabled={savingDesktop}
							onchange={handleChangeGlobalHotkey}>
							{#each hotkeyOptions as opt (opt.value)}
								<option value={opt.value}>{opt.label}</option>
							{/each}
						</select>
					</label>
					<div class="actions-inline">
						<button type="button" class="btn" onclick={() => void handleTestNotification()}>
							Probar notificación de Windows
						</button>
					</div>
				{:else}
					<h4>Notificaciones en Web (mientras la app está abierta)</h4>
					{#if reminderManager.webPermission === 'granted'}
						<p class="hint">✅ Notificaciones del navegador activadas.</p>
						<div class="actions-inline">
							<button type="button" class="btn" onclick={() => void handleTestNotification()}>
								Probar notificación
							</button>
						</div>
					{:else if reminderManager.webPermission === 'default'}
						<p class="hint">
							Habilitá las notificaciones del navegador para recibir avisos mientras AoniKeep esté abierto.
						</p>
						<button type="button" class="primary-btn" onclick={() => void handleEnableWebNotifications()}>
							Activar notificaciones del navegador
						</button>
					{:else if reminderManager.webPermission === 'denied'}
						<p class="hint warn">
							Las notificaciones del navegador están bloqueadas para este sitio. Igual verás los avisos en esta campanita.
						</p>
					{:else}
						<p class="hint">Tu navegador no soporta notificaciones nativas; los avisos se mostrarán aquí.</p>
					{/if}
				{/if}

				<p class="privacy-note">
					🔐 Privacidad E2EE: si un contenedor está bloqueado, solo verás <em>"Hay notificaciones pendientes"</em> sin revelar títulos ni detalles.
				</p>

				{#if statusMessage}
					<div class="msg ok">{statusMessage}</div>
				{/if}
				{#if errorMessage}
					<div class="msg err">{errorMessage}</div>
				{/if}
			</section>

			<section class="alerts-section">
				<div class="alerts-head">
					<h4>Avisos recientes ({reminderManager.alerts.length})</h4>
					{#if reminderManager.alerts.length > 0}
						<div class="alerts-actions">
							<button type="button" class="link-btn" onclick={() => reminderManager.markAllRead()}>
								Marcar leídas
							</button>
							<button type="button" class="link-btn" onclick={() => reminderManager.clearAlerts()}>
								Limpiar
							</button>
						</div>
					{/if}
				</div>

				{#if reminderManager.alerts.length === 0}
					<p class="empty">No hay notificaciones disparadas todavía.</p>
				{:else}
					<div class="alerts-list">
						{#each reminderManager.alerts as alert (alert.id)}
							{@const item = resolveItemIfUnlocked(alert)}
							<div class="alert-row" class:unread={!alert.read}>
								<div class="alert-content">
									{#if item}
										<strong>{item.kind === 'task' ? '☑️' : '📅'} {item.title}</strong>
										<small>{item.date} · {formatTimeRange(item)}</small>
									{:else}
										<strong>🔒 Hay notificaciones pendientes</strong>
										<small>Contenedor bloqueado — desbloquealo para ver el detalle.</small>
									{/if}
									<small class="time-label">Avisado: {formatFiredTime(alert.firedAt)}</small>
								</div>
								<div class="alert-btns">
									{#if item && onopenitem}
										<button
											type="button"
											class="btn small"
											onclick={() => {
												reminderManager.markAlertRead(alert.id);
												onopenitem?.(alert.containerId, item.date);
												onclose();
											}}>
											Ver
										</button>
									{/if}
									{#if !alert.read}
										<button
											type="button"
											class="btn small"
											onclick={() => reminderManager.markAlertRead(alert.id)}>
											✓
										</button>
									{/if}
								</div>
							</div>
						{/each}
					</div>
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
		max-height: 88vh;
		display: flex;
		flex-direction: column;
		background: var(--bg-surface);
		border: 1px solid var(--border);
		border-radius: 12px;
		box-shadow: 0 18px 40px rgba(0, 0, 0, 0.35);
		overflow: hidden;
	}

	.modal-header {
		display: flex;
		align-items: center;
		justify-content: space-between;
		padding: 0.85rem 1rem;
		border-bottom: 1px solid var(--border);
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
		gap: 1rem;
	}

	.settings-box {
		background: var(--bg-elevated);
		border: 1px solid var(--border);
		border-radius: 8px;
		padding: 0.85rem;
		display: flex;
		flex-direction: column;
		gap: 0.65rem;
	}

	.settings-box h4,
	.alerts-head h4 {
		margin: 0;
		font-size: 0.88rem;
		color: var(--fg-primary);
	}

	.toggle-row {
		display: flex;
		align-items: flex-start;
		gap: 0.6rem;
		cursor: pointer;
		font-size: 0.85rem;
		color: var(--fg-primary);
	}

	.toggle-row span {
		display: flex;
		flex-direction: column;
		gap: 0.1rem;
	}

	.toggle-row small {
		color: var(--fg-secondary);
		font-size: 0.76rem;
	}

	.select-row {
		display: flex;
		flex-direction: column;
		gap: 0.35rem;
		font-size: 0.85rem;
		color: var(--fg-primary);
	}

	.select-row span {
		display: flex;
		flex-direction: column;
		gap: 0.1rem;
	}

	.select-row small {
		color: var(--fg-secondary);
		font-size: 0.76rem;
	}

	.select-row select {
		padding: 0.42rem 0.6rem;
		border-radius: 6px;
		border: 1px solid var(--border);
		background: var(--bg-surface);
		color: var(--fg-primary);
		font-size: 0.84rem;
	}

	.actions-inline {
		display: flex;
		gap: 0.5rem;
	}

	.btn,
	.primary-btn {
		border-radius: 6px;
		padding: 0.38rem 0.7rem;
		font-size: 0.82rem;
		cursor: pointer;
		border: 1px solid var(--border);
		background: var(--bg-surface);
		color: var(--fg-primary);
	}

	.btn.small {
		padding: 0.2rem 0.45rem;
		font-size: 0.75rem;
	}

	.primary-btn {
		align-self: flex-start;
		background: var(--accent, #2563eb);
		border-color: var(--accent, #2563eb);
		color: #fff;
	}

	.hint,
	.privacy-note,
	.empty {
		margin: 0;
		font-size: 0.8rem;
		color: var(--fg-secondary);
	}

	.hint.warn {
		color: #f59e0b;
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

	.alerts-section {
		display: flex;
		flex-direction: column;
		gap: 0.55rem;
	}

	.alerts-head {
		display: flex;
		align-items: center;
		justify-content: space-between;
	}

	.alerts-actions {
		display: flex;
		gap: 0.6rem;
	}

	.link-btn {
		background: transparent;
		border: none;
		color: var(--accent, #2563eb);
		font-size: 0.78rem;
		cursor: pointer;
		padding: 0;
	}

	.alerts-list {
		display: flex;
		flex-direction: column;
		gap: 0.45rem;
	}

	.alert-row {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 0.6rem;
		padding: 0.55rem 0.7rem;
		border-radius: 8px;
		border: 1px solid var(--border);
		background: var(--bg-elevated);
	}

	.alert-row.unread {
		border-left: 3px solid var(--accent, #2563eb);
	}

	.alert-content {
		display: flex;
		flex-direction: column;
		gap: 0.12rem;
		min-width: 0;
	}

	.alert-content strong {
		font-size: 0.84rem;
		color: var(--fg-primary);
	}

	.alert-content small {
		font-size: 0.75rem;
		color: var(--fg-secondary);
	}

	.time-label {
		opacity: 0.8;
	}

	.alert-btns {
		display: flex;
		gap: 0.3rem;
		flex-shrink: 0;
	}
</style>
