import { MAX_DEVICE_PIN_ATTEMPTS, type DevicePinRecord } from '../crypto/vaultCrypto.js';

const STORAGE_PREFIX = 'aonikeep-device-pin-v1:';

function storageKey(vaultId: string): string {
	return `${STORAGE_PREFIX}${vaultId}`;
}

function readFrom(storage: Storage | undefined, vaultId: string): DevicePinRecord | null {
	if (!storage) return null;
	try {
		const raw = storage.getItem(storageKey(vaultId));
		if (!raw) return null;
		const parsed = JSON.parse(raw) as DevicePinRecord;
		if (parsed?.v !== 1 || parsed.vaultId !== vaultId || !parsed.wrappedKey) return null;
		return parsed;
	} catch {
		return null;
	}
}

export function loadDevicePinRecord(vaultId: string): DevicePinRecord | null {
	if (!vaultId) return null;
	const session = typeof sessionStorage !== 'undefined' ? sessionStorage : undefined;
	const local = typeof localStorage !== 'undefined' ? localStorage : undefined;
	return readFrom(session, vaultId) ?? readFrom(local, vaultId);
}

export function saveDevicePinRecord(record: DevicePinRecord): void {
	clearDevicePinRecord(record.vaultId);
	const target = record.requirePasswordOnRestart
		? typeof sessionStorage !== 'undefined'
			? sessionStorage
			: undefined
		: typeof localStorage !== 'undefined'
			? localStorage
			: undefined;
	if (!target) return;
	target.setItem(storageKey(record.vaultId), JSON.stringify(record));
}

export function clearDevicePinRecord(vaultId: string): void {
	if (!vaultId) return;
	const key = storageKey(vaultId);
	if (typeof localStorage !== 'undefined') localStorage.removeItem(key);
	if (typeof sessionStorage !== 'undefined') sessionStorage.removeItem(key);
}

/**
 * Increments the failed-attempt counter. Once it reaches MAX_DEVICE_PIN_ATTEMPTS (5),
 * the local PIN record is wiped immediately so the master password is required.
 */
export function recordFailedDevicePinAttempt(vaultId: string): {
	remainingAttempts: number;
	wiped: boolean;
} {
	const rec = loadDevicePinRecord(vaultId);
	if (!rec) return { remainingAttempts: 0, wiped: true };
	const nextAttempts = (rec.failedAttempts ?? 0) + 1;
	if (nextAttempts >= MAX_DEVICE_PIN_ATTEMPTS) {
		clearDevicePinRecord(vaultId);
		return { remainingAttempts: 0, wiped: true };
	}
	saveDevicePinRecord({ ...rec, failedAttempts: nextAttempts });
	return { remainingAttempts: MAX_DEVICE_PIN_ATTEMPTS - nextAttempts, wiped: false };
}

export function resetDevicePinFailedAttempts(vaultId: string): void {
	const rec = loadDevicePinRecord(vaultId);
	if (!rec || rec.failedAttempts === 0) return;
	saveDevicePinRecord({ ...rec, failedAttempts: 0 });
}
