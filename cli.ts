#!/usr/bin/env node
import process from 'process';
import { execFileSync, spawn } from 'child_process';
import { promises as fsPromises } from 'node:fs';
import { appendFileSync, writeFileSync, unlinkSync, existsSync, readFileSync, realpathSync, openSync, readSync, closeSync, fstatSync, statSync, readlinkSync } from 'fs';
import { fileURLToPath } from 'node:url';
import { resolve, dirname, join } from 'path';
import { tmpdir } from 'os';

/** Run a command with an argv array — no shell, so paths with spaces/quotes cannot break or inject. */
const runFile = (cmd: string, args: string[], options: any = {}) => {
	return execFileSync(cmd, args, { windowsHide: true, timeout: 30000, ...options });
};
import * as readline from 'readline';

import { startDaemon, getConfig, CloudflareDDNS } from './main.ts';
import { validateConfig, buildConfig, parseEnvText, detectApiKeyType, resolveApiKeyType, getEnvPath, getLogDir, writeConfigFileAtomic, formatTimestamp, pidLooksLikeCdds, isCddsProcess, readProcessCmdline, parseLogCategories, LOG_CATEGORIES, configPathFromCmdline, buildEndpointPayload, detectEndpointKind, getInstalledVersion, normalizeVersion, parseVersionOutput, readDaemonState, readLastSeenVersion, writeLastSeenVersion, shortCommitHash, readGitHead, writeGitHead, clearGitHead, readLastNotifiedUpdate, writeLastNotifiedUpdate, detectPreferredRuntime, type CloudflareConfig } from './config.ts';

export { pidLooksLikeCdds, isCddsProcess };

const isWindows = process.platform === 'win32';

// Early --env, --debug and --dev detection
{
	const envIdx = process.argv.findIndex((a) => a === '--env' || a === '-e');
	if (envIdx !== -1 && process.argv[envIdx + 1]) {
		process.env.CDDS_ENV_PATH = resolve(process.argv[envIdx + 1]);
	}

	const debugIdx = process.argv.findIndex((a) => a === '--debug' || a === '-d');
	if (debugIdx !== -1) {
		process.env.CDDS_DEBUG = 'true';
	}

	const devIdx = process.argv.findIndex((a) => a === '--dev');
	if (devIdx !== -1) {
		process.env.CDDS_DEV_MODE = 'true';
	}
}

export const debugLog = (msg: string | Error) => {
	if (process.env.CDDS_DEBUG === 'true') {
		const text = msg instanceof Error ? msg.stack || msg.message : msg;
		console.log(`\x1b[90m[DEBUG] ${text}\x1b[0m`);
	}
};

// (.env loading lives in config.ts; main.ts already applied --env + loadDotEnv
// while being imported above, and getEnvPath/getLogDir are evaluated at call time.)

// Lazy getter — evaluated at call time so CDDS_LOGS_DIR is always respected
const getPidFile = () => resolve(getLogDir(), 'cdds.pid');

/** Best-effort config file path of a running daemon process: --env in its cmdline, then CDDS_ENV_PATH in its environment, then ./.env in its working directory (Linux /proc). */
const resolveDaemonConfigPath = (pid: number): string | null => {
	let cwd: string | null = null;
	try {
		cwd = readlinkSync(`/proc/${pid}/cwd`);
	} catch {}
	const base = cwd ?? process.cwd();
	const fromCmdline = configPathFromCmdline(readProcessCmdline(pid));
	if (fromCmdline) return resolve(base, fromCmdline);
	try {
		const entry = readFileSync(`/proc/${pid}/environ`, 'utf8')
			.split('\0')
			.find((e) => e.startsWith('CDDS_ENV_PATH='));
		if (entry) return resolve(base, entry.slice('CDDS_ENV_PATH='.length));
	} catch {}
	if (cwd) return resolve(cwd, '.env');
	return null;
};

export interface RuntimeInfo {
	engine: 'node' | 'bun' | 'deno';
	execPath: string;
	servicePrefix: string;
	serviceArgs: string;
	fullCommand: string;
	commandTokens: string[];
	isSudo: boolean;
	sudoUser: string | null;
}

export function detectRuntime(): RuntimeInfo {
	const isSudo = !!process.env.SUDO_USER;
	const sudoUser = process.env.SUDO_USER || null;

	let engine: 'node' | 'bun' | 'deno' = 'node';
	if (typeof process.versions.bun !== 'undefined') {
		engine = 'bun';
	} else if (typeof (globalThis as any).Deno !== 'undefined') {
		engine = 'deno';
	}

	let execPath = process.execPath;
	try {
		execPath = realpathSync(execPath);
	} catch (e) {
		// Ignore if realpath fails
	}

	if (engine === 'deno' && !execPath) execPath = 'deno';

	let servicePrefix = '';
	let serviceArgs = '';
	let fullCommand = execPath;
	let commandTokens: string[] = [execPath];

	if (engine === 'node') {
		servicePrefix = '/usr/bin/env node';
		fullCommand = servicePrefix;
		commandTokens = ['/usr/bin/env', 'node'];
	} else if (engine === 'deno') {
		serviceArgs = 'run -A';
		fullCommand = `${execPath} ${serviceArgs}`;
		commandTokens = [execPath, 'run', '-A'];
	} else if (engine === 'bun') {
		if (execPath.includes('node') || execPath.endsWith('node.exe')) {
			try {
				execPath = runFile(isWindows ? 'where' : 'which', ['bun'], { encoding: 'utf8' })
					.toString()
					.trim()
					.split('\n')[0]
					.trim();
			} catch {
				execPath = 'bun';
			}
		}
		fullCommand = execPath;
		commandTokens = [execPath];
	}

	return { engine, execPath, servicePrefix, serviceArgs, fullCommand, commandTokens, isSudo, sudoUser };
}

export const parseVer = (v: string) =>
	v
		.replace(/^v/, '')
		.split('-')[0]
		.split('.')
		.map((p) => parseInt(p, 10) || 0);

const parseVerFull = (v: string) => {
	const [core, ...preParts] = v.replace(/^v/, '').split('-');
	return { core: core.split('.').map((p) => parseInt(p, 10) || 0), pre: preParts.join('-').split('.').filter(Boolean) };
};

/** True when version `a` is newer than `b`. Handles prerelease suffixes (a release outranks its prereleases). */
export const isNewer = (a: string, b: string): boolean => {
	const va = parseVerFull(a);
	const vb = parseVerFull(b);
	for (let i = 0; i < 3; i++) {
		const x = va.core[i] ?? 0;
		const y = vb.core[i] ?? 0;
		if (x !== y) return x > y;
	}
	if (va.pre.length === 0 && vb.pre.length > 0) return true;
	if (va.pre.length > 0 && vb.pre.length === 0) return false;
	for (let i = 0; i < Math.max(va.pre.length, vb.pre.length); i++) {
		const x = va.pre[i];
		const y = vb.pre[i];
		if (x === undefined) return false;
		if (y === undefined) return true;
		const xn = /^\d+$/.test(x) ? Number(x) : null;
		const yn = /^\d+$/.test(y) ? Number(y) : null;
		if (xn !== null && yn !== null) {
			if (xn !== yn) return xn > yn;
		} else if (xn !== null)
			return false; // numeric identifiers rank below alphanumeric
		else if (yn !== null) return true;
		else if (x !== y) return x > y;
	}
	return false;
};

/** This module's on-disk path, decoded (handles spaces and Windows drive letters via fileURLToPath). */
export const getScriptPath = (): string => {
	try {
		return fileURLToPath(import.meta.url);
	} catch {
		return process.argv[1];
	}
};

export const xmlEscape = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');

/** Quote one token for a systemd ExecStart line. */
export const systemdQuote = (s: string): string => `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;

/** Escape a path for systemd settings that take bare paths (WorkingDirectory, ReadWritePaths). Quotes are not accepted there (they become part of the path and fail verification as "not absolute"); spaces are written as \x20 and % as %% (specifier escaping). */
export const systemdEscapePath = (s: string): string => s.replace(/%/g, '%%').replace(/ /g, '\\x20');

/** Build the systemd unit file content. ExecStart tokens arrive pre-quoted via systemdQuote; bare paths go through systemdEscapePath. */
export function buildSystemdUnitContent(opts: { serviceName: string; projectPath: string; execStart: string; envPath: string; pathEnv: string; writeDirs: string[] }): string {
	return `[Unit]
Description=Cloudflare Dynamic DNS Service
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=root
WorkingDirectory=${systemdEscapePath(opts.projectPath)}
ExecStart=${opts.execStart}
Restart=on-failure
RestartSec=10
Environment=${systemdQuote(`PATH=${opts.pathEnv}`)}
Environment=${systemdQuote(`CDDS_ENV_PATH=${opts.envPath}`)}
Environment=${systemdQuote('CDDS_SYSTEMD_MODE=true')}
SyslogIdentifier=${opts.serviceName}
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ReadWritePaths=${opts.writeDirs.map(systemdEscapePath).join(' ')}

[Install]
WantedBy=multi-user.target
`;
}

// (pidLooksLikeCdds / isCddsProcess / readProcessCmdline live in config.ts)

export const FALLBACK_VERSION = '1.25.0';

/** Read the version from the package.json next to dist/ (installed layout) or the repo root (dev). */
export async function getPackageVersion(): Promise<string> {
	return getInstalledVersion(import.meta.url, FALLBACK_VERSION);
}

/** Dev mode (--dev / CDDS_DEV_MODE): updates track the latest git commit instead of the newest npm release. */
export const isDevMode = (): boolean => process.env.CDDS_DEV_MODE === 'true';

/** Install root of the running code: the folder containing package.json (parent of dist/ in the installed layout, the script folder in a source checkout). */
export const getInstallRoot = (): string => {
	const scriptDir = dirname(fileURLToPath(import.meta.url));
	return existsSync(join(scriptDir, 'package.json')) ? scriptDir : dirname(scriptDir);
};

/** Full commit SHA of the running code: from .git in a source checkout, else the git-head marker left by the last dev update. */
export const getLocalGitSha = (): string | null => {
	const root = getInstallRoot();
	if (existsSync(join(root, '.git'))) {
		try {
			const out = runFile('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 10000 })
				.toString()
				.trim()
				.toLowerCase();
			if (/^[0-9a-f]{40}$/.test(out)) return out;
		} catch {}
	}
	return readGitHead();
};

/** Version string for display: plain semver normally; in dev mode with a known commit, semver plus short lowercase hash (build metadata). */
export const getDisplayVersion = async (): Promise<string> => {
	const base = await getPackageVersion();
	if (!isDevMode()) return base;
	const short = shortCommitHash(getLocalGitSha() ?? '');
	return short ? `${base}+${short}` : base;
};

/**
 * Which service-manager actions genuinely need a valid .env configuration.
 * Stop/remove (and starting an already-installed service) must work even when
 * the user launched the CLI without a config in the current directory.
 */
export function actionRequiresConfig(manager: string, action: string): boolean {
	switch (manager) {
		case 'systemd':
		case 'launchd':
			return action === 'install' || action === 'reload';
		case 'pm2':
			return action === 'install' || action === 'reload';
		case 'taskscheduler':
			return action === 'install';
		default:
			return true;
	}
}

const fileExists = async (path: string) => {
	try {
		await fsPromises.access(path);
		return true;
	} catch {
		return false;
	}
};

const logMessage = (msg: string) => {
	const line = `[${formatTimestamp()}] ${msg}\n`;
	try {
		appendFileSync(resolve(getLogDir(), 'cli-manager.log'), line);
	} catch (e) {}
};

// Console UI Helpers (Zero Dependencies)
const clearScreen = () => {
	process.stdout.write('\x1Bc');
};

/** Navigation rejection carrying the field's current value so the wizard can commit it (as if Enter was pressed) before jumping. */
const navError = (direction: 'BACK' | 'FORWARD', value: string): Error & { value: string } => {
	const e: any = new Error(direction);
	e.value = value;
	return e;
};

/** Human label for a detected endpoint kind, or null for an empty value. */
const endpointKindLabel = (url: string): string | null => {
	if (!url.trim()) return null;
	switch (detectEndpointKind(url)) {
		case 'discord':
			return 'Discord';
		case 'slack':
			return 'Slack';
		case 'telegram':
			return 'Telegram';
		case 'googlechat':
			return 'Google Chat';
		case 'ifttt':
			return 'IFTTT';
		default:
			return 'Generic';
	}
};

const textPrompt = (question: string, defaultValue: string = '', allowSaveAction: boolean = false, secret: boolean = false, detectEndpointKindLabel: boolean = false): Promise<string> => {
	return new Promise((resolve, reject) => {
		let currentDefault = defaultValue;
		const originalDefault = defaultValue;
		// Masked-input state, kept outside startMasked so that reveal/hide
		// restarts preserve whatever was already typed.
		let maskedValue = '';
		let revealed = false;
		let lastKindLabel: string | null = null;

		const render = () => {
			process.stdout.write('\x1B[2J\x1B[0;0H');
			const titleColor = allowSaveAction ? '\x1b[37m\x1b[1m' : '\x1b[36m\x1b[1m';
			const kindLabel = detectEndpointKindLabel ? endpointKindLabel(maskedValue || currentDefault) : null;
			lastKindLabel = kindLabel;
			console.log(`${titleColor}${question}${kindLabel ? ` (${kindLabel})` : ''}\x1b[0m`);
			// Single hint line: reset only when a default exists to reset to,
			// clear only when there is a value to clear.
			const hints = ['Enter confirm'];
			if (allowSaveAction) {
				hints.push('Ctrl+←/→ back/next');
				if (originalDefault) hints.push('Ctrl+R reset');
			}
			if (currentDefault || (secret && maskedValue.length > 0)) hints.push('Ctrl+D clear');
			if (allowSaveAction) hints.push('Ctrl+S save');
			if (secret && process.stdin.isTTY) hints.push(revealed ? 'Ctrl+H hide' : 'Ctrl+H reveal');
			console.log(`\x1b[90m(${hints.join('  |  ')})\x1b[0m`);
			console.log();
			if (secret) {
				console.log(`\x1b[90mCurrent value:\x1b[0m ${currentDefault ? `\x1b[33m${revealed ? currentDefault : '•••••••• (hidden)'}\x1b[0m` : `\x1b[90m(empty)\x1b[0m`}`);
			} else if (currentDefault) {
				console.log(`\x1b[90mCurrent value:\x1b[0m \x1b[33m${currentDefault}\x1b[0m`);
			} else {
				console.log(`\x1b[90mCurrent value: \x1b[90m(empty)\x1b[0m`);
			}
			console.log();
		};

		// Masked input for secrets: raw-mode reader that echoes bullets, never the value.
		const startMasked = () => {
			const prefix = `\x1b[32m❯\x1b[0m `;
			process.stdout.write(prefix + (revealed ? maskedValue : '•'.repeat(maskedValue.length)));
			const cleanupMasked = () => {
				if (process.stdin.isTTY) process.stdin.setRawMode(false);
				process.stdin.removeListener('keypress', onKey);
				process.stdin.pause();
				process.stdout.write('\n');
			};
			// Live endpoint-kind header: when typing changes the detected kind
			// (e.g. a Discord URL becomes recognizable), rewrite only the title
			// line in place (5 lines above the input) — no prompt restart, so
			// buffered/pasted keystrokes are never lost in a listener gap.
			const maybeRedrawKindInPlace = (): boolean => {
				if (!detectEndpointKindLabel) return false;
				const now = endpointKindLabel(maskedValue || currentDefault);
				if (now === lastKindLabel) return false;
				lastKindLabel = now;
				const titleColor = allowSaveAction ? '\x1b[37m\x1b[1m' : '\x1b[36m\x1b[1m';
				const col = 2 + maskedValue.length;
				process.stdout.write(`\x1b[5A\r\x1b[2K${titleColor}${question}${now ? ` (${now})` : ''}\x1b[0m\r\x1b[5B\x1b[${col}C`);
				return true;
			};
			const onKey = (str: string, key: any) => {
				if (!key) return;
				if (key.ctrl && key.name === 'c') {
					cleanupMasked();
					process.exit(130);
				}
				if (allowSaveAction && key.ctrl && key.name === 's') {
					cleanupMasked();
					reject(new Error('SAVE_AND_RETURN'));
					return;
				}
				if (allowSaveAction && key.ctrl && key.name === 'left') {
					cleanupMasked();
					reject(navError('BACK', maskedValue.trim() || currentDefault));
					return;
				}
				if (allowSaveAction && key.ctrl && key.name === 'right') {
					cleanupMasked();
					reject(navError('FORWARD', maskedValue.trim() || currentDefault));
					return;
				}
				if (allowSaveAction && key.ctrl && key.name === 'r') {
					// Reset this field to its default value (undoes typing and Ctrl+D clears).
					currentDefault = originalDefault;
					maskedValue = '';
					revealed = false;
					cleanupMasked();
					setImmediate(startPrompt);
					return;
				}
				if (key.ctrl && key.name === 'd') {
					if (currentDefault) {
						// Clearing a pre-filled secret must also drop the stored
						// default (and re-render as "(empty)"), like the plain
						// prompts do — otherwise Enter silently restores it and
						// the header keeps showing "(hidden)" for an empty value.
						currentDefault = '';
						maskedValue = '';
						cleanupMasked();
						setImmediate(startPrompt);
					} else {
						maskedValue = '';
						process.stdout.write(`\r\x1b[2K${prefix}`);
					}
					return;
				}
				if (key.sequence === '\b' || key.sequence === '\x1b[104;5u' || (key.ctrl && key.name === 'h')) {
					// Ctrl+H: legacy terminals send 0x08 (readline reports it as name
					// "backspace", distinguished from the Backspace key 0x7f by
					// sequence); Kitty-protocol terminals send CSI-u ESC[104;5u,
					// which readline leaves undecoded. Toggle reveal/hide and
					// re-render (typed text is preserved).
					revealed = !revealed;
					cleanupMasked();
					setImmediate(startPrompt);
					return;
				}
				if (key.name === 'return' || key.name === 'enter') {
					cleanupMasked();
					resolve(maskedValue.trim() || currentDefault);
					return;
				}
				if ((key.name === 'backspace' || key.name === 'delete') && maskedValue.length > 0) {
					maskedValue = maskedValue.slice(0, -1);
					process.stdout.write('\b \b');
					if (maybeRedrawKindInPlace()) return;
					return;
				}
				if (str && str.length === 1 && !key.ctrl && !key.meta && str >= ' ') {
					maskedValue += str;
					process.stdout.write(revealed ? str : '•');
					maybeRedrawKindInPlace();
				}
			};
			if (process.stdin.isTTY) process.stdin.setRawMode(true);
			process.stdin.resume();
			readline.emitKeypressEvents(process.stdin);
			process.stdin.on('keypress', onKey);
		};

		const startPrompt = () => {
			render();
			if (secret && process.stdin.isTTY) {
				startMasked();
				return;
			}
			const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
			rl.on('SIGINT', () => {
				process.stdin.removeListener('keypress', onKeyPress);
				process.exit(130);
			});

			const onKeyPress = (str: string, key: any) => {
				if (!key) return;
				if (allowSaveAction && key.ctrl && key.name === 's') {
					process.stdin.removeListener('keypress', onKeyPress);
					rl.close();
					reject(new Error('SAVE_AND_RETURN'));
				} else if (allowSaveAction && key.ctrl && key.name === 'left') {
					const navValue = rl.line?.trim() || currentDefault;
					process.stdin.removeListener('keypress', onKeyPress);
					rl.close();
					reject(navError('BACK', navValue));
				} else if (allowSaveAction && key.ctrl && key.name === 'right') {
					const navValue = rl.line?.trim() || currentDefault;
					process.stdin.removeListener('keypress', onKeyPress);
					rl.close();
					reject(navError('FORWARD', navValue));
				} else if (allowSaveAction && key.ctrl && key.name === 'r') {
					// Reset this field to its default value (discards typed input).
					process.stdin.removeListener('keypress', onKeyPress);
					rl.close();
					currentDefault = originalDefault;
					setImmediate(startPrompt);
				} else if (currentDefault && key.ctrl && key.name === 'd') {
					process.stdin.removeListener('keypress', onKeyPress);
					rl.close();
					currentDefault = '';
					setImmediate(startPrompt);
				}
			};
			process.stdin.on('keypress', onKeyPress);

			rl.question(`\x1b[32m❯\x1b[0m `, (answer) => {
				process.stdin.removeListener('keypress', onKeyPress);
				rl.close();
				if (answer.trim().toLowerCase() === '!clear') {
					currentDefault = '';
					setImmediate(startPrompt);
				} else {
					resolve(answer.trim() || currentDefault);
				}
			});
		};

		startPrompt();
	});
};

type SelectItem = { label: string; value: string; disabled?: boolean; dim?: boolean };
const selectPrompt = (question: string, items: SelectItem[], defaultIndex: number = 0, allowSaveAction: boolean = false, onReset?: () => void, opts?: { hideJumpHint?: boolean; skipInitialClear?: boolean }, onToggleAll?: () => void): Promise<string> => {
	return new Promise((resolve, reject) => {
		// If the default index lands on a disabled item, find the first enabled one
		const firstEnabled = items.findIndex((item) => !item.disabled);
		let selectedIndex = items[defaultIndex]?.disabled ? (firstEnabled >= 0 ? firstEnabled : 0) : defaultIndex;
		const initialIndex = selectedIndex;
		let rl: readline.Interface | null = null;
		let cursorHidden = false;
		const showCursor = () => {
			if (cursorHidden) {
				cursorHidden = false;
				try {
					process.stdout.write('\x1b[?25h');
				} catch {}
			}
		};
		const onTerminate = () => {
			showCursor();
			process.exit(143);
		};

		let hasRendered = false;
		let renderScheduled = false;
		const renderMenu = () => {
			const titleColor = allowSaveAction ? '\x1b[37m\x1b[1m' : '\x1b[36m\x1b[1m';
			// Single hint line at the top: every entry only when currently available.
			const hints = ['↑↓ navigate', 'Enter/Space select'];
			if (allowSaveAction) {
				if (!opts?.hideJumpHint) hints.push('Ctrl+←/→ back/next');
				if (selectedIndex !== initialIndex) hints.push('Ctrl+R reset');
				if (onToggleAll) hints.push('Ctrl+T toggle all');
				hints.push('Ctrl+S save');
			}
			const lines = [`${titleColor}${question}\x1b[0m`, `\x1b[90m(${hints.join('  |  ')})\x1b[0m`, ''];
			items.forEach((item, index) => {
				if (item.disabled) {
					// Dark gray — visually unavailable but readable
					lines.push(`  \x1b[90m${item.label}\x1b[0m`);
				} else if (index === selectedIndex) {
					lines.push(`\x1b[92m❯ ${item.label}\x1b[0m`);
				} else if (item.dim) {
					// Dimmed but still selectable (e.g. a category toggled OFF).
					lines.push(`  \x1b[90m${item.label}\x1b[0m`);
				} else {
					lines.push(`  ${item.label}`);
				}
			});
			// First render clears the screen; later renders redraw in place
			// (home + lines + clear-to-end) so arrow moves don't flicker and
			// the caret doesn't jump to the top-left on every keypress.
			const prefix = hasRendered || opts?.skipInitialClear ? '\x1B[H' : '\x1B[2J\x1B[0;0H';
			process.stdout.write(prefix + lines.join('\r\n') + '\r\n\x1B[J');
			hasRendered = true;
		};
		// Coalesce bursts of keypresses (held arrow key) into one repaint.
		const scheduleRender = () => {
			if (renderScheduled) return;
			renderScheduled = true;
			queueMicrotask(() => {
				renderScheduled = false;
				renderMenu();
			});
		};

		const moveCursor = (direction: 1 | -1) => {
			let next = selectedIndex;
			const len = items.length;
			for (let i = 1; i <= len; i++) {
				const candidate = (selectedIndex + direction * i + len) % len;
				if (!items[candidate].disabled) {
					next = candidate;
					break;
				}
			}
			selectedIndex = next;
		};

		const onKeyPress = (str: string, key: any) => {
			if (!key) return;
			if (allowSaveAction && key.ctrl && key.name === 's') {
				cleanup();
				reject(new Error('SAVE_AND_RETURN'));
			} else if (allowSaveAction && key.ctrl && key.name === 'left') {
				cleanup();
				reject(navError('BACK', items[selectedIndex].value));
			} else if (allowSaveAction && key.ctrl && key.name === 'right') {
				cleanup();
				reject(navError('FORWARD', items[selectedIndex].value));
			} else if (allowSaveAction && key.ctrl && key.name === 'r') {
				// Reset selection to the prompt's initial (default) item; onReset
				// lets callers with extra state (log categories) restore that too.
				selectedIndex = initialIndex;
				onReset?.();
				scheduleRender();
			} else if (onToggleAll && key.ctrl && key.name === 't') {
				// Caller-owned bulk action (log category toggle-all): flip the
				// underlying set, then re-render with refreshed labels/dimming.
				onToggleAll();
				scheduleRender();
			} else if (key.name === 'up') {
				moveCursor(-1);
				scheduleRender();
			} else if (key.name === 'down') {
				moveCursor(1);
				scheduleRender();
			} else if (key.name === 'return' || key.name === 'enter' || key.name === 'space') {
				if (items[selectedIndex].disabled) return; // safety guard
				const selectedValue = items[selectedIndex].value;
				cleanup();
				// Flush any buffered input to prevent Enter leaking into the next prompt
				setImmediate(() => resolve(selectedValue));
			} else if (key.ctrl && key.name === 'c') {
				cleanup();
				process.exit(0);
			}
		};

		const cleanup = () => {
			if (process.stdin.isTTY) process.stdin.setRawMode(false);
			process.stdin.removeListener('keypress', onKeyPress);
			process.stdin.pause();
			process.removeListener('SIGTERM', onTerminate);
			process.removeListener('SIGHUP', onTerminate);
			showCursor();
			if (rl) rl.close();
		};

		if (process.stdin.isTTY) {
			process.stdin.setRawMode(true);
			// Hide the terminal caret in lists (it has no meaning there and
			// would sit parked at the bottom); restored on every exit path,
			// including SIGTERM/SIGHUP via onTerminate.
			cursorHidden = true;
			process.stdout.write('\x1b[?25l');
			process.once('SIGTERM', onTerminate);
			process.once('SIGHUP', onTerminate);
			process.stdin.resume();
			readline.emitKeypressEvents(process.stdin);
			process.stdin.on('keypress', onKeyPress);
		} else {
			// Fallback if not TTY
			rl = readline.createInterface({ input: process.stdin, output: process.stdout });
			console.log(question);
			if (allowSaveAction) console.log(`(Type '!save' to save immediately and return)`);
			items.forEach((item, i) => console.log(`${i + 1}. ${item.label}${item.disabled ? ' (unavailable)' : ''}`));
			rl.question('Select option number: ', (answer) => {
				if (allowSaveAction && answer.trim().toLowerCase() === '!save') {
					cleanup();
					reject(new Error('SAVE_AND_RETURN'));
					return;
				}
				const idx = parseInt(answer, 10) - 1;
				cleanup();
				resolve(items[idx] && !items[idx].disabled ? items[idx].value : items[firstEnabled >= 0 ? firstEnabled : 0].value);
			});
			return;
		}

		renderMenu();
	});
};

const pausePrompt = async (ms: number = 1500) => {
	return new Promise<void>((resolve) => setTimeout(resolve, ms));
};

/** Wait for a single Enter or ESC keypress in raw mode. Used after an invalid
 * save: Enter = jump back into the wizard to fix values, ESC = bail to the menu. */
const waitForEnterOrEscape = async (message: string): Promise<'enter' | 'escape'> => {
	console.log(message);
	if (!process.stdin.isTTY) {
		await new Promise<void>((resolve) => {
			process.stdin.resume();
			const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
			rl.on('close', () => resolve());
			rl.question('', () => {
				rl.close();
				resolve();
			});
		});
		return 'enter';
	}
	return new Promise<'enter' | 'escape'>((resolve) => {
		const cleanup = () => {
			process.stdin.setRawMode(false);
			process.stdin.removeListener('keypress', onKey);
			process.stdin.pause();
			process.stdout.write('\n');
		};
		const onKey = (_str: string, key: any) => {
			if (!key) return;
			if (key.name === 'return' || key.name === 'enter') {
				cleanup();
				resolve('enter');
			} else if (key.name === 'escape') {
				cleanup();
				resolve('escape');
			} else if (key.ctrl && key.name === 'c') {
				cleanup();
				process.exit(130);
			}
		};
		process.stdin.setRawMode(true);
		process.stdin.resume();
		readline.emitKeypressEvents(process.stdin);
		process.stdin.on('keypress', onKey);
	});
};

/** Block until Enter so menu views showing output stay readable. Deliberately
 * does not go through selectPrompt: its full-screen render would erase the
 * output the user is supposed to read. */
const pressEnterToReturn = async (): Promise<void> => {
	await new Promise<void>((resolve) => {
		process.stdin.resume();
		const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
		rl.on('close', () => resolve());
		rl.question('\nPress Enter to return to main menu...', () => {
			rl.close();
			resolve();
		});
	});
};

// Check if the current process has Windows Administrator privileges
const isAdmin = (): boolean => {
	if (!isWindows) return false;
	try {
		runFile('net', ['session'], { stdio: 'ignore' });
		return true;
	} catch {
		return false;
	}
};
const _isAdmin = isWindows ? isAdmin() : false;
const _isRoot = !isWindows ? (process.getuid ? process.getuid() === 0 : false) : false;

// Parsing logic lives in config.ts so the CLI and the daemon always agree.
const parseEnv = async (): Promise<CloudflareConfig | null> => {
	try {
		const envPath = getEnvPath();
		if (!(await fileExists(envPath))) return null;
		const env = parseEnvText(await fsPromises.readFile(envPath, 'utf8'));
		if (!Object.keys(env).some((k) => k.startsWith('CDDS_'))) return null; // Ignore .env files that don't belong to CDDS
		const cfg = buildConfig(env, false);
		// buildConfig substitutes placeholders for missing keys; for a partial
		// file the CLI should see the real (possibly empty) values instead.
		if (!env.CDDS_API_KEY) cfg.apiKey = '';
		if (!env.CDDS_EMAIL) cfg.email = '';
		if (!env.CDDS_TARGETS) cfg.targets = [];
		return cfg;
	} catch (e) {
		return null;
	}
};

// --- WIZARD ---
const runEnvWizard = async (initialConfig: CloudflareConfig | null) => {
	const envPath = getEnvPath();
	let existingLines: string[] = [];
	const existingVars: Record<string, string> = {};
	try {
		const text = await fsPromises.readFile(envPath, 'utf8');
		const lines = text.split(/\r?\n/);
		for (const line of lines) {
			if (!line.trim().startsWith('CDDS_')) {
				existingLines.push(line);
			} else {
				const match = line.match(/^(?:export\s+)?(CDDS_[A-Z_]+)=(.*)$/);
				if (match) existingVars[match[1]] = match[2];
			}
		}
		while (existingLines.length > 0 && existingLines[existingLines.length - 1].trim() === '') {
			existingLines.pop();
		}
	} catch {}

	let apiKey = existingVars['CDDS_API_KEY'] || initialConfig?.apiKey || '';
	let apiKeyTypeChoice = (existingVars['CDDS_API_KEY_TYPE'] || 'auto').toLowerCase();
	let email = existingVars['CDDS_EMAIL'] || initialConfig?.email || '';
	let targets = existingVars['CDDS_TARGETS'] || initialConfig?.targets.join(', ') || '';
	let zoneId = existingVars['CDDS_ZONE_ID'] || initialConfig?.zoneId || '';
	let ttl = existingVars['CDDS_TTL'] || initialConfig?.ttl?.toString() || '60';
	let interval = existingVars['CDDS_CHECK_INTERVAL'] || initialConfig?.checkIntervalMinutes?.toString() || '5';
	let ipType = existingVars['CDDS_IP_TYPE'] || initialConfig?.ipType || 'ipv4';
	let proxied = existingVars['CDDS_PROXIED'] || (initialConfig?.proxied ? 'true' : 'false');
	let logConsole = existingVars['CDDS_LOG_CONSOLE'] || (initialConfig?.logConsole === false ? 'false' : 'true');
	let logFile = existingVars['CDDS_LOG_FILE'] || 'false';
	let logEndpoint = existingVars['CDDS_LOG_ENDPOINT'] || initialConfig?.logEndpoint || 'false';
	// Each sink has its own category toggles. The global list (with legacy
	// CDDS_LOG_LEVEL folded in by buildConfig) is the default for sinks
	// without their own list; everything defaults to all enabled.
	const globalCategories = parseLogCategories(existingVars['CDDS_LOG_CATEGORIES']) ?? initialConfig?.logCategories;
	const sinkCategorySet = (varName: string, configured?: readonly string[]): Set<string> => new Set<string>(parseLogCategories(existingVars[varName]) ?? configured ?? globalCategories ?? [...LOG_CATEGORIES]);
	let consoleCategoriesEnabled = sinkCategorySet('CDDS_LOG_CONSOLE_CATEGORIES', initialConfig?.logConsoleCategories);
	let fileCategoriesEnabled = sinkCategorySet('CDDS_LOG_FILE_CATEGORIES', initialConfig?.logFileCategories);
	let discordUsername = existingVars['CDDS_DISCORD_USERNAME'] || initialConfig?.discordUsername || 'Cloudflare DDNS';
	let discordMessageFormat = existingVars['CDDS_DISCORD_MESSAGE_FORMAT'] || initialConfig?.discordMessageFormat || '[{timestamp}] **[{level}]** {message}';

	// Log endpoints (1..N). The primary uses the legacy unsuffixed variables;
	// additional ones are indexed (CDDS_LOG_ENDPOINT_2, _3, ...).
	type WizardEndpoint = { url: string; categories: Set<string>; discordUsername: string; discordMessageFormat: string };
	const buildInitialEndpoints = (): WizardEndpoint[] => {
		const configured = initialConfig?.logEndpoints ?? [];
		const indexed = Object.keys(existingVars)
			.map((k) => /^CDDS_LOG_ENDPOINT_(\d+)$/.exec(k)?.[1])
			.filter((v): v is string => Boolean(v))
			.map(Number);
		const total = Math.max(configured.length, ...indexed, logEndpoint !== 'false' ? 1 : 0);
		if (total === 0) {
			return [{ url: '', categories: sinkCategorySet('CDDS_LOG_ENDPOINT_CATEGORIES', initialConfig?.logEndpointCategories), discordUsername, discordMessageFormat }];
		}
		const list: WizardEndpoint[] = [];
		for (let n = 1; n <= total; n++) {
			const cfg = configured[n - 1];
			const catVar = n === 1 ? 'CDDS_LOG_ENDPOINT_CATEGORIES' : `CDDS_LOG_ENDPOINT_${n}_CATEGORIES`;
			list.push({
				url: n === 1 ? (logEndpoint === 'false' ? '' : logEndpoint) : existingVars[`CDDS_LOG_ENDPOINT_${n}`] || cfg?.url || '',
				categories: sinkCategorySet(catVar, cfg?.categories),
				discordUsername: n === 1 ? discordUsername : existingVars[`CDDS_LOG_ENDPOINT_${n}_DISCORD_USERNAME`] || cfg?.discordUsername || 'Cloudflare DDNS',
				discordMessageFormat: n === 1 ? discordMessageFormat : existingVars[`CDDS_LOG_ENDPOINT_${n}_DISCORD_MESSAGE_FORMAT`] || cfg?.discordMessageFormat || '[{timestamp}] **[{level}]** {message}',
			});
		}
		return list;
	};
	let endpointsState: WizardEndpoint[] = buildInitialEndpoints();

	let systemdMode = existingVars['CDDS_SYSTEMD_MODE'] || process.env.CDDS_SYSTEMD_MODE || 'false';
	let logFormat = existingVars['CDDS_LOG_FORMAT'] || initialConfig?.logFormat || 'text';
	let logMaxLines = existingVars['CDDS_LOG_MAX_LINES'] || initialConfig?.logMaxLines?.toString() || '1000';
	let debugMode = existingVars['CDDS_DEBUG'] || process.env.CDDS_DEBUG || 'false';

	type WizardStep = {
		condition?: () => boolean;
		action: () => Promise<void>;
		onSkip?: () => void;
		// Apply the value carried by a Ctrl+Left/Right jump, as if Enter was pressed.
		commitNav?: (value: string) => void;
	};

	// Master logging switch state: on when any sink is enabled in the
	// existing config (fresh configs default the console sink on).
	let masterLogs = logConsole === 'true' || logFile !== 'false' || logEndpoint !== 'false' ? 'true' : 'false';

	const CATEGORY_LABELS: Record<string, string> = { startup: 'Startup', scheduled: 'Scheduled checks', ip_lookup: 'IP lookup', ip_change: 'IP address changes', zone_discovery: 'Zone discovery', dns_records: 'DNS records listing', dns_updates: 'DNS updates', duplicates: 'Duplicate cleanup', verification: 'Propagation verification', errors: 'Errors' };

	// Toggle list for one sink's categories. "Done" stays first (above the
	// toggles) so finishing the list is always one Enter from the top. When
	// cloneFrom is given (additional log endpoints), a "Use from previous"
	// item sits right under Done and copies that endpoint's category set.
	const promptCategoryToggles = async (title: string, current: Set<string>, cloneFrom?: Set<string>): Promise<Set<string>> => {
		let enabled = new Set(current);
		let cursor = 0;
		let iteration = 0;
		const offset = cloneFrom ? 2 : 1;
		for (;;) {
			const options: Array<{ label: string; value: string; dim?: boolean }> = [{ label: 'Done', value: '__done' }, ...(cloneFrom ? [{ label: 'Use from previous', value: '__clone_prev__' }] : []), ...LOG_CATEGORIES.map((c) => ({ label: `${CATEGORY_LABELS[c]} [${enabled.has(c) ? 'ON' : 'OFF'}]`, value: c, dim: !enabled.has(c) }))];
			const refreshLabels = () => {
				LOG_CATEGORIES.forEach((c, i) => {
					options[i + offset].label = `${CATEGORY_LABELS[c]} [${enabled.has(c) ? 'ON' : 'OFF'}]`;
					options[i + offset].dim = !enabled.has(c);
				});
			};
			let choice: string;
			try {
				choice = await selectPrompt(
					`${title}: toggle categories ON/OFF, then Done`,
					options,
					cursor,
					true,
					() => {
						// Ctrl+R: restore the defaults — every category on.
						enabled = new Set(LOG_CATEGORIES);
						refreshLabels();
					},
					{ skipInitialClear: iteration > 0 },
					() => {
						// Ctrl+T: toggle all — everything on → all off, otherwise all on.
						const allOn = LOG_CATEGORIES.every((c) => enabled.has(c));
						LOG_CATEGORIES.forEach((c) => (allOn ? enabled.delete(c) : enabled.add(c)));
						refreshLabels();
					},
				);
			} catch (e: any) {
				// Ctrl+Left/Right jump: the field's current value is the toggle
				// set as displayed (Enter/Space are the toggle actions, a jump
				// must not flip the highlighted item again). Hand the set to
				// the step's commitNav (encoded comma-joined).
				if (e.message === 'BACK' || e.message === 'FORWARD') {
					if (e.message === 'FORWARD' && e.value === '__done') return enabled;
					throw navError(e.message, [...enabled].join(','));
				}
				throw e;
			}
			iteration++;
			if (choice === '__done') break;
			if (choice === '__clone_prev__' && cloneFrom) {
				// Copy the previous endpoint's categories; toggles stay available for tweaks.
				enabled = new Set(cloneFrom);
				cursor = 1;
				continue;
			}
			if (enabled.has(choice)) enabled.delete(choice);
			else enabled.add(choice);
			cursor = LOG_CATEGORIES.indexOf(choice as (typeof LOG_CATEGORIES)[number]) + offset;
		}
		return enabled;
	};

	const steps: WizardStep[] = [
		{
			action: async () => {
				apiKey = await textPrompt('Cloudflare API Key / Token:', apiKey, true, true);
			},
			commitNav: (v) => {
				apiKey = v;
			},
		},
		{
			action: async () => {
				apiKeyTypeChoice = await selectPrompt(
					'API key type:',
					[
						{ label: 'Auto-detect (recommended)', value: 'auto' },
						{ label: 'Scoped API token', value: 'token' },
						{ label: 'Global API key (requires email)', value: 'key' },
					],
					apiKeyTypeChoice === 'token' ? 1 : apiKeyTypeChoice === 'key' ? 2 : 0,
					true,
				);
			},
			commitNav: (v) => {
				apiKeyTypeChoice = v;
			},
		},
		{
			condition: () => resolveApiKeyType(apiKey, apiKeyTypeChoice) === 'key',
			action: async () => {
				email = await textPrompt('Cloudflare Email (required for Global API Key):', email, true);
			},
			commitNav: (v) => {
				email = v;
			},
			onSkip: () => {
				email = '';
			},
		},
		{
			action: async () => {
				targets = await textPrompt('Targets (comma separated, e.g. sub.domain.com):', targets, true);
			},
			commitNav: (v) => {
				targets = v;
			},
		},
		{
			action: async () => {
				zoneId = await textPrompt('Zone ID (Optional, leave empty for auto-discover):', zoneId, true);
			},
			commitNav: (v) => {
				zoneId = v;
			},
		},
		{
			action: async () => {
				ttl = await textPrompt('TTL in seconds:', ttl, true);
			},
			commitNav: (v) => {
				ttl = v;
			},
		},
		{
			action: async () => {
				interval = await textPrompt('Check interval in minutes:', interval, true);
			},
			commitNav: (v) => {
				interval = v;
			},
		},
		{
			action: async () => {
				ipType = (await selectPrompt(
					'IP Type to update:',
					[
						{ label: 'IPv4 (A)', value: 'ipv4' },
						{ label: 'IPv6 (AAAA)', value: 'ipv6' },
						{ label: 'Both (A + AAAA)', value: 'both' },
					],
					ipType === 'both' ? 2 : ipType === 'ipv6' ? 1 : 0,
					true,
				)) as any;
			},
			commitNav: (v) => {
				ipType = v as any;
			},
		},
		{
			action: async () => {
				proxied = await selectPrompt(
					'Enable Cloudflare Proxy (Orange Cloud)?\n\x1b[93mWarning: enabling the proxy may cause problems connecting via SSH — Cloudflare does not forward arbitrary TCP services (such as SSH) to the origin, so SSH to this hostname may break or behave unexpectedly.\x1b[0m',
					[
						{ label: 'Yes', value: 'true' },
						{ label: 'No', value: 'false' },
					],
					proxied === 'false' ? 1 : 0,
					true,
				);
			},
			commitNav: (v) => {
				proxied = v;
			},
		},
		{
			action: async () => {
				masterLogs = await selectPrompt(
					'Do you want to enable logging?',
					[
						{ label: 'Yes', value: 'true' },
						{ label: 'No', value: 'false' },
					],
					masterLogs === 'true' ? 0 : 1,
					true,
				);
			},
			commitNav: (v) => {
				masterLogs = v;
			},
		},
		{
			condition: () => masterLogs === 'true',
			action: async () => {
				logConsole = await selectPrompt(
					'Output logs to console?',
					[
						{ label: 'Yes', value: 'true' },
						{ label: 'No', value: 'false' },
					],
					logConsole === 'true' ? 0 : 1,
					true,
				);
			},
			commitNav: (v) => {
				logConsole = v;
			},
			onSkip: () => {
				// Master switch off: nothing logs anywhere downstream.
				logConsole = 'false';
				logFile = 'false';
				logEndpoint = 'false';
			},
		},
		{
			condition: () => masterLogs === 'true' && logConsole === 'true',
			action: async () => {
				consoleCategoriesEnabled = await promptCategoryToggles('Console log categories', consoleCategoriesEnabled);
			},
			commitNav: (v) => {
				consoleCategoriesEnabled = new Set(v ? v.split(',').filter(Boolean) : []);
			},
		},
		{
			condition: () => masterLogs === 'true',
			action: async () => {
				logFile = await selectPrompt(
					'Save logs to a file (cdds.log)?',
					[
						{ label: 'Yes', value: 'true' },
						{ label: 'No', value: 'false' },
					],
					logFile === 'true' ? 0 : 1,
					true,
				);
			},
			commitNav: (v) => {
				logFile = v;
			},
		},
		{
			condition: () => masterLogs === 'true' && logFile !== 'false',
			action: async () => {
				fileCategoriesEnabled = await promptCategoryToggles('File log categories', fileCategoriesEnabled);
			},
			commitNav: (v) => {
				fileCategoriesEnabled = new Set(v ? v.split(',').filter(Boolean) : []);
			},
		},
		{
			// Endpoints are one composite step: URL + categories (+ Discord
			// options) per endpoint, looping while the user adds more. A
			// Ctrl+Arrow jump out of any sub-prompt commits the whole
			// endpoints state (JSON) via commitNav below.
			condition: () => masterLogs === 'true',
			action: async () => {
				try {
					for (let idx = 0; ; idx++) {
						const ep = endpointsState[idx] ?? (endpointsState[idx] = { url: '', categories: sinkCategorySet('CDDS_LOG_ENDPOINT_CATEGORIES'), discordUsername: 'Cloudflare DDNS', discordMessageFormat: '[{timestamp}] **[{level}]** {message}' });
						ep.url = await textPrompt('Send logs to HTTP Endpoint URL (leave empty to disable):', ep.url, true, true, true);
						if (!ep.url) {
							if (idx === 0) endpointsState = [];
							else endpointsState.length = idx;
							break;
						}
						const kindLabel = endpointKindLabel(ep.url);
						ep.categories = await promptCategoryToggles(`Endpoint ${idx + 1}${kindLabel ? ` (${kindLabel})` : ''} log categories`, ep.categories, idx > 0 ? endpointsState[idx - 1].categories : undefined);
						if (ep.url.includes('discord.com/api/webhooks')) {
							ep.discordUsername = await textPrompt('Discord bot username:', ep.discordUsername, true);
							ep.discordMessageFormat = await textPrompt('Discord message format (variables: {level}, {tag}, {timestamp}, {message}):', ep.discordMessageFormat, true);
						}
						const more = await selectPrompt(
							'Add another log endpoint?',
							[
								{ label: 'Yes, add another endpoint', value: 'yes' },
								{ label: 'No, done', value: 'no' },
							],
							1,
							true,
						);
						if (more !== 'yes') break;
					}
				} catch (e: any) {
					if (e.message === 'BACK' || e.message === 'FORWARD') throw navError(e.message, JSON.stringify(endpointsState.map((ep) => ({ ...ep, categories: [...ep.categories] }))));
					throw e;
				}
			},
			commitNav: (v) => {
				try {
					const parsed = JSON.parse(v);
					if (Array.isArray(parsed)) endpointsState = parsed.map((ep: any) => ({ url: ep.url ?? '', categories: new Set(ep.categories ?? []), discordUsername: ep.discordUsername ?? 'Cloudflare DDNS', discordMessageFormat: ep.discordMessageFormat ?? '[{timestamp}] **[{level}]** {message}' }));
				} catch {}
			},
			onSkip: () => {
				endpointsState = [];
			},
		},
		{
			action: async () => {
				systemdMode = await selectPrompt(
					'Enable Systemd Mode (disable file logging if journald is active)?',
					[
						{ label: 'Yes', value: 'true' },
						{ label: 'No', value: 'false' },
					],
					systemdMode === 'true' ? 0 : 1,
					true,
				);
			},
			commitNav: (v) => {
				systemdMode = v;
			},
		},
		{
			action: async () => {
				logFormat = await selectPrompt(
					'Log format:',
					[
						{ label: 'Text', value: 'text' },
						{ label: 'JSON', value: 'json' },
					],
					logFormat === 'json' ? 1 : 0,
					true,
				);
			},
			commitNav: (v) => {
				logFormat = v;
			},
		},
		{
			action: async () => {
				logMaxLines = await textPrompt('Max log entries kept in the log file:', logMaxLines, true);
			},
			commitNav: (v) => {
				logMaxLines = v;
			},
		},
		{
			action: async () => {
				debugMode = await selectPrompt(
					'Enable CDDS_DEBUG permanently?',
					[
						{ label: 'Yes', value: 'true' },
						{ label: 'No', value: 'false' },
					],
					debugMode === 'true' ? 0 : 1,
					true,
				);
			},
			commitNav: (v) => {
				debugMode = v;
			},
		},
	];

	let currentStep = 0;
	let direction = 1;

	try {
		while (currentStep >= 0 && currentStep < steps.length) {
			const step = steps[currentStep];
			if (step.condition && !step.condition()) {
				if (step.onSkip) step.onSkip();
				currentStep += direction;

				// Handle going backwards out of bounds (shouldn't happen since first step is unconditional, but just in case)
				if (currentStep < 0) currentStep = 0;
				continue;
			}

			try {
				await step.action();
				direction = 1;
				currentStep++;
			} catch (e: any) {
				if (e.message === 'BACK' || e.message === 'FORWARD') {
					// Commit the jumped-from field's current value (as if Enter
					// was pressed) before moving, so navigation never loses input.
					if (typeof e.value === 'string') step.commitNav?.(e.value);
					if (e.message === 'BACK') {
						direction = -1;
						currentStep--;
						if (currentStep < 0) currentStep = 0;
					} else {
						direction = 1;
						currentStep++;
					}
				} else {
					throw e; // SAVE_AND_RETURN or other fatal errors
				}
			}
		}
	} catch (e: any) {
		if (e.message !== 'SAVE_AND_RETURN') {
			throw e;
		}
	}

	existingVars['CDDS_API_KEY'] = apiKey;
	if (apiKeyTypeChoice && apiKeyTypeChoice !== 'auto') existingVars['CDDS_API_KEY_TYPE'] = apiKeyTypeChoice;
	else delete existingVars['CDDS_API_KEY_TYPE'];
	if (email) existingVars['CDDS_EMAIL'] = email;
	else delete existingVars['CDDS_EMAIL'];
	existingVars['CDDS_TARGETS'] = targets;
	if (zoneId) existingVars['CDDS_ZONE_ID'] = zoneId;
	else delete existingVars['CDDS_ZONE_ID'];
	existingVars['CDDS_TTL'] = ttl;
	existingVars['CDDS_CHECK_INTERVAL'] = interval;
	existingVars['CDDS_IP_TYPE'] = ipType;
	existingVars['CDDS_PROXIED'] = proxied;
	existingVars['CDDS_LOG_CONSOLE'] = logConsole;
	existingVars['CDDS_LOG_FILE'] = logFile;
	// Log level is gone: per-sink category lists replace it (legacy level
	// values in hand-written files are folded into category defaults by
	// buildConfig on read).
	delete existingVars['CDDS_LOG_LEVEL'];
	delete existingVars['CDDS_LOG_ENDPOINT_LEVEL'];
	{
		const writeSinkCategories = (varName: string, enabled: Set<string>, sinkOn: boolean) => {
			if (!sinkOn) {
				delete existingVars[varName];
				return;
			}
			// Compare against the global list as persisted in the file (not the
			// in-memory legacy-mapped one), otherwise a migrated restriction
			// would be dropped instead of written to the sink variable.
			const persistedGlobal = parseLogCategories(existingVars['CDDS_LOG_CATEGORIES']);
			const globalList = LOG_CATEGORIES.filter((c) => (persistedGlobal ?? [...LOG_CATEGORIES]).includes(c));
			const chosen = LOG_CATEGORIES.filter((c) => enabled.has(c));
			if (chosen.join(',') === globalList.join(',')) delete existingVars[varName];
			else existingVars[varName] = chosen.join(',');
		};
		writeSinkCategories('CDDS_LOG_CONSOLE_CATEGORIES', consoleCategoriesEnabled, logConsole === 'true');
		writeSinkCategories('CDDS_LOG_FILE_CATEGORIES', fileCategoriesEnabled, logFile !== 'false');
		// Log endpoints: the primary uses the legacy unsuffixed variables,
		// additional endpoints are indexed (CDDS_LOG_ENDPOINT_2, _3, ...).
		// Stale endpoint keys are cleared first so dropped endpoints stay
		// dropped. Batch-seconds variables are env-only and left untouched.
		const endpointUrls = endpointsState.map((ep) => ({ ...ep, url: ep.url.trim() })).filter((ep) => ep.url);
		for (const key of Object.keys(existingVars)) {
			if (/^CDDS_LOG_ENDPOINT(_\d+)?(_CATEGORIES|_DISCORD_USERNAME|_DISCORD_MESSAGE_FORMAT)?$/.test(key)) delete existingVars[key];
		}
		delete existingVars['CDDS_DISCORD_USERNAME'];
		delete existingVars['CDDS_DISCORD_MESSAGE_FORMAT'];
		endpointUrls.forEach((ep, i) => {
			const suffix = i === 0 ? '' : `_${i + 1}`;
			existingVars[`CDDS_LOG_ENDPOINT${suffix}`] = ep.url;
			writeSinkCategories(`CDDS_LOG_ENDPOINT${suffix}_CATEGORIES`, ep.categories, true);
			if (ep.url.includes('discord.com/api/webhooks')) {
				existingVars[suffix ? `CDDS_LOG_ENDPOINT_${i + 1}_DISCORD_USERNAME` : 'CDDS_DISCORD_USERNAME'] = ep.discordUsername;
				existingVars[suffix ? `CDDS_LOG_ENDPOINT_${i + 1}_DISCORD_MESSAGE_FORMAT` : 'CDDS_DISCORD_MESSAGE_FORMAT'] = ep.discordMessageFormat;
			}
		});
	}

	existingVars['CDDS_SYSTEMD_MODE'] = systemdMode;
	existingVars['CDDS_LOG_FORMAT'] = logFormat;
	existingVars['CDDS_LOG_MAX_LINES'] = logMaxLines;
	existingVars['CDDS_DEBUG'] = debugMode;

	// Always persist what the user entered, even when it is not valid yet
	// (e.g. a required field left empty): losing a full wizard pass over one
	// missed field is worse than starting later from a fixable file.
	// Validation runs before the write only to capture the error — it blocks
	// the Install/Run actions below, never the save itself.
	let validationError: string | null = null;
	try {
		validateConfig(buildConfig(existingVars, false));
	} catch (e: any) {
		validationError = e.message;
	}

	let envContent = existingLines.length > 0 ? existingLines.join('\n') + '\n\n' : '';
	for (const [key, value] of Object.entries(existingVars)) {
		envContent += `${key}=${value}\n`;
	}

	try {
		await fsPromises.mkdir(dirname(envPath), { recursive: true });
		writeConfigFileAtomic(envPath, envContent);
		logMessage('Generated .env file via Wizard.');

		if (validationError) {
			console.log(`\x1b[93m\n⚠ Configuration saved, but it is invalid and the daemon will refuse to start: ${validationError}\x1b[0m`);
			console.log(`\x1b[90mYour entries were saved to ${envPath} so nothing is lost.\x1b[0m`);
			const key = await waitForEnterOrEscape('\nPress Enter to return to the configuration wizard and fix the values, or ESC to return to the main menu:');
			return key === 'enter' ? 'env' : 'menu';
		}

		let action: string;
		for (;;) {
			try {
				action = await selectPrompt(
					'Saved .env successfully! What do you want to do now?',
					[
						{ label: 'Return to main menu', value: 'menu' },
						{ label: 'Return to configuration', value: 'env' },
						{ label: 'Install as a service', value: 'install' },
						{ label: 'Run temporarily (built-in daemon)', value: 'daemon' },
					],
					0,
					true,
					undefined,
					{ hideJumpHint: true },
				);
				break;
			} catch (e: any) {
				// Ctrl+Left here silently jumps back into the wizard (e.g. after
				// Ctrl+Right skipped past the last field); no hint advertises it.
				if (e.message === 'BACK') return 'env';
				if (e.message === 'FORWARD') continue;
				if (e.message === 'SAVE_AND_RETURN') return 'menu';
				throw e;
			}
		}

		if (action === 'install') return 'install_prompt';
		if (action === 'daemon') return 'daemon';
		if (action === 'env') return 'env';
		return 'menu';
	} catch (e: any) {
		console.log(`\x1b[31m\nFailed to save configuration file: ${e.message}\x1b[0m`);
		console.log(`Please check if you have write permissions to: ${envPath}`);
		await pressEnterToReturn();
		return 'menu';
	}
};

// --- SERVICE MANAGERS ---
let _pm2Cmd: string | null = null;
// PM2 is offered only when `pm2` is on PATH. (Probing `npx pm2`/`bunx pm2`
// downloaded packages and stalled every CLI start, so it was removed.)
const isPM2Available = (): boolean => {
	if (_pm2Cmd) return true;
	try {
		runFile(isWindows ? 'where' : 'which', ['pm2'], { stdio: 'ignore', timeout: 5000 });
		_pm2Cmd = 'pm2';
		return true;
	} catch {}
	return false;
};

const runPm2 = (args: string[], options: any = {}) => runFile(_pm2Cmd || 'pm2', args, options);

const isSystemdAvailable = (): boolean => {
	if (isWindows) return false;
	try {
		runFile('systemctl', ['--version'], { stdio: 'ignore', timeout: 5000 });
		return true;
	} catch {
		return false;
	}
};

const isWindowsAdmin = (): boolean => {
	if (!isWindows) return false;
	try {
		runFile('net', ['session'], { stdio: 'ignore' });
		return true;
	} catch {
		return false;
	}
};

const checkConfigValid = async (): Promise<boolean> => {
	try {
		const cfg = await parseEnv();
		if (!cfg) return false;
		validateConfig(cfg);
		return true;
	} catch {
		return false;
	}
};

const TASK_NAME = 'Cloudflare-Dynamic-DNS-Service';

const runSystemdManager = async () => {
	const SERVICE_NAME = 'cloudflare-dynamic-dns-service';

	const getSystemdStatus = (): string => {
		try {
			const out = runFile('systemctl', ['show', '-p', 'LoadState', '-p', 'ActiveState', '-p', 'MainPID', SERVICE_NAME], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 }).toString();
			let loadState = '',
				activeState = '',
				mainPid = '';
			for (const line of out.split('\n')) {
				if (line.startsWith('LoadState=')) loadState = line.split('=')[1];
				if (line.startsWith('ActiveState=')) activeState = line.split('=')[1];
				if (line.startsWith('MainPID=')) mainPid = line.split('=')[1];
			}

			if (loadState === 'not-found') return 'Not Installed';
			if (activeState === 'active') return `Running (PID: ${mainPid !== '0' ? mainPid : '?'})`;
			if (activeState === 'failed') return 'Failed';
			if (activeState === 'inactive' || activeState === 'deactivating') return 'Stopped';
			return `Unknown (${activeState})`;
		} catch {
			return 'Not Installed';
		}
	};

	while (true) {
		const isConfigValid = await checkConfigValid();
		const disableMsg = !isConfigValid ? ' (requires valid configuration)' : '';

		const statusRaw = getSystemdStatus();
		const notInstalled = statusRaw === 'Not Installed';
		const isRunning = statusRaw.startsWith('Running');
		const isFailed = statusRaw === 'Failed';

		let statusColor = '\x1b[93m';
		if (isRunning) statusColor = '\x1b[32m';
		if (notInstalled || isFailed) statusColor = '\x1b[31m';

		const items = [...(notInstalled ? [{ label: `Install & Start Service (Systemd)${disableMsg}`, value: 'install', disabled: !isConfigValid }] : []), ...(!notInstalled && isRunning ? [{ label: `Reload (regenerate unit, restart with latest config)${disableMsg}`, value: 'reload', disabled: !isConfigValid }] : []), ...(!notInstalled && isRunning ? [{ label: 'Stop Service', value: 'pause' }] : []), ...(!notInstalled && !isRunning ? [{ label: 'Start Service', value: 'resume' }] : []), ...(!notInstalled ? [{ label: 'Uninstall / Remove Service', value: 'remove' }] : []), { label: 'View service file (.service)', value: 'view-unit' }, { label: 'Refresh Status', value: 'refresh' }, { label: 'Go Back', value: 'back' }];

		const action = await selectPrompt(`--- SYSTEMD MANAGER ---\nService: ${SERVICE_NAME}.service\nStatus: ${statusColor}${statusRaw}\x1b[0m`, items);

		if (action === 'back') break;
		if (action === 'refresh') continue;

		const computeServiceContent = (cfg: CloudflareConfig): string => {
			const projectPath = getLogDir();
			const rt = detectRuntime();
			const scriptPath = getScriptPath();
			const envPath = getEnvPath();
			const execStart = [...rt.commandTokens, scriptPath, 'start', '--env', envPath].map(systemdQuote).join(' ');
			const writeDirs = [projectPath];
			if (typeof cfg.logFile === 'string') {
				const logDirPath = dirname(resolve(projectPath, cfg.logFile));
				if (!writeDirs.includes(logDirPath)) writeDirs.push(logDirPath);
			}
			return buildSystemdUnitContent({ serviceName: SERVICE_NAME, projectPath, execStart, envPath, pathEnv: process.env.PATH || '', writeDirs });
		};

		// Read-only preview: available without root. Shows the installed unit
		// file when present, otherwise a preview of what would be generated
		// from the current configuration.
		if (action === 'view-unit') {
			const unitPath = `/etc/systemd/system/${SERVICE_NAME}.service`;
			try {
				if (existsSync(unitPath)) {
					console.log(`\x1b[36m\x1b[1m--- ${unitPath} (installed) ---\x1b[0m`);
					console.log((await fsPromises.readFile(unitPath, 'utf8')).trimEnd());
				} else {
					let preview: string | null = null;
					try {
						const cfg = await parseEnv();
						if (cfg) {
							validateConfig(cfg);
							preview = computeServiceContent(cfg);
						}
					} catch {}
					if (preview) {
						console.log(`\x1b[36m\x1b[1m--- ${SERVICE_NAME}.service (not installed — preview of the file that would be generated) ---\x1b[0m`);
						console.log(preview.trimEnd());
					} else {
						console.log('\x1b[93mService is not installed and there is no valid configuration to preview from. Run the configuration wizard first.\x1b[0m');
					}
				}
			} catch (e) {
				console.log(`\x1b[31mERROR: Failed to read the service file: ${e instanceof Error ? e.message : String(e)}\x1b[0m`);
			}
			await pressEnterToReturn();
			continue;
		}

		if (!_isRoot) {
			console.log('\x1b[31mERROR: Root privileges required! Please run CLI with sudo.\x1b[0m');
			await pausePrompt();
			continue;
		}

		try {
			// Stop/remove/start of an installed service must work without a local
			// .env (e.g. `sudo cdds` from a directory without one) — only actions
			// that (re)create the unit from the current config require it.
			let cfgForInstall: CloudflareConfig | null = null;
			if (actionRequiresConfig('systemd', action)) {
				const cfg = await parseEnv();
				if (!cfg) throw new Error('No .env file found. Please run the configuration wizard first.');
				validateConfig(cfg);
				cfgForInstall = cfg;
			}

			// Fresh unit content for install/reload (both require a valid config).
			// Reload rewrites the unit too, so a unit generated by an older
			// (broken) template gets repaired instead of failing every start.
			// Start also repairs the unit when a valid config is at hand, and
			// falls back to starting the existing unit unchanged otherwise
			// (starting must keep working without a local config).
			let serviceContent: string | null = null;
			if (cfgForInstall) {
				serviceContent = computeServiceContent(cfgForInstall);
			} else if (action === 'resume') {
				try {
					const cfg = await parseEnv();
					if (cfg) {
						validateConfig(cfg);
						serviceContent = computeServiceContent(cfg);
					}
				} catch {}
			}

			if (action === 'install') {
				// serviceContent is always set here: install requires a valid config above.
				await fsPromises.writeFile(`/etc/systemd/system/${SERVICE_NAME}.service`, serviceContent as string, 'utf8');
				runFile('systemctl', ['daemon-reload']);
				runFile('systemctl', ['enable', SERVICE_NAME]);
				runFile('systemctl', ['start', SERVICE_NAME]);
				console.log('\x1b[32mSUCCESS: Systemd Service installed and started successfully!\x1b[0m');
				logMessage(`Systemd: Installed and started ${SERVICE_NAME}.service`);
			} else if (action === 'pause') {
				runFile('systemctl', ['stop', SERVICE_NAME]);
				console.log('\x1b[32mSUCCESS: Systemd Service stopped.\x1b[0m');
				logMessage(`Systemd: Stopped ${SERVICE_NAME}`);
			} else if (action === 'resume') {
				if (serviceContent) {
					await fsPromises.writeFile(`/etc/systemd/system/${SERVICE_NAME}.service`, serviceContent, 'utf8');
					runFile('systemctl', ['daemon-reload']);
				}
				runFile('systemctl', ['start', SERVICE_NAME]);
				console.log('\x1b[32mSUCCESS: Systemd Service started.\x1b[0m');
				logMessage(`Systemd: Started ${SERVICE_NAME}`);
			} else if (action === 'reload') {
				if (serviceContent) {
					await fsPromises.writeFile(`/etc/systemd/system/${SERVICE_NAME}.service`, serviceContent, 'utf8');
					runFile('systemctl', ['daemon-reload']);
				}
				runFile('systemctl', ['restart', SERVICE_NAME]);
				console.log('\x1b[32mSUCCESS: Systemd Service reloaded successfully with latest .env.\x1b[0m');
				logMessage(`Systemd: Reloaded ${SERVICE_NAME}`);
			} else if (action === 'remove') {
				try {
					runFile('systemctl', ['stop', SERVICE_NAME]);
				} catch {}
				try {
					runFile('systemctl', ['disable', SERVICE_NAME]);
				} catch {}
				try {
					unlinkSync(`/etc/systemd/system/${SERVICE_NAME}.service`);
				} catch {}
				try {
					runFile('systemctl', ['daemon-reload']);
				} catch {}
				console.log('\x1b[32mSUCCESS: Systemd Service completely removed.\x1b[0m');
				logMessage(`Systemd: Removed ${SERVICE_NAME}`);
			}
		} catch (e: any) {
			console.log(`\x1b[31mERROR: ${e.message}\x1b[0m`);
		}
		await pausePrompt();
	}
};

const runPM2Manager = async () => {
	const PM2_SERVICE_NAME = 'Cloudflare-Dynamic-DNS-Service';

	// Query PM2 for our specific CDDS process
	interface PM2Process {
		name: string;
		pm_id: number;
		pm2_env: { status: string };
	}
	const getPM2Status = (): PM2Process | null => {
		try {
			const raw = runPm2(['jlist'], { encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'], timeout: 10000 }).toString();
			const list: PM2Process[] = JSON.parse(raw);
			return list.find((p) => p.name === PM2_SERVICE_NAME) || null;
		} catch (e: any) {
			if (e.message?.includes('EPERM') || e.stderr?.includes('EPERM')) {
				throw new Error(`EPERM: Cannot connect to PM2 daemon.\n\nThe PM2 daemon was started by a different process or user.\nRun \x1b[93m${_pm2Cmd || 'pm2'} kill\x1b[0m in your terminal and try again.`);
			}
			return null;
		}
	};

	while (true) {
		const isConfigValid = await checkConfigValid();
		const disableMsg = !isConfigValid ? ' (requires valid configuration)' : '';

		let primary: PM2Process | null = null;
		let pm2Error = '';

		try {
			primary = getPM2Status();
		} catch (e: any) {
			pm2Error = `\x1b[31m${e.message}\x1b[0m\n`;
		}

		const isOnline = primary?.pm2_env.status === 'online';
		const isStopped = primary && !isOnline;
		const notInstalled = !primary;

		// Status label
		let statusLabel: string;
		if (pm2Error) {
			statusLabel = '\x1b[31mError (cannot connect to PM2 daemon)\x1b[0m';
		} else if (notInstalled) {
			statusLabel = '\x1b[31mNot Installed\x1b[0m';
		} else {
			const statusColor = isOnline ? '\x1b[32m' : '\x1b[93m';
			statusLabel = `${statusColor}${primary!.pm2_env.status}\x1b[0m  [ID: ${primary!.pm_id}, Name: ${primary!.name}]`;
		}

		const items: { label: string; value: string; disabled?: boolean }[] = [...(notInstalled && !pm2Error ? [{ label: `Install & Start Service (PM2)${disableMsg}`, value: 'install', disabled: !isConfigValid }] : []), ...(!notInstalled && isOnline ? [{ label: `Reload (restart with latest config)${disableMsg}`, value: 'reload', disabled: !isConfigValid }] : []), ...(!notInstalled && isOnline ? [{ label: 'Stop Service', value: 'pause' }] : []), ...(!notInstalled && isStopped ? [{ label: 'Start Service', value: 'resume' }] : []), ...(!notInstalled ? [{ label: 'Uninstall / Remove Service', value: 'remove' }] : []), ...(!pm2Error ? [{ label: `Save Services (${_pm2Cmd || 'pm2'} save)`, value: 'save' }] : []), { label: 'Refresh Status', value: 'refresh' }, { label: 'Go Back', value: 'back' }];

		const action = await selectPrompt(`--- PM2 SERVICE MANAGER ---\nService: ${PM2_SERVICE_NAME}\n${pm2Error}Status: ${statusLabel}`, items);

		if (action === 'back') break;
		if (action === 'refresh') continue;

		try {
			if (actionRequiresConfig('pm2', action)) {
				const cfg = await parseEnv();
				if (!cfg) throw new Error('No .env file found. Please run the configuration wizard first.');
				validateConfig(cfg);
			}

			const targetName = primary?.name ?? PM2_SERVICE_NAME;
			// Values go through JSON.stringify so quotes/backslashes in paths can
			// never break out of the generated JS string literals.
			const buildPm2Content = (name: string) => {
				const rt = detectRuntime();
				const fwd = (p: string) => p.replace(/\\/g, '/');
				return `module.exports = {\n  apps: [\n    {\n      name: ${JSON.stringify(name)},\n      script: ${JSON.stringify(fwd(getScriptPath()))},\n      args: ${JSON.stringify(`start --env ${fwd(getEnvPath())}`)},\n      interpreter: ${JSON.stringify(fwd(rt.execPath))},\n      interpreter_args: ${JSON.stringify(rt.serviceArgs)},\n      instances: 1,\n      autorestart: true,\n      watch: false,\n      cwd: ${JSON.stringify(fwd(getLogDir()))},\n      max_memory_restart: "100M",\n      env: { NODE_ENV: "production", CDDS_ENV_PATH: ${JSON.stringify(fwd(getEnvPath()))} },\n    },\n  ],\n};\n`;
			};

			if (action === 'install') {
				const pm2ConfigPath = resolve(getLogDir(), 'pm2.config.cjs');
				await fsPromises.writeFile(pm2ConfigPath, buildPm2Content(PM2_SERVICE_NAME), 'utf8');
				runPm2(['start', pm2ConfigPath]);
				runPm2(['save']);
				console.log('\x1b[32mSUCCESS: PM2 Service installed and started successfully!\x1b[0m');
				logMessage(`PM2: Installed and started ${PM2_SERVICE_NAME}`);
			} else if (action === 'reload') {
				const pm2ConfigPath = resolve(getLogDir(), 'pm2.config.cjs');
				await fsPromises.writeFile(pm2ConfigPath, buildPm2Content(targetName), 'utf8');
				runPm2(['startOrReload', pm2ConfigPath]);
				runPm2(['save']);
				console.log('\x1b[32mSUCCESS: PM2 Service restarted and updated with latest config.\x1b[0m');
				logMessage(`PM2: Reloaded ${targetName}`);
			} else if (action === 'pause') {
				runPm2(['stop', targetName]);
				console.log('\x1b[32mSUCCESS: PM2 Service stopped.\x1b[0m');
				logMessage(`PM2: Stopped ${targetName}`);
			} else if (action === 'resume') {
				runPm2(['start', targetName]);
				console.log('\x1b[32mSUCCESS: PM2 Service started.\x1b[0m');
				logMessage(`PM2: Started ${targetName}`);
			} else if (action === 'save') {
				runPm2(['save']);
				console.log('\x1b[32mSUCCESS: PM2 Services saved (will restore on boot if pm2 startup is configured).\x1b[0m');
				logMessage(`PM2: Saved process list`);
			} else if (action === 'remove') {
				runPm2(['delete', targetName]);
				runPm2(['save']);
				console.log('\x1b[32mSUCCESS: PM2 Service removed.\x1b[0m');
				logMessage(`PM2: Removed ${targetName}`);
			}
		} catch (e: any) {
			const hint = e.message?.includes('EPERM') || e.stderr?.includes?.('EPERM') ? '\n\x1b[93mHint: Run \x1b[1mpm2 kill\x1b[0m\x1b[93m in your terminal to reset the PM2 daemon, then retry.\x1b[0m' : '';
			console.log(`\x1b[31mERROR: ${e.message}\x1b[0m${hint}`);
		}
		await pausePrompt();
	}
};

const runTaskSchedulerManager = async () => {
	while (true) {
		const isConfigValid = await checkConfigValid();
		const disableMsg = !isConfigValid ? ' (requires valid .env)' : '';

		let taskStatus = 'Unknown';
		try {
			const out = runFile('schtasks', ['/query', '/tn', TASK_NAME, '/fo', 'LIST'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 10000 }).toString();
			const statusMatch = out.match(/Status:\s+(.+)/i);
			taskStatus = statusMatch ? statusMatch[1].trim() : 'Unknown';
		} catch {
			taskStatus = 'Not Installed';
		}

		const notInstalled = taskStatus === 'Not Installed';
		const items = [...(notInstalled ? [{ label: `Install & Start Service (Task Scheduler)${disableMsg}`, value: 'install', disabled: !isConfigValid }] : []), ...(!notInstalled ? [{ label: 'Reload (restart with latest config)', value: 'reload' }] : []), ...(!notInstalled && taskStatus !== 'Disabled' ? [{ label: 'Stop Service', value: 'pause' }] : []), ...(!notInstalled && taskStatus !== 'Running' && taskStatus !== 'Ready' ? [{ label: 'Start Service', value: 'resume' }] : []), ...(!notInstalled ? [{ label: 'Uninstall / Remove Service', value: 'remove' }] : []), { label: 'Refresh Status', value: 'refresh' }, { label: 'Go Back', value: 'back' }];

		const statusColor = taskStatus === 'Not Installed' ? '\x1b[31m' : taskStatus === 'Disabled' ? '\x1b[93m' : '\x1b[32m';
		const action = await selectPrompt(`--- WINDOWS TASK SCHEDULER ---\nService: ${TASK_NAME}\nStatus: ${statusColor}${taskStatus}\x1b[0m`, items);

		if (action === 'back') break;
		if (action === 'refresh') continue;

		if (!isWindowsAdmin()) {
			console.log('\x1b[31mERROR: Administrator privileges required! Please run CLI as Administrator.\x1b[0m');
			await pausePrompt();
			continue;
		}

		try {
			if (actionRequiresConfig('taskscheduler', action)) {
				const cfg = await parseEnv();
				if (!cfg) throw new Error('No .env file found. Please run the configuration wizard first.');
				validateConfig(cfg);
			}

			if (action === 'install') {
				const rt = detectRuntime();
				const execPath = rt.execPath.replace(/\//g, '\\');
				const scriptPath = getScriptPath().replace(/\//g, '\\');
				const workDir = getLogDir().replace(/\//g, '\\');
				const envPath = getEnvPath().replace(/\//g, '\\');

				// Ask about startup trigger
				const triggerType = await selectPrompt('When should the service start?', [
					{ label: 'On system boot', value: 'boot' },
					{ label: 'On system boot with custom delay', value: 'boot-delay' },
					{ label: 'On user logon', value: 'logon' },
				]);

				let triggerXml: string;
				if (triggerType === 'boot') {
					triggerXml = `<BootTrigger>\n      <Enabled>true</Enabled>\n      <Delay>PT30S</Delay>\n    </BootTrigger>`;
				} else if (triggerType === 'boot-delay') {
					const delayRaw = await textPrompt('Delay after boot (in seconds):', '60');
					const delaySec = Math.max(1, parseInt(delayRaw) || 60);
					const mins = Math.floor(delaySec / 60);
					const secs = delaySec % 60;
					const iso = `PT${mins > 0 ? `${mins}M` : ''}${secs > 0 ? `${secs}S` : ''}`;
					triggerXml = `<BootTrigger>\n      <Enabled>true</Enabled>\n      <Delay>${iso}</Delay>\n    </BootTrigger>`;
				} else {
					triggerXml = `<LogonTrigger>\n      <Enabled>true</Enabled>\n    </LogonTrigger>`;
				}

				const argsPrefix = rt.serviceArgs ? rt.serviceArgs + ' ' : '';

				// Build task XML — avoids all quoting/escaping issues with spaces in paths
				const taskXml = `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>Cloudflare Dynamic DNS Service - keeps DNS records in sync with your public IP</Description>
  </RegistrationInfo>
  <Triggers>
    ${triggerXml}
  </Triggers>
  <Principals>
    <Principal id="Author">
      <UserId>S-1-5-18</UserId>
      <RunLevel>HighestAvailable</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <RestartOnFailure>
      <Interval>PT1M</Interval>
      <Count>3</Count>
    </RestartOnFailure>
    <Enabled>true</Enabled>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>${xmlEscape(execPath)}</Command>
      <Arguments>${argsPrefix}"${xmlEscape(scriptPath)}" start --env "${xmlEscape(envPath)}"</Arguments>
      <WorkingDirectory>${xmlEscape(workDir)}</WorkingDirectory>
    </Exec>
  </Actions>
</Task>`;

				// Write XML as UTF-16 LE with BOM (required by schtasks /xml)
				const tmpXml = (process.env.TEMP || process.env.TMP || 'C:\\Temp') + '\\cdds-task.xml';
				const bom = Buffer.from([0xff, 0xfe]);
				const xmlUtf16 = Buffer.from(taskXml, 'utf16le');
				writeFileSync(tmpXml, Buffer.concat([bom, xmlUtf16]));

				runFile('schtasks', ['/create', '/tn', TASK_NAME, '/xml', tmpXml, '/f']);
				try {
					unlinkSync(tmpXml);
				} catch {}
				runFile('schtasks', ['/run', '/tn', TASK_NAME]);
				console.log('\x1b[32mSUCCESS: Task installed and started successfully!\x1b[0m');
				logMessage(`TaskScheduler: Installed ${TASK_NAME} task`);
			} else if (action === 'pause') {
				try {
					runFile('schtasks', ['/end', '/tn', TASK_NAME]);
				} catch {}
				runFile('schtasks', ['/change', '/tn', TASK_NAME, '/disable']);
				console.log('\x1b[32mSUCCESS: Task stopped and disabled.\x1b[0m');
				logMessage('TaskScheduler: Stopped CDDS-DynamicDNS task');
			} else if (action === 'resume') {
				runFile('schtasks', ['/change', '/tn', TASK_NAME, '/enable']);
				runFile('schtasks', ['/run', '/tn', TASK_NAME]);
				console.log('\x1b[32mSUCCESS: Task re-enabled and running.\x1b[0m');
				logMessage('TaskScheduler: Resumed CDDS-DynamicDNS task');
			} else if (action === 'reload') {
				runFile('schtasks', ['/change', '/tn', TASK_NAME, '/enable']);
				try {
					runFile('schtasks', ['/end', '/tn', TASK_NAME]);
				} catch {}
				runFile('schtasks', ['/run', '/tn', TASK_NAME]);
				console.log('\x1b[32mSUCCESS: Task reloaded successfully with latest config.\x1b[0m');
				logMessage('TaskScheduler: Reloaded CDDS-DynamicDNS task');
			} else if (action === 'remove') {
				try {
					runFile('schtasks', ['/end', '/tn', TASK_NAME]);
				} catch {}
				runFile('schtasks', ['/delete', '/tn', TASK_NAME, '/f']);
				console.log('\x1b[32mSUCCESS: Task completely removed.\x1b[0m');
				logMessage('TaskScheduler: Removed CDDS-DynamicDNS task');
			}
		} catch (e: any) {
			console.log(`\x1b[31mERROR: ${e.message}\x1b[0m`);
		}
		await pausePrompt();
	}
};

const runLaunchdManager = async () => {
	const isMacOS = process.platform === 'darwin';
	if (!isMacOS) return;

	const LAUNCHD_LABEL = 'com.cdds.cloudflare-dynamic-dns-service';
	// System LaunchDaemon — requires root; runs in background without GUI session
	const systemLaunchDaemonsDir = '/Library/LaunchDaemons';
	const plistPath = `${systemLaunchDaemonsDir}/${LAUNCHD_LABEL}.plist`;

	const getLaunchdStatus = (): string => {
		try {
			const out = runFile('launchctl', ['list', LAUNCHD_LABEL], { encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'], timeout: 10000 }).toString();
			const pidMatch = out.match(/"PID"\s*=\s*(\d+)/);
			if (pidMatch) return `Running (PID: ${pidMatch[1]})`;
			const statusMatch = out.match(/"LastExitStatus"\s*=\s*(\d+)/);
			if (statusMatch && statusMatch[1] === '0') return 'Stopped (clean exit)';
			if (statusMatch) return `Stopped (exit code: ${statusMatch[1]})`;
			return 'Loaded (not running)';
		} catch {
			if (existsSync(plistPath)) return 'Stopped (unloaded)';
			return 'Not Installed';
		}
	};

	while (true) {
		const isConfigValid = await checkConfigValid();
		const disableMsg = !isConfigValid ? ' (requires valid configuration)' : '';

		const statusRaw = getLaunchdStatus();
		const notInstalled = statusRaw === 'Not Installed';
		const isRunning = statusRaw.startsWith('Running');
		const statusColor = isRunning ? '\x1b[32m' : notInstalled ? '\x1b[31m' : '\x1b[93m';

		const items = [...(notInstalled ? [{ label: `Install & Start Service (LaunchDaemon)${disableMsg}`, value: 'install', disabled: !isConfigValid }] : []), ...(!notInstalled && isRunning ? [{ label: `Reload (restart with latest config)${disableMsg}`, value: 'reload', disabled: !isConfigValid }] : []), ...(!notInstalled && isRunning ? [{ label: 'Stop Service', value: 'stop' }] : []), ...(!notInstalled && !isRunning ? [{ label: 'Start Service', value: 'start' }] : []), ...(!notInstalled ? [{ label: 'Uninstall / Remove Service', value: 'remove' }] : []), { label: 'Refresh Status', value: 'refresh' }, { label: 'Go Back', value: 'back' }];

		const action = await selectPrompt(`--- LAUNCHD MANAGER (macOS LaunchDaemon) ---\nService: ${LAUNCHD_LABEL}\nStatus: ${statusColor}${statusRaw}\x1b[0m`, items);

		if (action === 'back') break;
		if (action === 'refresh') continue;

		if (!_isRoot) {
			console.log('\x1b[31mERROR: Root privileges required! Please run CLI with sudo.\x1b[0m');
			await pausePrompt();
			continue;
		}

		try {
			if (actionRequiresConfig('launchd', action)) {
				const cfg = await parseEnv();
				if (!cfg) throw new Error('No .env file found. Please run the configuration wizard first.');
				validateConfig(cfg);
			}

			const rt = detectRuntime();
			const scriptPath = getScriptPath();
			const workDir = getLogDir();
			const envPath = getEnvPath();
			const launchctlLoad = (): string => {
				const out = runFile('launchctl', ['load', '-w', plistPath], { encoding: 'utf8' }).toString();
				if (out.toLowerCase().includes('failed') || out.toLowerCase().includes('error')) throw new Error(out.trim());
				return out;
			};
			const launchctlUnload = (): string => {
				const out = runFile('launchctl', ['unload', plistPath], { encoding: 'utf8' }).toString();
				if (out.toLowerCase().includes('failed') || out.toLowerCase().includes('error')) throw new Error(out.trim());
				return out;
			};

			const buildPlist = () => {
				const commandParts = rt.commandTokens.map((part) => `<string>${xmlEscape(part)}</string>`).join('\n    ');
				return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${xmlEscape(LAUNCHD_LABEL)}</string>
  <key>ProgramArguments</key>
  <array>
    ${commandParts}
    <string>${xmlEscape(scriptPath)}</string>
    <string>start</string>
    <string>--env</string>
    <string>${xmlEscape(envPath)}</string>
  </array>
  <key>WorkingDirectory</key>
  <string>${xmlEscape(workDir)}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>CDDS_ENV_PATH</key>
    <string>${xmlEscape(envPath)}</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${xmlEscape(workDir)}/cdds-stdout.log</string>
  <key>StandardErrorPath</key>
  <string>${xmlEscape(workDir)}/cdds-stderr.log</string>
</dict>
</plist>`;
			};

			if (action === 'install') {
				await fsPromises.mkdir(systemLaunchDaemonsDir, { recursive: true });
				await fsPromises.writeFile(plistPath, buildPlist(), 'utf8');
				launchctlLoad();
				console.log(`\x1b[32mSUCCESS: LaunchDaemon installed and started!\x1b[0m`);
				console.log(`\x1b[90mPlist: ${plistPath}\x1b[0m`);
				logMessage(`Launchd: Installed and started ${LAUNCHD_LABEL}`);
			} else if (action === 'reload') {
				await fsPromises.mkdir(systemLaunchDaemonsDir, { recursive: true });
				await fsPromises.writeFile(plistPath, buildPlist(), 'utf8');
				try {
					runFile('launchctl', ['unload', plistPath], { stdio: 'ignore' });
				} catch {}
				launchctlLoad();
				console.log('\x1b[32mSUCCESS: LaunchDaemon reloaded with latest config.\x1b[0m');
				logMessage(`Launchd: Reloaded ${LAUNCHD_LABEL}`);
			} else if (action === 'stop') {
				launchctlUnload();
				console.log('\x1b[32mSUCCESS: LaunchDaemon stopped.\x1b[0m');
				logMessage(`Launchd: Stopped ${LAUNCHD_LABEL}`);
			} else if (action === 'start') {
				launchctlLoad();
				console.log('\x1b[32mSUCCESS: LaunchDaemon started.\x1b[0m');
				logMessage(`Launchd: Started ${LAUNCHD_LABEL}`);
			} else if (action === 'remove') {
				try {
					runFile('launchctl', ['unload', plistPath], { stdio: 'ignore' });
				} catch {}
				try {
					await fsPromises.unlink(plistPath);
				} catch {}
				console.log('\x1b[32mSUCCESS: LaunchDaemon stopped and plist removed.\x1b[0m');
				logMessage(`Launchd: Removed ${LAUNCHD_LABEL}`);
			}
		} catch (e: any) {
			console.log(`\x1b[31mERROR: ${e.message}\x1b[0m`);
		}
		await pausePrompt();
	}
};

/** Spawn the built-in daemon detached and hidden; returns its PID. */
export function spawnDaemonProcess(): number {
	const rt = detectRuntime();
	const args = [...rt.commandTokens.slice(1), getScriptPath(), 'start'];
	if (process.env.CDDS_ENV_PATH) args.push('--env', getEnvPath());
	const child = spawn(rt.commandTokens[0], args, {
		detached: true,
		windowsHide: true,
		stdio: ['ignore', 'ignore', 'ignore'],
		env: { ...process.env },
	});
	child.unref();
	if (!child.pid) throw new Error('Failed to spawn daemon process.');
	return child.pid;
}

async function waitForProcessExit(pid: number, timeoutMs = 3000): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		try {
			process.kill(pid, 0);
		} catch {
			return true;
		}
		await new Promise((r) => setTimeout(r, 100));
	}
	return false;
}

/** SIGTERM a verified CDDS process and wait for it to actually exit. */
async function stopProcess(pid: number): Promise<void> {
	process.kill(pid, 'SIGTERM');
	if (!(await waitForProcessExit(pid))) {
		throw new Error(`Process ${pid} did not exit within 3s after SIGTERM.`);
	}
}

const runDaemonManager = async () => {
	while (true) {
		const isConfigValid = await checkConfigValid();
		const disableMsg = !isConfigValid ? ' (requires valid configuration)' : '';

		let running = false;
		let pid: number | null = null;
		let requiresElevated = false;
		let staleProtected = false;

		try {
			if (await fileExists(getPidFile())) {
				const stored = parseInt(await fsPromises.readFile(getPidFile(), 'utf8'), 10);
				if (stored && !isNaN(stored)) {
					let exists = false;
					let eperm = false;
					try {
						process.kill(stored, 0);
						exists = true;
					} catch (e: any) {
						if (e.code === 'EPERM') {
							exists = true;
							eperm = true;
						}
					}
					// A recycled PID of an unrelated process must not count as our daemon.
					if (exists && pidLooksLikeCdds(readProcessCmdline(stored))) {
						pid = stored;
						running = true;
						requiresElevated = eperm;
					} else {
						try {
							await fsPromises.writeFile(getPidFile(), '', 'utf8');
						} catch (writeErr: any) {
							if (writeErr.code === 'EACCES' || writeErr.code === 'EPERM') {
								staleProtected = true;
							}
						}
					}
				}
			}
		} catch {}

		const items = [...(staleProtected ? [{ label: '\x1b[31m[!] Stale PID file requires sudo to clean\x1b[0m', value: 'stale_clean' }] : []), ...(!running ? [{ label: `Start Daemon (background)${disableMsg}`, value: 'start', disabled: !isConfigValid || staleProtected }] : []), ...(running ? [{ label: `Reload Daemon (restart with latest config)${disableMsg}`, value: 'reload', disabled: !isConfigValid || requiresElevated }] : []), ...(running ? [{ label: 'Stop Daemon', value: 'stop', disabled: requiresElevated }] : []), { label: 'Refresh Status', value: 'refresh' }, { label: 'Go Back', value: 'back' }];

		let statusText = '\x1b[31mStopped\x1b[0m';
		if (running) {
			statusText = `\x1b[32mRunning\x1b[0m (PID: ${pid})`;
			if (requiresElevated) statusText += ' — \x1b[31m[Requires Sudo]\x1b[0m';
		} else if (staleProtected) {
			statusText = `\x1b[31mStopped\x1b[0m — \x1b[31m[PID file locked by another user]\x1b[0m`;
		}

		const action = await selectPrompt(`--- DAEMON MANAGER (Built-in) ---\nStatus: ${statusText}`, items);

		if (action === 'back') break;
		if (action === 'refresh') continue;
		if (action === 'stale_clean') {
			console.log('\x1b[31mERROR: The PID file is locked by another user (likely root). Please run "sudo cdds daemon" to clean it up.\x1b[0m');
			await pausePrompt();
			continue;
		}

		try {
			if (action === 'start') {
				const cfg = await parseEnv();
				if (!cfg) throw new Error('No .env file found. Run the configuration wizard first.');
				validateConfig(cfg);

				const childPid = spawnDaemonProcess();
				await fsPromises.writeFile(getPidFile(), childPid.toString(), 'utf8');
				logMessage(`Daemon: Started (PID: ${childPid})`);
				console.log(`\x1b[32mSUCCESS: Daemon started! (PID: ${childPid})\x1b[0m`);
			} else if (action === 'stop') {
				if (!running || !pid) throw new Error('Daemon is not running.');
				await stopProcess(pid);
				await fsPromises.writeFile(getPidFile(), '', 'utf8');
				logMessage(`Daemon: Stopped (PID: ${pid})`);
				console.log(`\x1b[32mSUCCESS: Daemon stopped (PID: ${pid}).\x1b[0m`);
			} else if (action === 'reload') {
				if (!running || !pid) throw new Error('Daemon is not running.');
				const cfg = await parseEnv();
				if (!cfg) throw new Error('No .env file found. Run the configuration wizard first.');
				validateConfig(cfg);

				await stopProcess(pid);
				const childPid = spawnDaemonProcess();
				await fsPromises.writeFile(getPidFile(), childPid.toString(), 'utf8');
				logMessage(`Daemon: Reloaded (old PID: ${pid}, new PID: ${childPid})`);
				console.log(`\x1b[32mSUCCESS: Daemon reloaded! (old PID: ${pid} → new PID: ${childPid})\x1b[0m`);
			}
		} catch (e: any) {
			if (e.code === 'ESRCH') {
				await fsPromises.writeFile(getPidFile(), '', 'utf8');
				console.log('\x1b[32mSUCCESS: Daemon was not running (stale PID removed).\x1b[0m');
			} else {
				console.log(`\x1b[31mERROR: ${e.message}\x1b[0m`);
			}
		}
		await pausePrompt();
	}
};

/**
 * Verify an upgrade actually landed: resolve the `cdds` binary now on PATH and
 * ask it for its version. Falls back to the package.json next to the currently
 * running script (the installer replaces files in place) when no binary can be
 * resolved/executed. Prevents a false "Successfully upgraded" when the package
 * manager installed into a different prefix than the binary being run.
 */
const verifyInstalledVersion = async (expectedVersion: string): Promise<{ ok: boolean; reported: string | null }> => {
	const expected = normalizeVersion(expectedVersion);
	try {
		const binOut = runFile(isWindows ? 'where' : 'which', ['cdds'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 10000 }).toString();
		const bin = binOut
			.split(/\r?\n/)
			.map((s) => s.trim())
			.find(Boolean);
		if (bin) {
			const out = runFile(bin, ['version'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 15000 }).toString();
			const reported = parseVersionOutput(out);
			return { ok: reported === expected, reported };
		}
	} catch {}
	const reported = parseVersionOutput(await getPackageVersion());
	return { ok: reported === expected, reported };
};

const offerRestartsAfterUpgrade = async () => {
	// --- Detect running services (split by permission access) ---
	type RunningService = { label: string; restart: () => void | Promise<void> };
	const restartable: RunningService[] = []; // user has permission
	const locked: string[] = []; // running but no permission

	// Built-in Daemon — restart means stop the old process AND spawn a new one.
	try {
		if (await fileExists(getPidFile())) {
			const pid = parseInt(await fsPromises.readFile(getPidFile(), 'utf8'), 10);
			if (pid && !isNaN(pid) && isCddsProcess(pid)) {
				restartable.push({
					label: 'Built-in Daemon',
					restart: async () => {
						await stopProcess(pid);
						const newPid = spawnDaemonProcess();
						await fsPromises.writeFile(getPidFile(), newPid.toString(), 'utf8');
					},
				});
			}
		}
	} catch (err: any) {
		debugLog(`Built-in daemon check failed: ${err.message}`);
	}

	// PM2 — no elevated privileges needed
	if (isPM2Available()) {
		try {
			const PM2_SVC = 'Cloudflare-Dynamic-DNS-Service';
			const raw = runPm2(['jlist'], { encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'], timeout: 10000 }).toString();
			const list = JSON.parse(raw) as any[];
			const cddsProc = list.find((p: any) => p.name === PM2_SVC && p.pm2_env?.status === 'online');
			if (cddsProc) {
				restartable.push({
					label: 'PM2 Service',
					restart: () => {
						runPm2(['restart', PM2_SVC], { stdio: 'ignore' });
					},
				});
			}
		} catch (err: any) {
			debugLog(`PM2 check failed: ${err.message}`);
		}
	}

	// Systemd
	if (isSystemdAvailable()) {
		try {
			const SYSTEMD_SVC = 'cloudflare-dynamic-dns-service';
			const out = runFile('systemctl', ['is-active', SYSTEMD_SVC], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 10000 })
				.toString()
				.trim();
			if (out === 'active') {
				if (_isRoot) {
					restartable.push({
						label: 'Systemd Service',
						restart: () => {
							runFile('systemctl', ['restart', SYSTEMD_SVC], { stdio: 'inherit' });
						},
					});
				} else {
					locked.push('Systemd Service (requires root)');
				}
			}
		} catch (err: any) {
			debugLog(`Systemd check failed: ${err.message}`);
		}
	}

	// Windows Task Scheduler
	if (isWindows) {
		try {
			const out = runFile('schtasks', ['/query', '/tn', TASK_NAME, '/fo', 'LIST'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 10000 }).toString();
			if (out.includes('Running') || out.includes('Ready')) {
				if (_isAdmin) {
					restartable.push({
						label: 'Windows Task Scheduler',
						restart: () => {
							try {
								runFile('schtasks', ['/end', '/tn', TASK_NAME], { stdio: 'ignore' });
							} catch {}
							runFile('schtasks', ['/run', '/tn', TASK_NAME], { stdio: 'ignore' });
						},
					});
				} else {
					locked.push('Windows Task Scheduler (requires Administrator)');
				}
			}
		} catch (err: any) {
			debugLog(`Windows Task Scheduler check failed: ${err.message}`);
		}
	}

	// Launchd (macOS)
	if (process.platform === 'darwin') {
		const LAUNCHD_LBL = 'com.cdds.cloudflare-dynamic-dns-service';
		try {
			const out = runFile('launchctl', ['list', LAUNCHD_LBL], { encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'], timeout: 10000 }).toString();
			if (out.includes('"PID"')) {
				if (_isRoot) {
					restartable.push({
						label: 'Launchd Service (macOS)',
						restart: () => {
							try {
								runFile('launchctl', ['stop', LAUNCHD_LBL], { stdio: 'ignore' });
							} catch {}
							runFile('launchctl', ['start', LAUNCHD_LBL], { stdio: 'ignore' });
						},
					});
				} else {
					locked.push('Launchd Service (requires root)');
				}
			}
		} catch (err: any) {
			debugLog(`Launchd check failed: ${err.message}`);
		}
	}

	const totalDetected = restartable.length + locked.length;
	if (totalDetected > 0) {
		const restartableLines = restartable.map((s) => `  \x1b[93m•\x1b[0m ${s.label}`);
		const lockedLines = locked.map((s) => `  \x1b[31m• ${s} — restart manually\x1b[0m`);

		// Always show locked services as a warning BEFORE any interactive prompt
		if (locked.length > 0) {
			console.log(`\n\x1b[93m[!] The following services are running but cannot be restarted without elevated privileges:\x1b[0m\n${lockedLines.join('\n')}`);
		}

		if (restartable.length > 0) {
			const restartableList = restartableLines.join('\n');
			const promptHeader = `\nThe following services can be restarted now:\n${restartableList}\n\nWould you like to restart them?`;
			const restartAction = await selectPrompt(promptHeader, [
				{ label: 'Yes, restart now', value: 'yes' },
				{ label: 'No, I will restart them manually', value: 'no' },
			]);
			if (restartAction === 'yes') {
				console.clear();
				for (const svc of restartable) {
					try {
						console.log(`Restarting ${svc.label}...`);
						await svc.restart();
						console.log(`\x1b[32m✓ ${svc.label} restarted.\x1b[0m`);
					} catch (e: any) {
						console.log(`\x1b[31m✗ Failed to restart ${svc.label}: ${e.message}\x1b[0m`);
					}
				}
			}
		}
	}

	const cliRestartAction = await selectPrompt('\nWould you like to restart the CLI to apply the update?', [
		{ label: 'Yes, restart CLI now', value: 'yes' },
		{ label: 'No, go back to main menu', value: 'no' },
	]);

	if (cliRestartAction === 'no') {
		return;
	}

	console.log('\n\x1b[36mRestarting CDDS CLI to apply changes...\x1b[0m');
	await new Promise((resolve) => setTimeout(resolve, 1000));
	console.clear();

	const { spawnSync } = await import('node:child_process');
	const rt = detectRuntime();
	const _execPath = rt.execPath;
	const _args = rt.serviceArgs ? [...rt.serviceArgs.split(' '), process.argv[1]] : [process.argv[1]];
	debugLog(`Spawning: ${_execPath} ${_args.join(' ')}`);

	const child = spawnSync(_execPath, _args, { stdio: 'inherit' });

	if (child.error) {
		debugLog(new Error(`spawnSync error: ${child.error.message}`));
		await pausePrompt();
	} else if (child.status !== 0) {
		debugLog(new Error(`Child exited with status ${child.status}`));
		await pausePrompt();
	}

	process.exit(0);
};

/**
 * Send a one-time endpoint notification about a verified upgrade. Deduped via
 * the last-notified-update marker ("npm:<version>" / "git:<shortsha>") so
 * re-running the updater never spams the endpoint; only recorded after a
 * successful delivery. Best-effort: failures warn in the CLI, never fail the update.
 */
const notifyUpdateApplied = async (kind: 'npm' | 'git', fromLabel: string, toLabel: string) => {
	try {
		const key = `${kind}:${toLabel}`;
		if (readLastNotifiedUpdate() === key) return;
		const cfg = await parseEnv().catch(() => null);
		if (!cfg) return;
		const endpoints = cfg.logEndpoints?.length ? cfg.logEndpoints : typeof cfg.logEndpoint === 'string' && cfg.logEndpoint ? [{ url: cfg.logEndpoint, batchSeconds: cfg.endpointBatchSeconds, discordUsername: cfg.discordUsername, discordMessageFormat: cfg.discordMessageFormat }] : [];
		if (endpoints.length === 0) return;
		// Respect the master logging switch: any sink on means logging is enabled.
		if (!cfg.logConsole && !cfg.logFile && endpoints.length === 0) return;
		const message = kind === 'npm' ? `CDDS successfully updated: v${fromLabel} → v${toLabel} (via npm).` : `CDDS successfully updated to dev build ${fromLabel} → ${toLabel} (via git).`;
		// Send to every configured endpoint; the marker is recorded once the
		// primary endpoint accepts the notification.
		let primaryDelivered = false;
		for (let i = 0; i < endpoints.length; i++) {
			const ep = endpoints[i];
			const { payload } = buildEndpointPayload(ep.url, { level: 'info', tag: 'SYSTEM', timestamp: formatTimestamp(), message }, { discordUsername: ep.discordUsername ?? cfg.discordUsername, discordMessageFormat: ep.discordMessageFormat ?? cfg.discordMessageFormat });
			try {
				const ac = new AbortController();
				const timer = setTimeout(() => ac.abort(), 8000);
				const res = await fetch(ep.url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload), signal: ac.signal }).finally(() => clearTimeout(timer));
				if (!res.ok) console.log(`\x1b[93mWarning: update notification endpoint returned HTTP ${res.status} (notification not marked as sent).\x1b[0m`);
				else if (i === 0) primaryDelivered = true;
			} catch (e: any) {
				console.log(`\x1b[93mWarning: failed to send update notification: ${e?.message ?? e}\x1b[0m`);
			}
		}
		if (primaryDelivered) {
			writeLastNotifiedUpdate(key);
			console.log(`\x1b[32mUpdate notification sent to your endpoint${endpoints.length > 1 ? 's' : ''}.\x1b[0m`);
		}
	} catch (e: any) {
		console.log(`\x1b[93mWarning: failed to send update notification: ${e?.message ?? e}\x1b[0m`);
	}
};

const GITHUB_REPO = 'Avaray/cloudflare-dynamic-dns-service';
const GITHUB_BRANCH = 'main';

const gitShow = (args: string[]): string =>
	runFile('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 30000 })
		.toString()
		.trim();

/** Latest commit SHA on the remote branch: GitHub API first, `git ls-remote` as fallback in a checkout. */
const fetchRemoteHeadSha = async (root: string | null): Promise<string | null> => {
	try {
		const ac = new AbortController();
		const timer = setTimeout(() => ac.abort(), 10000);
		const res = await fetch(`https://api.github.com/repos/${GITHUB_REPO}/commits/${GITHUB_BRANCH}`, { signal: ac.signal, headers: { Accept: 'application/vnd.github+json' } }).finally(() => clearTimeout(timer));
		if (res.ok) {
			const data = (await res.json()) as any;
			if (typeof data?.sha === 'string') return data.sha.toLowerCase();
		}
	} catch {}
	if (root) {
		try {
			const sha = gitShow(['-C', root, 'ls-remote', 'origin', `refs/heads/${GITHUB_BRANCH}`]).split(/\s+/)[0];
			if (/^[0-9a-f]{40}$/i.test(sha)) return sha.toLowerCase();
		} catch {}
	}
	return null;
};

/**
 * Dev-mode update flow: track the latest commit on GitHub instead of npm
 * releases. In a source checkout this is `git pull --ff-only` + rebuild; for a
 * global install it clones to a temp dir, builds there and installs the folder
 * globally (the local commit is then tracked via the git-head marker).
 * Returns true when an update was applied and verified (caller offers service
 * restarts); false when the flow was fully handled here (already latest,
 * skipped, ahead/diverged, or an error was already reported).
 */
const runGitUpdate = async (currentVersion: string): Promise<boolean> => {
	const root = getInstallRoot();
	const isCheckout = existsSync(join(root, '.git'));
	const shortOf = (sha: string | null): string => (sha ? (shortCommitHash(sha) ?? 'unknown') : 'unknown');

	let localSha: string | null = null;
	if (isCheckout) {
		try {
			localSha = gitShow(['-C', root, 'rev-parse', 'HEAD']).toLowerCase();
		} catch {}
	}
	if (!localSha) localSha = readGitHead();

	// Refresh remote-tracking refs when possible so ancestry checks work.
	let fetched = false;
	if (isCheckout) {
		try {
			runFile('git', ['-C', root, 'fetch', '--quiet', 'origin', GITHUB_BRANCH], { stdio: 'ignore', timeout: 30000 });
			fetched = true;
		} catch {}
	}
	let remoteSha: string | null = null;
	if (fetched) {
		try {
			remoteSha = gitShow(['-C', root, 'rev-parse', `origin/${GITHUB_BRANCH}`]).toLowerCase();
		} catch {}
	}
	if (!remoteSha) remoteSha = await fetchRemoteHeadSha(isCheckout ? root : null);
	if (!remoteSha) throw new Error('Could not determine the latest commit on GitHub (network unreachable?).');

	const isAncestor = (a: string, b: string): boolean => {
		try {
			runFile('git', ['-C', root, 'merge-base', '--is-ancestor', a, b], { stdio: 'ignore', timeout: 15000 });
			return true;
		} catch {
			return false;
		}
	};

	if (localSha && localSha === remoteSha) {
		console.log(`\x1b[32mYou are using the latest dev build (commit ${shortOf(remoteSha)}, v${currentVersion}).\x1b[0m`);
		await pausePrompt();
		return false;
	}
	if (isCheckout && fetched && localSha) {
		if (isAncestor(remoteSha, localSha)) {
			console.log(`\x1b[32mYour dev build (commit ${shortOf(localSha)}) is ahead of ${GITHUB_BRANCH} on GitHub — nothing to update.\x1b[0m`);
			await pausePrompt();
			return false;
		}
		if (!isAncestor(localSha, remoteSha)) {
			console.log(`\x1b[93mYour checkout has diverged from ${GITHUB_BRANCH} on GitHub (local ${shortOf(localSha)}, remote ${shortOf(remoteSha)}). Automatic update is not possible — resolve it manually with git.\x1b[0m`);
			await pausePrompt();
			return false;
		}
	}

	console.log(`\n\x1b[93mNew dev build available! ${shortOf(localSha)} \u2192 ${shortOf(remoteSha)} (branch ${GITHUB_BRANCH})\x1b[0m\n`);

	const action = await selectPrompt(`Would you like to update to commit ${shortOf(remoteSha)} now?`, [
		{ label: 'Yes, update now', value: 'yes' },
		{ label: 'No, maybe later', value: 'no' },
	]);

	if (action === 'no') {
		console.log(`\n\x1b[93mUpdate skipped.\x1b[0m`);
		return false;
	}

	const rtPref = detectPreferredRuntime();
	if (!rtPref) {
		console.log(`\n\x1b[31mERROR: No supported runtime (bun, node or deno) found on PATH to build with.\x1b[0m`);
		await pausePrompt();
		return false;
	}

	if (isCheckout) {
		let dirty = '';
		try {
			dirty = gitShow(['-C', root, 'status', '--porcelain']);
		} catch {}
		if (dirty) {
			console.log(`\n\x1b[31mERROR: The working tree at ${root} has uncommitted changes. Commit or stash them before updating.\x1b[0m`);
			await pausePrompt();
			return false;
		}
		console.log(`\nRunning: git -C ${root} pull --ff-only origin ${GITHUB_BRANCH}`);
		runFile('git', ['-C', root, 'pull', '--ff-only', 'origin', GITHUB_BRANCH], { stdio: 'inherit', timeout: 0 });
		console.log(`\nBuilding with ${rtPref.kind}: ${rtPref.buildCommand.join(' ')}`);
		runFile(rtPref.buildCommand[0], rtPref.buildCommand.slice(1), { stdio: 'inherit', timeout: 0, cwd: root });

		let after: string | null = null;
		try {
			after = gitShow(['-C', root, 'rev-parse', 'HEAD']).toLowerCase();
		} catch {}
		if (after === remoteSha) {
			// Verified below (shared success path).
		} else if (after && fetched && isAncestor(remoteSha, after)) {
			console.log(`\n\x1b[32mYour dev build (commit ${shortOf(after)}) is already ahead of ${GITHUB_BRANCH} — nothing changed.\x1b[0m`);
			await pausePrompt();
			return false;
		} else {
			console.log(`\n\x1b[31mERROR: Update finished, but HEAD is now ${shortOf(after)} instead of ${shortOf(remoteSha)}. Nothing was restarted; check the checkout manually.\x1b[0m`);
			await pausePrompt();
			return false;
		}
	} else {
		let hasGit = true;
		try {
			runFile(isWindows ? 'where' : 'which', ['git'], { stdio: 'ignore' });
		} catch {
			hasGit = false;
		}
		if (!hasGit) {
			console.log(`\n\x1b[31mERROR: Updating a global install from git requires the "git" binary on PATH. Install git, or run without --dev to update via npm.\x1b[0m`);
			await pausePrompt();
			return false;
		}
		const tmpRoot = await fsPromises.mkdtemp(join(tmpdir(), 'cdds-git-update-'));
		const cloneDir = join(tmpRoot, 'repo');
		let installedSemver: string | null = null;
		try {
			console.log(`\nCloning ${GITHUB_REPO} at ${shortOf(remoteSha)}...`);
			runFile('git', ['clone', '--quiet', `https://github.com/${GITHUB_REPO}.git`, cloneDir], { stdio: 'inherit', timeout: 0 });
			runFile('git', ['-C', cloneDir, 'checkout', '--quiet', remoteSha], { stdio: 'inherit', timeout: 0 });
			installedSemver = normalizeVersion(String(JSON.parse(await fsPromises.readFile(join(cloneDir, 'package.json'), 'utf8'))?.version ?? ''));
			console.log(`Building with ${rtPref.kind}: ${rtPref.buildCommand.join(' ')}`);
			runFile(rtPref.buildCommand[0], rtPref.buildCommand.slice(1), { stdio: 'inherit', timeout: 0, cwd: cloneDir });
			const installCommand = rtPref.globalInstallCommand(cloneDir);
			console.log(`Installing globally: ${installCommand.join(' ')}`);
			runFile(installCommand[0], installCommand.slice(1), { stdio: 'inherit', timeout: 0 });
		} finally {
			await fsPromises.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
		}
		const verification = await verifyInstalledVersion(installedSemver || currentVersion);
		if (!verification.ok) {
			console.log(`\n\x1b[31mERROR: The installer finished, but the \`cdds\` available now reports ${verification.reported ? `v${verification.reported}` : 'no version'} instead of v${installedSemver || currentVersion}.\nThe package may have been installed into a different prefix than the \`cdds\` on your PATH. Nothing was restarted.\x1b[0m`);
			await pausePrompt();
			return false;
		}
		try {
			writeGitHead(remoteSha);
		} catch {}
	}

	console.log(`\n\x1b[32mSuccessfully updated to dev build ${shortOf(remoteSha)}! (verified)\x1b[0m`);
	// Record the pre-update version so the next CLI start shows a one-time "updated" notice.
	try {
		writeLastSeenVersion(currentVersion);
	} catch {}
	await notifyUpdateApplied('git', shortOf(localSha), shortOf(remoteSha));
	return true;
};

const checkForUpdates = async () => {
	console.clear();
	console.log('\x1b[34m\x1b[1m--- CDDS UPDATER ---\x1b[0m\n');
	console.log('Checking for updates...');
	try {
		const currentVersion = await getPackageVersion();

		if (isDevMode()) {
			const updated = await runGitUpdate(currentVersion);
			if (!updated) return;
		} else {
			const registryController = new AbortController();
			const registryTimer = setTimeout(() => registryController.abort(), 10000);
			const response = await fetch('https://registry.npmjs.org/cloudflare-dynamic-dns-service/latest', { signal: registryController.signal }).finally(() => clearTimeout(registryTimer));
			if (!response.ok) throw new Error(`HTTP ${response.status}`);
			const latestData = (await response.json()) as any;
			const latestVersion = latestData.version;

			if (!isNewer(latestVersion, currentVersion)) {
				console.log(`\x1b[32mYou are using the latest version (v${currentVersion}).\x1b[0m`);
				await pausePrompt();
				return;
			}

			const scriptPath = (process.argv[1] || import.meta.url).toLowerCase();
			let pmName = 'NPM';
			let installCmd = `npm install -g cloudflare-dynamic-dns-service@${latestVersion}`;

			if (typeof (process.versions as any)?.bun !== 'undefined') {
				pmName = 'Bun';
				installCmd = `bun add -g cloudflare-dynamic-dns-service@${latestVersion}`;
			} else if (typeof (globalThis as any).Deno !== 'undefined') {
				pmName = 'Deno';
				installCmd = `deno install -gf npm:cloudflare-dynamic-dns-service@${latestVersion}`;
			} else if (scriptPath.includes('.yarn') || scriptPath.includes('yarn')) {
				pmName = 'Yarn';
				installCmd = `yarn global add cloudflare-dynamic-dns-service@${latestVersion}`;
			} else if (scriptPath.includes('.pnpm') || scriptPath.includes('pnpm')) {
				pmName = 'pnpm';
				installCmd = `pnpm add -g cloudflare-dynamic-dns-service@${latestVersion}`;
			}

			// Fallback check: if NPM is selected but not installed, try to use Bun if available
			if (pmName === 'NPM') {
				try {
					runFile(isWindows ? 'where' : 'which', ['npm'], { stdio: 'ignore' });
				} catch {
					try {
						runFile(isWindows ? 'where' : 'which', ['bun'], { stdio: 'ignore' });
						pmName = 'Bun';
						installCmd = `bun add -g cloudflare-dynamic-dns-service@${latestVersion}`;
					} catch {}
				}
			}

			console.log(`\n\x1b[93mNew version available! v${currentVersion} \u2192 v${latestVersion}\x1b[0m`);
			console.log(`Detected package manager: ${pmName}\n`);

			const action = await selectPrompt(`Would you like to upgrade to v${latestVersion} now?`, [
				{ label: 'Yes, upgrade now', value: 'yes' },
				{ label: 'No, maybe later', value: 'no' },
			]);

			if (action === 'no') {
				console.log(`\n\x1b[93mUpgrade skipped.\x1b[0m`);
				return;
			}

			console.log(`\nRunning: ${installCmd}`);
			const [installBin, ...installArgs] = installCmd.split(' ');
			runFile(installBin, installArgs, { stdio: 'inherit', timeout: 0 });

			const verification = await verifyInstalledVersion(latestVersion);
			if (!verification.ok) {
				console.log(`\n\x1b[31mERROR: The installer finished, but the \`cdds\` available now reports ${verification.reported ? `v${verification.reported}` : 'no version'} instead of v${latestVersion}.\nThe package may have been installed into a different prefix than the \`cdds\` on your PATH. Nothing was restarted.\nTo fix it manually, run: ${installCmd}\x1b[0m`);
				await pausePrompt();
				return;
			}
			console.log(`\n\x1b[32mSuccessfully upgraded to v${latestVersion}! (verified: cdds now reports v${verification.reported})\x1b[0m`);
			// Record the pre-upgrade version so the next CLI start shows a one-time "updated" notice.
			try {
				writeLastSeenVersion(currentVersion);
				// Files no longer match any previously recorded dev commit.
				clearGitHead();
			} catch {}
			await notifyUpdateApplied('npm', currentVersion, latestVersion);
		}

		await offerRestartsAfterUpgrade();
	} catch (err: any) {
		console.error(`\x1b[31mFailed to check for updates: ${err.message}\x1b[0m`);
		await pausePrompt();
	}
};

/** Keys whose values are secrets and get masked in `cdds config list/get` output. */
export const SECRET_CONFIG_KEYS = new Set(['CDDS_API_KEY', 'CDDS_LOG_ENDPOINT', 'CDDS_HEALTHCHECK_URL']);

export function maskSecretValue(value: string): string {
	if (!value) return '';
	return value.length > 4 ? `••••${value.slice(-4)}` : '••••';
}

export function isSecretConfigKey(key: string): boolean {
	const k = key.toUpperCase();
	return SECRET_CONFIG_KEYS.has(k) || /^CDDS_LOG_ENDPOINT_\d+$/.test(k);
}

/** Parse KEY=VALUE pairs for `cdds config set`. Throws on malformed input. */
export function parseConfigSetPairs(args: string[]): Array<[string, string]> {
	const pairs: Array<[string, string]> = [];
	for (const arg of args) {
		const eq = arg.indexOf('=');
		if (eq <= 0) throw new Error(`Invalid assignment "${arg}" — expected KEY=VALUE`);
		const key = arg.slice(0, eq).trim().toUpperCase();
		if (!/^[A-Z][A-Z0-9_]*$/.test(key)) throw new Error(`Invalid variable name "${key}"`);
		if (!key.startsWith('CDDS_')) throw new Error(`Only CDDS_* variables can be managed here (got ${key})`);
		pairs.push([key, arg.slice(eq + 1)]);
	}
	return pairs;
}

interface ConfigFileEntries {
	path: string;
	exists: boolean;
	/** Non-CDDS lines (comments, foreign variables) preserved verbatim at the top of the file. */
	preservedLines: string[];
	vars: Map<string, string>;
}

const readConfigFileEntries = async (path: string): Promise<ConfigFileEntries> => {
	const preservedLines: string[] = [];
	const vars = new Map<string, string>();
	let exists = false;
	try {
		const text = await fsPromises.readFile(path, 'utf8');
		exists = true;
		for (const line of text.split(/\r?\n/)) {
			if (/^\s*(?:export\s+)?CDDS_[A-Z0-9_]+\s*=/.test(line)) continue;
			if (line.trim() !== '' || preservedLines.length > 0) preservedLines.push(line);
		}
		for (const [k, v] of Object.entries(parseEnvText(text))) {
			if (k.startsWith('CDDS_')) vars.set(k, v);
		}
	} catch {}
	while (preservedLines.length > 0 && preservedLines[preservedLines.length - 1].trim() === '') preservedLines.pop();
	return { path, exists, preservedLines, vars };
};

const writeConfigFileEntries = async (entries: ConfigFileEntries): Promise<void> => {
	await fsPromises.mkdir(dirname(entries.path), { recursive: true });
	let content = entries.preservedLines.length > 0 ? entries.preservedLines.join('\n') + '\n\n' : '';
	for (const [k, v] of entries.vars) content += `${k}=${v}\n`;
	writeConfigFileAtomic(entries.path, content);
};

/** Refuse to write a configuration the daemon would reject. */
const validateConfigVarsOrThrow = (vars: Map<string, string>) => {
	validateConfig(buildConfig(Object.fromEntries(vars), false));
};

const CONFIG_USAGE = `Usage:
  cdds config list [--json] [--show-secrets]
  cdds config get <KEY> [--json] [--show-secrets]
  cdds config set <KEY=VALUE> [...]        (validates before writing; creates the file if missing)
  cdds config unset <KEY> [...]
Operates on the file from --env/CDDS_ENV_PATH (default: ./.env). Secrets (CDDS_API_KEY,
CDDS_LOG_ENDPOINT, CDDS_HEALTHCHECK_URL) are masked unless --show-secrets is given.`;

/** `cdds config list|get|set|unset` — scriptable access to the .env configuration. Returns exit code. */
const runConfigCommand = async (args: string[]): Promise<number> => {
	const sub = args[0];
	const rest = args.slice(1);
	const json = rest.includes('--json');
	const showSecrets = rest.includes('--show-secrets');
	const positional = rest.filter((a) => !a.startsWith('--'));
	const envPath = getEnvPath();
	const fail = (msg: string) => {
		console.error(msg);
		return 1;
	};

	if (!sub || sub === '--help' || sub === '-h') {
		console.log(CONFIG_USAGE);
		return sub ? 0 : 1;
	}

	try {
		if (sub === 'list') {
			const entries = await readConfigFileEntries(envPath);
			if (!entries.exists) return fail(`Config file not found: ${envPath} (run the wizard first: just "cdds")`);
			const values: Record<string, string> = {};
			for (const [k, v] of entries.vars) values[k] = isSecretConfigKey(k) && !showSecrets ? maskSecretValue(v) : v;
			if (json) console.log(JSON.stringify({ file: envPath, values }, null, 2));
			else for (const [k, v] of Object.entries(values)) console.log(`${k}=${v}`);
			return 0;
		}

		if (sub === 'get') {
			const key = positional[0]?.toUpperCase();
			if (!key) return fail('Usage: cdds config get <KEY>');
			if (!key.startsWith('CDDS_')) return fail(`Only CDDS_* variables can be managed here (got ${key})`);
			const entries = await readConfigFileEntries(envPath);
			if (!entries.exists) return fail(`Config file not found: ${envPath}`);
			if (!entries.vars.has(key)) return fail(`Key not set: ${key}`);
			const value = entries.vars.get(key)!;
			const shown = isSecretConfigKey(key) && !showSecrets ? maskSecretValue(value) : value;
			if (json) console.log(JSON.stringify({ key, value: shown }, null, 2));
			else console.log(shown);
			return 0;
		}

		if (sub === 'set') {
			if (positional.length === 0) return fail('Usage: cdds config set <KEY=VALUE> [...]');
			const pairs = parseConfigSetPairs(positional);
			const entries = await readConfigFileEntries(envPath);
			for (const [k, v] of pairs) entries.vars.set(k, v);
			try {
				validateConfigVarsOrThrow(entries.vars);
			} catch (e: any) {
				return fail(`Refusing to write invalid configuration: ${e.message}`);
			}
			await writeConfigFileEntries(entries);
			for (const [k] of pairs) console.log(`Set ${k}`);
			return 0;
		}

		if (sub === 'unset') {
			if (positional.length === 0) return fail('Usage: cdds config unset <KEY> [...]');
			const entries = await readConfigFileEntries(envPath);
			if (!entries.exists) return fail(`Config file not found: ${envPath}`);
			for (const raw of positional) {
				const key = raw.toUpperCase();
				if (!key.startsWith('CDDS_')) return fail(`Only CDDS_* variables can be managed here (got ${key})`);
				if (!entries.vars.has(key)) return fail(`Key not set: ${key}`);
			}
			for (const raw of positional) entries.vars.delete(raw.toUpperCase());
			try {
				validateConfigVarsOrThrow(entries.vars);
			} catch (e: any) {
				return fail(`Refusing to write invalid configuration: ${e.message}`);
			}
			await writeConfigFileEntries(entries);
			for (const raw of positional) console.log(`Unset ${raw.toUpperCase()}`);
			return 0;
		}

		console.error(`Unknown config subcommand: ${sub}\n\n${CONFIG_USAGE}`);
		return 1;
	} catch (e: any) {
		return fail(e.message);
	}
};

interface CheckItem {
	name: string;
	ok: boolean;
	detail: string;
}

/** `cdds check [--json]` — validate config and probe Cloudflare credentials, zones and IP lookup. Exit 1 on any failure. */
const runCheck = async (json: boolean): Promise<number> => {
	const items: CheckItem[] = [];
	const report = (name: string, ok: boolean, detail: string) => {
		items.push({ name, ok, detail });
	};

	let cfg: CloudflareConfig | null = null;
	try {
		cfg = getConfig();
		validateConfig(cfg);
		report('Configuration', true, `env file: ${getEnvPath()}, targets: ${cfg.targets.join(', ')} (api key type: ${cfg.apiKeyType})`);
	} catch (e: any) {
		report('Configuration', false, e.message);
	}

	if (cfg) {
		// logs:false keeps probe chatter out of the report (and out of --json stdout).
		const ddns = new CloudflareDDNS({ ...cfg, logs: false });
		try {
			const ok = await ddns.checkCredentials();
			report('Cloudflare credentials', ok, ok ? 'API accepts the configured credentials' : 'API rejected the configured credentials');
		} catch (e: any) {
			report('Cloudflare credentials', false, e.message);
		}

		for (const zone of await ddns.discoverZones()) {
			report(`Zone for ${zone.target}`, !!zone.zoneId, zone.zoneId ? `zone ID ${zone.zoneId}` : zone.error || 'no zone found');
		}

		try {
			const ips = await ddns.fetchCurrentIPs();
			const needV4 = cfg.ipType === 'ipv4' || cfg.ipType === 'both';
			const needV6 = cfg.ipType === 'ipv6' || cfg.ipType === 'both';
			const ok = (!needV4 || !!ips.ipv4) && (!needV6 || !!ips.ipv6);
			const detail = [ips.ipv4 ? `IPv4 ${ips.ipv4}` : null, ips.ipv6 ? `IPv6 ${ips.ipv6}` : null].filter(Boolean).join(', ') || 'no address detected';
			report('Public IP lookup', ok, detail);
			if ((needV4 && !ips.ipv4) || (needV6 && !ips.ipv6)) {
				items[items.length - 1].detail += ' (a required family could not be detected)';
			}
		} catch (e: any) {
			report('Public IP lookup', false, e.message);
		}
	}

	const allOk = items.every((i) => i.ok);
	if (json) {
		console.log(JSON.stringify({ ok: allOk, checks: items }, null, 2));
	} else {
		console.log('--- CDDS CHECK ---');
		for (const item of items) {
			console.log(`${item.ok ? '\x1b[32m✓\x1b[0m' : '\x1b[31m✗\x1b[0m'} ${item.name}: ${item.detail}`);
		}
		console.log(allOk ? '\x1b[32mAll checks passed.\x1b[0m' : '\x1b[31mSome checks failed (see above).\x1b[0m');
	}
	return allOk ? 0 : 1;
};

const systemdUnitExists = (): boolean => {
	try {
		runFile('systemctl', ['cat', 'cloudflare-dynamic-dns-service'], { stdio: 'ignore', timeout: 5000 });
		return true;
	} catch {
		return false;
	}
};

/** `cdds logs [-f|--follow] [-n lines] [--systemd|--file path]` — show daemon logs from file or journal. */
const runLogs = async (args: string[], opts?: { stopOnSigint?: boolean }): Promise<number> => {
	const follow = args.includes('-f') || args.includes('--follow');
	const nIdx = args.findIndex((a) => a === '-n' || a === '--lines');
	const parsedN = nIdx !== -1 ? parseInt(args[nIdx + 1], 10) : 50;
	const lineCount = Number.isFinite(parsedN) && parsedN > 0 ? parsedN : 50;
	const fileIdx = args.findIndex((a) => a === '--file');
	const cfg = getConfig();
	const filePath = fileIdx !== -1 && args[fileIdx + 1] ? resolve(args[fileIdx + 1]) : typeof cfg.logFile === 'string' ? resolve(getLogDir(), cfg.logFile) : resolve(getLogDir(), 'cdds.log');
	const wantSystemd = args.includes('--systemd') || args.includes('--journalctl');
	const useSystemd = wantSystemd || (fileIdx === -1 && !existsSync(filePath) && !isWindows && isSystemdAvailable() && systemdUnitExists());

	if (useSystemd) {
		const journalArgs = ['-u', 'cloudflare-dynamic-dns-service', '--no-pager', '-n', String(lineCount)];
		if (follow) journalArgs.push('-f');
		return await new Promise<number>((resolvePromise) => {
			const child = spawn('journalctl', journalArgs, { stdio: 'inherit' });
			const onSigint = () => {
				try {
					child.kill('SIGINT');
				} catch {}
			};
			if (opts?.stopOnSigint) process.once('SIGINT', onSigint);
			child.on('error', (e) => {
				console.error(`Failed to run journalctl: ${e.message}`);
				process.removeListener('SIGINT', onSigint);
				resolvePromise(1);
			});
			child.on('exit', (code) => {
				process.removeListener('SIGINT', onSigint);
				resolvePromise(code ?? 0);
			});
		});
	}

	if (!existsSync(filePath)) {
		console.error(`Log file not found: ${filePath}`);
		console.error('The daemon may not have file logging enabled (CDDS_LOG_FILE), or runs under systemd (try: cdds logs --systemd).');
		return 1;
	}

	const printTail = (fromOffset: number): number => {
		const fd = openSync(filePath, 'r');
		try {
			const size = fstatSync(fd).size;
			const start = fromOffset > 0 ? fromOffset : Math.max(0, size - 256 * 1024);
			if (size <= start) return size;
			const len = size - start;
			const buf = Buffer.alloc(len);
			readSync(fd, buf, 0, len, start);
			const text = buf.toString('utf8');
			if (fromOffset === 0) {
				const lines = text.split('\n').filter((l) => l.length > 0);
				const tail = lines.slice(-lineCount);
				if (tail.length > 0) console.log(tail.join('\n'));
			} else if (text) {
				process.stdout.write(text);
			}
			return size;
		} finally {
			closeSync(fd);
		}
	};

	let offset = printTail(0);
	if (follow) {
		console.log(`\x1b[90m--- following ${filePath} (Ctrl+C to stop) ---\x1b[0m`);
		const tick = () => {
			try {
				const currentSize = statSync(filePath).size;
				if (currentSize < offset) offset = 0; // truncated/rotated
				if (currentSize > offset) offset = printTail(offset);
			} catch {}
		};
		if (opts?.stopOnSigint) {
			// Menu real-time view: Ctrl+C stops following and returns to the menu
			// instead of terminating the whole CLI.
			return await new Promise<number>((resolvePromise) => {
				const timer = setInterval(tick, 500);
				process.once('SIGINT', () => {
					clearInterval(timer);
					resolvePromise(0);
				});
			});
		}
		setInterval(tick, 500);
	}
	return 0;
};

/** Menu view: truncate the daemon log file after explicit confirmation. */
const runWipeLogs = async (): Promise<void> => {
	let filePath: string;
	try {
		const cfg = getConfig();
		if (!cfg.logFile) {
			console.log('File logging is not enabled (CDDS_LOG_FILE), so there is no log file to wipe. Journal logs are managed by systemd itself.');
			return;
		}
		filePath = typeof cfg.logFile === 'string' ? resolve(getLogDir(), cfg.logFile) : resolve(getLogDir(), 'cdds.log');
	} catch {
		filePath = resolve(getLogDir(), 'cdds.log');
	}
	if (!existsSync(filePath)) {
		console.log(`No log file found at ${filePath} — nothing to wipe.`);
		return;
	}
	const confirm = await selectPrompt(
		`Wipe all logs in ${filePath}? This cannot be undone.`,
		[
			{ label: 'No, keep logs', value: 'no' },
			{ label: 'Yes, wipe logs', value: 'yes' },
		],
		0,
	);
	if (confirm !== 'yes') {
		console.log('Wipe cancelled. Logs kept.');
		return;
	}
	await fsPromises.truncate(filePath, 0);
	console.log(`\x1b[32m✓ Log file wiped: ${filePath}\x1b[0m`);
};

/** Menu view: print the effective config file with secrets masked. */
const runConfigPreview = async (): Promise<void> => {
	const envPath = getEnvPath();
	const entries = await readConfigFileEntries(envPath);
	console.log(`\x1b[36m\x1b[1m--- Configuration (${envPath}) ---\x1b[0m`);
	if (!entries.exists) {
		console.log('No config file found. Run the configuration wizard first.');
		return;
	}
	if (entries.vars.size === 0) console.log('\x1b[90m(empty)\x1b[0m');
	for (const [k, v] of entries.vars) console.log(`${k}=${isSecretConfigKey(k) ? maskSecretValue(v) : v}`);
};

/** Menu view: send a test payload to every configured log endpoint (Discord/Slack/Telegram/generic). */
const runTestNotification = async (cfg: CloudflareConfig): Promise<void> => {
	const endpoints = cfg.logEndpoints?.length ? cfg.logEndpoints : typeof cfg.logEndpoint === 'string' && cfg.logEndpoint ? [{ url: cfg.logEndpoint, batchSeconds: cfg.endpointBatchSeconds, discordUsername: cfg.discordUsername, discordMessageFormat: cfg.discordMessageFormat }] : [];
	if (endpoints.length === 0) {
		console.log('\x1b[31mNo log endpoint configured (CDDS_LOG_ENDPOINT). Set one in the wizard first.\x1b[0m');
		return;
	}
	for (let i = 0; i < endpoints.length; i++) {
		const ep = endpoints[i];
		const { kind, payload } = buildEndpointPayload(ep.url, { level: 'info', tag: 'SYSTEM', timestamp: formatTimestamp(), message: 'CDDS test notification — your log endpoint is working.' }, { discordUsername: ep.discordUsername ?? cfg.discordUsername, discordMessageFormat: ep.discordMessageFormat ?? cfg.discordMessageFormat });
		console.log(`Sending test notification via ${kind} endpoint${endpoints.length > 1 ? ` #${i + 1}` : ''}...`);
		try {
			const ac = new AbortController();
			const timer = setTimeout(() => ac.abort(), 8000);
			const res = await fetch(ep.url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload), signal: ac.signal }).finally(() => clearTimeout(timer));
			const body = await res.text().catch(() => '');
			if (res.ok) console.log(`\x1b[32m✓ Test notification delivered (HTTP ${res.status}).\x1b[0m`);
			else console.log(`\x1b[31m✗ Endpoint returned HTTP ${res.status}${body ? `: ${body.slice(0, 300)}` : ''}\x1b[0m`);
		} catch (e: any) {
			console.log(`\x1b[31m✗ Failed to send test notification: ${e.message}\x1b[0m`);
		}
	}
};

// --- MAIN CLI ENTRY POINT ---
const main = async () => {
	// Parse global flags like --env or --debug
	while (true) {
		const envArgIndex = process.argv.findIndex((arg) => arg === '--env' || arg === '-e');
		if (envArgIndex !== -1 && process.argv[envArgIndex + 1]) {
			process.argv.splice(envArgIndex, 2);
			continue;
		}

		const debugArgIndex = process.argv.findIndex((arg) => arg === '--debug' || arg === '-d');
		if (debugArgIndex !== -1) {
			process.env.CDDS_DEBUG = 'true';
			process.argv.splice(debugArgIndex, 1);
			continue;
		}

		const multiArgIndex = process.argv.findIndex((arg) => arg === '--allow-multiple');
		if (multiArgIndex !== -1) {
			process.env.CDDS_ALLOW_MULTIPLE_INSTANCES = 'true';
			process.argv.splice(multiArgIndex, 1);
			continue;
		}

		const devArgIndex = process.argv.findIndex((arg) => arg === '--dev');
		if (devArgIndex !== -1) {
			process.env.CDDS_DEV_MODE = 'true';
			process.argv.splice(devArgIndex, 1);
			continue;
		}

		break;
	}

	const args = process.argv.slice(2);
	const command = args[0];

	if (command === 'start') {
		try {
			await startDaemon();
		} catch (err) {
			console.error(err);
			process.exit(1);
		}
		return;
	} else if (command === 'daemon') {
		const existingPid = await (async () => {
			try {
				if (await fileExists(getPidFile())) return parseInt(await fsPromises.readFile(getPidFile(), 'utf8'), 10);
			} catch {}
			return null;
		})();

		if (existingPid && !isNaN(existingPid) && isCddsProcess(existingPid)) {
			console.error(`CDDS daemon is already running (PID: ${existingPid}). Use 'cdds stop' first.`);
			process.exit(1);
		}
		if (existingPid) {
			// Stale or recycled PID — clear it before starting fresh.
			try {
				await fsPromises.writeFile(getPidFile(), '', 'utf8');
			} catch {}
		}

		// Validate before spawning so we never report success for a daemon that dies instantly on bad config.
		// Uses the effective config (shell env + .env file), so env-only setups still work.
		try {
			validateConfig(getConfig());
		} catch (e: any) {
			console.error(`Cannot start daemon: ${e.message}`);
			process.exit(1);
		}

		const pid = spawnDaemonProcess();

		await fsPromises.writeFile(getPidFile(), pid.toString(), 'utf8');

		console.log(`CDDS daemon started in background (PID: ${pid})`);
		console.log(`PID saved to: ${getPidFile()}`);
		console.log(`Use 'cdds status' to check, 'cdds stop' to stop.`);
		return;
	} else if (command === 'stop') {
		try {
			if (!(await fileExists(getPidFile()))) {
				console.error('No PID file found. CDDS daemon does not appear to be running.');
				process.exit(1);
			}
			const pid = parseInt(await fsPromises.readFile(getPidFile(), 'utf8'), 10);
			if (!pid || isNaN(pid)) {
				console.error('Invalid PID file. Try removing cdds.pid manually.');
				process.exit(1);
			}
			// Never signal a recycled PID that no longer belongs to CDDS.
			// (EPERM/ESRCH propagate to the handler below.)
			process.kill(pid, 0);
			if (!pidLooksLikeCdds(readProcessCmdline(pid))) {
				console.log(`PID ${pid} from the PID file is not a CDDS process (recycled PID) — refusing to kill it. Stale PID file cleaned.`);
				await fsPromises.writeFile(getPidFile(), '', 'utf8');
				return;
			}
			await stopProcess(pid);
			await fsPromises.writeFile(getPidFile(), '', 'utf8');
			console.log(`CDDS daemon stopped (PID: ${pid}).`);
		} catch (err: any) {
			if (err.code === 'EPERM') {
				console.error("Failed to stop daemon: Process is locked by another user (likely root). Try 'sudo cdds stop'.");
				process.exit(1);
			} else if (err.code === 'ESRCH') {
				console.log('CDDS daemon is not running (stale PID file found).');
				try {
					await fsPromises.writeFile(getPidFile(), '', 'utf8');
					console.log('Stale PID file cleaned up successfully.');
				} catch (cleanErr: any) {
					console.log("Failed to clean up stale PID file. You may need to use 'sudo' to clean it.");
				}
			} else {
				console.error(`Failed to stop daemon: ${err.message}`);
				process.exit(1);
			}
		}
		return;
	} else if (command === 'config') {
		process.exit(await runConfigCommand(args.slice(1)));
		return;
	} else if (command === 'check') {
		process.exitCode = await runCheck(args.includes('--json'));
		return;
	} else if (command === 'logs') {
		process.exitCode = await runLogs(args.slice(1));
		return;
	} else if (command === 'status') {
		const asJson = args.includes('--json');
		try {
			// Built-in daemon (PID file) — first line keeps its historical format.
			let daemonRunning = false;
			let daemonPid: number | null = null;
			let daemonLine = 'CDDS daemon: NOT running (no PID file found).';
			if (await fileExists(getPidFile())) {
				const pid = parseInt(await fsPromises.readFile(getPidFile(), 'utf8'), 10);
				if (!pid || isNaN(pid)) {
					daemonLine = 'CDDS daemon: NOT running (invalid PID file).';
				} else {
					try {
						process.kill(pid, 0);
						if (!pidLooksLikeCdds(readProcessCmdline(pid))) {
							daemonLine = `CDDS daemon: NOT running (stale/recycled PID: ${pid}).`;
							try {
								await fsPromises.writeFile(getPidFile(), '', 'utf8');
							} catch {}
						} else {
							daemonRunning = true;
							daemonPid = pid;
							daemonLine = `CDDS daemon: RUNNING (PID: ${pid})`;
						}
					} catch (err: any) {
						if (err.code === 'EPERM') {
							daemonRunning = true;
							daemonPid = pid;
							daemonLine = `CDDS daemon: RUNNING (PID: ${pid}) [Requires Sudo to manage]`;
						} else {
							daemonLine = `CDDS daemon: NOT running (stale PID: ${pid}).`;
							try {
								await fsPromises.writeFile(getPidFile(), '', 'utf8');
							} catch {}
						}
					}
				}
			}

			// Which version is the running daemon actually executing? The daemon
			// records it at startup; a mismatch with the installed version means
			// the packages were updated under a still-running old process.
			const installedVersion = normalizeVersion(await getPackageVersion());
			let daemonVersion: string | null = null;
			let daemonRestartRequired = false;
			if (daemonRunning && daemonPid) {
				const dstate = readDaemonState();
				if (dstate && dstate.pid === daemonPid) {
					daemonVersion = dstate.version;
					daemonRestartRequired = dstate.version !== installedVersion;
				}
			}
			if (daemonRunning && daemonVersion) {
				daemonLine += `, v${daemonVersion}`;
				if (daemonRestartRequired) daemonLine += ` — installed v${installedVersion}, restart required`;
			}

			const daemonConfigPath = daemonRunning && daemonPid ? resolveDaemonConfigPath(daemonPid) : null;

			const services: Array<{ name: string; status: string; running: boolean }> = [];

			if (!isWindows && isSystemdAvailable()) {
				let status = 'Not Installed';
				let running = false;
				try {
					const out = runFile('systemctl', ['show', '-p', 'LoadState', '-p', 'ActiveState', '-p', 'MainPID', 'cloudflare-dynamic-dns-service'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 }).toString();
					const get = (k: string) =>
						out
							.split('\n')
							.find((l) => l.startsWith(`${k}=`))
							?.split('=')[1] || '';
					if (get('LoadState') !== 'not-found') {
						running = get('ActiveState') === 'active';
						status = running ? `Running (PID: ${get('MainPID') !== '0' ? get('MainPID') : '?'})` : get('ActiveState') === 'failed' ? 'Failed' : 'Stopped';
						if (running) {
							const mainPid = parseInt(get('MainPID'), 10);
							const dstate = readDaemonState();
							if (mainPid && dstate && dstate.pid === mainPid) {
								status += `, v${dstate.version}`;
								if (dstate.version !== installedVersion) status += ` — installed v${installedVersion}, restart required`;
							}
						}
					}
				} catch {}
				services.push({ name: 'Systemd', status, running });
			}

			if (isPM2Available()) {
				let status = 'Not Installed';
				let running = false;
				try {
					const raw = runPm2(['jlist'], { encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'], timeout: 10000 }).toString();
					const proc = (JSON.parse(raw) as any[]).find((p) => p.name === 'Cloudflare-Dynamic-DNS-Service');
					if (proc) {
						running = proc.pm2_env?.status === 'online';
						status = proc.pm2_env?.status || 'Unknown';
					}
				} catch (e: any) {
					status = e?.code === 'EPERM' || e?.message?.includes('EPERM') ? 'Error (cannot connect to PM2 daemon)' : 'Unknown';
				}
				services.push({ name: 'PM2', status, running });
			}

			if (process.platform === 'darwin') {
				const label = 'com.cdds.cloudflare-dynamic-dns-service';
				let status = 'Not Installed';
				let running = false;
				try {
					const out = runFile('launchctl', ['list', label], { encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'], timeout: 10000 }).toString();
					const pidMatch = out.match(/"PID"\s*=\s*(\d+)/);
					if (pidMatch) {
						running = true;
						status = `Running (PID: ${pidMatch[1]})`;
					} else status = 'Loaded (not running)';
				} catch {
					if (existsSync(`/Library/LaunchDaemons/${label}.plist`)) status = 'Stopped (unloaded)';
				}
				services.push({ name: 'Launchd', status, running });
			}

			if (isWindows) {
				let status = 'Not Installed';
				let running = false;
				try {
					const out = runFile('schtasks', ['/query', '/tn', TASK_NAME, '/fo', 'LIST'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 10000 }).toString();
					const m = out.match(/Status:\s+(.+)/i);
					status = m ? m[1].trim() : 'Unknown';
					running = status === 'Running';
				} catch {}
				services.push({ name: 'Windows Task Scheduler', status, running });
			}

			if (asJson) {
				console.log(
					JSON.stringify(
						{
							daemon: { running: daemonRunning, pid: daemonPid, configPath: daemonConfigPath, version: daemonVersion, installedVersion, restartRequired: daemonRestartRequired },
							services: services.map((s) => ({ name: s.name, status: s.status, running: s.running })),
						},
						null,
						2,
					),
				);
			} else {
				console.log(daemonLine);
				if (daemonConfigPath) console.log(`CDDS daemon config: ${daemonConfigPath}`);
				for (const svc of services) {
					console.log(`${svc.name} service: ${svc.status}`);
				}
			}
		} catch (err: any) {
			console.error(`Status check failed: ${err.message}`);
			process.exit(1);
		}
		return;
	} else if (command === 'version' || command === '--version' || command === '-v') {
		console.log(`v${await getDisplayVersion()}`);
		return;
	} else if (command === 'upgrade') {
		await checkForUpdates();
		return;
	} else if (command === 'help' || command === '--help' || command === '-h') {
		console.log(`
Cloudflare Dynamic DNS Service v${await getDisplayVersion()}

Usage:

  cdds              Open interactive service manager (UI)
  cdds start        Run daemon in foreground (blocks terminal)
  cdds daemon       Run daemon in background (detached)
  cdds stop         Stop background daemon
  cdds status       Show status of the daemon and installed services (--json supported)
  cdds check        Validate configuration and probe Cloudflare API, zones and IP (--json supported)
  cdds logs         Show daemon logs (-f follow, -n lines, --systemd, --file <path>)
  cdds config       Scriptable config access: config list|get|set|unset (see: cdds config --help)
  cdds upgrade      Check for updates and optionally upgrade
  cdds version      Show version information (-v, --version)
  cdds help         Show this help message

Global options (may be placed before or after the command):
  --env, -e <path>  Use a custom configuration file instead of ./.env
  --debug, -d       Enable debug logging for the CLI
  --dry-run         (with "start") Log DNS changes without calling the Cloudflare API
  --allow-multiple  (with "start") Run even if another CDDS instance is already running
  --dev             Dev mode: "upgrade" tracks the latest git commit instead of npm releases
`);
		return;
	}

	// Interactive Mode
	// One-time "updated" notice: compare the version this CLI last ran as with
	// the installed one (also catches updates installed manually via the package
	// manager). Shown once in the first menu render, then the marker advances.
	let updateNotice = '';
	try {
		const currentVersion = normalizeVersion(await getPackageVersion());
		const lastSeen = readLastSeenVersion();
		if (lastSeen && lastSeen !== currentVersion) {
			updateNotice = `\x1b[32m\x1b[1m✓ CDDS was updated: v${lastSeen} → v${currentVersion}\x1b[0m\n`;
		}
		writeLastSeenVersion(currentVersion);
	} catch {}

	let view = 'menu';

	const pm2Available = isPM2Available();
	const systemdAvailable = isSystemdAvailable();
	const isMacOS = process.platform === 'darwin';

	while (true) {
		const existingConfig = await parseEnv();
		let configError = '';
		if (existingConfig) {
			try {
				validateConfig(existingConfig);
			} catch (e: any) {
				configError = e.message;
			}
		}
		const isConfigValid = !!(existingConfig && !configError);

		if (view === 'menu') {
			const hasEndpoint = !!(existingConfig?.logEndpoint && existingConfig.logEndpoint !== 'false');
			const menuItems = [{ label: existingConfig ? 'Edit existing configuration' : 'Run configuration wizard', value: 'env' }, ...(existingConfig ? [{ label: 'View current configuration', value: 'config-view' }] : []), { label: 'Check configuration', value: 'check' }, { label: 'Logs', value: 'logs' }, ...(hasEndpoint ? [{ label: 'Send test notification', value: 'test-notify' }] : []), { label: 'Manage Daemon (built-in)', value: 'daemon' }, ...(systemdAvailable ? [{ label: `Manage Systemd Service${!_isRoot ? ' (requires root)' : ''}`, value: 'systemd' }] : []), ...(isMacOS ? [{ label: `Manage Launchd Service (macOS)${!_isRoot ? ' (requires root)' : ''}`, value: 'launchd', disabled: !_isRoot }] : []), ...(isWindows ? [{ label: `Manage Windows Task Scheduler${!_isAdmin ? ' (requires Administrator)' : ''}`, value: 'taskscheduler', disabled: !_isAdmin }] : []), ...(pm2Available ? [{ label: 'Manage PM2 Service', value: 'pm2' }] : []), { label: 'Check for updates', value: 'update' }, { label: 'Exit', value: 'exit' }];

			let configPathStr = '';
			const isCustomEnv = !!process.env.CDDS_ENV_PATH;
			const currentEnvPath = getEnvPath();

			if (existingConfig) {
				if (configError) {
					configPathStr = `\x1b[31mConfig: ${currentEnvPath} (Missing required fields)\x1b[0m\n`;
				} else {
					configPathStr = `\x1b[90mConfig: ${currentEnvPath}\x1b[0m\n`;
				}
			} else if (isCustomEnv) {
				let accessError: any = null;
				try {
					await fsPromises.access(currentEnvPath, (await import('fs')).constants.R_OK);
				} catch (e) {
					accessError = e;
				}

				if (accessError) {
					if (accessError.code === 'ENOENT') {
						configPathStr = `\x1b[90mConfig: ${currentEnvPath} (File does not exist)\x1b[0m\n`;
					} else {
						configPathStr = `\x1b[31mConfig: ${currentEnvPath} (Permission denied / Access error)\x1b[0m\n`;
					}
				} else {
					configPathStr = `\x1b[31mConfig: ${currentEnvPath} (Invalid format)\x1b[0m\n`;
				}
			}

			const debugTag = process.env.CDDS_DEBUG === 'true' ? ' \x1b[33m[DEBUG MODE]\x1b[0m' : '';

			const rt = detectRuntime();
			const sudoTag = rt.isSudo ? ' \x1b[32m[SUDO]\x1b[0m' : '';
			const devTag = isDevMode() ? ' \x1b[35m[DEV]\x1b[0m' : '';
			const sudoWarning = rt.isSudo && !existingConfig ? `\x1b[93m[!] WARNING: Sudo detected but config was not found.\n    If you rely on local environment variables (like CDDS_ENV_PATH), they may have been wiped.\n    Recommendation: Use "sudo -E cdds" to preserve them.\x1b[0m\n\n` : '';

			const header = updateNotice + `\x1b[34m\x1b[1mCloudflare Dynamic DNS Service v${await getDisplayVersion()}\x1b[0m${debugTag}${sudoTag}${devTag}\n` + configPathStr + '\n' + sudoWarning + 'Select an action:';
			updateNotice = '';
			const action = await selectPrompt(header, menuItems);
			if (action === 'exit') break;
			view = action;
		} else if (view === 'env') {
			const nextAction = await runEnvWizard(existingConfig);
			view = nextAction;
		} else if (view === 'install_prompt') {
			const action = await selectPrompt('Which service manager would you like to use?', [...(systemdAvailable ? [{ label: `Systemd (Debian/Ubuntu)${!_isRoot ? ' (requires root)' : ''}`, value: 'systemd', disabled: !_isRoot }] : []), ...(isMacOS ? [{ label: `Launchd (macOS LaunchDaemon)${!_isRoot ? ' (requires root)' : ''}`, value: 'launchd', disabled: !_isRoot }] : []), ...(isWindows ? [{ label: `Windows Task Scheduler${!_isAdmin ? ' (requires Administrator)' : ''}`, value: 'taskscheduler', disabled: !_isAdmin }] : []), ...(pm2Available ? [{ label: 'PM2 (detected in PATH)', value: 'pm2' }] : []), { label: 'Nevermind, return to main menu', value: 'menu' }]);
			view = action;
		} else if (view === 'daemon') {
			await runDaemonManager();
			view = 'menu';
		} else if (view === 'taskscheduler') {
			await runTaskSchedulerManager();
			view = 'menu';
		} else if (view === 'systemd') {
			await runSystemdManager();
			view = 'menu';
		} else if (view === 'pm2') {
			await runPM2Manager();
			view = 'menu';
		} else if (view === 'launchd') {
			await runLaunchdManager();
			view = 'menu';
		} else if (view === 'config-view') {
			try {
				await runConfigPreview();
			} catch (e: any) {
				console.error(`Failed to read configuration: ${e.message}`);
			}
			await pressEnterToReturn();
			view = 'menu';
		} else if (view === 'check') {
			try {
				await runCheck(false);
			} catch (e: any) {
				console.error(`Configuration check failed: ${e.message}`);
			}
			await pressEnterToReturn();
			view = 'menu';
		} else if (view === 'logs') {
			const sub = await selectPrompt('--- LOGS ---', [
				{ label: 'Show logs', value: 'show' },
				{ label: 'Show logs (real time)', value: 'follow' },
				{ label: 'Wipe logs', value: 'wipe' },
				{ label: 'Go Back', value: 'back' },
			]);
			if (sub === 'show') {
				try {
					await runLogs([]);
				} catch (e: any) {
					console.error(`Failed to show logs: ${e.message}`);
				}
				await pressEnterToReturn();
			} else if (sub === 'follow') {
				try {
					await runLogs(['-f'], { stopOnSigint: true });
				} catch (e: any) {
					console.error(`Failed to show logs: ${e.message}`);
				}
				await pressEnterToReturn();
			} else if (sub === 'wipe') {
				try {
					await runWipeLogs();
				} catch (e: any) {
					console.error(`Failed to wipe logs: ${e.message}`);
				}
				await pressEnterToReturn();
			}
			view = 'menu';
		} else if (view === 'test-notify') {
			if (existingConfig) await runTestNotification(existingConfig);
			await pressEnterToReturn();
			view = 'menu';
		} else if (view === 'update') {
			await checkForUpdates();
			view = 'menu';
		}
	}
};

if (process.env.NODE_ENV !== 'test' && process.env.BUN_ENV !== 'test') {
	main().catch(console.error);
}
