<script lang="ts">
	import type { VaultStore } from '../stores/vault.svelte.js';

	let { vault, nodeId, title }: { vault: VaultStore; nodeId: string; title: string } = $props();

	let secret = $state('');
	let busy = $state(false);
	let errorMsg = $state<string | null>(null);

	async function handleUnlock(e: SubmitEvent) {
		e.preventDefault();
		errorMsg = null;
		busy = true;
		try {
			const ok = await vault.unlockProtectedNode(nodeId, secret);
			if (!ok) {
				errorMsg = 'PIN o clave maestra incorrecta.';
			} else {
				secret = '';
			}
		} catch (err) {
			errorMsg = err instanceof Error ? err.message : 'No se pudo desbloquear.';
		} finally {
			busy = false;
		}
	}
</script>

<div class="protected-gate">
	<div class="gate-box">
		<div class="shield" aria-hidden="true">🛡️</div>
		<h2>Nota protegida</h2>
		<p>
			<strong>{title}</strong> está protegida. Ingresá tu PIN o clave maestra para revelar su contenido.
		</p>
		<form class="gate-form" onsubmit={handleUnlock}>
			<input
				type="password"
				bind:value={secret}
				placeholder="PIN o clave maestra"
				autocomplete="off"
				required
				disabled={busy} />
			{#if errorMsg}
				<p class="error" role="alert">{errorMsg}</p>
			{/if}
			<button type="submit" disabled={busy}>
				{busy ? 'Verificando…' : 'Desbloquear nota'}
			</button>
		</form>
	</div>
</div>

<style>
	.protected-gate {
		flex: 1;
		display: grid;
		place-items: center;
		padding: 24px;
	}

	.gate-box {
		max-width: 380px;
		width: 100%;
		text-align: center;
		padding: 28px;
		border-radius: 14px;
		background: var(--bg-sidebar);
		border: 1px solid var(--border-subtle);
	}

	.shield {
		font-size: 2rem;
		margin-bottom: 8px;
	}

	h2 {
		margin: 0 0 8px;
		font-size: 1.2rem;
	}

	p {
		margin: 0 0 18px;
		font-size: 0.9rem;
		color: var(--fg-secondary);
		line-height: 1.45;
	}

	.gate-form {
		display: flex;
		flex-direction: column;
		gap: 10px;
	}

	input {
		padding: 10px 12px;
		border-radius: 8px;
		border: 1px solid var(--border-strong);
		background: var(--bg-app);
		color: var(--fg-primary);
	}

	.error {
		margin: 0;
		color: var(--danger);
		font-size: 0.85rem;
	}

	button {
		padding: 10px 14px;
		border: none;
		border-radius: 8px;
		background: var(--accent-strong);
		color: #fff;
		font-weight: 600;
		cursor: pointer;
	}
</style>
