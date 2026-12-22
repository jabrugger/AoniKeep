import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

describe('CSP configuration', () => {
	it('does not hardcode an unhashed Content-Security-Policy meta tag in src/app.html', () => {
		const appHtml = fs.readFileSync(path.resolve('src/app.html'), 'utf8');
		expect(appHtml).not.toMatch(/http-equiv\s*=\s*["']Content-Security-Policy["']/i);
	});

	it('configures SvelteKit hash-mode CSP with Tauri IPC allowed in vite.config.js', () => {
		const viteConfig = fs.readFileSync(path.resolve('vite.config.js'), 'utf8');
		expect(viteConfig).toMatch(/csp\s*:\s*\{/);
		expect(viteConfig).toMatch(/mode\s*:\s*['"]hash['"]/);
		expect(viteConfig).toContain("'ipc:'");
		expect(viteConfig).toContain("'http://ipc.localhost'");
	});
});
