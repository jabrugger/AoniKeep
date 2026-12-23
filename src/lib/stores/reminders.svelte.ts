import { formatTimeRange } from '../calendar/calendarUtils.js';
import { isTauriDesktop } from '../sync/googleAuth.js';
import type { CalendarItem } from '../types.js';

/**
 * Blind schedule entry stored in localStorage.
 * Intentionally contains ZERO plaintext (no titles, descriptions, or container names)
 * so locked containers can still fire a generic "Hay notificaciones pendientes" alert
 * without breaking E2EE privacy.
 */
export interface BlindReminderEntry {
	id: string;
	containerId: string;
	fireAt: number;
	firedAt: number | null;
}

export interface FiredReminderAlert {
	id: string;
	containerId: string;
	itemId: string;
	fireAt: number;
	firedAt: number;
	read: boolean;
}

export interface DesktopResidentSettings {
	startMinimizedWithWindows: boolean;
	keepInTrayOnClose: boolean;
	lockOnMinimizeToTray: boolean;
	globalHotkey: string;
}

export type WebNotificationPermission = 'default' | 'granted' | 'denied' | 'unsupported';

const SCHEDULE_KEY = 'aonikeep-reminder-index-v1';
const ALERTS_KEY = 'aonikeep-reminder-alerts-v1';
const CHECK_INTERVAL_MS = 15_000;
const MAX_STORED_ALERTS = 50;

export type UnlockedItemResolver = (containerId: string, itemId: string) => CalendarItem | null;
export type NotificationSender = (title: string, body: string) => Promise<void> | void;

async function defaultNotificationSender(title: string, body: string): Promise<void> {
	if (isTauriDesktop()) {
		try {
			const { invoke } = await import('@tauri-apps/api/core');
			await invoke('send_native_notification', { title, body });
		} catch (err) {
			console.warn('[AoniKeep] No se pudo mostrar notificación nativa:', err);
		}
		return;
	}

	if (typeof window !== 'undefined' && 'Notification' in window && Notification.permission === 'granted') {
		try {
			const n = new Notification(title, { body });
			n.onclick = () => {
				window.focus();
				n.close();
			};
		} catch {
			// Ignore browser notification errors
		}
	}
}

export class ReminderManager {
	schedule = $state<BlindReminderEntry[]>([]);
	alerts = $state<FiredReminderAlert[]>([]);
	webPermission = $state<WebNotificationPermission>('unsupported');
	desktopSettings = $state<DesktopResidentSettings>({
		startMinimizedWithWindows: false,
		keepInTrayOnClose: true,
		lockOnMinimizeToTray: false,
		globalHotkey: 'Ctrl+Alt+K',
	});
	desktopSettingsLoaded = $state(false);

	private timer: ReturnType<typeof setInterval> | null = null;
	private resolver: UnlockedItemResolver | null = null;
	private sender: NotificationSender;

	unreadCount = $derived(this.alerts.filter((a) => !a.read).length);

	constructor(sender: NotificationSender = defaultNotificationSender) {
		this.sender = sender;
	}

	init(resolver: UnlockedItemResolver): () => void {
		this.resolver = resolver;
		this.loadFromStorage();
		this.refreshWebPermission();
		if (isTauriDesktop()) {
			void this.loadDesktopResidentSettings();
		}

		void this.checkDueReminders();
		if (this.timer) clearInterval(this.timer);
		this.timer = setInterval(() => {
			void this.checkDueReminders();
		}, CHECK_INTERVAL_MS);

		return () => {
			if (this.timer) {
				clearInterval(this.timer);
				this.timer = null;
			}
			this.resolver = null;
		};
	}

	private loadFromStorage(): void {
		if (typeof localStorage === 'undefined') return;
		try {
			const rawSchedule = localStorage.getItem(SCHEDULE_KEY);
			if (rawSchedule) {
				const parsed = JSON.parse(rawSchedule);
				if (Array.isArray(parsed)) this.schedule = parsed as BlindReminderEntry[];
			}
		} catch {
			this.schedule = [];
		}
		try {
			const rawAlerts = localStorage.getItem(ALERTS_KEY);
			if (rawAlerts) {
				const parsed = JSON.parse(rawAlerts);
				if (Array.isArray(parsed)) this.alerts = parsed as FiredReminderAlert[];
			}
		} catch {
			this.alerts = [];
		}
	}

	private persistSchedule(): void {
		if (typeof localStorage === 'undefined') return;
		localStorage.setItem(SCHEDULE_KEY, JSON.stringify(this.schedule));
	}

	private persistAlerts(): void {
		if (typeof localStorage === 'undefined') return;
		const trimmed = this.alerts.slice(0, MAX_STORED_ALERTS);
		this.alerts = trimmed;
		localStorage.setItem(ALERTS_KEY, JSON.stringify(trimmed));
	}

	refreshWebPermission(): void {
		if (isTauriDesktop()) {
			this.webPermission = 'granted';
			return;
		}
		if (typeof window === 'undefined' || !('Notification' in window)) {
			this.webPermission = 'unsupported';
			return;
		}
		this.webPermission = Notification.permission as WebNotificationPermission;
	}

	async requestWebPermission(): Promise<WebNotificationPermission> {
		if (isTauriDesktop()) {
			this.webPermission = 'granted';
			return 'granted';
		}
		if (typeof window === 'undefined' || !('Notification' in window)) {
			this.webPermission = 'unsupported';
			return 'unsupported';
		}
		const result = await Notification.requestPermission();
		this.webPermission = result as WebNotificationPermission;
		return this.webPermission;
	}

	/**
	 * Updates the blind schedule for an unlocked container.
	 * Preserves `firedAt` for reminders whose `fireAt` timestamp did not change.
	 */
	syncContainerSchedule(containerId: string, items: CalendarItem[], now = Date.now()): void {
		const prevById = new Map<string, BlindReminderEntry>();
		for (const entry of this.schedule) {
			if (entry.containerId === containerId) {
				prevById.set(entry.id, entry);
			}
		}

		const otherContainers = this.schedule.filter((e) => e.containerId !== containerId);
		const nextForContainer: BlindReminderEntry[] = [];

		for (const item of items) {
			if (item.deletedAt !== null || item.completed || item.reminderAt === null) continue;
			const prev = prevById.get(item.id);
			let firedAt: number | null = null;
			if (prev && prev.fireAt === item.reminderAt) {
				firedAt = prev.firedAt;
			} else if (item.reminderAt < now - 60_000) {
				// Avoid retroactively spamming old past reminders when importing/syncing old items
				firedAt = now;
			}
			nextForContainer.push({
				id: item.id,
				containerId,
				fireAt: item.reminderAt,
				firedAt,
			});
		}

		const nextSchedule = [...otherContainers, ...nextForContainer];
		const unchanged =
			nextSchedule.length === this.schedule.length &&
			nextSchedule.every((entry, idx) => {
				const prev = this.schedule[idx];
				return (
					prev.id === entry.id &&
					prev.containerId === entry.containerId &&
					prev.fireAt === entry.fireAt &&
					prev.firedAt === entry.firedAt
				);
			});
		if (unchanged) return;

		this.schedule = nextSchedule;
		this.persistSchedule();
	}

	clearContainer(containerId: string): void {
		this.schedule = this.schedule.filter((e) => e.containerId !== containerId);
		this.alerts = this.alerts.filter((a) => a.containerId !== containerId);
		this.persistSchedule();
		this.persistAlerts();
	}

	getUnreadCountForContainer(containerId: string): number {
		return this.alerts.filter((a) => a.containerId === containerId && !a.read).length;
	}

	markAlertRead(alertId: string): void {
		this.alerts = this.alerts.map((a) => (a.id === alertId ? { ...a, read: true } : a));
		this.persistAlerts();
	}

	markContainerAlertsRead(containerId: string): void {
		this.alerts = this.alerts.map((a) =>
			a.containerId === containerId ? { ...a, read: true } : a,
		);
		this.persistAlerts();
	}

	markAllRead(): void {
		this.alerts = this.alerts.map((a) => ({ ...a, read: true }));
		this.persistAlerts();
	}

	clearAlerts(): void {
		this.alerts = [];
		this.persistAlerts();
	}

	/**
	 * Checks for due reminders and dispatches either detailed notifications (unlocked container)
	 * or generic privacy-preserving notifications (locked container).
	 */
	async checkDueReminders(now = Date.now()): Promise<number> {
		const due = this.schedule.filter((e) => e.firedAt === null && e.fireAt <= now);
		if (due.length === 0) return 0;

		const dueIds = new Set(due.map((d) => `${d.containerId}:${d.id}`));
		this.schedule = this.schedule.map((e) =>
			dueIds.has(`${e.containerId}:${e.id}`) ? { ...e, firedAt: now } : e,
		);
		this.persistSchedule();

		const newAlerts: FiredReminderAlert[] = due.map((d) => ({
			id: `${d.containerId}:${d.id}:${d.fireAt}`,
			containerId: d.containerId,
			itemId: d.id,
			fireAt: d.fireAt,
			firedAt: now,
			read: false,
		}));
		this.alerts = [...newAlerts, ...this.alerts];
		this.persistAlerts();

		let lockedDueCount = 0;
		for (const entry of due) {
			const item = this.resolver ? this.resolver(entry.containerId, entry.id) : null;
			if (item) {
				const prefix = item.kind === 'task' ? '☑️ Tarea' : '📅 Evento';
				const title = `${prefix}: ${item.title}`;
				const desc = item.description.trim();
				const body = desc
					? `${formatTimeRange(item)} · ${desc.slice(0, 120)}`
					: formatTimeRange(item);
				await this.sender(title, body);
			} else {
				lockedDueCount++;
			}
		}

		if (lockedDueCount > 0) {
			const body =
				lockedDueCount === 1
					? 'Hay notificaciones pendientes. Desbloqueá tu contenedor para verlas.'
					: `Hay ${lockedDueCount} notificaciones pendientes. Desbloqueá tu contenedor para verlas.`;
			await this.sender('AoniKeep', body);
		}

		return due.length;
	}

	async sendTestNotification(): Promise<void> {
		await this.sender('AoniKeep', 'Notificación de prueba funcionando correctamente.');
	}

	async loadDesktopResidentSettings(): Promise<DesktopResidentSettings> {
		if (!isTauriDesktop()) return this.desktopSettings;
		try {
			const { invoke } = await import('@tauri-apps/api/core');
			const loaded = await invoke<DesktopResidentSettings>('get_desktop_resident_settings');
			const normalized: DesktopResidentSettings = {
				...loaded,
				globalHotkey: loaded.globalHotkey ?? 'Ctrl+Alt+K',
			};
			this.desktopSettings = normalized;
			this.desktopSettingsLoaded = true;
			return normalized;
		} catch {
			return this.desktopSettings;
		}
	}

	async updateDesktopResidentSettings(
		patch: Partial<DesktopResidentSettings>,
	): Promise<DesktopResidentSettings> {
		const next: DesktopResidentSettings = { ...this.desktopSettings, ...patch };
		if (!isTauriDesktop()) {
			this.desktopSettings = next;
			return next;
		}
		const { invoke } = await import('@tauri-apps/api/core');
		const saved = await invoke<DesktopResidentSettings>('set_desktop_resident_settings', {
			startMinimizedWithWindows: next.startMinimizedWithWindows,
			keepInTrayOnClose: next.keepInTrayOnClose,
			lockOnMinimizeToTray: next.lockOnMinimizeToTray,
			globalHotkey: next.globalHotkey,
		});
		this.desktopSettings = saved;
		this.desktopSettingsLoaded = true;
		return saved;
	}
}

export const reminderManager = new ReminderManager();
