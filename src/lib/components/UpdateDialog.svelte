<script lang="ts">
	import { updateStore } from '../stores/update.svelte.js';

	interface Props {
		onbeforeexit: () => Promise<void>;
	}

	let { onbeforeexit }: Props = $props();

	const progressPct = $derived(
		updateStore.total > 0
			? Math.min(100, Math.round((updateStore.downloaded / updateStore.total) * 100))
			: 0,
	);

	function fmtMB(bytes: number): string {
		return (bytes / (1024 * 1024)).toFixed(1);
	}
</script>

{#if updateStore.show}
	<!-- svelte-ignore a11y_click_events_have_key_events -->
	<!-- svelte-ignore a11y_no_static_element_interactions -->
	<div
		class="modal-backdrop"
		onclick={() => {
			if (updateStore.phase !== 'downloading') updateStore.close();
		}}>
		<div
			class="modal-card"
			role="dialog"
			aria-modal="true"
			aria-label="Actualizaciones de AoniKeep"
			tabindex="-1"
			onclick={(e) => e.stopPropagation()}
			onkeydown={(e) => {
				if (e.key === 'Escape' && updateStore.phase !== 'downloading') {
					updateStore.close();
				}
			}}>
			<header class="modal-header">
				<strong>
					{#if updateStore.phase === 'checking'}
						Buscando actualizaciones…
					{:else if updateStore.phase === 'available'}
						Nueva versión disponible ({updateStore.latest})
					{:else if updateStore.phase === 'downloading'}
						Descargando actualización…
					{:else if updateStore.phase === 'up-to-date'}
						AoniKeep está actualizado
					{:else if updateStore.phase === 'web-pwa'}
						Actualizaciones (Web / PWA)
					{:else if updateStore.phase === 'error'}
						No se pudo actualizar
					{:else}
						Actualizaciones
					{/if}
				</strong>
				{#if updateStore.phase !== 'downloading'}
					<button
						type="button"
						class="close-btn"
						aria-label="Cerrar"
						onclick={() => updateStore.close()}>
						×
					</button>
				{/if}
			</header>

			<div class="modal-body">
				{#if updateStore.phase === 'checking'}
					<div class="row">
						<span class="spinner" aria-hidden="true"></span>
						<span>Consultando último release en GitHub (sin telemetría)…</span>
					</div>
				{:else if updateStore.phase === 'up-to-date'}
					<p>
						Estás usando la versión <strong>v{updateStore.current}</strong>, que ya es la más reciente disponible.
					</p>
				{:else if updateStore.phase === 'web-pwa'}
					<p>
						Estás ejecutando la versión Web / PWA (<strong>v{updateStore.current}</strong>), que se actualiza automáticamente al recargar.
					</p>
					<p class="hint">
						Para la app de escritorio Windows, podés descargar siempre la última versión desde GitHub Releases.
					</p>
				{:else if updateStore.phase === 'available'}
					<p>
						Hay una nueva versión lista: <strong>{updateStore.latest}</strong> (actual: v{updateStore.current}).
					</p>
					<p class="hint">
						La descarga se verifica automáticamente con <strong>SHA-256</strong> (`SHA256SUMS.txt`) antes de ejecutar el instalador.
					</p>
				{:else if updateStore.phase === 'downloading'}
					<p>Descargando y verificando <strong>{updateStore.installerName}</strong>…</p>
					{#if updateStore.total > 0}
						<progress max={updateStore.total} value={updateStore.downloaded}></progress>
						<p class="progress-text">
							{fmtMB(updateStore.downloaded)} MB / {fmtMB(updateStore.total)} MB ({progressPct}%)
						</p>
					{:else}
						<progress></progress>
						<p class="progress-text">{fmtMB(updateStore.downloaded)} MB descargados…</p>
					{/if}
					<p class="hint">
						Al terminar la verificación SHA-256, AoniKeep se cerrará para lanzar el instalador.
					</p>
				{:else if updateStore.phase === 'error'}
					<p>Ocurrió un error al consultar o verificar la actualización:</p>
					{#if updateStore.errorMsg}
						<pre class="error-detail">{updateStore.errorMsg}</pre>
					{/if}
				{/if}

				<label class="auto-row">
					<input
						type="checkbox"
						checked={updateStore.autoCheckEnabled}
						onchange={(e) => updateStore.setAutoCheck(e.currentTarget.checked)} />
					<span>Comprobar actualizaciones automáticamente al iniciar (sin telemetría)</span>
				</label>
			</div>

			<footer class="modal-footer">
				{#if updateStore.phase === 'available'}
					<a
						class="sec-btn link-btn"
						href={updateStore.releaseUrl}
						target="_blank"
						rel="noopener noreferrer">
						Ver en GitHub
					</a>
					<button
						type="button"
						class="primary-btn"
						disabled={!updateStore.canAutoInstall}
						onclick={() => void updateStore.downloadAndInstall(onbeforeexit)}>
						⬇️ Descargar e instalar
					</button>
				{:else if updateStore.phase === 'error'}
					<button type="button" class="sec-btn" onclick={() => updateStore.close()}>Cerrar</button>
					<button type="button" class="primary-btn" onclick={() => void updateStore.runCheck()}>
						Reintentar
					</button>
				{:else if updateStore.phase === 'downloading'}
					<button type="button" class="sec-btn" disabled>Descargando…</button>
				{:else}
					<a
						class="sec-btn link-btn"
						href={updateStore.releaseUrl}
						target="_blank"
						rel="noopener noreferrer">
						GitHub Releases
					</a>
					<button type="button" class="primary-btn" onclick={() => updateStore.close()}>
						Aceptar
					</button>
				{/if}
			</footer>
		</div>
	</div>
{/if}

<style>
	.modal-backdrop {
		position: fixed;
		inset: 0;
		z-index: 85;
		background: rgba(0, 0, 0, 0.58);
		display: grid;
		place-items: center;
		padding: 16px;
	}

	.modal-card {
		width: 100%;
		max-width: 460px;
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
		padding: 14px 16px;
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
		gap: 10px;
		font-size: 0.9rem;
		line-height: 1.5;
	}

	.modal-body p {
		margin: 0;
	}

	.hint {
		font-size: 0.8rem;
		color: var(--fg-secondary);
	}

	.row {
		display: flex;
		align-items: center;
		gap: 10px;
	}

	.spinner {
		width: 16px;
		height: 16px;
		border: 2px solid var(--border-strong);
		border-top-color: var(--accent);
		border-radius: 50%;
		animation: spin 0.8s linear infinite;
		flex-shrink: 0;
	}

	@keyframes spin {
		to {
			transform: rotate(360deg);
		}
	}

	progress {
		width: 100%;
		height: 8px;
		accent-color: var(--accent);
	}

	.progress-text {
		font-size: 0.78rem;
		color: var(--fg-muted);
		font-variant-numeric: tabular-nums;
	}

	.error-detail {
		margin: 0;
		padding: 8px 10px;
		border-radius: 8px;
		background: color-mix(in srgb, var(--danger) 12%, transparent);
		color: var(--danger);
		font-size: 0.78rem;
		white-space: pre-wrap;
		word-break: break-word;
	}

	.auto-row {
		margin-top: 6px;
		padding-top: 10px;
		border-top: 1px solid var(--border-subtle);
		display: flex;
		align-items: center;
		gap: 8px;
		font-size: 0.8rem;
		color: var(--fg-secondary);
	}

	.modal-footer {
		display: flex;
		justify-content: flex-end;
		gap: 8px;
		padding: 12px 16px;
		border-top: 1px solid var(--border-subtle);
		background: var(--bg-app);
	}

	.primary-btn {
		padding: 7px 14px;
		border: none;
		border-radius: 8px;
		background: var(--accent-strong);
		color: #fff;
		font-weight: 600;
		font-size: 0.84rem;
		cursor: pointer;
	}

	.primary-btn:disabled {
		opacity: 0.5;
		cursor: not-allowed;
	}

	.sec-btn {
		padding: 7px 12px;
		border-radius: 8px;
		border: 1px solid var(--border-subtle);
		background: var(--bg-surface);
		color: var(--fg-primary);
		font-size: 0.82rem;
		cursor: pointer;
	}

	.link-btn {
		text-decoration: none;
		display: inline-flex;
		align-items: center;
	}
</style>
