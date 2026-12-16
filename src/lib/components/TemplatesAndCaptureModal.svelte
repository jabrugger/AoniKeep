<script lang="ts">
	import {
		BUILTIN_TEMPLATES,
		expandTemplateVariables,
		type BuiltinTemplate,
	} from '../editor/templates.js';
	import type { VaultStore } from '../stores/vault.svelte.js';
	import type { NodeMeta } from '../types.js';

	interface Props {
		vault: VaultStore;
		initialTab?: 'templates' | 'capture';
		oncreated: (nodeId: string) => void;
		onclose: () => void;
	}

	let { vault, initialTab = 'templates', oncreated, onclose }: Props = $props();

	let activeTab = $state<'templates' | 'capture'>('templates');
	let createAsChild = $state(false);
	let busy = $state(false);

	// Quick capture state
	let captureText = $state('');
	let captureUrl = $state('');
	let captureTitle = $state('');
	let captureAsNewNote = $state(false);

	$effect(() => {
		activeTab = initialTab;
	});

	async function useBuiltinTemplate(tpl: BuiltinTemplate) {
		busy = true;
		try {
			const parentId = createAsChild ? vault.selectedNodeId : null;
			const created = await vault.createNodeFromTemplate({
				parentId,
				titleTemplate: tpl.titleTemplate,
				bodyTemplate: tpl.bodyTemplate,
				icon: tpl.icon,
				tags: tpl.tags,
			});
			oncreated(created.id);
			onclose();
		} finally {
			busy = false;
		}
	}

	async function useCustomTemplate(node: NodeMeta) {
		busy = true;
		try {
			const bodyTemplate = await vault.getNodeBodyText(node.id);
			const parentId = createAsChild ? vault.selectedNodeId : null;
			const created = await vault.createNodeFromTemplate({
				parentId,
				titleTemplate: node.title,
				bodyTemplate,
				icon: node.icon ?? '📄',
				tags: node.tags ?? [],
			});
			oncreated(created.id);
			onclose();
		} finally {
			busy = false;
		}
	}

	async function handleQuickCapture(e?: SubmitEvent) {
		e?.preventDefault();
		if (!captureText.trim() && !captureUrl.trim()) return;
		busy = true;
		try {
			const target = await vault.quickCapture({
				text: captureText,
				url: captureUrl,
				title: captureTitle,
				asNewNote: captureAsNewNote,
			});
			captureText = '';
			captureUrl = '';
			captureTitle = '';
			oncreated(target.id);
			onclose();
		} finally {
			busy = false;
		}
	}
</script>

<!-- svelte-ignore a11y_click_events_have_key_events -->
<!-- svelte-ignore a11y_no_static_element_interactions -->
<div class="modal-backdrop" onclick={onclose}>
	<div
		class="modal-card"
		role="dialog"
		aria-modal="true"
		aria-label="Plantillas y captura rápida"
		tabindex="-1"
		onclick={(e) => e.stopPropagation()}
		onkeydown={(e) => {
			if (e.key === 'Escape') onclose();
		}}>
		<header class="modal-header">
			<div class="tabs" role="tablist">
				<button
					type="button"
					role="tab"
					aria-selected={activeTab === 'templates'}
					class="tab-btn"
					class:active={activeTab === 'templates'}
					onclick={() => (activeTab = 'templates')}>
					📋 Plantillas
				</button>
				<button
					type="button"
					role="tab"
					aria-selected={activeTab === 'capture'}
					class="tab-btn"
					class:active={activeTab === 'capture'}
					onclick={() => (activeTab = 'capture')}>
					📥 Captura rápida
				</button>
			</div>
			<button type="button" class="close-btn" aria-label="Cerrar" onclick={onclose}>×</button>
		</header>

		<div class="modal-body">
			{#if activeTab === 'templates'}
				{#if vault.selectedNode}
					<label class="checkbox-row">
						<input type="checkbox" bind:checked={createAsChild} />
						<span>Crear como sub-nota de <strong>{vault.selectedNode.title || 'Sin título'}</strong></span>
					</label>
				{/if}

				<p class="hint">
					Variables soportadas: <code>&#123;&#123;fecha&#125;&#125;</code>,
					<code>&#123;&#123;fecha_larga&#125;&#125;</code>,
					<code>&#123;&#123;hora&#125;&#125;</code>,
					<code>&#123;&#123;dia&#125;&#125;</code>. Tip: etiquetá cualquier nota con <strong>#plantilla</strong> para reutilizarla acá.
				</p>

				{#if vault.templateNodes.length > 0}
					<div class="section">
						<h4>Tus plantillas (#plantilla)</h4>
						<div class="tpl-grid">
							{#each vault.templateNodes as node (node.id)}
								<button
									type="button"
									class="tpl-card"
									disabled={busy}
									onclick={() => void useCustomTemplate(node)}>
									<strong>{node.icon ?? '📄'} {expandTemplateVariables(node.title)}</strong>
									<small>Plantilla personalizada</small>
								</button>
							{/each}
						</div>
					</div>
				{/if}

				<div class="section">
					<h4>Plantillas integradas</h4>
					<div class="tpl-grid">
						{#each BUILTIN_TEMPLATES as tpl (tpl.id)}
							<button
								type="button"
								class="tpl-card"
								disabled={busy}
								onclick={() => void useBuiltinTemplate(tpl)}>
								<strong>{tpl.icon} {tpl.name}</strong>
								<small>{expandTemplateVariables(tpl.titleTemplate)}</small>
							</button>
						{/each}
					</div>
				</div>
			{:else}
				<form class="capture-form" onsubmit={handleQuickCapture}>
					<p class="hint">
						Guardá al instante un texto, idea o enlace en <strong>📥 Bandeja de entrada</strong> (atajo: <code>Ctrl+Shift+N</code>).
					</p>

					<label class="field">
						<span>Recorte o nota rápida</span>
						<textarea
							rows="4"
							bind:value={captureText}
							placeholder="Pegá un texto, idea o recordatorio rápido…"
							onkeydown={(e) => {
								if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
									e.preventDefault();
									void handleQuickCapture();
								}
							}}></textarea>
					</label>

					<label class="field">
						<span>Enlace / URL (opcional)</span>
						<input type="url" bind:value={captureUrl} placeholder="https://..." />
					</label>

					<label class="checkbox-row">
						<input type="checkbox" bind:checked={captureAsNewNote} />
						<span>Crear como sub-nota separada (en vez de anexar a Bandeja de entrada)</span>
					</label>

					{#if captureAsNewNote}
						<label class="field">
							<span>Título de la sub-nota (opcional)</span>
							<input type="text" bind:value={captureTitle} placeholder="Captura — fecha y hora" />
						</label>
					{/if}

					<div class="form-footer">
						<button type="button" class="btn" onclick={onclose}>Cancelar</button>
						<button
							type="submit"
							class="primary-btn"
							disabled={busy || (!captureText.trim() && !captureUrl.trim())}>
							{busy ? 'Guardando…' : 'Guardar captura'}
						</button>
					</div>
				</form>
			{/if}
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
		width: min(540px, 100%);
		max-height: 88vh;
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
		padding: 0.7rem 1rem;
		border-bottom: 1px solid var(--border-subtle, var(--border));
	}

	.tabs {
		display: flex;
		gap: 6px;
	}

	.tab-btn {
		border: 1px solid var(--border-subtle, var(--border));
		background: transparent;
		color: var(--fg-secondary);
		border-radius: 7px;
		padding: 5px 10px;
		font-size: 0.84rem;
		cursor: pointer;
		font-weight: 500;
	}

	.tab-btn.active {
		border-color: var(--accent, #2563eb);
		background: var(--accent, #2563eb);
		color: #fff;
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
		gap: 0.85rem;
	}

	.hint {
		margin: 0;
		font-size: 0.78rem;
		color: var(--fg-secondary);
		line-height: 1.45;
	}

	.section h4 {
		margin: 0 0 0.45rem;
		font-size: 0.8rem;
		text-transform: uppercase;
		color: var(--fg-secondary);
	}

	.tpl-grid {
		display: grid;
		grid-template-columns: repeat(auto-fill, minmax(210px, 1fr));
		gap: 0.55rem;
	}

	.tpl-card {
		display: flex;
		flex-direction: column;
		align-items: flex-start;
		gap: 3px;
		padding: 0.7rem 0.8rem;
		border-radius: 8px;
		border: 1px solid var(--border-subtle, var(--border));
		background: var(--bg-sidebar);
		color: var(--fg-primary);
		text-align: left;
		cursor: pointer;
	}

	.tpl-card:hover {
		border-color: var(--accent, #2563eb);
		background: var(--bg-hover);
	}

	.tpl-card strong {
		font-size: 0.86rem;
	}

	.tpl-card small {
		font-size: 0.74rem;
		color: var(--fg-secondary);
	}

	.capture-form {
		display: flex;
		flex-direction: column;
		gap: 0.75rem;
	}

	.field {
		display: flex;
		flex-direction: column;
		gap: 4px;
		font-size: 0.8rem;
		color: var(--fg-secondary);
	}

	.field input,
	.field textarea {
		padding: 0.5rem 0.65rem;
		border-radius: 6px;
		border: 1px solid var(--border-subtle, var(--border));
		background: var(--bg-sidebar);
		color: var(--fg-primary);
		font-family: inherit;
		font-size: 0.86rem;
	}

	.checkbox-row {
		display: flex;
		align-items: center;
		gap: 6px;
		font-size: 0.82rem;
		color: var(--fg-primary);
		cursor: pointer;
	}

	.form-footer {
		display: flex;
		justify-content: flex-end;
		gap: 0.5rem;
	}

	.btn,
	.primary-btn {
		border-radius: 6px;
		padding: 0.42rem 0.8rem;
		font-size: 0.83rem;
		cursor: pointer;
		border: 1px solid var(--border-subtle, var(--border));
		background: var(--bg-surface);
		color: var(--fg-primary);
	}

	.primary-btn {
		background: var(--accent, #2563eb);
		border-color: var(--accent, #2563eb);
		color: #fff;
		font-weight: 500;
	}

	.primary-btn:disabled {
		opacity: 0.55;
		cursor: not-allowed;
	}
</style>
