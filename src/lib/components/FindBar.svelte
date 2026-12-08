<script lang="ts">
	import type { FindStatus } from '../editor/documentFind.js';

	interface Props {
		query: string;
		replacement: string;
		matchCase: boolean;
		wholeWord: boolean;
		useRegex: boolean;
		showReplace: boolean;
		readOnly?: boolean;
		status: FindStatus;
		onchange: () => void;
		onnext: () => void;
		onprevious: () => void;
		onreplace: () => void;
		onreplaceall: () => void;
		onclose: () => void;
	}

	let {
		query = $bindable(''),
		replacement = $bindable(''),
		matchCase = $bindable(false),
		wholeWord = $bindable(false),
		useRegex = $bindable(false),
		showReplace = $bindable(false),
		readOnly = false,
		status,
		onchange,
		onnext,
		onprevious,
		onreplace,
		onreplaceall,
		onclose,
	}: Props = $props();

	let queryInput = $state<HTMLInputElement>();

	export function focus() {
		queryInput?.focus();
		queryInput?.select();
	}

	function onQueryKeyDown(e: KeyboardEvent) {
		if (e.key === 'Enter') {
			e.preventDefault();
			if (e.shiftKey) onprevious();
			else onnext();
		} else if (e.key === 'Escape') {
			e.preventDefault();
			onclose();
		}
	}

	function onReplaceKeyDown(e: KeyboardEvent) {
		if (e.key === 'Enter' && !readOnly) {
			e.preventDefault();
			onreplace();
		} else if (e.key === 'Escape') {
			e.preventDefault();
			onclose();
		}
	}
</script>

<div class="find-bar" role="search" aria-label="Buscar en esta nota">
	<div class="find-row">
		<button
			type="button"
			class="mini-btn"
			title={showReplace ? 'Ocultar reemplazo' : 'Mostrar reemplazo'}
			onclick={() => (showReplace = !showReplace)}>
			{showReplace ? '▾' : '▸'}
		</button>

		<input
			bind:this={queryInput}
			type="search"
			class="find-input"
			class:invalid={status.invalidRegex}
			bind:value={query}
			placeholder="Buscar en la nota…"
			oninput={onchange}
			onkeydown={onQueryKeyDown} />

		<button
			type="button"
			class="flag-btn"
			class:active={matchCase}
			title="Coincidir mayúsculas/minúsculas"
			onclick={() => {
				matchCase = !matchCase;
				onchange();
			}}>
			Aa
		</button>
		<button
			type="button"
			class="flag-btn"
			class:active={wholeWord}
			title="Palabra completa"
			onclick={() => {
				wholeWord = !wholeWord;
				onchange();
			}}>
			ab
		</button>
		<button
			type="button"
			class="flag-btn"
			class:active={useRegex}
			title="Expresión regular (Regex)"
			onclick={() => {
				useRegex = !useRegex;
				onchange();
			}}>
			.*
		</button>

		<span class="counter" class:error={status.invalidRegex}>
			{#if status.invalidRegex}
				Regex inválida
			{:else if query}
				{status.current}/{status.total}
			{:else}
				0/0
			{/if}
		</span>

		<button
			type="button"
			class="mini-btn"
			title="Anterior (Shift+F3)"
			disabled={status.total === 0}
			onclick={onprevious}>
			↑
		</button>
		<button
			type="button"
			class="mini-btn"
			title="Siguiente (F3)"
			disabled={status.total === 0}
			onclick={onnext}>
			↓
		</button>
		<button type="button" class="mini-btn" title="Cerrar (Esc)" onclick={onclose}>×</button>
	</div>

	{#if showReplace}
		<div class="find-row replace-row">
			<input
				type="text"
				class="find-input"
				bind:value={replacement}
				disabled={readOnly}
				placeholder={readOnly ? 'Solo lectura' : 'Reemplazar con…'}
				onkeydown={onReplaceKeyDown} />
			<button
				type="button"
				class="action-btn"
				disabled={readOnly || status.total === 0}
				onclick={onreplace}>
				Reemplazar
			</button>
			<button
				type="button"
				class="action-btn"
				disabled={readOnly || status.total === 0}
				onclick={onreplaceall}>
				Todos
			</button>
		</div>
	{/if}
</div>

<style>
	.find-bar {
		display: flex;
		flex-direction: column;
		gap: 6px;
		padding: 6px 10px;
		border-bottom: 1px solid var(--border-subtle);
		background: var(--bg-sidebar);
	}

	.find-row {
		display: flex;
		align-items: center;
		gap: 5px;
		flex-wrap: wrap;
	}

	.replace-row {
		padding-left: 28px;
	}

	.find-input {
		flex: 1;
		min-width: 150px;
		padding: 5px 8px;
		border-radius: 6px;
		border: 1px solid var(--border-strong);
		background: var(--bg-app);
		color: var(--fg-primary);
		font-size: 0.85rem;
	}

	.find-input.invalid {
		border-color: var(--danger);
	}

	.mini-btn,
	.flag-btn,
	.action-btn {
		padding: 4px 8px;
		border-radius: 6px;
		border: 1px solid var(--border-subtle);
		background: var(--bg-surface);
		color: var(--fg-secondary);
		font-size: 0.78rem;
		cursor: pointer;
	}

	.flag-btn.active {
		border-color: var(--accent);
		color: var(--accent);
		background: var(--bg-selected);
	}

	.mini-btn:disabled,
	.action-btn:disabled {
		opacity: 0.45;
		cursor: not-allowed;
	}

	.counter {
		font-size: 0.76rem;
		color: var(--fg-muted);
		min-width: 42px;
		text-align: center;
	}

	.counter.error {
		color: var(--danger);
	}
</style>
