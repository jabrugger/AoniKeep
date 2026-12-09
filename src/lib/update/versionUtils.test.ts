import { describe, expect, it } from 'vitest';
import {
	isVersionNewer,
	parseSha256Sums,
	parseTagFromRedirectUrl,
	parseVersionTriple,
} from './versionUtils.js';

describe('update versionUtils (Chucao-style updater)', () => {
	it('parses semver triples with or without leading v and compares accurately', () => {
		expect(parseVersionTriple('v0.2.10')).toEqual([0, 2, 10]);
		expect(parseVersionTriple('1.4')).toEqual([1, 4, 0]);
		expect(parseVersionTriple('v1.2.3-beta')).toBeNull();
		expect(parseVersionTriple('invalid')).toBeNull();

		expect(isVersionNewer('v0.2.0', '0.1.0')).toBe(true);
		expect(isVersionNewer('v0.1.10', '0.1.2')).toBe(true);
		expect(isVersionNewer('v0.1.0', '0.1.0')).toBe(false);
		expect(isVersionNewer('v0.0.9', '0.1.0')).toBe(false);
	});

	it('extracts release tag from GitHub /releases/latest redirect Location header', () => {
		expect(
			parseTagFromRedirectUrl('https://github.com/jabrugger/AoniKeep/releases/tag/v0.2.0'),
		).toBe('v0.2.0');
		expect(
			parseTagFromRedirectUrl('https://github.com/jabrugger/AoniKeep/releases/tag/v1.0.3?foo=1'),
		).toBe('v1.0.3');
		expect(parseTagFromRedirectUrl('https://github.com/jabrugger/AoniKeep/releases')).toBeNull();
	});

	it('parses SHA256SUMS.txt manifests cleanly', () => {
		const manifest = `
# Checksums
aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa  AoniKeep_0.2.0_x64-setup.exe
BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB *./AoniKeep_0.2.0_x64_es-ES.msi
invalid-line
`;
		const map = parseSha256Sums(manifest);
		expect(map.get('AoniKeep_0.2.0_x64-setup.exe')).toBe('a'.repeat(64));
		expect(map.get('AoniKeep_0.2.0_x64_es-ES.msi')).toBe('b'.repeat(64));
		expect(map.size).toBe(2);
	});
});
