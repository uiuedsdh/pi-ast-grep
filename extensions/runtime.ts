import { spawn } from "node:child_process";
import { accessSync, constants as fsConstants } from "node:fs";
import { delimiter, extname, isAbsolute, join } from "node:path";

export const DEFAULT_AST_GREP_BIN = "ast-grep";
export const MINIMUM_AST_GREP_VERSION = "0.44.0";
export const MAX_BUFFER_BYTES = 32 * 1024 * 1024;

export interface ExecResult {
	stdout: string;
	stderr: string;
	exitCode: number;
}

export interface ParsedVersion {
	major: number;
	minor: number;
	patch: number;
	raw: string;
}

export interface AstGrepCheckResult {
	ok: boolean;
	bin: string;
	resolvedPath?: string;
	version?: string;
	meetsMinimumVersion: boolean;
	outlineSupported: boolean;
	error?: string;
	guidance?: string;
}

export interface RunAstGrepOptions {
	cwd: string;
	signal?: AbortSignal;
	stdin?: string;
	bin?: string;
	env?: NodeJS.ProcessEnv;
}

export function getConfiguredAstGrepBin(env: NodeJS.ProcessEnv = process.env): string {
	const configured = env.PI_AST_GREP_BIN?.trim();
	return configured || DEFAULT_AST_GREP_BIN;
}

export function isBashHintOverrideEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	const raw = env.PI_AST_GREP_OVERRIDE_BASH_HINT?.trim().toLowerCase();
	if (!raw) return true;
	return !["0", "false", "off", "no"].includes(raw);
}

export function normalizePathArg(raw: string): string {
	return raw.startsWith("@") ? raw.slice(1) : raw;
}

export function normalizePaths(paths: string[] | undefined): string[] {
	if (!paths || paths.length === 0) return ["."];
	return paths.map((p) => normalizePathArg(p.trim())).filter(Boolean);
}

export function parseAstGrepVersion(output: string): ParsedVersion | null {
	const match = output.match(/(\d+)\.(\d+)\.(\d+)(?:[-+][^\s]+)?/);
	if (!match) return null;
	return {
		major: Number(match[1]),
		minor: Number(match[2]),
		patch: Number(match[3]),
		raw: match[0],
	};
}

export function compareVersions(a: ParsedVersion, b: ParsedVersion): number {
	if (a.major !== b.major) return a.major - b.major;
	if (a.minor !== b.minor) return a.minor - b.minor;
	return a.patch - b.patch;
}

export function isVersionAtLeast(version: string, minimum: string = MINIMUM_AST_GREP_VERSION): boolean {
	const parsedVersion = parseAstGrepVersion(version);
	const parsedMin = parseAstGrepVersion(minimum);
	if (!parsedVersion || !parsedMin) return false;
	return compareVersions(parsedVersion, parsedMin) >= 0;
}

export function formatInstallGuidance(bin: string = DEFAULT_AST_GREP_BIN): string {
	return [
		`ast-grep binary ('${bin}') not found.`,
		`Install ast-grep (>= ${MINIMUM_AST_GREP_VERSION}) using one of:`,
		"  - macOS / Linux (Homebrew): brew install ast-grep",
		"  - npm (cross-platform):     npm install -g @ast-grep/cli",
		"  - Cargo:                    cargo install ast-grep --locked",
		"  - Windows (Scoop / Winget): scoop install ast-grep  |  winget install ast-grep.ast-grep",
		"Or set PI_AST_GREP_BIN=/absolute/path/to/ast-grep.",
	].join("\n");
}

export function formatUpgradeGuidance(
	bin: string,
	foundVersion: string | undefined,
	minimumVersion: string = MINIMUM_AST_GREP_VERSION,
): string {
	const foundLabel = foundVersion ? `found ${foundVersion}` : "older build without 'outline' subcommand";
	return [
		`ast-grep binary ('${bin}') does not support 'ast-grep outline' (${foundLabel}; requires >= ${minimumVersion}).`,
		"Upgrade ast-grep using one of:",
		"  - Homebrew: brew upgrade ast-grep",
		"  - npm:      npm install -g @ast-grep/cli@latest",
		"  - Cargo:    cargo install ast-grep --locked --force",
		"Or point PI_AST_GREP_BIN to an ast-grep >= " + minimumVersion + " binary.",
	].join("\n");
}

function isExecutableFile(filePath: string, platform: NodeJS.Platform): boolean {
	try {
		accessSync(filePath, platform === "win32" ? fsConstants.F_OK : fsConstants.X_OK);
		return true;
	} catch {
		return false;
	}
}

/**
 * Resolves a command name or path against PATH without external dependencies.
 * On Windows, prefers native `.exe` binaries before `.cmd`/`.bat` shims so
 * complex AST patterns and multi-line inline rules do not go through cmd.exe.
 */
export function resolveBinaryOnPath(
	bin: string,
	env: NodeJS.ProcessEnv = process.env,
	platform: NodeJS.Platform = process.platform,
): string | undefined {
	const trimmed = bin.trim();
	if (!trimmed) return undefined;

	const hasPathSep = trimmed.includes("/") || trimmed.includes("\\");
	const winExts =
		platform === "win32"
			? [
					".exe",
					...(env.PATHEXT || ".EXE;.CMD;.BAT;.COM")
						.split(";")
						.map((ext) => ext.trim().toLowerCase())
						.filter((ext) => ext && ext !== ".exe"),
				]
			: [""];

	if (isAbsolute(trimmed) || hasPathSep) {
		if (isExecutableFile(trimmed, platform)) return trimmed;
		if (platform === "win32" && !extname(trimmed)) {
			for (const ext of winExts) {
				const candidate = `${trimmed}${ext}`;
				if (isExecutableFile(candidate, platform)) return candidate;
			}
		}
		return undefined;
	}

	const pathValue = env.PATH || env.Path || "";
	if (!pathValue) return undefined;

	const dirs = pathValue.split(delimiter).filter(Boolean);
	const hasExt = platform === "win32" && Boolean(extname(trimmed));
	const extsToTry = hasExt ? [""] : winExts;

	// Prefer native executables over batch shims across all PATH directories on Windows.
	if (platform === "win32" && !hasExt) {
		for (const ext of extsToTry) {
			for (const dir of dirs) {
				const candidate = join(dir, `${trimmed}${ext}`);
				if (isExecutableFile(candidate, platform)) return candidate;
			}
		}
		return undefined;
	}

	for (const dir of dirs) {
		const candidate = join(dir, trimmed);
		if (isExecutableFile(candidate, platform)) return candidate;
	}
	return undefined;
}

export function runAstGrep(args: string[], options: RunAstGrepOptions): Promise<ExecResult> {
	const env = options.env ?? process.env;
	const configuredBin = options.bin ?? getConfiguredAstGrepBin(env);
	const resolvedBin = resolveBinaryOnPath(configuredBin, env) ?? configuredBin;
	const needsWindowsShell =
		process.platform === "win32" && /\.(cmd|bat)$/i.test(resolvedBin);

	return new Promise((resolvePromise, rejectPromise) => {
		if (options.signal?.aborted) {
			rejectPromise(new Error("Operation aborted"));
			return;
		}

		const child = spawn(resolvedBin, args, {
			cwd: options.cwd,
			stdio: ["pipe", "pipe", "pipe"],
			env: { ...env, NO_COLOR: "1" },
			shell: needsWindowsShell,
		});

		let stdoutBytes = 0;
		let stderrBytes = 0;
		const stdoutChunks: Buffer[] = [];
		const stderrChunks: Buffer[] = [];
		let settled = false;

		const finish = (fn: () => void) => {
			if (!settled) {
				settled = true;
				options.signal?.removeEventListener("abort", onAbort);
				fn();
			}
		};

		const onAbort = () => {
			child.kill("SIGTERM");
			finish(() => rejectPromise(new Error("Operation aborted")));
		};
		options.signal?.addEventListener("abort", onAbort, { once: true });

		child.stdout.on("data", (chunk: Buffer) => {
			if (stdoutBytes < MAX_BUFFER_BYTES) {
				stdoutChunks.push(chunk);
				stdoutBytes += chunk.length;
			}
		});

		child.stderr.on("data", (chunk: Buffer) => {
			if (stderrBytes < MAX_BUFFER_BYTES) {
				stderrChunks.push(chunk);
				stderrBytes += chunk.length;
			}
		});

		child.on("error", (err: NodeJS.ErrnoException) => {
			if (err.code === "ENOENT") {
				finish(() => rejectPromise(new Error(formatInstallGuidance(configuredBin))));
				return;
			}
			finish(() => rejectPromise(new Error(`Failed to spawn ast-grep ('${configuredBin}'): ${err.message}`)));
		});

		child.on("close", (code) => {
			finish(() =>
				resolvePromise({
					stdout: Buffer.concat(stdoutChunks).toString("utf8"),
					stderr: Buffer.concat(stderrChunks).toString("utf8"),
					exitCode: code ?? 1,
				}),
			);
		});

		if (options.stdin !== undefined) {
			child.stdin.write(options.stdin);
		}
		child.stdin.end();
	});
}

export async function checkAstGrepEnvironment(
	options: {
		cwd?: string;
		bin?: string;
		env?: NodeJS.ProcessEnv;
		signal?: AbortSignal;
		probeOutline?: boolean;
	} = {},
): Promise<AstGrepCheckResult> {
	const env = options.env ?? process.env;
	const cwd = options.cwd ?? process.cwd();
	const bin = options.bin ?? getConfiguredAstGrepBin(env);
	const resolvedPath = resolveBinaryOnPath(bin, env);

	let versionRes: ExecResult;
	try {
		versionRes = await runAstGrep(["--version"], { cwd, bin, env, signal: options.signal });
	} catch (err: unknown) {
		const message = err instanceof Error ? err.message : String(err);
		return {
			ok: false,
			bin,
			resolvedPath,
			meetsMinimumVersion: false,
			outlineSupported: false,
			error: message,
			guidance: formatInstallGuidance(bin),
		};
	}

	const combined = `${versionRes.stdout}\n${versionRes.stderr}`.trim();
	const parsed = parseAstGrepVersion(combined);
	if (versionRes.exitCode !== 0 || !parsed) {
		const error = `Unable to determine ast-grep version from '${bin} --version': ${combined || `exit ${versionRes.exitCode}`}`;
		return {
			ok: false,
			bin,
			resolvedPath,
			meetsMinimumVersion: false,
			outlineSupported: false,
			error,
			guidance: formatInstallGuidance(bin),
		};
	}

	const meetsMinimumVersion = isVersionAtLeast(parsed.raw, MINIMUM_AST_GREP_VERSION);
	let outlineSupported = meetsMinimumVersion;

	if (options.probeOutline || meetsMinimumVersion) {
		try {
			const outlineRes = await runAstGrep(["outline", "--help"], {
				cwd,
				bin,
				env,
				signal: options.signal,
			});
			outlineSupported = outlineRes.exitCode === 0;
		} catch {
			outlineSupported = false;
		}
	}

	if (!meetsMinimumVersion || !outlineSupported) {
		const guidance = formatUpgradeGuidance(bin, parsed.raw, MINIMUM_AST_GREP_VERSION);
		return {
			ok: false,
			bin,
			resolvedPath,
			version: parsed.raw,
			meetsMinimumVersion,
			outlineSupported,
			error: guidance,
			guidance,
		};
	}

	return {
		ok: true,
		bin,
		resolvedPath,
		version: parsed.raw,
		meetsMinimumVersion: true,
		outlineSupported: true,
	};
}

export function formatDoctorSummary(result: AstGrepCheckResult, env: NodeJS.ProcessEnv = process.env): string {
	const lines = [
		`ast-grep status: ${result.ok ? "OK" : "NEEDS ATTENTION"}`,
		`  binary:   ${result.bin}${result.resolvedPath ? ` (${result.resolvedPath})` : " (not found on PATH)"}`,
		`  version:  ${result.version ?? "unknown"} (minimum: ${MINIMUM_AST_GREP_VERSION})`,
		`  outline:  ${result.outlineSupported ? "supported" : "unsupported"}`,
		`  bashHint: ${isBashHintOverrideEnabled(env) ? "override enabled" : "override disabled (PI_AST_GREP_OVERRIDE_BASH_HINT)"}`,
	];
	if (!result.ok && result.guidance) {
		lines.push("", result.guidance);
	}
	return lines.join("\n");
}
