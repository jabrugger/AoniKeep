export interface UpdateCheckResult {
	checked: boolean;
	newer: boolean;
	current: string;
	latest: string;
	releaseUrl: string;
	installerName: string;
	canAutoInstall: boolean;
}

export function parseVersionTriple(raw: string): [number, number, number] | null {
	const cleaned = raw.trim().replace(/^[vV]/, '');
	if (!cleaned) return null;
	const parts = cleaned.split('.');
	if (parts.length < 1 || parts.length > 3) return null;

	const nums: [number, number, number] = [0, 0, 0];
	for (let i = 0; i < parts.length; i++) {
		if (!/^\d+$/.test(parts[i])) return null;
		const val = Number(parts[i]);
		if (!Number.isSafeInteger(val) || val < 0) return null;
		nums[i] = val;
	}
	return nums;
}

export function isVersionNewer(latest: string, current: string): boolean {
	const a = parseVersionTriple(latest);
	const b = parseVersionTriple(current);
	if (!a || !b) return false;
	for (let i = 0; i < 3; i++) {
		if (a[i] !== b[i]) return a[i] > b[i];
	}
	return false;
}

export function parseTagFromRedirectUrl(location: string): string | null {
	const marker = '/releases/tag/';
	const idx = location.indexOf(marker);
	if (idx === -1) return null;
	const tail = location.slice(idx + marker.length);
	const end = tail.search(/[/?#]/);
	const tag = (end === -1 ? tail : tail.slice(0, end)).trim();
	return parseVersionTriple(tag) ? tag : null;
}

export function parseSha256Sums(content: string): Map<string, string> {
	const map = new Map<string, string>();
	for (const rawLine of content.replace(/\r\n/g, '\n').split('\n')) {
		const line = rawLine.trim();
		if (!line || line.startsWith('#')) continue;
		const match = /^([a-fA-F0-9]{64})\s+\*?(.+)$/.exec(line);
		if (!match) continue;
		const hash = match[1].toLowerCase();
		const filename = match[2].trim().replace(/^\.\//, '');
		if (filename) map.set(filename, hash);
	}
	return map;
}
