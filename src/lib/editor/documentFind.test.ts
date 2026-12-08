import { describe, expect, it } from 'vitest';
import { buildSearchPattern } from './documentFind.js';

describe('documentFind pattern builder', () => {
	it('builds case-insensitive literal regex by default', () => {
		const re = buildSearchPattern({ query: 'foo.bar', matchCase: false, wholeWord: false });
		expect(re).not.toBeNull();
		expect('FOO.BAR'.match(re!)).toHaveLength(1);
		expect('fooXbar'.match(re!)).toBeNull();
	});

	it('respects matchCase and wholeWord', () => {
		const re = buildSearchPattern({ query: 'Note', matchCase: true, wholeWord: true });
		expect('A Note here'.match(re!)).toHaveLength(1);
		expect('A note here'.match(re!)).toBeNull();
		expect('Notebook'.match(re!)).toBeNull();
	});

	it('supports regex mode and returns null on invalid regex', () => {
		const re = buildSearchPattern({
			query: 'v\\d+\\.\\d+',
			matchCase: false,
			wholeWord: false,
			useRegex: true,
		});
		expect('Release v2.5 ready'.match(re!)).toEqual(['v2.5']);

		const bad = buildSearchPattern({
			query: '(unclosed',
			matchCase: false,
			wholeWord: false,
			useRegex: true,
		});
		expect(bad).toBeNull();
	});
});
