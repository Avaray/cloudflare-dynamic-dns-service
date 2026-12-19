import { test, expect, describe, afterEach, beforeEach } from 'bun:test';
import { readFileSync } from 'node:fs';
import { detectRuntime, isNewer, actionRequiresConfig, pidLooksLikeCdds, getScriptPath, FALLBACK_VERSION, maskSecretValue, isSecretConfigKey, parseConfigSetPairs, systemdEscapePath, buildSystemdUnitContent } from './cli';

describe('detectRuntime', () => {
	let originalBun: string | undefined;
	let originalDeno: any;
	let originalEnvSudoUser: string | undefined;
	let originalExecPath: string;

	beforeEach(() => {
		originalBun = process.versions.bun;
		originalDeno = (globalThis as any).Deno;
		originalEnvSudoUser = process.env.SUDO_USER;
		originalExecPath = process.execPath;
	});

	afterEach(() => {
		if (originalBun === undefined) {
			delete (process.versions as any).bun;
		} else {
			(process.versions as any).bun = originalBun;
		}

		if (originalDeno === undefined) {
			delete (globalThis as any).Deno;
		} else {
			(globalThis as any).Deno = originalDeno;
		}

		if (originalEnvSudoUser === undefined) {
			delete process.env.SUDO_USER;
		} else {
			process.env.SUDO_USER = originalEnvSudoUser;
		}

		Object.defineProperty(process, 'execPath', { value: originalExecPath, writable: true, configurable: true });
	});

	test('detects Node.js runtime correctly', () => {
		delete (process.versions as any).bun;
		delete (globalThis as any).Deno;
		Object.defineProperty(process, 'execPath', { value: '/usr/local/bin/node', writable: true, configurable: true });

		const rt = detectRuntime();
		expect(rt.engine).toBe('node');
		expect(rt.fullCommand).toBe('/usr/bin/env node');
		expect(rt.servicePrefix).toBe('/usr/bin/env node');
	});

	test('detects Bun runtime correctly', () => {
		(process.versions as any).bun = '1.0.0';
		delete (globalThis as any).Deno;
		Object.defineProperty(process, 'execPath', { value: '/home/user/.bun/bin/bun', writable: true, configurable: true });

		const rt = detectRuntime();
		expect(rt.engine).toBe('bun');
		expect(rt.fullCommand).toBe('/home/user/.bun/bin/bun');
	});

	test('detects Deno runtime correctly', () => {
		delete (process.versions as any).bun;
		(globalThis as any).Deno = { version: '1.37.0' };
		Object.defineProperty(process, 'execPath', { value: '/home/user/.deno/bin/deno', writable: true, configurable: true });

		const rt = detectRuntime();
		expect(rt.engine).toBe('deno');
		expect(rt.serviceArgs).toBe('run -A');
		expect(rt.fullCommand).toBe('/home/user/.deno/bin/deno run -A');
	});

	test('detects sudo environment', () => {
		process.env.SUDO_USER = 'john';
		const rt = detectRuntime();
		expect(rt.isSudo).toBe(true);
		expect(rt.sudoUser).toBe('john');
	});
});

describe('isNewer', () => {
	test('returns false when versions are equal', () => {
		expect(isNewer('1.12.1', '1.12.1')).toBe(false);
		expect(isNewer('1.13.0', '1.13.0')).toBe(false);
	});

	test('returns false when local version is newer than remote (dev ahead of npm)', () => {
		expect(isNewer('1.12.1', '1.13.0')).toBe(false);
		expect(isNewer('1.0.0', '2.0.0')).toBe(false);
	});

	test('returns true when remote version is newer (update available)', () => {
		expect(isNewer('1.13.0', '1.12.1')).toBe(true);
		expect(isNewer('2.0.0', '1.99.99')).toBe(true);
		expect(isNewer('1.12.2', '1.12.1')).toBe(true);
	});

	test('handles v-prefix correctly', () => {
		expect(isNewer('v1.13.0', '1.12.1')).toBe(true);
		expect(isNewer('1.12.1', 'v1.13.0')).toBe(false);
	});

	test('compares patch correctly', () => {
		expect(isNewer('1.12.2', '1.12.1')).toBe(true);
		expect(isNewer('1.12.1', '1.12.2')).toBe(false);
		expect(isNewer('1.12.10', '1.12.9')).toBe(true);
	});

	test('handles prerelease suffixes', () => {
		expect(isNewer('1.13.0', '1.13.0-beta.1')).toBe(true);
		expect(isNewer('1.13.0-beta.1', '1.13.0')).toBe(false);
		expect(isNewer('1.13.0-beta.2', '1.13.0-beta.1')).toBe(true);
		expect(isNewer('1.13.0-beta.1', '1.13.0-beta.2')).toBe(false);
	});
});

describe('actionRequiresConfig', () => {
	test('systemd stop/remove/start work without a local config', () => {
		expect(actionRequiresConfig('systemd', 'pause')).toBe(false);
		expect(actionRequiresConfig('systemd', 'remove')).toBe(false);
		expect(actionRequiresConfig('systemd', 'resume')).toBe(false);
		expect(actionRequiresConfig('systemd', 'install')).toBe(true);
		expect(actionRequiresConfig('systemd', 'reload')).toBe(true);
	});

	test('other managers follow the same rule', () => {
		expect(actionRequiresConfig('pm2', 'pause')).toBe(false);
		expect(actionRequiresConfig('pm2', 'remove')).toBe(false);
		expect(actionRequiresConfig('pm2', 'save')).toBe(false);
		expect(actionRequiresConfig('pm2', 'resume')).toBe(false);
		expect(actionRequiresConfig('pm2', 'install')).toBe(true);
		expect(actionRequiresConfig('taskscheduler', 'pause')).toBe(false);
		expect(actionRequiresConfig('taskscheduler', 'reload')).toBe(false);
		expect(actionRequiresConfig('taskscheduler', 'install')).toBe(true);
		expect(actionRequiresConfig('launchd', 'stop')).toBe(false);
		expect(actionRequiresConfig('launchd', 'start')).toBe(false);
		expect(actionRequiresConfig('launchd', 'remove')).toBe(false);
		expect(actionRequiresConfig('launchd', 'install')).toBe(true);
	});
});

describe('pidLooksLikeCdds', () => {
	test('recognizes CDDS command lines and rejects recycled PIDs', () => {
		expect(pidLooksLikeCdds('/usr/bin/node /home/u/dist/cli.js start')).toBe(true);
		expect(pidLooksLikeCdds('bun run /home/u/cli.ts start')).toBe(true);
		expect(pidLooksLikeCdds('/usr/bin/sleep 100')).toBe(false);
		expect(pidLooksLikeCdds('/usr/bin/python3 server.py')).toBe(false);
	});
	test('unreadable cmdline (non-Linux / permissions) does not block', () => {
		expect(pidLooksLikeCdds(null)).toBe(true);
	});
});

describe('config command helpers', () => {
	test('maskSecretValue keeps only the last 4 characters', () => {
		expect(maskSecretValue('supersecrettoken1234')).toBe('••••1234');
		expect(maskSecretValue('ab')).toBe('••••');
		expect(maskSecretValue('')).toBe('');
	});

	test('secret keys are recognized case-insensitively', () => {
		expect(isSecretConfigKey('CDDS_API_KEY')).toBe(true);
		expect(isSecretConfigKey('cdds_healthcheck_url')).toBe(true);
		expect(isSecretConfigKey('CDDS_LOG_ENDPOINT')).toBe(true);
		expect(isSecretConfigKey('CDDS_TTL')).toBe(false);
	});

	test("parseConfigSetPairs parses KEY=VALUE with '=' in values", () => {
		expect(parseConfigSetPairs(['CDDS_TTL=300', 'CDDS_DISCORD_MESSAGE_FORMAT=a=b=c'])).toEqual([
			['CDDS_TTL', '300'],
			['CDDS_DISCORD_MESSAGE_FORMAT', 'a=b=c'],
		]);
		expect(parseConfigSetPairs(['cdds_ttl=60'])).toEqual([['CDDS_TTL', '60']]);
	});

	test('parseConfigSetPairs rejects malformed and foreign keys', () => {
		expect(() => parseConfigSetPairs(['CDDS_TTL'])).toThrow('KEY=VALUE');
		expect(() => parseConfigSetPairs(['FOO=bar'])).toThrow('CDDS_*');
		expect(() => parseConfigSetPairs(['=value'])).toThrow('KEY=VALUE');
	});
});

describe('misc regressions', () => {
	test('getScriptPath returns a decoded path without %20', () => {
		const p = getScriptPath();
		expect(p).not.toContain('%20');
		expect(p.endsWith('cli.ts') || p.endsWith('cli.js')).toBe(true);
	});

	test('systemdEscapePath leaves plain paths untouched (no quotes)', () => {
		expect(systemdEscapePath('/root')).toBe('/root');
		expect(systemdEscapePath('/home/dav/cdds')).toBe('/home/dav/cdds');
	});

	test('systemdEscapePath escapes spaces and % for bare-path settings', () => {
		expect(systemdEscapePath('/home/dav/My Dir/cdds')).toBe('/home/dav/My\\x20Dir/cdds');
		expect(systemdEscapePath('/home/dav/100%dir')).toBe('/home/dav/100%%dir');
	});

	test('buildSystemdUnitContent writes bare escaped paths (no quoted WorkingDirectory)', () => {
		const unit = buildSystemdUnitContent({
			serviceName: 'cloudflare-dynamic-dns-service',
			projectPath: '/home/dav/My Dir',
			execStart: '"bun" "/x/cli.js" "start" "--env" "/home/dav/My Dir/.env"',
			envPath: '/home/dav/My Dir/.env',
			pathEnv: '/usr/bin:/bin',
			writeDirs: ['/home/dav/My Dir'],
		});
		expect(unit).toContain('WorkingDirectory=/home/dav/My\\x20Dir\n');
		expect(unit).toContain('ReadWritePaths=/home/dav/My\\x20Dir\n');
		expect(unit).not.toContain('WorkingDirectory="');
		expect(unit).not.toContain('StandardOutput=syslog');
		expect(unit).toContain('ExecStart="bun" "/x/cli.js" "start" "--env" "/home/dav/My Dir/.env"\n');
	});

	test('FALLBACK_VERSION matches package.json (bump both together)', () => {
		const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'));
		expect(FALLBACK_VERSION).toBe(pkg.version);
	});
});
