import type { UpdateCheckResult } from '../update/versionUtils.js';

export type UpdatePhase =
	| 'idle'
	| 'checking'
	| 'up-to-date'
	| 'available'
	| 'downloading'
	| 'web-pwa'
	| 'error';

const AUTO_CHECK_KEY = 'aonikeep-auto-update-check';
const APP_VERSION = '0.1.2';
const RELEASES_URL = 'https://github.com/jabrugger/AoniKeep/releases';

function isTauriRuntime(): boolean {
	return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

class UpdateStore {
	show = $state(false);
	phase = $state<UpdatePhase>('idle');
	current = $state(APP_VERSION);
	latest = $state('');
	releaseUrl = $state(RELEASES_URL);
	installerName = $state('');
	canAutoInstall = $state(false);
	downloaded = $state(0);
	total = $state(0);
	errorMsg = $state('');
	hasBadge = $state(false);
	autoCheckEnabled = $state(true);

	private unlistenProgress: (() => void) | null = null;

	init(): void {
		if (typeof localStorage !== 'undefined') {
			const saved = localStorage.getItem(AUTO_CHECK_KEY);
			if (saved === 'false') this.autoCheckEnabled = false;
		}
		if (this.autoCheckEnabled && isTauriRuntime()) {
			// Silent background check 4s after startup (zero telemetry, never interrupts typing)
			setTimeout(() => {
				void this.checkSilent();
			}, 4000);
		}
	}

	setAutoCheck(enabled: boolean): void {
		this.autoCheckEnabled = enabled;
		if (typeof localStorage !== 'undefined') {
			localStorage.setItem(AUTO_CHECK_KEY, enabled ? 'true' : 'false');
		}
	}

	async openDialog(): Promise<void> {
		this.show = true;
		if (this.phase === 'available' || this.phase === 'downloading') return;
		await this.runCheck();
	}

	close(): void {
		if (this.phase === 'downloading') return;
		this.show = false;
	}

	async checkSilent(): Promise<void> {
		if (!isTauriRuntime()) return;
		try {
			const { invoke } = await import('@tauri-apps/api/core');
			const res = await invoke<UpdateCheckResult>('check_for_update');
			this.current = res.current || APP_VERSION;
			if (res.checked && res.newer) {
				this.latest = res.latest;
				this.releaseUrl = res.releaseUrl;
				this.installerName = res.installerName;
				this.canAutoInstall = res.canAutoInstall;
				this.phase = 'available';
				this.hasBadge = true;
			}
		} catch {
			// Silent check never disturbs the user when offline
		}
	}

	async runCheck(): Promise<void> {
		if (this.phase === 'checking' || this.phase === 'downloading') return;
		this.errorMsg = '';
		this.downloaded = 0;
		this.total = 0;

		if (!isTauriRuntime()) {
			this.phase = 'web-pwa';
			return;
		}

		this.phase = 'checking';
		try {
			const { invoke } = await import('@tauri-apps/api/core');
			const res = await invoke<UpdateCheckResult>('check_for_update');
			this.current = res.current || APP_VERSION;
			this.releaseUrl = res.releaseUrl || RELEASES_URL;
			this.installerName = res.installerName || '';
			this.canAutoInstall = res.canAutoInstall;

			if (res.checked && res.newer) {
				this.latest = res.latest;
				this.phase = 'available';
				this.hasBadge = true;
			} else if (res.checked) {
				this.latest = res.latest;
				this.phase = 'up-to-date';
				this.hasBadge = false;
			} else {
				this.phase = 'up-to-date';
				this.hasBadge = false;
			}
		} catch (err) {
			this.errorMsg = err instanceof Error ? err.message : String(err);
			this.phase = 'error';
		}
	}

	async downloadAndInstall(beforeExit: () => Promise<void>): Promise<void> {
		if (this.phase !== 'available' || !this.latest || !isTauriRuntime()) return;

		this.phase = 'downloading';
		this.errorMsg = '';
		this.downloaded = 0;
		this.total = 0;

		try {
			// Flush every unsaved note to IndexedDB before launching the installer!
			await beforeExit();

			const { listen } = await import('@tauri-apps/api/event');
			const { invoke } = await import('@tauri-apps/api/core');

			this.unlistenProgress = await listen<{ downloaded: number; total: number }>(
				'update-progress',
				(event) => {
					this.downloaded = event.payload.downloaded;
					this.total = event.payload.total;
				},
			);

			await invoke('download_and_install_update', { latestTag: this.latest });
		} catch (err) {
			this.errorMsg = err instanceof Error ? err.message : String(err);
			this.phase = 'error';
		} finally {
			this.unlistenProgress?.();
			this.unlistenProgress = null;
		}
	}
}

export const updateStore = new UpdateStore();
