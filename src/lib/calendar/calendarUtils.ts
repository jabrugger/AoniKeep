import type { CalendarItem } from '../types.js';

export interface CalendarDayCell {
	dateKey: string; // YYYY-MM-DD
	year: number;
	month: number; // 0-indexed (0..11)
	day: number;
	inCurrentMonth: boolean;
	isToday: boolean;
}

export const REMINDER_PRESETS: Array<{ label: string; value: number | null }> = [
	{ label: 'Sin recordatorio', value: null },
	{ label: 'A la hora exacta', value: 0 },
	{ label: '5 minutos antes', value: 5 },
	{ label: '15 minutos antes', value: 15 },
	{ label: '30 minutos antes', value: 30 },
	{ label: '1 hora antes', value: 60 },
	{ label: '1 día antes', value: 1440 },
];

export const CALENDAR_COLORS = [
	'#3b82f6', // azul
	'#10b981', // esmeralda
	'#f59e0b', // ámbar
	'#ef4444', // rojo
	'#8b5cf6', // violeta
	'#ec4899', // rosa
	'#14b8a6', // turquesa
];

export const WEEKDAY_LABELS_SHORT = ['Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb', 'Dom'];

export const MONTH_NAMES_ES = [
	'Enero',
	'Febrero',
	'Marzo',
	'Abril',
	'Mayo',
	'Junio',
	'Julio',
	'Agosto',
	'Septiembre',
	'Octubre',
	'Noviembre',
	'Diciembre',
];

function pad2(n: number): string {
	return String(n).padStart(2, '0');
}

export function toLocalDateKey(date: Date = new Date()): string {
	return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

export function parseLocalDateKey(dateKey: string): { year: number; month: number; day: number } | null {
	const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateKey.trim());
	if (!match) return null;
	const year = Number(match[1]);
	const month = Number(match[2]) - 1;
	const day = Number(match[3]);
	if (month < 0 || month > 11 || day < 1 || day > 31) return null;
	return { year, month, day };
}

/**
 * Builds a 6x7 (42 cells) Monday-first monthly calendar grid like Google Calendar.
 */
export function buildMonthGrid(
	year: number,
	month: number,
	today: Date = new Date(),
): CalendarDayCell[] {
	const todayKey = toLocalDateKey(today);
	const firstOfMonth = new Date(year, month, 1);
	// JS getDay(): 0 = Sun, 1 = Mon ... 6 = Sat -> convert to Mon=0..Sun=6
	const startOffset = (firstOfMonth.getDay() + 6) % 7;
	const gridStart = new Date(year, month, 1 - startOffset);

	const cells: CalendarDayCell[] = [];
	for (let i = 0; i < 42; i++) {
		const d = new Date(gridStart.getFullYear(), gridStart.getMonth(), gridStart.getDate() + i);
		const dateKey = toLocalDateKey(d);
		cells.push({
			dateKey,
			year: d.getFullYear(),
			month: d.getMonth(),
			day: d.getDate(),
			inCurrentMonth: d.getFullYear() === year && d.getMonth() === month,
			isToday: dateKey === todayKey,
		});
	}
	return cells;
}

/**
 * Computes the local epoch timestamp (ms) when a reminder should fire.
 * For all-day items, uses 09:00 local time as the reference start.
 */
export function computeReminderAt(
	dateKey: string,
	allDay: boolean,
	startTime: string | null,
	reminderMinutesBefore: number | null,
): number | null {
	if (reminderMinutesBefore === null || reminderMinutesBefore === undefined || reminderMinutesBefore < 0) {
		return null;
	}
	const parsed = parseLocalDateKey(dateKey);
	if (!parsed) return null;

	let hours = 9;
	let minutes = 0;
	if (!allDay && startTime) {
		const tm = /^(\d{1,2}):(\d{2})$/.exec(startTime.trim());
		if (tm) {
			hours = Math.min(23, Math.max(0, Number(tm[1])));
			minutes = Math.min(59, Math.max(0, Number(tm[2])));
		}
	}

	const start = new Date(parsed.year, parsed.month, parsed.day, hours, minutes, 0, 0);
	return start.getTime() - reminderMinutesBefore * 60_000;
}

export function sortCalendarItemsForDay(items: CalendarItem[]): CalendarItem[] {
	return [...items].sort((a, b) => {
		if (a.allDay !== b.allDay) return a.allDay ? -1 : 1;
		const ta = a.startTime ?? '99:99';
		const tb = b.startTime ?? '99:99';
		if (ta !== tb) return ta.localeCompare(tb);
		return a.createdAt - b.createdAt;
	});
}

export function formatTimeRange(item: Pick<CalendarItem, 'allDay' | 'startTime' | 'endTime'>): string {
	if (item.allDay) return 'Todo el día';
	if (!item.startTime) return 'Sin horario';
	if (item.endTime) return `${item.startTime} – ${item.endTime}`;
	return item.startTime;
}

export function formatReminderLabel(minutesBefore: number | null): string {
	if (minutesBefore === null) return 'Sin recordatorio';
	const preset = REMINDER_PRESETS.find((p) => p.value === minutesBefore);
	if (preset) return preset.label;
	if (minutesBefore < 60) return `${minutesBefore} min antes`;
	if (minutesBefore % 1440 === 0) return `${minutesBefore / 1440} día(s) antes`;
	if (minutesBefore % 60 === 0) return `${minutesBefore / 60} h antes`;
	return `${minutesBefore} min antes`;
}

export function formatDateKeyLong(dateKey: string): string {
	const parsed = parseLocalDateKey(dateKey);
	if (!parsed) return dateKey;
	const d = new Date(parsed.year, parsed.month, parsed.day);
	const weekday = ['Domingo', 'Lunes', 'Martes', 'Miércoles', 'Jueves', 'Viernes', 'Sábado'][d.getDay()];
	return `${weekday} ${parsed.day} de ${MONTH_NAMES_ES[parsed.month]} de ${parsed.year}`;
}
