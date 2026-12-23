<script lang="ts">
	import { onMount } from 'svelte';
	import type { VaultStore } from '../stores/vault.svelte.js';

	export type QuickJumpActionId =
		| 'new-note'
		| 'open-templates'
		| 'open-capture'
		| 'open-calendar'
		| 'open-global-search'
		| 'open-sync'
		| 'open-access'
		| 'lock-vault';

	interface PaletteItem {
		id: string;
		kind: 'note' | 'calendar' | 'action';
		icon: string;
		title: string;
		subtitle: string;
		score: number;
		nodeId?: string;
		actionId?: QuickJumpActionId;
	}

	interface Props {
		vault: VaultStore;
		onselectnote: (nodeId: string) => void;
		onselectcalendar: () => void;
		onaction: (actionId: QuickJumpActionId) => void;
		onclose: () => void;
	}

	let { vault, onselectnote, onselectcalendar, onaction, onclose }: Props = $props();

	let query = $state('');
	let activeIndex = $state(0);
	let inputRef = $state<HTMLInputElement | null>(null);

	const ACTIONS: Array<{ id: QuickJumpActionId; icon: string; title: string; keywords: string }> = [
		{ id: 'new-note', icon: '➕', title: 'Nueva nota raíz', keywords: 'crear nueva nota' },
		{ id: 'open-templates', icon: '📋', title: 'Crear desde plantilla', keywords: 'plantilla template minuta checklist' },
		{ id: 'open-capture', icon: '📥', title: 'Captura rápida a Bandeja de entrada (Ctrl+Shift+N)', keywords: 'captura rapida inbox recorte url' },
		{ id: 'open-calendar', icon: '📅', title: 'Ir al Calendario', keywords: 'calendario tareas eventos' },
		{
			id: 'open-global-search',
			icon: '🔍',
			title: 'Buscar en contenido de notas (Ctrl+Shift+F)',
			keywords: 'buscar texto global',
		},
		{
			id: 'open-sync',
			icon: '🔄',
			title: 'Sincronización (Drive, WebDAV, carpeta local)',
			keywords: 'sync nube drive webdav nextcloud carpeta local syncthing',
		},
		{ id: 'open-access', icon: '🔑', title: 'Acceso rápido (PIN, huella y auto-bloqueo)', keywords: 'pin huella biometria autolock seguridad' },
		{ id: 'lock-vault', icon: '🔒', title: 'Bloquear contenedor (Ctrl+Shift+L)', keywords: 'bloquear cerrar sesion lock' },
	];

	function matchScore(text: string, q: string): number {
		if (!q) return 1;
		const hay = text.toLowerCase();
		if (hay === q) return 100;
		if (hay.startsWith(q)) return 80;
		if (hay.includes(q)) return 50;
		// Simple subsequence fuzzy match
		let qi = 0;
		for (let i = 0; i < hay.length && qi < q.length; i++) {
			if (hay[i] === q[qi]) qi++;
		}
		return qi === q.length ? 25 : 0;
	}

	const results = $derived.by<PaletteItem[]>(() => {
		const q = query.trim().toLowerCase();
		const qNoHash = q.replace(/^#+/, '');
		const list: PaletteItem[] = [];

		for (const node of vault.nodes) {
			if (node.deletedAt !== null) continue;
			const title = node.title || 'Sin título';
			const tagStr = (node.tags ?? []).map((t) => `#${t}`).join(' ');
			let score = 0;
			if (!q) {
				score = node.isPinned ? 90 : 40;
			} else if (q.startsWith('#')) {
				const tagMatch = (node.tags ?? []).some((t) => t.includes(qNoHash));
				score = tagMatch ? 95 : 0;
			} else {
				const sTitle = matchScore(title, q);
				const sTags = tagStr ? matchScore(tagStr, q) : 0;
				score = Math.max(sTitle, sTags);
				if (score > 0 && node.isPinned) score += 10;
			}
			if (score > 0) {
				list.push({
					id: `note:${node.id}`,
					kind: 'note',
					icon: node.isPinned ? '⭐' : (node.icon ?? '📄'),
					title,
					subtitle: tagStr || (node.isProtected ? 'Nota protegida' : 'Nota'),
					score,
					nodeId: node.id,
				});
			}
		}

		for (const cal of vault.calendarItems) {
			if (cal.deletedAt !== null) continue;
			const score = q ? matchScore(`${cal.title} ${cal.date}`, q) : 0;
			if (score > 0) {
				list.push({
					id: `cal:${cal.id}`,
					kind: 'calendar',
					icon: cal.kind === 'task' ? '☑️' : '📅',
					title: cal.title,
					subtitle: `${cal.date}${cal.startTime ? ` · ${cal.startTime}` : ''}`,
					score,
				});
			}
		}

		for (const act of ACTIONS) {
			const score = q ? Math.max(matchScore(act.title, q), matchScore(act.keywords, q)) : 20;
			if (score > 0) {
				list.push({
					id: `act:${act.id}`,
					kind: 'action',
					icon: act.icon,
					title: act.title,
					subtitle: 'Acción rápida',
					score,
					actionId: act.id,
				});
			}
		}

		return list.sort((a, b) => b.score - a.score || a.title.localeCompare(b.title)).slice(0, 18);
	});

	$effect(() => {
		void query;
		activeIndex = 0;
	});

	onMount(() => {
		inputRef?.focus();
	});

	function activate(item: PaletteItem) {
		if (item.kind === 'note' && item.nodeId) {
			onselectnote(item.nodeId);
		} else if (item.kind === 'calendar') {
			onselectcalendar();
		} else if (item.kind === 'action' && item.actionId) {
			onaction(item.actionId);
		}
		onclose();
	}

	function handleKeydown(e: KeyboardEvent) {
		if (e.key === 'Escape') {
			e.preventDefault();
			onclose();
		} else if (e.key === 'ArrowDown') {
			e.preventDefault();
			if (results.length > 0) activeIndex = (activeIndex + 1) % results.length;
		} else if (e.key === 'ArrowUp') {
			e.preventDefault();
			if (results.length > 0) activeIndex = (activeIndex - 1 + results.length) % results.length;
		} else if (e.key === 'Enter') {
			e.preventDefault();
			const item = results[activeIndex];
			if (item) activate(item);
		}
	}
</script>

<!-- svelte-ignore a11y_click_events_have_key_events -->
<!-- svelte-ignore a11y_no_static_element_interactions -->
<div class="palette-backdrop" onclick={onclose}>
	<div
		class="palette-card"
		role="dialog"
		aria-modal="true"
		aria-label="Salto rápido"
		tabindex="-1"
		onclick={(e) => e.stopPropagation()}
		onkeydown={handleKeydown}>
		<div class="input-row">
			<span class="search-icon" aria-hidden="true">⚡</span>
			<input
				bind:this={inputRef}
				type="text"
				bind:value={query}
				placeholder="Ir a nota, #etiqueta, evento o acción…"
				autocomplete="off" />
			<kbd>Esc</kbd>
		</div>

		<div class="results-list" role="listbox">
			{#if results.length === 0}
				<p class="empty">Sin coincidencias para "{query}".</p>
			{:else}
				{#each results as item, i (item.id)}
					<button
						type="button"
						role="option"
						aria-selected={i === activeIndex}
						class="result-row"
						class:active={i === activeIndex}
						onmouseenter={() => (activeIndex = i)}
						onclick={() => activate(item)}>
						<span class="item-icon" aria-hidden="true">{item.icon}</span>
						<span class="item-main">
							<strong>{item.title}</strong>
							<small>{item.subtitle}</small>
						</span>
					</button>
				{/each}
			{/if}
		</div>
	</div>
</div>

<style>
	.palette-backdrop {
		position: fixed;
		inset: 0;
		background: rgba(0, 0, 0, 0.45);
		display: flex;
		justify-content: center;
		align-items: flex-start;
		padding: 10vh 1rem 1rem;
		z-index: 100;
	}

	.palette-card {
		width: min(540px, 100%);
		background: var(--bg-surface);
		border: 1px solid var(--border-subtle, var(--border));
		border-radius: 12px;
		box-shadow: 0 20px 44px rgba(0, 0, 0, 0.4);
		overflow: hidden;
		display: flex;
		flex-direction: column;
	}

	.input-row {
		display: flex;
		align-items: center;
		gap: 0.6rem;
		padding: 0.75rem 0.9rem;
		border-bottom: 1px solid var(--border-subtle, var(--border));
	}

	.input-row input {
		flex: 1;
		border: none;
		background: transparent;
		color: var(--fg-primary);
		font-size: 0.95rem;
		outline: none;
	}

	.input-row kbd {
		font-size: 0.7rem;
		padding: 2px 6px;
		border-radius: 4px;
		border: 1px solid var(--border-subtle, var(--border));
		color: var(--fg-secondary);
	}

	.results-list {
		max-height: 55vh;
		overflow-y: auto;
		padding: 0.4rem;
		display: flex;
		flex-direction: column;
		gap: 2px;
	}

	.empty {
		margin: 1rem;
		text-align: center;
		font-size: 0.85rem;
		color: var(--fg-secondary);
	}

	.result-row {
		display: flex;
		align-items: center;
		gap: 0.65rem;
		width: 100%;
		padding: 0.5rem 0.7rem;
		border: none;
		border-radius: 7px;
		background: transparent;
		color: var(--fg-primary);
		text-align: left;
		cursor: pointer;
	}

	.result-row.active {
		background: var(--bg-selected, color-mix(in srgb, var(--accent, #2563eb) 16%, transparent));
	}

	.item-icon {
		font-size: 1rem;
		flex-shrink: 0;
	}

	.item-main {
		display: flex;
		flex-direction: column;
		min-width: 0;
	}

	.item-main strong {
		font-size: 0.88rem;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}

	.item-main small {
		font-size: 0.74rem;
		color: var(--fg-secondary);
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
</style>
