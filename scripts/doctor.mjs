#!/usr/bin/env node
/**
 * Read-only environment diagnostic for @uiuedsdh/pi-ast-grep.
 * Checks Node.js runtime, external ast-grep binary/version/outline support,
 * Pi CLI version (when available), and potential duplicate extension sources.
 */

import { execFile as execFileCallback } from "node:child_process";
import { accessSync, constants as fsConstants, existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, extname, isAbsolute, join, resolve } from "node:path";
import { promisify } from "node:util";

const execFile = promisify(execFileCallback);

const MINIMUM_NODE_MAJOR = 20;
const MINIMUM_AST_GREP_VERSION = "0.44.0";
const MINIMUM_PI_VERSION = "1.0.0";

function parseVersion(text) {
	const match = String(text || "").match(/(\d+)\.(\d+)\.(\d+)/);
	if (!match) return null;
	return {
		major: Number(match[1]),
		minor: Number(match[2]),
		patch: Number(match[3]),
		raw: match[0],
	};
}

function compareVersions(a, b) {
	if (a.major !== b.major) return a.major - b.major;
	if (a.minor !== b.minor) return a.minor - b.minor;
	return a.patch - b.patch;
}

function versionAtLeast(actual, minimum) {
	const a = parseVersion(actual);
	const b = parseVersion(minimum);
	if (!a || !b) return false;
	return compareVersions(a, b) >= 0;
}

function isExecutable(filePath) {
	try {
		accessSync(filePath, process.platform === "win32" ? fsConstants.F_OK : fsConstants.X_OK);
		return true;
	} catch {
		return false;
	}
}

function resolveOnPath(bin, env = process.env) {
	const trimmed = bin.trim();
	if (!trimmed) return undefined;
	if (isAbsolute(trimmed) || trimmed.includes("/") || trimmed.includes("\\")) {
		return isExecutable(trimmed) ? trimmed : undefined;
	}
	const pathValue = env.PATH || env.Path || "";
	const dirs = pathValue.split(delimiter).filter(Boolean);
	const exts =
		process.platform === "win32" && !extname(trimmed)
			? [".exe", ".cmd", ".bat", ".com"]
			: [""];
	for (const ext of exts) {
		for (const dir of dirs) {
			const candidate = join(dir, `${trimmed}${ext}`);
			if (isExecutable(candidate)) return candidate;
		}
	}
	return undefined;
}

async function execQuiet(bin, args, cwd) {
	const resolved = resolveOnPath(bin) || bin;
	const needsShell = process.platform === "win32" && /\.(cmd|bat)$/i.test(resolved);
	try {
		const { stdout, stderr } = await execFile(resolved, args, {
			cwd,
			env: { ...process.env, NO_COLOR: "1" },
			shell: needsShell,
		});
		return { ok: true, stdout, stderr, exitCode: 0 };
	} catch (err) {
		return {
			ok: false,
			stdout: err.stdout || "",
			stderr: err.stderr || "",
			code: err.code,
			exitCode: typeof err.code === "number" ? err.code : 1,
			message: err.message,
		};
	}
}

function readSettingsPackages(filePath) {
	if (!existsSync(filePath)) return [];
	try {
		const raw = JSON.parse(readFileSync(filePath, "utf8"));
		if (!Array.isArray(raw.packages)) return [];
		return raw.packages
			.map((entry) => (typeof entry === "string" ? entry : entry?.source))
			.filter((s) => typeof s === "string" && /ast-grep/i.test(s));
	} catch {
		return [];
	}
}

function detectDuplicateSources(cwd, agentDir) {
	const found = [];
	for (const ext of ["ast-grep.ts", "ast-grep.js"]) {
		const globalFile = join(agentDir, "extensions", ext);
		if (existsSync(globalFile)) found.push(globalFile);
		const localFile = join(cwd, ".pi", "extensions", ext);
		if (existsSync(localFile)) found.push(localFile);
	}
	for (const settingsPath of [join(agentDir, "settings.json"), join(cwd, ".pi", "settings.json")]) {
		for (const pkg of readSettingsPackages(settingsPath)) {
			found.push(`${settingsPath} -> ${pkg}`);
		}
	}
	return found;
}

function printUsage() {
	console.log(`pi-ast-grep-doctor

Checks that your environment is ready to run @uiuedsdh/pi-ast-grep.

Usage:
  pi-ast-grep-doctor [--cwd <dir>] [--agent-dir <dir>] [--json]

Options:
  --cwd <dir>        Project directory to inspect (default: current directory)
  --agent-dir <dir>  Pi global agent directory (default: ~/.pi/agent)
  --json             Print machine-readable JSON output
  -h, --help         Show this help
`);
}

function parseCliArgs(argv) {
	let cwd = process.cwd();
	let agentDir = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
	let json = false;
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "-h" || arg === "--help") {
			printUsage();
			process.exit(0);
		} else if (arg === "--json") {
			json = true;
		} else if (arg === "--cwd" && argv[i + 1]) {
			cwd = resolve(argv[++i]);
		} else if (arg === "--agent-dir" && argv[i + 1]) {
			agentDir = resolve(argv[++i]);
		} else {
			console.error(`Unknown argument: ${arg}`);
			process.exit(2);
		}
	}
	return { cwd, agentDir, json };
}

async function main() {
	const { cwd, agentDir, json } = parseCliArgs(process.argv.slice(2));
	const checks = [];
	const warnings = [];

	// 1. Node.js version
	const nodeParsed = parseVersion(process.versions.node);
	const nodeOk = Boolean(nodeParsed && nodeParsed.major >= MINIMUM_NODE_MAJOR);
	checks.push({
		name: "node",
		ok: nodeOk,
		detail: `v${process.versions.node} (minimum: v${MINIMUM_NODE_MAJOR}.0.0)`,
		remediation: nodeOk ? undefined : `Upgrade Node.js to >= ${MINIMUM_NODE_MAJOR}.0.0.`,
	});

	// 2. ast-grep binary & version
	const bin = process.env.PI_AST_GREP_BIN?.trim() || "ast-grep";
	const resolvedBin = resolveOnPath(bin);
	const versionRes = await execQuiet(bin, ["--version"], cwd);
	const parsedSg = parseVersion(`${versionRes.stdout}\n${versionRes.stderr}`);
	const sgVersionOk = Boolean(versionRes.ok && parsedSg && versionAtLeast(parsedSg.raw, MINIMUM_AST_GREP_VERSION));

	if (!versionRes.ok || !parsedSg) {
		checks.push({
			name: "ast-grep",
			ok: false,
			detail: `binary '${bin}' not found or failed to execute`,
			remediation:
				"Install ast-grep (>= 0.44.0): brew install ast-grep | npm i -g @ast-grep/cli | cargo install ast-grep --locked (or set PI_AST_GREP_BIN).",
		});
		checks.push({
			name: "ast-grep-outline",
			ok: false,
			detail: "skipped (ast-grep unavailable)",
		});
	} else {
		checks.push({
			name: "ast-grep",
			ok: sgVersionOk,
			detail: `${parsedSg.raw} at ${resolvedBin || bin} (minimum: ${MINIMUM_AST_GREP_VERSION})`,
			remediation: sgVersionOk
				? undefined
				: `Upgrade ast-grep to >= ${MINIMUM_AST_GREP_VERSION} (e.g. 'brew upgrade ast-grep' or 'npm i -g @ast-grep/cli@latest').`,
		});

		// 3. ast-grep outline subcommand probe
		const outlineRes = await execQuiet(bin, ["outline", "--help"], cwd);
		checks.push({
			name: "ast-grep-outline",
			ok: outlineRes.ok,
			detail: outlineRes.ok ? "'ast-grep outline' supported" : "'ast-grep outline' subcommand not supported",
			remediation: outlineRes.ok
				? undefined
				: `Upgrade ast-grep to >= ${MINIMUM_AST_GREP_VERSION} so ast_outline works.`,
		});
	}

	// 4. Pi CLI check (advisory if not on PATH)
	const piRes = await execQuiet("pi", ["--version"], cwd);
	const parsedPi = parseVersion(`${piRes.stdout}\n${piRes.stderr}`);
	if (piRes.ok && parsedPi) {
		const piOk = versionAtLeast(parsedPi.raw, MINIMUM_PI_VERSION);
		checks.push({
			name: "pi",
			ok: piOk,
			detail: `${parsedPi.raw} (minimum: ${MINIMUM_PI_VERSION})`,
			remediation: piOk ? undefined : `Upgrade Pi coding agent to >= ${MINIMUM_PI_VERSION}.`,
		});
	} else {
		warnings.push("Could not detect `pi --version` on PATH (this is fine if Pi is invoked via a custom path).");
	}

	// 5. Duplicate source check
	const sources = detectDuplicateSources(cwd, agentDir);
	if (sources.length > 1) {
		warnings.push(
			`Multiple ast-grep extension sources detected (may cause duplicate tool registration):\n  - ${sources.join("\n  - ")}`,
		);
	}

	const ok = checks.every((c) => c.ok);
	if (json) {
		console.log(JSON.stringify({ ok, checks, warnings }, null, 2));
	} else {
		console.log(`@uiuedsdh/pi-ast-grep doctor: ${ok ? "PASS" : "FAIL"}\n`);
		for (const check of checks) {
			const icon = check.ok ? "[OK]" : "[FAIL]";
			console.log(`${icon} ${check.name}: ${check.detail}`);
			if (check.remediation) {
				console.log(`       -> ${check.remediation}`);
			}
		}
		if (warnings.length > 0) {
			console.log("\nWarnings:");
			for (const w of warnings) {
				console.log(`  - ${w}`);
			}
		}
	}

	process.exit(ok ? 0 : 1);
}

main();
