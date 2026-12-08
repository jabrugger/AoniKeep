import type { UserConfig } from 'vite';
import { defineConfig, mergeConfig } from 'vitest/config';

import viteConfig from './vite.config.js';

const base = (await (viteConfig as unknown as (env: unknown) => Promise<UserConfig>)({
	command: 'serve',
	mode: 'test',
})) as UserConfig;

export default mergeConfig(
	base,
	defineConfig({
		test: {
			include: ['src/**/*.test.ts'],
			environment: 'jsdom',
			execArgv: ['--no-experimental-webstorage'],
		},
		resolve: {
			conditions: ['browser'],
		},
	}),
);
