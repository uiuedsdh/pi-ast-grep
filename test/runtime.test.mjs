import assert from "node:assert/strict";
import { execFile as execFileCallback } from "node:child_process";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
	checkAstGrepEnvironment,
	formatInstallGuidance,
	formatUpgradeGuidance,
	getConfiguredAstGrepBin,
	isBashHintOverrideEnabled,
	isVersionAtLeast,
	MINIMUM_AST_GREP_VERSION,
	normalizePathArg,
	normalizePaths,
	parseAstGrepVersion,
	runAstGrep,
} from "../extensions/runtime.ts";

const execFile = promisify(execFileCallback);
const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

describe("runtime helpers", () => {
	it("parses and compares ast-grep versions", () => {
		assert.deepEqual(parseAstGrepVersion("ast-grep 0.45.3"), {
			major: 0,
			minor: 45,
			patch: 3,
			raw: "0.45.3",
		});
		assert.deepEqual(parseAstGrepVersion("ast-grep 0.44.0-alpha.1\n"), {
			major: 0,
			minor: 44,
			patch: 0,
			raw: "0.44.0-alpha.1",
		});
		assert.equal(parseAstGrepVersion("no version here"), null);

		assert.equal(isVersionAtLeast("0.44.0", MINIMUM_AST_GREP_VERSION), true);
		assert.equal(isVersionAtLeast("0.45.3", MINIMUM_AST_GREP_VERSION), true);
		assert.equal(isVersionAtLeast("1.0.0", MINIMUM_AST_GREP_VERSION), true);
		assert.equal(isVersionAtLeast("0.43.9", MINIMUM_AST_GREP_VERSION), false);
		assert.equal(isVersionAtLeast("invalid", MINIMUM_AST_GREP_VERSION), false);
	});

	it("handles env configuration and path normalization", () => {
		assert.equal(getConfiguredAstGrepBin({}), "ast-grep");
		assert.equal(getConfiguredAstGrepBin({ PI_AST_GREP_BIN: " /custom/sg " }), "/custom/sg");

		assert.equal(isBashHintOverrideEnabled({}), true);
		assert.equal(isBashHintOverrideEnabled({ PI_AST_GREP_OVERRIDE_BASH_HINT: "1" }), true);
		assert.equal(isBashHintOverrideEnabled({ PI_AST_GREP_OVERRIDE_BASH_HINT: "0" }), false);
		assert.equal(isBashHintOverrideEnabled({ PI_AST_GREP_OVERRIDE_BASH_HINT: "false" }), false);
		assert.equal(isBashHintOverrideEnabled({ PI_AST_GREP_OVERRIDE_BASH_HINT: "OFF" }), false);

		assert.equal(normalizePathArg("@src/app.ts"), "src/app.ts");
		assert.deepEqual(normalizePaths(undefined), ["."]);
		assert.deepEqual(normalizePaths([" @src ", "", "lib"]), ["src", "lib"]);
	});

	it("formats actionable install and upgrade guidance", () => {
		const install = formatInstallGuidance("ast-grep");
		assert.match(install, /brew install ast-grep/);
		assert.match(install, /npm install -g @ast-grep\/cli/);
		assert.match(install, /PI_AST_GREP_BIN/);

		const upgrade = formatUpgradeGuidance("ast-grep", "0.39.0");
		assert.match(upgrade, /0\.39\.0/);
		assert.match(upgrade, /0\.44\.0/);
		assert.match(upgrade, /brew upgrade ast-grep/);
	});

	it("reports missing binary cleanly", async () => {
		const missingBin = "/definitely/missing/ast-grep-binary-xyz";
		const check = await checkAstGrepEnvironment({ bin: missingBin });
		assert.equal(check.ok, false);
		assert.equal(check.outlineSupported, false);
		assert.match(check.error ?? "", /brew install ast-grep/);

		await assert.rejects(
			() => runAstGrep(["--version"], { cwd: REPO_ROOT, bin: missingBin }),
			/brew install ast-grep/,
		);
	});

	it("rejects ast-grep older than minimum version", async () => {
		if (process.platform === "win32") return;
		const dir = await mkdtemp(join(tmpdir(), "pi-ast-grep-old-"));
		try {
			const fakeBin = join(dir, "ast-grep");
			await writeFile(
				fakeBin,
				'#!/bin/sh\nif [ "$1" = "--version" ]; then echo "ast-grep 0.39.5"; exit 0; fi\nexit 2\n',
				"utf8",
			);
			await chmod(fakeBin, 0o755);

			const check = await checkAstGrepEnvironment({ bin: fakeBin, cwd: dir, probeOutline: true });
			assert.equal(check.ok, false);
			assert.equal(check.version, "0.39.5");
			assert.equal(check.meetsMinimumVersion, false);
			assert.equal(check.outlineSupported, false);
			assert.match(check.guidance ?? "", /Upgrade ast-grep/);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});

	it("detects system ast-grep and runs doctor script", async () => {
		const check = await checkAstGrepEnvironment({ cwd: REPO_ROOT, probeOutline: true });
		assert.equal(check.ok, true);
		assert.equal(check.outlineSupported, true);
		assert.ok(check.version);

		const { stdout } = await execFile(
			process.execPath,
			[join(REPO_ROOT, "scripts/doctor.mjs"), "--json"],
			{ cwd: REPO_ROOT },
		);
		const parsed = JSON.parse(stdout);
		assert.equal(parsed.ok, true);
		assert.ok(parsed.checks.some((c) => c.name === "ast-grep" && c.ok));
		assert.ok(parsed.checks.some((c) => c.name === "ast-grep-outline" && c.ok));
	});
});
