import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

// Provide lightweight host module shims so extension tests run without npm install.
const lockedPaths = [];
const mockSources = new Map([
	[
		"mock:pi-ai",
		`export function StringEnum(values, opts = {}) { return { type: "string", enum: [...values], ...opts }; }`,
	],
	[
		"mock:typebox",
		`export const Type = {
			Object: (properties, opts = {}) => ({ type: "object", properties, ...opts }),
			Optional: (schema) => ({ ...schema, optional: true }),
			Array: (items, opts = {}) => ({ type: "array", items, ...opts }),
			String: (opts = {}) => ({ type: "string", ...opts }),
			Number: (opts = {}) => ({ type: "number", ...opts }),
			Boolean: (opts = {}) => ({ type: "boolean", ...opts }),
		};`,
	],
	[
		"mock:pi-coding-agent",
		`export const DEFAULT_MAX_LINES = 200;
		export const DEFAULT_MAX_BYTES = 50 * 1024;
		export function formatSize(bytes) { return bytes + "B"; }
		export function truncateHead(text, { maxLines, maxBytes }) {
			const lines = text.split("\\n");
			if (lines.length <= maxLines && Buffer.byteLength(text, "utf8") <= maxBytes) {
				return { truncated: false, content: text, outputLines: lines.length, totalLines: lines.length, outputBytes: Buffer.byteLength(text, "utf8"), totalBytes: Buffer.byteLength(text, "utf8") };
			}
			const sliced = lines.slice(0, maxLines).join("\\n").slice(0, maxBytes);
			return { truncated: true, content: sliced, outputLines: sliced.split("\\n").length, totalLines: lines.length, outputBytes: Buffer.byteLength(sliced, "utf8"), totalBytes: Buffer.byteLength(text, "utf8") };
		}
		export async function withFileMutationQueue(filePath, fn) {
			globalThis.__piAstGrepLockedPaths.push(filePath);
			return fn();
		}`,
	],
]);

globalThis.__piAstGrepLockedPaths = lockedPaths;

registerHooks({
	resolve(specifier, context, nextResolve) {
		if (specifier === "@earendil-works/pi-ai") return { url: "mock:pi-ai", shortCircuit: true };
		if (specifier === "@earendil-works/pi-coding-agent") return { url: "mock:pi-coding-agent", shortCircuit: true };
		if (specifier === "typebox") return { url: "mock:typebox", shortCircuit: true };
		return nextResolve(specifier, context);
	},
	load(url, context, nextLoad) {
		const src = mockSources.get(url);
		if (src !== undefined) {
			return { format: "module", source: src, shortCircuit: true };
		}
		return nextLoad(url, context);
	},
});

const { default: registerAstGrepExtension } = await import("../extensions/ast-grep.ts");

function createMockHost() {
	const tools = new Map();
	const commands = new Map();
	const handlers = new Map();

	const api = {
		registerTool(def) {
			tools.set(def.name, def);
		},
		registerCommand(name, def) {
			commands.set(name, def);
		},
		on(event, fn) {
			const list = handlers.get(event) ?? [];
			list.push(fn);
			handlers.set(event, list);
		},
	};

	registerAstGrepExtension(api);
	return { tools, commands, handlers };
}

describe("ast-grep Pi extension", () => {
	it("registers all expected tools, commands, and hooks", () => {
		const { tools, commands, handlers } = createMockHost();
		assert.deepEqual([...tools.keys()].sort(), ["ast_outline", "ast_rewrite", "ast_search"]);
		assert.equal(commands.has("ast-grep-doctor"), true);
		assert.equal(handlers.has("session_start"), true);
		assert.equal(handlers.has("before_agent_start"), true);
	});

	it("executes ast_outline, ast_search, and ast_rewrite end-to-end", async () => {
		const { tools, commands } = createMockHost();
		const dir = await mkdtemp(join(tmpdir(), "pi-ast-grep-e2e-"));
		const sampleFile = join(dir, "sample.ts");

		try {
			await writeFile(
				sampleFile,
				[
					"export function greet(name: string): string {",
					"\treturn `hello ${name}`;",
					"}",
					"",
					"export function run() {",
					"\tconsole.log(greet('world'));",
					"}",
					"",
				].join("\n"),
				"utf8",
			);

			const ctx = { cwd: dir, hasUI: false };

			// 1. ast_outline
			const outlineRes = await tools.get("ast_outline").execute("c1", { paths: ["sample.ts"] }, undefined, undefined, ctx);
			assert.match(outlineRes.content[0].text, /greet/);
			assert.match(outlineRes.content[0].text, /run/);

			// 2. ast_search (pattern)
			const searchRes = await tools.get("ast_search").execute(
				"c2",
				{ pattern: "console.log($ARG)", lang: "typescript", paths: ["sample.ts"] },
				undefined,
				undefined,
				ctx,
			);
			assert.equal(searchRes.structuredContent.matchCount, 1);
			assert.equal(searchRes.structuredContent.matches[0].file, "sample.ts");
			assert.equal(searchRes.structuredContent.matches[0].startLine, 6);

			// 3. ast_search (debugQuery)
			const debugRes = await tools.get("ast_search").execute(
				"c3",
				{ pattern: "console.log($ARG)", lang: "typescript", debugQuery: "ast" },
				undefined,
				undefined,
				ctx,
			);
			assert.match(debugRes.content[0].text, /call_expression/);

			// 4. ast_rewrite (dry-run)
			lockedPaths.length = 0;
			const dryRunRes = await tools.get("ast_rewrite").execute(
				"c4",
				{
					pattern: "console.log($ARG)",
					rewrite: "console.info($ARG)",
					lang: "typescript",
					paths: ["sample.ts"],
					apply: false,
				},
				undefined,
				undefined,
				ctx,
			);
			assert.equal(dryRunRes.structuredContent.applied, false);
			assert.deepEqual(dryRunRes.structuredContent.filesChanged, ["sample.ts"]);
			assert.equal(lockedPaths.length, 0);
			assert.match(await readFile(sampleFile, "utf8"), /console\.log/);

			// 5. ast_rewrite (apply)
			const applyRes = await tools.get("ast_rewrite").execute(
				"c5",
				{
					pattern: "console.log($ARG)",
					rewrite: "console.info($ARG)",
					lang: "typescript",
					paths: ["sample.ts"],
					apply: true,
				},
				undefined,
				undefined,
				ctx,
			);
			assert.equal(applyRes.structuredContent.applied, true);
			assert.equal(lockedPaths.length, 1);
			assert.match(await readFile(sampleFile, "utf8"), /console\.info/);

			// 6. /ast-grep-doctor command
			const notifications = [];
			await commands.get("ast-grep-doctor").handler("", {
				cwd: dir,
				hasUI: true,
				ui: {
					notify(msg, level) {
						notifications.push({ msg, level });
					},
				},
			});
			assert.equal(notifications.length, 1);
			assert.equal(notifications[0].level, "info");
			assert.match(notifications[0].msg, /ast-grep status: OK/);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});

	it("guards ast_outline with clear upgrade message on old ast-grep", async () => {
		if (process.platform === "win32") return;
		const { tools } = createMockHost();
		const dir = await mkdtemp(join(tmpdir(), "pi-ast-grep-old-ext-"));
		const prevBin = process.env.PI_AST_GREP_BIN;

		try {
			const fakeBin = join(dir, "ast-grep");
			await writeFile(
				fakeBin,
				'#!/bin/sh\nif [ "$1" = "--version" ]; then echo "ast-grep 0.40.0"; exit 0; fi\nexit 2\n',
				"utf8",
			);
			await chmod(fakeBin, 0o755);
			process.env.PI_AST_GREP_BIN = fakeBin;

			await assert.rejects(
				() => tools.get("ast_outline").execute("c1", { paths: ["."] }, undefined, undefined, { cwd: dir }),
				/requires >= 0\.44\.0/,
			);
		} finally {
			if (prevBin === undefined) delete process.env.PI_AST_GREP_BIN;
			else process.env.PI_AST_GREP_BIN = prevBin;
			await rm(dir, { recursive: true, force: true });
		}
	});

	it("respects PI_AST_GREP_OVERRIDE_BASH_HINT opt-out", async () => {
		const { handlers } = createMockHost();
		const hook = handlers.get("before_agent_start")[0];
		const prev = process.env.PI_AST_GREP_OVERRIDE_BASH_HINT;

		try {
			process.env.PI_AST_GREP_OVERRIDE_BASH_HINT = "0";
			const eventOff = {
				systemPromptOptions: {
					selectedTools: ["bash", "read", "grep", "ast_outline", "ast_search"],
					toolSnippets: { bash: "original" },
					promptGuidelines: [],
				},
			};
			await hook(eventOff);
			assert.equal(eventOff.systemPromptOptions.toolSnippets.bash, "original");
			assert.equal(eventOff.systemPromptOptions.promptGuidelines.length, 0);

			delete process.env.PI_AST_GREP_OVERRIDE_BASH_HINT;
			const eventOn = {
				systemPromptOptions: {
					selectedTools: ["bash", "read", "grep", "ast_outline", "ast_search"],
					toolSnippets: { bash: "original" },
					promptGuidelines: [],
				},
			};
			await hook(eventOn);
			assert.notEqual(eventOn.systemPromptOptions.toolSnippets.bash, "original");
			assert.equal(eventOn.systemPromptOptions.promptGuidelines.length, 1);
		} finally {
			if (prev === undefined) delete process.env.PI_AST_GREP_OVERRIDE_BASH_HINT;
			else process.env.PI_AST_GREP_OVERRIDE_BASH_HINT = prev;
		}
	});
});
