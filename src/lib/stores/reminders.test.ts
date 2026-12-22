import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { VaultDb } from '../storage/vaultDb.js';
import { ReminderManager } from './reminders.svelte.js';
import { VaultStore } from './vault.svelte.js';

beforeEach(() => {
	localStorage.clear();
});

describe('ReminderManager privacy & E2EE calendar storage', () => {
	it('stores calendar items encrypted in VaultDb and fires detailed alert when unlocked, generic alert when locked', async () => {
		const sent: Array<{ title: string; body: string }> = [];
		const manager = new ReminderManager((title, body) => {
			sent.push({ title, body });
		});

		const db = new VaultDb(`cal-test-${crypto.randomUUID()}`);
		const vault = new VaultStore(db);
		await vault.createVault('clave-calendario-123');

		const now = new Date(2099, 11, 9, 10, 0, 0, 0).getTime();
		const item = await vault.createCalendarItem({
			kind: 'task',
			title: 'Renovar pasaporte secreto',
			description: 'Llevar DNI y partida',
			date: '2099-12-09',
			allDay: false,
			startTime: '10:30',
			reminderMinutesBefore: 15,
		});

		expect(item.reminderAt).toBe(new Date(2099, 11, 9, 10, 15, 0, 0).getTime());

		// Sync blind schedule (verify localStorage has ZERO plaintext title/description!)
		manager.syncContainerSchedule('c1', vault.calendarItems, now);
		const rawStored = localStorage.getItem('aonikeep-reminder-index-v1') ?? '';
		expect(rawStored).not.toContain('pasaporte');
		expect(rawStored).not.toContain('DNI');

		// Wire resolver checking unlocked state
		const stop = manager.init((cid, itemId) => {
			if (cid !== 'c1' || vault.status !== 'unlocked') return null;
			return vault.calendarItems.find((i) => i.id === itemId) ?? null;
		});

		// Lock container BEFORE reminder fires -> must send generic private notification!
		vault.lock();
		expect(vault.calendarItems).toHaveLength(0);

		const firedCount = await manager.checkDueReminders(new Date(2099, 11, 9, 10, 16, 0, 0).getTime());
		expect(firedCount).toBe(1);
		expect(sent).toHaveLength(1);
		expect(sent[0].title).toBe('AoniKeep');
		expect(sent[0].body).toContain('Hay notificaciones pendientes');
		expect(sent[0].body).not.toContain('pasaporte');
		expect(manager.getUnreadCountForContainer('c1')).toBe(1);

		// Now unlock and schedule a second item while unlocked -> must show title!
		await vault.unlock('clave-calendario-123');
		expect(vault.calendarItems).toHaveLength(1);
		expect(vault.calendarItems[0].title).toBe('Renovar pasaporte secreto');

		await vault.createCalendarItem({
			kind: 'event',
			title: 'Reunión médica',
			date: '2099-12-09',
			allDay: false,
			startTime: '11:00',
			reminderMinutesBefore: 0,
		});
		manager.syncContainerSchedule('c1', vault.calendarItems, new Date(2099, 11, 9, 10, 30, 0, 0).getTime());

		const firedUnlocked = await manager.checkDueReminders(
			new Date(2099, 11, 9, 11, 1, 0, 0).getTime(),
		);
		expect(firedUnlocked).toBe(1);
		expect(sent).toHaveLength(2);
		expect(sent[1].title).toContain('Reunión médica');

		stop();
	});

	it('keeps schedule array reference unchanged when syncing identical calendar items', async () => {
		const manager = new ReminderManager(() => {});
		const db = new VaultDb(`cal-idem-${crypto.randomUUID()}`);
		const vault = new VaultStore(db);
		await vault.createVault('clave-idem-123');

		const now = new Date(2099, 11, 9, 10, 0, 0, 0).getTime();
		await vault.createCalendarItem({
			kind: 'event',
			title: 'Evento estable',
			date: '2099-12-09',
			allDay: false,
			startTime: '12:00',
			reminderMinutesBefore: 10,
		});

		manager.syncContainerSchedule('c1', vault.calendarItems, now);
		const firstRef = manager.schedule;
		expect(firstRef).toHaveLength(1);

		manager.syncContainerSchedule('c1', vault.calendarItems, now);
		expect(manager.schedule).toBe(firstRef);
	});
});
