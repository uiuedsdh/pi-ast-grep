/**
 * ast-grep extension for Pi coding agent
 *
 * Registers three AST-aware tools designed to complement Pi's built-in read/grep/edit tools:
 * - ast_outline: symbol/signature/import/export skeletons with exact line numbers
 * - ast_search: AST pattern, ESQuery node kind, relational inline YAML rules, and AST debug mode
 * - ast_rewrite: dry-run preview and apply for cross-file structural refactors
 *
 * External dependency model:
 * Requires an external `ast-grep` binary (>= 0.44.0 for `ast_outline`) on PATH
 * or configured via `PI_AST_GREP_BIN`. Run `/ast-grep-doctor` to verify setup.
 */

import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { StringEnum } from "@earendil-works/pi-ai";
import {
	DEFAULT_MAX_BYTES,
	DEFAULT_MAX_LINES,
	type ExtensionAPI,
	formatSize,
	truncateHead,
	withFileMutationQueue,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
	type AstGrepCheckResult,
	checkAstGrepEnvironment,
	formatDoctorSummary,
	formatUpgradeGuidance,
	getConfiguredAstGrepBin,
	isBashHintOverrideEnabled,
	MINIMUM_AST_GREP_VERSION,
	normalizePaths,
	runAstGrep,
} from "./runtime.ts";

const DEFAULT_SEARCH_LIMIT = 100;

async function truncateWithTempFile(
	text: string,
	prefix: string,
): Promise<{ text: string; truncated: boolean; fullOutputPath?: string }> {
	const truncation = truncateHead(text, {
		maxLines: DEFAULT_MAX_LINES,
		maxBytes: DEFAULT_MAX_BYTES,
	});
	if (!truncation.truncated) {
		return { text: truncation.content, truncated: false };
	}

	const dir = await mkdtemp(join(tmpdir(), `pi-${prefix}-`));
	const fullOutputPath = join(dir, "output.txt");
	await writeFile(fullOutputPath, text, "utf8");

	const notice = `\n\n[Output truncated: showing ${truncation.outputLines} of ${truncation.totalLines} lines (${formatSize(truncation.outputBytes)} of ${formatSize(truncation.totalBytes)}). Full output saved to: ${fullOutputPath}]`;
	return {
		text: truncation.content + notice,
		truncated: true,
		fullOutputPath,
	};
}

function toDisplayPath(filePath: string, cwd: string): string {
	const rel = relative(cwd, filePath);
	return rel && !rel.startsWith("..") ? rel : filePath;
}

async function runWithFileQueues<T>(paths: string[], fn: () => Promise<T>): Promise<T> {
	const uniqueSorted = [...new Set(paths)].sort();
	const runAt = (index: number): Promise<T> => {
		if (index >= uniqueSorted.length) return fn();
		return withFileMutationQueue(uniqueSorted[index], () => runAt(index + 1));
	};
	return runAt(0);
}

function appendGlobs(args: string[], globs: string[] | undefined) {
	if (!globs) return;
	for (const g of globs) {
		if (g.trim()) args.push("--globs", g.trim());
	}
}

interface AstGrepJsonMatch {
	text: string;
	file: string;
	range: {
		start: { line: number; column: number };
		end: { line: number; column: number };
	};
	ruleId?: string;
	message?: string;
}

const outlineParams = Type.Object({
	paths: Type.Optional(
		Type.Array(Type.String(), {
			description: "File or directory paths to inspect (default: ['.'])",
		}),
	),
	items: Type.Optional(
		StringEnum(["auto", "structure", "exports", "imports", "all"] as const, {
			description:
				"Top-level items to include (default: 'auto' -> 'structure' for files, 'exports' for directories)",
		}),
	),
	view: Type.Optional(
		StringEnum(["auto", "names", "signatures", "digest", "expanded"] as const, {
			description:
				"Presentation density (default: 'auto' -> 'digest' for files, 'names' for directories)",
		}),
	),
	types: Type.Optional(
		Type.Array(Type.String(), {
			description: "Keep only top-level symbol types, e.g. ['struct', 'enum', 'function', 'impl', 'class']",
		}),
	),
	match: Type.Optional(
		Type.String({
			description: "Regex filter against top-level item names and signatures",
		}),
	),
	pubMembers: Type.Optional(
		Type.Boolean({
			description: "Display only public members in member views (default: false)",
		}),
	),
	lang: Type.Optional(
		Type.String({
			description: "Restrict parsing to one language, e.g. 'rust', 'typescript', 'python'",
		}),
	),
	globs: Type.Optional(
		Type.Array(Type.String(), {
			description: "Include or exclude file globs, e.g. ['src/**/*.rs', '!**/tests.rs']",
		}),
	),
});

const outlineOutputSchema = Type.Object({
	output: Type.String(),
	truncated: Type.Boolean(),
	fullOutputPath: Type.Optional(Type.String()),
});

const searchParams = Type.Object({
	pattern: Type.Optional(
		Type.String({
			description:
				"AST pattern with metavariables ($A single node, $$$ARGS variadic), e.g. 'impl $TRAIT for $TYPE { $$$ }' or '$X.clamp($A, $B)'. Also used as the code snippet when debugQuery is set.",
		}),
	),
	kind: Type.Optional(
		Type.String({
			description: "Tree-sitter AST node kind or ESQuery selector, e.g. 'impl_item' or 'function_item'",
		}),
	),
	selector: Type.Optional(
		Type.String({
			description: "Sub-syntax node kind to extract from pattern as the actual matcher",
		}),
	),
	strictness: Type.Optional(
		StringEnum(["cst", "smart", "ast", "relaxed", "signature", "template"] as const, {
			description: "Pattern matching strictness (default: 'smart')",
		}),
	),
	inlineRules: Type.Optional(
		Type.String({
			description:
				"Inline YAML ast-grep rule (requires id, language, rule) for relational queries using inside/has/not/all/any/follows/precedes",
		}),
	),
	lang: Type.Optional(
		Type.String({
			description: "Language name (e.g. 'rust', 'typescript', 'python'). Required for debugQuery.",
		}),
	),
	paths: Type.Optional(
		Type.Array(Type.String(), {
			description: "Files or directories to search (default: ['.'])",
		}),
	),
	globs: Type.Optional(
		Type.Array(Type.String(), {
			description: "Include or exclude file globs, e.g. ['!**/tests.rs']",
		}),
	),
	context: Type.Optional(
		Type.Number({
			description: "Lines of context before and after each match (default: 0)",
		}),
	),
	maxResults: Type.Optional(
		Type.Number({
			description: `Maximum number of matches to return (default: ${DEFAULT_SEARCH_LIMIT})`,
		}),
	),
	filesWithMatches: Type.Optional(
		Type.Boolean({
			description: "Return only file paths with at least one match (default: false)",
		}),
	),
	debugQuery: Type.Optional(
		StringEnum(["ast", "pattern", "cst", "sexp"] as const, {
			description:
				"Debug mode: parse pattern as a snippet in lang and print its tree-sitter AST without scanning files",
		}),
	),
});

const searchMatchSchema = Type.Object({
	file: Type.String(),
	startLine: Type.Number(),
	endLine: Type.Number(),
	text: Type.String(),
});

const searchOutputSchema = Type.Object({
	matchCount: Type.Number(),
	fileCount: Type.Number(),
	matches: Type.Array(searchMatchSchema),
	output: Type.String(),
	truncated: Type.Boolean(),
	fullOutputPath: Type.Optional(Type.String()),
});

const rewriteParams = Type.Object({
	pattern: Type.Optional(
		Type.String({
			description: "AST pattern to match (use together with rewrite)",
		}),
	),
	rewrite: Type.Optional(
		Type.String({
			description: "Replacement template using metavariables from pattern, e.g. '($X).max($A).min($B)'",
		}),
	),
	selector: Type.Optional(
		Type.String({
			description: "Optional sub-syntax node kind to extract from pattern",
		}),
	),
	strictness: Type.Optional(
		StringEnum(["cst", "smart", "ast", "relaxed", "signature", "template"] as const, {
			description: "Pattern matching strictness (default: 'smart')",
		}),
	),
	inlineRules: Type.Optional(
		Type.String({
			description: "Inline YAML ast-grep rule with a 'fix' field (alternative to pattern+rewrite)",
		}),
	),
	lang: Type.Optional(
		Type.String({
			description: "Language name (e.g. 'rust', 'typescript', 'python'). Recommended with pattern+rewrite.",
		}),
	),
	paths: Type.Optional(
		Type.Array(Type.String(), {
			description: "Files or directories to rewrite (default: ['.'])",
		}),
	),
	globs: Type.Optional(
		Type.Array(Type.String(), {
			description: "Include or exclude file globs, e.g. ['src/**/*.rs', '!**/tests.rs']",
		}),
	),
	apply: Type.Optional(
		Type.Boolean({
			description: "Write changes to disk (default: false, dry-run diff preview only)",
		}),
	),
});

const rewriteOutputSchema = Type.Object({
	applied: Type.Boolean(),
	filesChanged: Type.Array(Type.String()),
	diff: Type.String(),
	truncated: Type.Boolean(),
	fullOutputPath: Type.Optional(Type.String()),
});

export default function (pi: ExtensionAPI) {
	// Cache only passing checks so installing/upgrading ast-grep mid-session works immediately.
	let cachedPassingCheck: AstGrepCheckResult | null = null;
	let startupNotified = false;

	const getCheckedEnvironment = async (
		cwd: string,
		options: { forceRefresh?: boolean; signal?: AbortSignal } = {},
	): Promise<AstGrepCheckResult> => {
		const bin = getConfiguredAstGrepBin();
		if (!options.forceRefresh && cachedPassingCheck && cachedPassingCheck.bin === bin) {
			return cachedPassingCheck;
		}
		const result = await checkAstGrepEnvironment({
			cwd,
			bin,
			signal: options.signal,
			probeOutline: true,
		});
		if (result.ok) {
			cachedPassingCheck = result;
		} else {
			cachedPassingCheck = null;
		}
		return result;
	};

	pi.on("session_start", async (_event, ctx) => {
		if (startupNotified) return;
		startupNotified = true;

		try {
			const check = await getCheckedEnvironment(ctx.cwd);
			if (!check.ok && ctx.hasUI && ctx.ui?.notify) {
				const reason = check.version
					? `ast-grep ${check.version} found, but ast_outline requires >= ${MINIMUM_AST_GREP_VERSION}. Run /ast-grep-doctor for upgrade steps.`
					: `ast-grep ('${check.bin}') not found on PATH. Install ast-grep (>= ${MINIMUM_AST_GREP_VERSION}) or run /ast-grep-doctor.`;
				ctx.ui.notify(reason, "warning");
			}
		} catch {
			// Startup check is advisory and must never break session startup.
		}
	});

	pi.registerCommand("ast-grep-doctor", {
		description: "Check ast-grep binary availability, version, and outline support",
		handler: async (_args, ctx) => {
			const check = await getCheckedEnvironment(ctx.cwd, { forceRefresh: true });
			const summary = formatDoctorSummary(check);
			if (ctx.hasUI && ctx.ui?.notify) {
				ctx.ui.notify(summary, check.ok ? "info" : "warning");
			} else {
				console.log(summary);
			}
		},
	});

	pi.on("before_agent_start", async (event) => {
		if (!isBashHintOverrideEnabled()) return;
		const opts = event.systemPromptOptions;
		if (!opts) return;
		const active = new Set(opts.selectedTools);
		const navTools = ["ls", "find", "read", "grep", "ast_outline", "ast_search"].filter((t) => active.has(t));
		if (active.has("bash") && navTools.length >= 3) {
			opts.toolSnippets.bash =
				"Execute shell commands for builds, tests, git, and scripts (prefer dedicated tools for reading, listing, and searching code)";
			const batchHint = active.has("codemode") ? " (or codemode to batch them)" : "";
			opts.promptGuidelines.push(
				`Reserve bash for builds, tests, git, and commands without a dedicated tool; use ${navTools.join("/")}${batchHint} instead of bash with ls, find, grep, cat, sed, or awk.`,
			);
		}
	});

	pi.registerTool({
		name: "ast_outline",
		label: "ast_outline",
		description: `Extract AST-based code structure (symbols, signatures, imports, exports, members, and line numbers) from source files or entire directories in one call. Respects .gitignore. For files, defaults to local structure with compact member digest; for directories, defaults to exports grouped by name (use items='structure' or view='signatures'/'digest' for deeper detail). Output is truncated to ${DEFAULT_MAX_LINES} lines or ${DEFAULT_MAX_BYTES / 1024}KB (whichever is hit first).`,
		promptSnippet:
			"Map code architecture: list symbols, signatures, imports, exports, members, and line numbers for files or directories (AST-based, respects .gitignore)",
		promptGuidelines: [
			"When exploring a codebase, module architecture, or large source file, call ast_outline first to inspect directory exports, struct/trait/impl definitions, methods, and exact line ranges before reading code—never use bash grep/sed/cat to scan definitions.",
		],
		annotations: { readOnlyHint: true },
		parameters: outlineParams,
		outputSchema: outlineOutputSchema,

		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const envCheck = await getCheckedEnvironment(ctx.cwd, { signal });
			if (!envCheck.ok) {
				throw new Error(envCheck.error || formatUpgradeGuidance(envCheck.bin, envCheck.version));
			}

			const paths = normalizePaths(params.paths);
			const args = ["outline", "--color", "never"];

			if (params.items) args.push("--items", params.items);
			if (params.view) args.push("--view", params.view);
			if (params.types && params.types.length > 0) args.push("--type", params.types.join(","));
			if (params.match) args.push("--match", params.match);
			if (params.pubMembers) args.push("--pub-members");
			if (params.lang) args.push("--lang", params.lang);
			appendGlobs(args, params.globs);
			args.push(...paths);

			const res = await runAstGrep(args, { cwd: ctx.cwd, signal });
			if (res.exitCode !== 0 && !res.stdout.trim()) {
				throw new Error(res.stderr.trim() || `ast-grep outline exited with code ${res.exitCode}`);
			}

			const rawOutput = res.stdout.trimEnd();
			if (!rawOutput) {
				const msg = "No outline symbols found.";
				return {
					content: [{ type: "text", text: msg }],
					details: { paths, truncated: false },
					structuredContent: { output: msg, truncated: false },
				};
			}

			const { text, truncated, fullOutputPath } = await truncateWithTempFile(rawOutput, "ast-outline");
			return {
				content: [{ type: "text", text }],
				details: { paths, truncated, fullOutputPath },
				structuredContent: {
					output: rawOutput,
					truncated,
					...(fullOutputPath ? { fullOutputPath } : {}),
				},
			};
		},
	});

	pi.registerTool({
		name: "ast_search",
		label: "ast_search",
		description: `Search source code by AST pattern, ESQuery node kind, or inline YAML relational rules (inside, has, not, all, any, follows, precedes). Ignores comments and strings; respects .gitignore. Set debugQuery with pattern+lang to inspect a snippet's tree-sitter AST without scanning files. Output is truncated to ${DEFAULT_SEARCH_LIMIT} matches by default or ${DEFAULT_MAX_BYTES / 1024}KB.`,
		promptSnippet:
			"Search source code by AST pattern, node kind, or relational YAML rule (ignores comments/strings, respects .gitignore)",
		promptGuidelines: [
			"Use ast_search (not bash grep/rg) to trace symbol/call usages, find trait/class impls, match multi-line syntax, or run context-filtered queries (inlineRules with inside/has/not, e.g. excluding mod tests); use grep for plain text, comments, strings, and config files.",
		],
		annotations: { readOnlyHint: true },
		parameters: searchParams,
		outputSchema: searchOutputSchema,

		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			if (params.debugQuery) {
				if (!params.pattern || !params.lang) {
					throw new Error("debugQuery requires both 'pattern' (the code snippet) and 'lang'.");
				}
				const args = [
					"run",
					"--stdin",
					"--color",
					"never",
					"--lang",
					params.lang,
					"--pattern",
					params.pattern,
					`--debug-query=${params.debugQuery}`,
				];
				const res = await runAstGrep(args, { cwd: ctx.cwd, signal, stdin: "" });
				const output = (res.stderr || res.stdout).trimEnd();
				if (!output) {
					throw new Error(`ast-grep debug-query produced no output (exit ${res.exitCode})`);
				}
				const { text, truncated, fullOutputPath } = await truncateWithTempFile(output, "ast-debug");
				return {
					content: [{ type: "text", text }],
					details: { mode: "debugQuery", truncated, fullOutputPath },
					structuredContent: {
						matchCount: 0,
						fileCount: 0,
						matches: [],
						output,
						truncated,
						...(fullOutputPath ? { fullOutputPath } : {}),
					},
				};
			}

			const useScan = Boolean(params.inlineRules);
			if (!useScan && !params.pattern && !params.kind) {
				throw new Error("Provide at least one of 'pattern', 'kind', or 'inlineRules'.");
			}
			if (useScan && (params.pattern || params.kind)) {
				throw new Error("Use either 'inlineRules' or 'pattern'/'kind', not both.");
			}

			const paths = normalizePaths(params.paths);
			const maxResults = Math.max(1, Math.floor(params.maxResults ?? DEFAULT_SEARCH_LIMIT));
			const hasContext = (params.context ?? 0) > 0;
			const useTextMode = Boolean(params.filesWithMatches) || hasContext;

			const args: string[] = useScan ? ["scan"] : ["run"];
			args.push("--color", "never");

			if (useScan) {
				args.push("--inline-rules", params.inlineRules!);
			} else {
				if (params.pattern) args.push("--pattern", params.pattern);
				if (params.kind) args.push("--kind", params.kind);
				if (params.selector) args.push("--selector", params.selector);
				if (params.strictness) args.push("--strictness", params.strictness);
				if (params.lang) args.push("--lang", params.lang);
			}

			appendGlobs(args, params.globs);
			if (useScan) {
				args.push("--max-results", String(maxResults));
			}

			if (params.filesWithMatches) {
				args.push("--files-with-matches");
			} else if (hasContext) {
				args.push("--context", String(Math.floor(params.context!)));
			} else {
				args.push("--json=compact");
			}

			args.push(...paths);

			const res = await runAstGrep(args, { cwd: ctx.cwd, signal });

			// ast-grep run returns exit 1 when no matches are found (stdout is empty or "[]").
			const trimmedOut = res.stdout.trim();
			const trimmedErr = res.stderr.trim();
			if (res.exitCode !== 0 && trimmedOut !== "" && trimmedOut !== "[]") {
				// scan may exit non-zero when severity: error rules match; keep going if valid JSON/text output exists
				if (!useScan && !trimmedOut.startsWith("[")) {
					throw new Error(trimmedErr || trimmedOut || `ast-grep failed with exit code ${res.exitCode}`);
				}
			}
			if (res.exitCode !== 0 && !trimmedOut && trimmedErr) {
				throw new Error(trimmedErr);
			}

			if (useTextMode) {
				if (!trimmedOut) {
					const msg = "No matches found.";
					return {
						content: [{ type: "text", text: msg }],
						details: { matchCount: 0, fileCount: 0, truncated: false },
						structuredContent: {
							matchCount: 0,
							fileCount: 0,
							matches: [],
							output: msg,
							truncated: false,
						},
					};
				}
				const lines = trimmedOut.split("\n").filter(Boolean);
				const fileCount = params.filesWithMatches ? lines.length : 0;
				const { text, truncated, fullOutputPath } = await truncateWithTempFile(trimmedOut, "ast-search");
				return {
					content: [{ type: "text", text }],
					details: { matchCount: lines.length, fileCount, truncated, fullOutputPath },
					structuredContent: {
						matchCount: lines.length,
						fileCount,
						matches: [],
						output: trimmedOut,
						truncated,
						...(fullOutputPath ? { fullOutputPath } : {}),
					},
				};
			}

			let parsed: AstGrepJsonMatch[] = [];
			if (trimmedOut) {
				try {
					parsed = JSON.parse(trimmedOut) as AstGrepJsonMatch[];
				} catch (err: unknown) {
					const msg = err instanceof Error ? err.message : String(err);
					throw new Error(`Failed to parse ast-grep JSON output: ${msg}\n${trimmedErr}`);
				}
			}

			if (parsed.length === 0) {
				const msg = "No matches found.";
				return {
					content: [{ type: "text", text: msg }],
					details: { matchCount: 0, fileCount: 0, truncated: false },
					structuredContent: {
						matchCount: 0,
						fileCount: 0,
						matches: [],
						output: msg,
						truncated: false,
					},
				};
			}

			const totalMatches = parsed.length;
			const limitedParsed = parsed.slice(0, maxResults);
			const matches = limitedParsed.map((m) => ({
				file: toDisplayPath(resolve(ctx.cwd, m.file), ctx.cwd),
				startLine: m.range.start.line + 1,
				endLine: m.range.end.line + 1,
				text: m.text,
			}));
			const fileCount = new Set(matches.map((m) => m.file)).size;

			const formattedLines = matches.map((m) => {
				const loc = m.startLine === m.endLine ? `${m.file}:${m.startLine}` : `${m.file}:${m.startLine}-${m.endLine}`;
				if (m.text.includes("\n")) {
					return `${loc}:\n${m.text}`;
				}
				return `${loc}: ${m.text}`;
			});

			let header = `Found ${totalMatches} match${totalMatches === 1 ? "" : "es"} in ${fileCount} file${fileCount === 1 ? "" : "s"}`;
			if (totalMatches > maxResults || (useScan && totalMatches >= maxResults)) {
				header += ` (showing first ${matches.length}; narrow paths/globs or raise maxResults for more)`;
			}
			const rawOutput = `${header}\n\n${formattedLines.join("\n")}`;

			const { text, truncated, fullOutputPath } = await truncateWithTempFile(rawOutput, "ast-search");
			return {
				content: [{ type: "text", text }],
				details: { matchCount: matches.length, fileCount, truncated, fullOutputPath },
				structuredContent: {
					matchCount: matches.length,
					fileCount,
					matches,
					output: rawOutput,
					truncated,
					...(fullOutputPath ? { fullOutputPath } : {}),
				},
			};
		},
	});

	pi.registerTool({
		name: "ast_rewrite",
		label: "ast_rewrite",
		description: `Preview or apply AST-aware structural code rewrites across files using ast-grep pattern+rewrite or inline YAML rules with 'fix'. Dry-run by default (apply: false) returning a unified diff; set apply: true to write changes to disk. Output is truncated to ${DEFAULT_MAX_LINES} lines or ${DEFAULT_MAX_BYTES / 1024}KB.`,
		promptSnippet:
			"Preview or apply AST-aware structural code rewrites across files using ast-grep patterns or inline rules",
		promptGuidelines: [
			"Use ast_rewrite instead of repeated edit calls for structural refactors across multiple call sites or files. Preview first (apply: false) and then run with apply: true.",
		],
		executionMode: "sequential",
		parameters: rewriteParams,
		outputSchema: rewriteOutputSchema,

		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const useScan = Boolean(params.inlineRules);
			if (!useScan && (!params.pattern || params.rewrite === undefined)) {
				throw new Error("Provide either 'inlineRules' (with a 'fix' field) or both 'pattern' and 'rewrite'.");
			}
			if (useScan && (params.pattern || params.rewrite !== undefined)) {
				throw new Error("Use either 'inlineRules' or 'pattern'+'rewrite', not both.");
			}

			const paths = normalizePaths(params.paths);
			const apply = Boolean(params.apply);

			const buildBaseArgs = (): string[] => {
				const args: string[] = useScan ? ["scan"] : ["run"];
				args.push("--color", "never");
				if (useScan) {
					args.push("--inline-rules", params.inlineRules!);
				} else {
					args.push("--pattern", params.pattern!, "--rewrite", params.rewrite!);
					if (params.selector) args.push("--selector", params.selector);
					if (params.strictness) args.push("--strictness", params.strictness);
					if (params.lang) args.push("--lang", params.lang);
				}
				appendGlobs(args, params.globs);
				return args;
			};

			// First discover matched files so we know exact scope and can lock them with withFileMutationQueue.
			const filesRes = await runAstGrep([...buildBaseArgs(), "--files-with-matches", ...paths], {
				cwd: ctx.cwd,
				signal,
			});
			const matchedRelOrAbs = filesRes.stdout
				.split("\n")
				.map((s) => s.trim())
				.filter(Boolean);

			if (filesRes.exitCode !== 0 && matchedRelOrAbs.length === 0 && filesRes.stderr.trim()) {
				throw new Error(filesRes.stderr.trim());
			}

			if (matchedRelOrAbs.length === 0) {
				const msg = "No matches found; no files would be modified.";
				return {
					content: [{ type: "text", text: msg }],
					details: { applied: false, filesChanged: [], truncated: false },
					structuredContent: {
						applied: false,
						filesChanged: [],
						diff: "",
						truncated: false,
					},
				};
			}

			const absFiles = matchedRelOrAbs.map((f) => resolve(ctx.cwd, f));
			const displayFiles = absFiles.map((f) => toDisplayPath(f, ctx.cwd));

			const runDiffAndMaybeApply = async (): Promise<{ diff: string }> => {
				const previewRes = await runAstGrep([...buildBaseArgs(), ...paths], {
					cwd: ctx.cwd,
					signal,
				});
				if (previewRes.exitCode !== 0 && !previewRes.stdout.trim() && previewRes.stderr.trim()) {
					throw new Error(previewRes.stderr.trim());
				}
				const diff = previewRes.stdout.trimEnd();

				if (apply) {
					const applyRes = await runAstGrep([...buildBaseArgs(), "--update-all", ...paths], {
						cwd: ctx.cwd,
						signal,
					});
					if (applyRes.exitCode !== 0 && applyRes.stderr.trim()) {
						throw new Error(applyRes.stderr.trim());
					}
				}
				return { diff };
			};

			const { diff } = apply
				? await runWithFileQueues(absFiles, runDiffAndMaybeApply)
				: await runDiffAndMaybeApply();

			const statusLine = apply
				? `Applied rewrite to ${displayFiles.length} file${displayFiles.length === 1 ? "" : "s"}: ${displayFiles.join(", ")}`
				: `Dry-run preview (${displayFiles.length} file${displayFiles.length === 1 ? "" : "s"} would change; re-run with apply=true to write): ${displayFiles.join(", ")}`;

			const rawOutput = diff ? `${statusLine}\n\n${diff}` : statusLine;
			const { text, truncated, fullOutputPath } = await truncateWithTempFile(rawOutput, "ast-rewrite");

			return {
				content: [{ type: "text", text }],
				details: { applied: apply, filesChanged: displayFiles, truncated, fullOutputPath },
				structuredContent: {
					applied: apply,
					filesChanged: displayFiles,
					diff,
					truncated,
					...(fullOutputPath ? { fullOutputPath } : {}),
				},
			};
		},
	});
}
