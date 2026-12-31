<script lang="ts">
	import { license, version, versionLabel } from '../../../package.json';

	interface Props {
		onclose: () => void;
	}

	let { onclose }: Props = $props();

	const SITE_URL = 'https://ideaworks.com.ar/software/aonikeep/';

	let closeBtn: HTMLButtonElement;
	let openError = $state(false);

	$effect(() => {
		const previous = document.activeElement as HTMLElement | null;
		closeBtn.focus();
		return () => previous?.focus();
	});

	async function handleSiteClick(e: MouseEvent) {
		// En escritorio el WebView no abre enlaces externos: lo hace el navegador del sistema.
		if (!('__TAURI_INTERNALS__' in window)) return;
		e.preventDefault();
		openError = false;
		try {
			const { invoke } = await import('@tauri-apps/api/core');
			await invoke('open_ideaworks_site');
		} catch {
			openError = true;
		}
	}
</script>

<svelte:window
	onkeydown={(e) => {
		if (e.key === 'Escape') onclose();
	}} />

<!-- svelte-ignore a11y_click_events_have_key_events -->
<!-- svelte-ignore a11y_no_static_element_interactions -->
<div class="modal-backdrop" onclick={onclose}>
	<div
		class="modal-card"
		role="dialog"
		aria-modal="true"
		aria-labelledby="about-title"
		tabindex="-1"
		onclick={(e) => e.stopPropagation()}>
		<div class="logo" aria-hidden="true">🌲</div>
		<h2 id="about-title">AoniKeep</h2>
		<p class="version">Versión {version} {versionLabel}</p>
		<p>Jorge Andrés Brugger · ideaworks</p>
		<a
			href={SITE_URL}
			target="_blank"
			rel="noopener noreferrer"
			onclick={(e) => void handleSiteClick(e)}>
			ideaworks.com.ar/software/aonikeep
		</a>
		{#if openError}
			<p class="error" role="alert">No se pudo abrir el navegador. Copiá esta dirección: {SITE_URL}</p>
		{/if}
		<p class="version">Licencia {license}</p>
		<button type="button" class="close-btn" bind:this={closeBtn} onclick={onclose}>Cerrar</button>
	</div>
</div>

<style>
	.modal-backdrop {
		position: fixed;
		inset: 0;
		z-index: 90;
		background: rgba(0, 0, 0, 0.58);
		display: grid;
		place-items: center;
		padding: 16px;
	}

	.modal-card {
		width: 100%;
		max-width: 320px;
		max-height: 100%;
		overflow-y: auto;
		display: flex;
		flex-direction: column;
		align-items: center;
		gap: 6px;
		padding: 22px 20px 16px;
		text-align: center;
		background: var(--bg-sidebar);
		color: var(--fg-primary);
		border: 1px solid var(--border-strong);
		border-radius: 14px;
		box-shadow: var(--shadow-md);
	}

	.logo {
		font-size: 2.2rem;
		line-height: 1;
	}

	h2 {
		margin: 0;
		font-size: 1.25rem;
	}

	p {
		margin: 0;
		font-size: 0.9rem;
	}

	.version {
		color: var(--fg-secondary);
		font-size: 0.82rem;
	}

	.error {
		color: var(--danger, #dc2626);
		font-size: 0.82rem;
		overflow-wrap: anywhere;
		user-select: text;
	}

	a {
		color: var(--accent);
		font-size: 0.9rem;
	}

	.close-btn {
		margin-top: 10px;
		padding: 7px 18px;
		border-radius: 8px;
		border: 1px solid var(--border-subtle);
		background: var(--bg-surface);
		font-size: 0.82rem;
		cursor: pointer;
	}
</style>
