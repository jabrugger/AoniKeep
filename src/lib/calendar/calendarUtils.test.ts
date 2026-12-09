import { describe, expect, it } from 'vitest';
import {
	buildMonthGrid,
	computeReminderAt,
	formatReminderLabel,
	formatTimeRange,
	sortCalendarItemsForDay,
} from './calendarUtils.js';
import type { CalendarItem } from '../types.js';

describe('calendarUtils', () => {
	it('builds a 42-cell Monday-first monthly grid with today highlighted', () => {
		const today = new Date(2026, 11, 9); // Dec 9, 2026
		const cells = buildMonthGrid(2026, 11, today);
		expect(cells).toHaveLength(42);
		// Dec 1, 2026 is Tuesday -> index 0 should be Monday Nov 30, 2026
		expect(cells[0].dateKey).toBe('2026-11-30');
		expect(cells[0].inCurrentMonth).toBe(false);
		expect(cells[1].dateKey).toBe('2026-12-01');
		expect(cells[1].inCurrentMonth).toBe(true);
		const todayCell = cells.find((c) => c.isToday);
		expect(todayCell?.dateKey).toBe('2026-12-09');
	});

	it('computes reminder timestamps for timed and all-day items', () => {
		const timed = computeReminderAt('2026-12-15', false, '14:30', 15);
		expect(timed).toBe(new Date(2026, 11, 15, 14, 15, 0, 0).getTime());

		const allDay = computeReminderAt('2026-12-15', true, null, 60);
		expect(allDay).toBe(new Date(2026, 11, 15, 8, 0, 0, 0).getTime());

		expect(computeReminderAt('2026-12-15', false, '14:30', null)).toBeNull();
	});

	it('sorts all-day items first and then chronologically by startTime', () => {
		const base: Omit<CalendarItem, 'id' | 'allDay' | 'startTime'> = {
			kind: 'event',
			title: 'Test',
			description: '',
			date: '2026-12-15',
			endTime: null,
			completed: false,
			color: null,
			linkedNodeId: null,
			reminderMinutesBefore: null,
			reminderAt: null,
			createdAt: 1,
			updatedAt: 1,
			deletedAt: null,
			rev: 1,
		};
		const sorted = sortCalendarItemsForDay([
			{ ...base, id: 'late', allDay: false, startTime: '18:00' },
			{ ...base, id: 'all', allDay: true, startTime: null },
			{ ...base, id: 'early', allDay: false, startTime: '09:00' },
		]);
		expect(sorted.map((s) => s.id)).toEqual(['all', 'early', 'late']);
		expect(formatTimeRange({ allDay: false, startTime: '09:00', endTime: '10:00' })).toBe(
			'09:00 – 10:00',
		);
		expect(formatReminderLabel(15)).toBe('15 minutos antes');
	});
});
