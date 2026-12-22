<script lang="ts">
	import {
		parseChecklistMarkdown,
		serializeChecklistMarkdown,
		type ChecklistItem,
	} from '../editor/noteModes.js';

	interface Props {
		nodeId: string;
		value: string;
		readOnly?: boolean;
		onchange: (markdown: string) => void;
	}

	let { nodeId, value, readOnly = false, onchange }: Props = $props();

	let items = $state<ChecklistItem[]>([]);
	let newItemText = $state('');
	let showCompleted = $state(true);
	let lastNodeId = '';
	let lastEmitted = '';

	$effect(() => {
		const switching = nodeId !== lastNodeId;
		if (!switching && value === lastEmitted) return;
		lastNodeId = nodeId;
		lastEmitted = value;
		items = parseChecklistMarkdown(value);
	});

	const pendingItems = $derived(items.filter((i) => !i.done));
	const completedItems = $derived(items.filter((i) => i.done));
	const progressPct = $derived(
		items.length === 0 ? 0 : Math.round((completedItems.length / items.length) * 100),
	);

	function emit(next: ChecklistItem[]) {
		items = next;
		const md = serializeChecklistMarkdown(next);
		lastEmitted = md;
		onchange(md);
	}

	function addItem(e?: SubmitEvent) {
		e?.preventDefault();
		if (readOnly) return;
		const text = newItemText.trim();
		if (!text) return;
		newItemText = '';
		const item: ChecklistItem = {
			id: `chk-${globalThis.crypto.randomUUID()}`,
			text,
			done: false,
		};
		emit([...pendingItems, item, ...completedItems]);
	}

	function toggleItem(id: string) {
		if (readOnly) return;
		emit(items.map((i) => (i.id === id ? { ...i, done: !i.done } : i)));
	}

	function updateItemText(id: string, text: string) {
		if (readOnly) return;
		emit(items.map((i) => (i.id === id ? { ...i, text } : i)));
	}

	function removeItem(id: string) {
		if (readOnly) return;
		emit(items.filter((i) => i.id !== id));
	}

	function moveItem(id: string, dir: -1 | 1) {
		if (readOnly) return;
		const idx = items.findIndex((i) => i.id === id);
		if (idx === -1) return;
		const target = idx + dir;
		if (target < 0 || target >= items.length) return;
		const copy = [...items];
		const tmp = copy[idx];
		copy[idx] = copy[target];
		copy[target] = tmp;
		emit(copy);
	}

	function clearCompleted() {
		if (readOnly) return;
		emit(items.filter((i) => !i.done));
	}
</script>

<div class="checklist-root">
	<div class="progress-bar-wrap" aria-label="Progreso de la checklist">
		<div class="progress-info">
			<span>
				<strong>{completedItems.length} / {items.length}</strong> completadas ({progressPct}%)
			</span>
			{#if !readOnly && completedItems.length > 0}
				<button type="button" class="link-btn" onclick={clearCompleted}>
					Limpiar completadas
				</button>
			{/if}
		</div>
		<div class="progress-track">
			<div class="progress-fill" style:width={`${progressPct}%`}></div>
		</div>
	</div>

	{#if !readOnly}
		<form class="add-row" onsubmit={addItem}>
			<input
				type="text"
				bind:value={newItemText}
				placeholder="+ Agregar tarea (Enter)…"
				autocomplete="off" />
			<button type="submit" class="add-btn" disabled={!newItemText.trim()}>Agregar</button>
		</form>
	{/if}

	<div class="lists-scroll">
		{#if items.length === 0}
			<p class="empty">Esta checklist está vacía. Agregá tu primera tarea arriba.</p>
		{:else}
			<ul class="task-list" aria-label="Tareas pendientes">
				{#each pendingItems as item, idx (item.id)}
					<li class="task-row">
						<input
							type="checkbox"
							checked={item.done}
							disabled={readOnly}
							aria-label={`Marcar "${item.text}"`}
							onchange={() => toggleItem(item.id)} />
						<input
							type="text"
							class="task-input"
							value={item.text}
							readonly={readOnly}
							oninput={(e) => updateItemText(item.id, e.currentTarget.value)} />
						{#if !readOnly}
							<div class="row-actions">
								<button
									type="button"
									class="mini-btn"
									title="Subir"
									disabled={idx === 0}
									onclick={() => moveItem(item.id, -1)}>
									↑
								</button>
								<button
									type="button"
									class="mini-btn"
									title="Bajar"
									disabled={idx === pendingItems.length - 1}
									onclick={() => moveItem(item.id, 1)}>
									↓
								</button>
								<button
									type="button"
									class="mini-btn danger"
									title="Eliminar tarea"
									onclick={() => removeItem(item.id)}>
									×
								</button>
							</div>
						{/if}
					</li>
				{/each}
			</ul>

			{#if completedItems.length > 0}
				<div class="completed-section">
					<button
						type="button"
						class="completed-toggle"
						onclick={() => (showCompleted = !showCompleted)}>
						{showCompleted ? '▾' : '▸'} Completadas ({completedItems.length})
					</button>

					{#if showCompleted}
						<ul class="task-list completed" aria-label="Tareas completadas">
							{#each completedItems as item (item.id)}
								<li class="task-row done">
									<input
										type="checkbox"
										checked={item.done}
										disabled={readOnly}
										aria-label={`Desmarcar "${item.text}"`}
										onchange={() => toggleItem(item.id)} />
									<input
										type="text"
										class="task-input"
										value={item.text}
										readonly={readOnly}
										oninput={(e) => updateItemText(item.id, e.currentTarget.value)} />
									{#if !readOnly}
										<button
											type="button"
											class="mini-btn danger"
											title="Eliminar tarea"
											onclick={() => removeItem(item.id)}>
											×
										</button>
									{/if}
								</li>
							{/each}
						</ul>
					{/if}
				</div>
			{/if}
		{/if}
	</div>
</div>

<style>
	.checklist-root {
		flex: 1;
		min-height: 0;
		display: flex;
		flex-direction: column;
		gap: 12px;
		padding: 12px 0 8px;
		overflow: hidden;
	}

	.progress-bar-wrap {
		display: flex;
		flex-direction: column;
		gap: 6px;
		flex-shrink: 0;
	}

	.progress-info {
		display: flex;
		align-items: center;
		justify-content: space-between;
		font-size: 0.82rem;
		color: var(--fg-secondary);
	}

	.link-btn {
		border: none;
		background: transparent;
		color: var(--accent, #2563eb);
		font-size: 0.78rem;
		cursor: pointer;
		padding: 0;
	}

	.progress-track {
		height: 6px;
		border-radius: 999px;
		background: var(--bg-sidebar);
		border: 1px solid var(--border-subtle);
		overflow: hidden;
	}

	.progress-fill {
		height: 100%;
		background: #10b981;
		transition: width 0.2s ease;
	}

	.add-row {
		display: flex;
		gap: 8px;
		flex-shrink: 0;
	}

	.add-row input {
		flex: 1;
		padding: 8px 12px;
		border-radius: 8px;
		border: 1px solid var(--border-subtle);
		background: var(--bg-sidebar);
		color: var(--fg-primary);
		font-size: 0.9rem;
		outline: none;
	}

	.add-row input:focus {
		border-color: var(--accent, #2563eb);
	}

	.add-btn {
		padding: 8px 14px;
		border-radius: 8px;
		border: none;
		background: var(--accent, #2563eb);
		color: #fff;
		font-size: 0.85rem;
		font-weight: 600;
		cursor: pointer;
	}

	.add-btn:disabled {
		opacity: 0.5;
		cursor: not-allowed;
	}

	.lists-scroll {
		flex: 1;
		min-height: 0;
		overflow-y: auto;
		display: flex;
		flex-direction: column;
		gap: 12px;
		padding-right: 4px;
	}

	.empty {
		color: var(--fg-secondary);
		font-size: 0.88rem;
		margin: 12px 0;
	}

	.task-list {
		list-style: none;
		margin: 0;
		padding: 0;
		display: flex;
		flex-direction: column;
		gap: 6px;
	}

	.task-row {
		display: flex;
		align-items: center;
		gap: 8px;
		padding: 7px 10px;
		border-radius: 8px;
		border: 1px solid var(--border-subtle);
		background: var(--bg-sidebar);
	}

	.task-row.done {
		opacity: 0.68;
	}

	.task-input {
		flex: 1;
		min-width: 0;
		border: none;
		background: transparent;
		color: var(--fg-primary);
		font-size: 0.92rem;
		outline: none;
	}

	.task-row.done .task-input {
		text-decoration: line-through;
		color: var(--fg-secondary);
	}

	.row-actions {
		display: flex;
		gap: 3px;
	}

	.mini-btn {
		border: 1px solid var(--border-subtle);
		background: var(--bg-surface);
		color: var(--fg-secondary);
		border-radius: 5px;
		width: 24px;
		height: 24px;
		padding: 0;
		font-size: 0.78rem;
		cursor: pointer;
	}

	.mini-btn:hover:not(:disabled) {
		color: var(--fg-primary);
		background: var(--bg-hover);
	}

	.mini-btn:disabled {
		opacity: 0.35;
		cursor: not-allowed;
	}

	.mini-btn.danger:hover:not(:disabled) {
		color: var(--danger, #ef4444);
	}

	.completed-section {
		display: flex;
		flex-direction: column;
		gap: 6px;
		border-top: 1px solid var(--border-subtle);
		padding-top: 8px;
	}

	.completed-toggle {
		align-self: flex-start;
		border: none;
		background: transparent;
		color: var(--fg-secondary);
		font-size: 0.8rem;
		font-weight: 600;
		cursor: pointer;
		padding: 2px 0;
	}
</style>
