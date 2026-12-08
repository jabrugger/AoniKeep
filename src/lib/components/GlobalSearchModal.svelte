<script lang="ts">
	import { onMount } from 'svelte';
	import {
		runGlobalSearch,
		type GlobalSearchFields,
		type GlobalSearchHit,
		type GlobalSearchScope,
	} from '../search/globalSearch.js';
	import type { VaultStore } from '../stores/vault.svelte.js';

	interface Props {
		vault: VaultStore;
		onselecthit: (
			hit: GlobalSearchHit,
			searchOpts: { query: string; matchCase: boolean; wholeWord: boolean; useRegex: boolean },
		) => void;
		onclose: () => void;
	}

	let { vault, onselecthit, onclose }: Props = $props();

	let query = $state('');
	let scope = $state<GlobalSearchScope>('all');
	let fields = $state<GlobalSearchFields>('both');
	let matchCase = $state(false);
	let wholeWord = $state(false);
	let useRegex = $state(false);

	let bodiesMap = $state<Map<string, string>>(new Map());
	let loadingBodies = $state(true);
	let inputEl = $state<HTMLInputElement>();

	const searchResponse = $derived(
		runGlobalSearch(vault.nodes, bodiesMap, vault.unlockedProtectedIds, {
			query,
			scope,
			rootNodeId: vault.selectedNodeId,
			fields,
			matchCase,
			wholeWord,
			useRegex,
		}),
	);

	onMount(() => {
		inputEl?.focus();
		void vault.getSearchableBodies().then((map) => {
			bodiesMap = map;
			loadingBodies = false;
		});
	});

	function onKeyDown(e: KeyboardEvent) {
		if (e.key === 'Escape') {
			e.preventDefault();
			onclose();
		} else if (e.key === 'Enter' && searchResponse.hits.length > 0) {
			e.preventDefault();
			onselecthit(searchResponse.hits[0], { query, matchCase, wholeWord, useRegex });
		}
	}
</script>

<!-- svelte-ignore a11y_click_events_have_key_events -->
<!-- svelte-ignore a11y_no_static_element_interactions -->
<div class="search-backdrop" onclick={onclose}>
	<div
		class="search-dialog"
		role="dialog"
		aria-modal="true"
		aria-label="Buscador global de notas"
		tabindex="-1"
		onclick={(e) => e.stopPropagation()}
		onkeydown={onKeyDown}>
		<header class="search-header">
			<div class="input-row">
				<span class="icon" aria-hidden="true">🔍</span>
				<input
					bind:this={inputEl}
					type="search"
					class="global-input"
					class:invalid={searchResponse.invalidRegex}
					bind:value={query}
					placeholder="Buscar en todas las notas… (Ctrl+Shift+F)" />
				<button type="button" class="close-btn" aria-label="Cerrar" onclick={onclose}>×</button>
			</div>

			<div class="filters-row">
				<div class="seg-group" role="group" aria-label="Alcance">
					<button
						type="button"
						class="seg-btn"
						class:active={scope === 'all'}
						onclick={() => (scope = 'all')}>
						Todo el árbol
					</button>
					<button
						type="button"
						class="seg-btn"
						class:active={scope === 'subtree'}
						disabled={!vault.selectedNodeId}
						onclick={() => (scope = 'subtree')}>
						Subárbol actual
					</button>
				</div>

				<div class="seg-group" role="group" aria-label="Campos">
					<button
						type="button"
						class="seg-btn"
						class:active={fields === 'both'}
						onclick={() => (fields = 'both')}>
						Título + Contenido
					</button>
					<button
						type="button"
						class="seg-btn"
						class:active={fields === 'title'}
						onclick={() => (fields = 'title')}>
						Títulos
					</button>
					<button
						type="button"
						class="seg-btn"
						class:active={fields === 'content'}
						onclick={() => (fields = 'content')}>
						Contenido
					</button>
				</div>

				<div class="flags-group">
					<button
						type="button"
						class="flag-btn"
						class:active={matchCase}
						title="Coincidir mayúsculas/minúsculas"
						onclick={() => (matchCase = !matchCase)}>
						Aa
					</button>
					<button
						type="button"
						class="flag-btn"
						class:active={wholeWord}
						title="Palabra completa"
						onclick={() => (wholeWord = !wholeWord)}>
						ab
					</button>
					<button
						type="button"
						class="flag-btn"
						class:active={useRegex}
						title="Expresión regular (Regex)"
						onclick={() => (useRegex = !useRegex)}>
						.*
					</button>
				</div>
			</div>
		</header>

		<div class="results-pane">
			{#if loadingBodies}
				<p class="status-msg">Preparando índice en memoria…</p>
			{:else if searchResponse.invalidRegex}
				<p class="status-msg error">La expresión regular no es válida.</p>
			{:else if !query.trim()}
				<p class="status-msg">Escribí un término para buscar en tu bóveda.</p>
			{:else if searchResponse.hits.length === 0}
				<p class="status-msg">No se encontraron coincidencias para "{query}".</p>
			{:else}
				<div class="meta-bar">
					<span>{searchResponse.hits.length} nota(s) encontrada(s)</span>
					{#if searchResponse.skippedProtectedCount > 0}
						<span class="protected-note">
							🛡️ {searchResponse.skippedProtectedCount} nota(s) protegida(s) excluida(s) del contenido
						</span>
					{/if}
				</div>

				{#each searchResponse.hits as hit (hit.node.id)}
					<button
						type="button"
						class="hit-card"
						onclick={() => onselecthit(hit, { query, matchCase, wholeWord, useRegex })}>
						<div class="hit-top">
							<span class="hit-title">
								<span aria-hidden="true">{hit.node.icon ?? '📄'}</span>
								{hit.node.title || 'Sin título'}
							</span>
							<span class="hit-count">{hit.matchCount}</span>
						</div>
						{#if hit.breadcrumb.length > 1}
							<div class="hit-path">{hit.breadcrumb.join(' / ')}</div>
						{/if}
						{#each hit.snippets as snip}
							<div class="hit-snippet">
								{snip.before}<mark>{snip.match}</mark>{snip.after}
							</div>
						{/each}
					</button>
				{/each}
			{/if}
		</div>
	</div>
</div>

<style>
	.search-backdrop {
		position: fixed;
		inset: 0;
		z-index: 70;
		background: rgba(0, 0, 0, 0.58);
		display: flex;
		justify-content: center;
		align-items: flex-start;
		padding: 6vh 16px 24px;
	}

	.search-dialog {
		width: 100%;
		max-width: 680px;
		max-height: 82vh;
		display: flex;
		flex-direction: column;
		background: var(--bg-sidebar);
		border: 1px solid var(--border-strong);
		border-radius: 14px;
		box-shadow: var(--shadow-md);
		overflow: hidden;
	}

	.search-header {
		padding: 12px 14px;
		border-bottom: 1px solid var(--border-subtle);
		display: flex;
		flex-direction: column;
		gap: 10px;
	}

	.input-row {
		display: flex;
		align-items: center;
		gap: 8px;
	}

	.global-input {
		flex: 1;
		padding: 9px 12px;
		border-radius: 9px;
		border: 1px solid var(--border-strong);
		background: var(--bg-app);
		color: var(--fg-primary);
		font-size: 0.96rem;
	}

	.global-input.invalid {
		border-color: var(--danger);
	}

	.close-btn {
		border: none;
		background: transparent;
		font-size: 1.3rem;
		color: var(--fg-secondary);
		cursor: pointer;
		padding: 0 6px;
	}

	.filters-row {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 8px;
	}

	.seg-group,
	.flags-group {
		display: inline-flex;
		gap: 3px;
	}

	.seg-btn,
	.flag-btn {
		padding: 4px 8px;
		border-radius: 6px;
		border: 1px solid var(--border-subtle);
		background: var(--bg-surface);
		color: var(--fg-secondary);
		font-size: 0.76rem;
		cursor: pointer;
	}

	.seg-btn.active,
	.flag-btn.active {
		border-color: var(--accent);
		color: var(--accent);
		background: var(--bg-selected);
	}

	.seg-btn:disabled {
		opacity: 0.45;
		cursor: not-allowed;
	}

	.results-pane {
		flex: 1;
		overflow-y: auto;
		padding: 10px 12px 14px;
		display: flex;
		flex-direction: column;
		gap: 8px;
	}

	.meta-bar {
		display: flex;
		flex-wrap: wrap;
		justify-content: space-between;
		gap: 8px;
		font-size: 0.76rem;
		color: var(--fg-muted);
		padding: 0 2px;
	}

	.protected-note {
		color: var(--warning);
	}

	.status-msg {
		text-align: center;
		color: var(--fg-muted);
		font-size: 0.9rem;
		padding: 28px 12px;
		margin: 0;
	}

	.status-msg.error {
		color: var(--danger);
	}

	.hit-card {
		width: 100%;
		text-align: left;
		padding: 10px 12px;
		border-radius: 10px;
		border: 1px solid var(--border-subtle);
		background: var(--bg-surface);
		color: var(--fg-primary);
		cursor: pointer;
		display: flex;
		flex-direction: column;
		gap: 4px;
		transition: border-color 0.12s, background 0.12s;
	}

	.hit-card:hover {
		border-color: var(--accent);
		background: var(--bg-hover);
	}

	.hit-top {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 8px;
	}

	.hit-title {
		font-weight: 600;
		font-size: 0.92rem;
	}

	.hit-count {
		font-size: 0.72rem;
		padding: 1px 7px;
		border-radius: 999px;
		background: var(--bg-elevated);
		color: var(--fg-secondary);
	}

	.hit-path {
		font-size: 0.74rem;
		color: var(--fg-muted);
	}

	.hit-snippet {
		font-size: 0.82rem;
		color: var(--fg-secondary);
		line-height: 1.4;
		word-break: break-word;
	}

	.hit-snippet mark {
		background: color-mix(in srgb, var(--warning) 45%, transparent);
		color: var(--fg-primary);
		padding: 0 2px;
		border-radius: 3px;
	}
</style>
