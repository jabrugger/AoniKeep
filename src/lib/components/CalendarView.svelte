<script lang="ts">
	import {
		buildMonthGrid,
		CALENDAR_COLORS,
		formatDateKeyLong,
		formatReminderLabel,
		formatTimeRange,
		MONTH_NAMES_ES,
		REMINDER_PRESETS,
		sortCalendarItemsForDay,
		toLocalDateKey,
		WEEKDAY_LABELS_SHORT,
	} from '../calendar/calendarUtils.js';
	import type { VaultStore } from '../stores/vault.svelte.js';
	import type { CalendarItem, CalendarItemKind } from '../types.js';

	interface Props {
		vault: VaultStore;
		onopennode?: (nodeId: string) => void;
	}

	let { vault, onopennode }: Props = $props();

	const now = new Date();
	let viewYear = $state(now.getFullYear());
	let viewMonth = $state(now.getMonth());
	let selectedDateKey = $state(toLocalDateKey(now));

	let editorOpen = $state(false);
	let editingId = $state<string | null>(null);
	let formKind = $state<CalendarItemKind>('event');
	let formTitle = $state('');
	let formDescription = $state('');
	let formDate = $state(toLocalDateKey(now));
	let formAllDay = $state(false);
	let formStartTime = $state('09:00');
	let formEndTime = $state('10:00');
	let formColor = $state(CALENDAR_COLORS[0]);
	let formLinkedNodeId = $state<string>('');
	let formReminder = $state<string>('15');
	let formBusy = $state(false);

	const cells = $derived(buildMonthGrid(viewYear, viewMonth));

	const itemsByDate = $derived.by(() => {
		const map = new Map<string, CalendarItem[]>();
		for (const item of vault.calendarItems) {
			if (item.deletedAt !== null) continue;
			const list = map.get(item.date);
			if (list) list.push(item);
			else map.set(item.date, [item]);
		}
		for (const [k, list] of map.entries()) {
			map.set(k, sortCalendarItemsForDay(list));
		}
		return map;
	});

	const selectedDayItems = $derived(itemsByDate.get(selectedDateKey) ?? []);

	const upcomingReminders = $derived.by(() => {
		const ts = Date.now();
		return vault.calendarItems
			.filter((i) => i.deletedAt === null && !i.completed && i.reminderAt !== null && i.reminderAt >= ts)
			.sort((a, b) => (a.reminderAt ?? 0) - (b.reminderAt ?? 0))
			.slice(0, 6);
	});

	const availableNodes = $derived(
		[...vault.nodes]
			.filter((n) => n.deletedAt === null)
			.sort((a, b) => a.title.localeCompare(b.title)),
	);

	function prevMonth() {
		if (viewMonth === 0) {
			viewMonth = 11;
			viewYear -= 1;
		} else {
			viewMonth -= 1;
		}
	}

	function nextMonth() {
		if (viewMonth === 11) {
			viewMonth = 0;
			viewYear += 1;
		} else {
			viewMonth += 1;
		}
	}

	function goToday() {
		const t = new Date();
		viewYear = t.getFullYear();
		viewMonth = t.getMonth();
		selectedDateKey = toLocalDateKey(t);
	}

	function openCreateModal(dateKey: string = selectedDateKey, kind: CalendarItemKind = 'event') {
		editingId = null;
		formKind = kind;
		formTitle = '';
		formDescription = '';
		formDate = dateKey;
		formAllDay = false;
		formStartTime = '09:00';
		formEndTime = '10:00';
		formColor = kind === 'task' ? CALENDAR_COLORS[1] : CALENDAR_COLORS[0];
		formLinkedNodeId = '';
		formReminder = '15';
		editorOpen = true;
	}

	function openEditModal(item: CalendarItem) {
		editingId = item.id;
		formKind = item.kind;
		formTitle = item.title;
		formDescription = item.description;
		formDate = item.date;
		formAllDay = item.allDay;
		formStartTime = item.startTime ?? '09:00';
		formEndTime = item.endTime ?? '';
		formColor = item.color ?? CALENDAR_COLORS[0];
		formLinkedNodeId = item.linkedNodeId ?? '';
		formReminder = item.reminderMinutesBefore === null ? 'none' : String(item.reminderMinutesBefore);
		editorOpen = true;
	}

	async function handleSave(e: SubmitEvent) {
		e.preventDefault();
		if (!formTitle.trim()) return;
		formBusy = true;
		try {
			const reminderMinutesBefore = formReminder === 'none' ? null : Number(formReminder);
			const payload = {
				kind: formKind,
				title: formTitle.trim(),
				description: formDescription.trim(),
				date: formDate,
				allDay: formAllDay,
				startTime: formAllDay ? null : formStartTime || '09:00',
				endTime: formAllDay ? null : formEndTime || null,
				color: formColor,
				linkedNodeId: formLinkedNodeId || null,
				reminderMinutesBefore,
			};

			if (editingId) {
				await vault.updateCalendarItem(editingId, payload);
			} else {
				await vault.createCalendarItem(payload);
			}
			selectedDateKey = formDate;
			editorOpen = false;
		} finally {
			formBusy = false;
		}
	}

	async function handleDelete(id: string) {
		await vault.deleteCalendarItem(id);
		if (editingId === id) {
			editorOpen = false;
		}
	}

	function getNodeTitle(nodeId: string | null): string | null {
		if (!nodeId) return null;
		const found = vault.nodes.find((n) => n.id === nodeId && n.deletedAt === null);
		return found ? found.title || 'Sin título' : null;
	}
</script>

<div class="calendar-layout">
	<div class="calendar-main">
		<header class="cal-header">
			<div class="cal-nav">
				<button type="button" class="cal-btn" onclick={goToday}>Hoy</button>
				<div class="cal-arrows">
					<button type="button" class="cal-icon-btn" aria-label="Mes anterior" onclick={prevMonth}>
						‹
					</button>
					<button type="button" class="cal-icon-btn" aria-label="Mes siguiente" onclick={nextMonth}>
						›
					</button>
				</div>
				<h2 class="cal-month-title">{MONTH_NAMES_ES[viewMonth]} {viewYear}</h2>
			</div>

			<div class="cal-actions">
				<button type="button" class="cal-btn" onclick={() => openCreateModal(selectedDateKey, 'task')}>
					+ Tarea
				</button>
				<button type="button" class="cal-primary-btn" onclick={() => openCreateModal(selectedDateKey, 'event')}>
					+ Evento
				</button>
			</div>
		</header>

		<div class="cal-weekdays" aria-hidden="true">
			{#each WEEKDAY_LABELS_SHORT as wd}
				<div class="weekday-cell">{wd}</div>
			{/each}
		</div>

		<div class="cal-grid" role="grid" aria-label={`Calendario de ${MONTH_NAMES_ES[viewMonth]} ${viewYear}`}>
			{#each cells as cell (cell.dateKey)}
				{@const dayItems = itemsByDate.get(cell.dateKey) ?? []}
				<!-- svelte-ignore a11y_click_events_have_key_events -->
				<div
					role="gridcell"
					tabindex="0"
					class="day-cell"
					class:other-month={!cell.inCurrentMonth}
					class:today={cell.isToday}
					class:selected={cell.dateKey === selectedDateKey}
					onclick={() => (selectedDateKey = cell.dateKey)}
					ondblclick={() => openCreateModal(cell.dateKey, 'event')}>
					<div class="day-header">
						<span class="day-number">{cell.day}</span>
					</div>
					<div class="day-chips">
						{#each dayItems.slice(0, 3) as item (item.id)}
							<button
								type="button"
								class="day-chip"
								class:completed={item.completed}
								style:--chip-color={item.color ?? '#3b82f6'}
								onclick={(e) => {
									e.stopPropagation();
									selectedDateKey = cell.dateKey;
									openEditModal(item);
								}}>
								{#if item.kind === 'task'}
									<span class="chip-kind">{item.completed ? '☑' : '☐'}</span>
								{:else if !item.allDay && item.startTime}
									<span class="chip-time">{item.startTime}</span>
								{/if}
								<span class="chip-title">{item.title}</span>
								{#if item.reminderAt !== null && !item.completed}
									<span class="chip-bell" title="Con recordatorio">🔔</span>
								{/if}
							</button>
						{/each}
						{#if dayItems.length > 3}
							<span class="more-badge">+{dayItems.length - 3} más</span>
						{/if}
					</div>
				</div>
			{/each}
		</div>
	</div>

	<aside class="agenda-panel">
		<div class="agenda-header">
			<div>
				<h3>{formatDateKeyLong(selectedDateKey)}</h3>
				<small>{selectedDayItems.length} {selectedDayItems.length === 1 ? 'elemento' : 'elementos'}</small>
			</div>
			<button
				type="button"
				class="cal-btn small"
				onclick={() => openCreateModal(selectedDateKey, 'event')}>
				+ Agregar
			</button>
		</div>

		<div class="agenda-list">
			{#if selectedDayItems.length === 0}
				<p class="agenda-empty">
					No hay eventos ni tareas para este día. Hacé doble clic en un día o tocá "+ Agregar".
				</p>
			{:else}
				{#each selectedDayItems as item (item.id)}
					{@const linkedTitle = getNodeTitle(item.linkedNodeId)}
					<div class="agenda-card" class:completed={item.completed} style:--chip-color={item.color ?? '#3b82f6'}>
						<div class="agenda-card-top">
							{#if item.kind === 'task'}
								<input
									type="checkbox"
									checked={item.completed}
									aria-label={`Marcar "${item.title}" como completada`}
									onchange={() => void vault.toggleCalendarTask(item.id)} />
							{:else}
								<span class="color-dot"></span>
							{/if}
							<button type="button" class="agenda-title-btn" onclick={() => openEditModal(item)}>
								{item.title}
							</button>
							<button
								type="button"
								class="agenda-del-btn"
								title="Eliminar"
								onclick={() => void handleDelete(item.id)}>
								×
							</button>
						</div>

						<div class="agenda-meta">
							<span>🕒 {formatTimeRange(item)}</span>
							{#if item.reminderMinutesBefore !== null}
								<span>🔔 {formatReminderLabel(item.reminderMinutesBefore)}</span>
							{/if}
						</div>

						{#if item.description}
							<p class="agenda-desc">{item.description}</p>
						{/if}

						{#if linkedTitle && item.linkedNodeId && onopennode}
							<button
								type="button"
								class="linked-note-btn"
								onclick={() => onopennode?.(item.linkedNodeId!)}>
								📝 Ir a nota: {linkedTitle}
							</button>
						{/if}
					</div>
				{/each}
			{/if}
		</div>

		{#if upcomingReminders.length > 0}
			<div class="upcoming-section">
				<h4>Próximos recordatorios</h4>
				<div class="upcoming-list">
					{#each upcomingReminders as rem (rem.id)}
						<button
							type="button"
							class="upcoming-item"
							onclick={() => {
								selectedDateKey = rem.date;
								openEditModal(rem);
							}}>
							<span class="upcoming-title">
								{rem.kind === 'task' ? '☑️' : '📅'} {rem.title}
							</span>
							<small>{rem.date} · {formatTimeRange(rem)}</small>
						</button>
					{/each}
				</div>
			</div>
		{/if}
	</aside>
</div>

{#if editorOpen}
	<!-- svelte-ignore a11y_click_events_have_key_events -->
	<!-- svelte-ignore a11y_no_static_element_interactions -->
	<div class="modal-backdrop" onclick={() => (editorOpen = false)}>
		<div
			class="modal-card"
			role="dialog"
			aria-modal="true"
			aria-label={editingId ? 'Editar elemento de calendario' : 'Nuevo elemento de calendario'}
			tabindex="-1"
			onclick={(e) => e.stopPropagation()}
			onkeydown={(e) => {
				if (e.key === 'Escape') editorOpen = false;
			}}>
			<header class="modal-header">
				<strong>{editingId ? 'Editar' : 'Nuevo'} {formKind === 'task' ? 'tarea' : 'evento'}</strong>
				<button type="button" class="close-btn" aria-label="Cerrar" onclick={() => (editorOpen = false)}>
					×
				</button>
			</header>

			<form class="modal-body" onsubmit={handleSave}>
				<div class="kind-toggle">
					<button
						type="button"
						class:active={formKind === 'event'}
						onclick={() => (formKind = 'event')}>
						📅 Evento
					</button>
					<button
						type="button"
						class:active={formKind === 'task'}
						onclick={() => (formKind = 'task')}>
						☑️ Tarea
					</button>
				</div>

				<label class="field">
					<span>Título</span>
					<input
						type="text"
						bind:value={formTitle}
						placeholder={formKind === 'task' ? 'Ej: Pagar factura de luz' : 'Ej: Reunión de equipo'}
						required />
				</label>

				<div class="row-2">
					<label class="field">
						<span>Fecha</span>
						<input type="date" bind:value={formDate} required />
					</label>
					<label class="checkbox-field">
						<input type="checkbox" bind:checked={formAllDay} />
						<span>Todo el día</span>
					</label>
				</div>

				{#if !formAllDay}
					<div class="row-2">
						<label class="field">
							<span>Hora inicio</span>
							<input type="time" bind:value={formStartTime} required />
						</label>
						<label class="field">
							<span>Hora fin (opcional)</span>
							<input type="time" bind:value={formEndTime} />
						</label>
					</div>
				{/if}

				<label class="field">
					<span>Recordatorio</span>
					<select bind:value={formReminder}>
						{#each REMINDER_PRESETS as preset}
							<option value={preset.value === null ? 'none' : String(preset.value)}>
								{preset.label}
							</option>
						{/each}
					</select>
				</label>

				<div class="field">
					<span>Color</span>
					<div class="color-row">
						{#each CALENDAR_COLORS as c}
							<button
								type="button"
								class="color-swatch"
								class:selected={formColor === c}
								style:background={c}
								aria-label={`Color ${c}`}
								onclick={() => (formColor = c)}>
							</button>
						{/each}
					</div>
				</div>

				<label class="field">
					<span>Vincular con una nota (opcional)</span>
					<select bind:value={formLinkedNodeId}>
						<option value="">— Sin nota vinculada —</option>
						{#each availableNodes as node (node.id)}
							<option value={node.id}>{node.icon ?? '📄'} {node.title || 'Sin título'}</option>
						{/each}
					</select>
				</label>

				<label class="field">
					<span>Descripción / detalles (cifrado E2EE)</span>
					<textarea
						rows="3"
						bind:value={formDescription}
						placeholder="Notas adicionales, enlace o dirección..."></textarea>
				</label>

				<div class="modal-footer">
					{#if editingId}
						<button
							type="button"
							class="danger-btn"
							onclick={() => void handleDelete(editingId!)}>
							Eliminar
						</button>
					{/if}
					<div class="spacer"></div>
					<button type="button" class="cal-btn" onclick={() => (editorOpen = false)}>Cancelar</button>
					<button type="submit" class="cal-primary-btn" disabled={formBusy}>
						{formBusy ? 'Guardando…' : 'Guardar'}
					</button>
				</div>
			</form>
		</div>
	</div>
{/if}

<style>
	.calendar-layout {
		flex: 1;
		min-height: 0;
		display: flex;
		overflow: hidden;
		background: var(--bg-surface);
	}

	.calendar-main {
		flex: 1;
		min-width: 0;
		display: flex;
		flex-direction: column;
		overflow: hidden;
	}

	.cal-header {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 0.75rem;
		padding: 0.75rem 1rem;
		border-bottom: 1px solid var(--border);
		flex-wrap: wrap;
	}

	.cal-nav {
		display: flex;
		align-items: center;
		gap: 0.6rem;
	}

	.cal-arrows {
		display: flex;
		gap: 0.25rem;
	}

	.cal-month-title {
		margin: 0;
		font-size: 1.05rem;
		font-weight: 600;
		color: var(--fg-primary);
	}

	.cal-actions {
		display: flex;
		gap: 0.45rem;
	}

	.cal-btn,
	.cal-icon-btn,
	.cal-primary-btn,
	.danger-btn {
		border-radius: 6px;
		font-size: 0.85rem;
		padding: 0.35rem 0.7rem;
		cursor: pointer;
		border: 1px solid var(--border);
		background: var(--bg-elevated);
		color: var(--fg-primary);
	}

	.cal-icon-btn {
		padding: 0.25rem 0.6rem;
		font-size: 1.05rem;
		line-height: 1;
	}

	.cal-btn.small {
		font-size: 0.8rem;
		padding: 0.25rem 0.55rem;
	}

	.cal-primary-btn {
		background: var(--accent, #2563eb);
		border-color: var(--accent, #2563eb);
		color: #fff;
		font-weight: 500;
	}

	.danger-btn {
		background: transparent;
		border-color: #ef4444;
		color: #ef4444;
	}

	.cal-weekdays {
		display: grid;
		grid-template-columns: repeat(7, minmax(0, 1fr));
		border-bottom: 1px solid var(--border);
		background: var(--bg-elevated);
	}

	.weekday-cell {
		padding: 0.4rem 0.5rem;
		font-size: 0.75rem;
		font-weight: 600;
		text-transform: uppercase;
		color: var(--fg-secondary);
		text-align: center;
	}

	.cal-grid {
		flex: 1;
		min-height: 0;
		display: grid;
		grid-template-columns: repeat(7, minmax(0, 1fr));
		grid-template-rows: repeat(6, minmax(0, 1fr));
		overflow: auto;
	}

	.day-cell {
		border-right: 1px solid var(--border);
		border-bottom: 1px solid var(--border);
		padding: 0.3rem;
		display: flex;
		flex-direction: column;
		gap: 0.2rem;
		min-height: 82px;
		cursor: pointer;
		background: var(--bg-surface);
		overflow: hidden;
	}

	.day-cell:nth-child(7n) {
		border-right: none;
	}

	.day-cell.other-month {
		opacity: 0.48;
	}

	.day-cell.selected {
		background: color-mix(in srgb, var(--accent, #2563eb) 8%, var(--bg-surface));
		outline: 1px solid var(--accent, #2563eb);
		outline-offset: -1px;
	}

	.day-header {
		display: flex;
		justify-content: flex-end;
	}

	.day-number {
		font-size: 0.78rem;
		font-weight: 600;
		width: 1.5rem;
		height: 1.5rem;
		display: grid;
		place-items: center;
		border-radius: 999px;
		color: var(--fg-primary);
	}

	.day-cell.today .day-number {
		background: var(--accent, #2563eb);
		color: #fff;
	}

	.day-chips {
		display: flex;
		flex-direction: column;
		gap: 2px;
		min-width: 0;
	}

	.day-chip {
		display: flex;
		align-items: center;
		gap: 0.25rem;
		width: 100%;
		border: none;
		border-left: 3px solid var(--chip-color);
		background: color-mix(in srgb, var(--chip-color) 16%, transparent);
		color: var(--fg-primary);
		border-radius: 3px;
		padding: 0.12rem 0.3rem;
		font-size: 0.72rem;
		text-align: left;
		cursor: pointer;
		overflow: hidden;
	}

	.day-chip.completed {
		opacity: 0.6;
		text-decoration: line-through;
	}

	.chip-time {
		font-weight: 600;
		flex-shrink: 0;
		font-size: 0.68rem;
	}

	.chip-title {
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
		flex: 1;
	}

	.chip-bell {
		font-size: 0.66rem;
		flex-shrink: 0;
	}

	.more-badge {
		font-size: 0.7rem;
		color: var(--fg-secondary);
		padding-left: 0.25rem;
	}

	.agenda-panel {
		width: 310px;
		flex-shrink: 0;
		border-left: 1px solid var(--border);
		display: flex;
		flex-direction: column;
		background: var(--bg-elevated);
		overflow: hidden;
	}

	.agenda-header {
		display: flex;
		align-items: flex-start;
		justify-content: space-between;
		gap: 0.5rem;
		padding: 0.85rem 0.9rem;
		border-bottom: 1px solid var(--border);
	}

	.agenda-header h3 {
		margin: 0;
		font-size: 0.92rem;
		color: var(--fg-primary);
	}

	.agenda-header small {
		color: var(--fg-secondary);
		font-size: 0.76rem;
	}

	.agenda-list {
		flex: 1;
		overflow-y: auto;
		padding: 0.75rem;
		display: flex;
		flex-direction: column;
		gap: 0.6rem;
	}

	.agenda-empty {
		color: var(--fg-secondary);
		font-size: 0.84rem;
		margin: 0.4rem 0;
	}

	.agenda-card {
		background: var(--bg-surface);
		border: 1px solid var(--border);
		border-left: 4px solid var(--chip-color);
		border-radius: 8px;
		padding: 0.6rem 0.7rem;
		display: flex;
		flex-direction: column;
		gap: 0.35rem;
	}

	.agenda-card.completed {
		opacity: 0.65;
	}

	.agenda-card-top {
		display: flex;
		align-items: center;
		gap: 0.45rem;
	}

	.color-dot {
		width: 9px;
		height: 9px;
		border-radius: 999px;
		background: var(--chip-color);
		flex-shrink: 0;
	}

	.agenda-title-btn {
		flex: 1;
		text-align: left;
		background: transparent;
		border: none;
		padding: 0;
		font-weight: 600;
		font-size: 0.88rem;
		color: var(--fg-primary);
		cursor: pointer;
	}

	.agenda-card.completed .agenda-title-btn {
		text-decoration: line-through;
	}

	.agenda-del-btn {
		background: transparent;
		border: none;
		color: var(--fg-secondary);
		cursor: pointer;
		font-size: 1rem;
		line-height: 1;
		padding: 0.1rem 0.25rem;
	}

	.agenda-meta {
		display: flex;
		flex-wrap: wrap;
		gap: 0.5rem;
		font-size: 0.75rem;
		color: var(--fg-secondary);
	}

	.agenda-desc {
		margin: 0;
		font-size: 0.8rem;
		color: var(--fg-secondary);
		white-space: pre-wrap;
	}

	.linked-note-btn {
		align-self: flex-start;
		background: transparent;
		border: 1px solid var(--border);
		border-radius: 5px;
		padding: 0.2rem 0.45rem;
		font-size: 0.75rem;
		color: var(--accent, #2563eb);
		cursor: pointer;
	}

	.upcoming-section {
		border-top: 1px solid var(--border);
		padding: 0.7rem 0.8rem;
		max-height: 210px;
		overflow-y: auto;
	}

	.upcoming-section h4 {
		margin: 0 0 0.45rem 0;
		font-size: 0.78rem;
		text-transform: uppercase;
		color: var(--fg-secondary);
	}

	.upcoming-list {
		display: flex;
		flex-direction: column;
		gap: 0.35rem;
	}

	.upcoming-item {
		display: flex;
		flex-direction: column;
		align-items: flex-start;
		gap: 0.1rem;
		width: 100%;
		text-align: left;
		background: var(--bg-surface);
		border: 1px solid var(--border);
		border-radius: 6px;
		padding: 0.4rem 0.55rem;
		cursor: pointer;
		color: var(--fg-primary);
	}

	.upcoming-title {
		font-size: 0.8rem;
		font-weight: 500;
	}

	.upcoming-item small {
		font-size: 0.72rem;
		color: var(--fg-secondary);
	}

	/* Modal */
	.modal-backdrop {
		position: fixed;
		inset: 0;
		background: rgba(0, 0, 0, 0.5);
		display: grid;
		place-items: center;
		z-index: 90;
		padding: 1rem;
	}

	.modal-card {
		width: min(480px, 100%);
		max-height: 90vh;
		overflow-y: auto;
		background: var(--bg-surface);
		border: 1px solid var(--border);
		border-radius: 12px;
		box-shadow: 0 18px 40px rgba(0, 0, 0, 0.35);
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
		display: flex;
		flex-direction: column;
		gap: 0.75rem;
	}

	.kind-toggle {
		display: grid;
		grid-template-columns: 1fr 1fr;
		gap: 0.4rem;
	}

	.kind-toggle button {
		padding: 0.45rem;
		border-radius: 6px;
		border: 1px solid var(--border);
		background: var(--bg-elevated);
		color: var(--fg-primary);
		cursor: pointer;
		font-weight: 500;
	}

	.kind-toggle button.active {
		border-color: var(--accent, #2563eb);
		background: color-mix(in srgb, var(--accent, #2563eb) 14%, var(--bg-elevated));
	}

	.field {
		display: flex;
		flex-direction: column;
		gap: 0.25rem;
		font-size: 0.84rem;
		color: var(--fg-secondary);
	}

	.field input,
	.field select,
	.field textarea {
		padding: 0.45rem 0.6rem;
		border-radius: 6px;
		border: 1px solid var(--border);
		background: var(--bg-elevated);
		color: var(--fg-primary);
		font-family: inherit;
		font-size: 0.88rem;
	}

	.row-2 {
		display: grid;
		grid-template-columns: 1fr 1fr;
		gap: 0.65rem;
		align-items: end;
	}

	.checkbox-field {
		display: flex;
		align-items: center;
		gap: 0.45rem;
		padding: 0.5rem 0;
		font-size: 0.86rem;
		color: var(--fg-primary);
		cursor: pointer;
	}

	.color-row {
		display: flex;
		gap: 0.45rem;
		padding: 0.2rem 0;
	}

	.color-swatch {
		width: 24px;
		height: 24px;
		border-radius: 999px;
		border: 2px solid transparent;
		cursor: pointer;
	}

	.color-swatch.selected {
		border-color: var(--fg-primary);
		transform: scale(1.1);
	}

	.modal-footer {
		display: flex;
		align-items: center;
		gap: 0.5rem;
		padding-top: 0.4rem;
	}

	.spacer {
		flex: 1;
	}

	@media (max-width: 900px) {
		.calendar-layout {
			flex-direction: column;
		}
		.agenda-panel {
			width: 100%;
			max-height: 42%;
			border-left: none;
			border-top: 1px solid var(--border);
		}
	}
</style>
