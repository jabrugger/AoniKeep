import type { ThemeMode } from '../types.js';

const STORAGE_KEY = 'aonikeep-theme';

class ThemeStore {
	mode = $state<ThemeMode>('system');

	init(): void {
		if (typeof window === 'undefined') return;
		const saved = localStorage.getItem(STORAGE_KEY) as ThemeMode | null;
		if (saved === 'light' || saved === 'dark' || saved === 'system') {
			this.mode = saved;
		}
		this.apply();
		window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
			if (this.mode === 'system') this.apply();
		});
	}

	set(mode: ThemeMode): void {
		this.mode = mode;
		if (typeof window !== 'undefined') {
			localStorage.setItem(STORAGE_KEY, mode);
			this.apply();
		}
	}

	cycle(): void {
		const order: ThemeMode[] = ['dark', 'light', 'system'];
		const next = order[(order.indexOf(this.mode) + 1) % order.length];
		this.set(next);
	}

	private apply(): void {
		const prefersDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
		const resolved = this.mode === 'system' ? (prefersDark ? 'dark' : 'light') : this.mode;
		document.documentElement.dataset.theme = resolved;
	}
}

export const theme = new ThemeStore();
