# @uiuedsdh/pi-ast-grep

AST-aware code outline, structural search, and cross-file rewrite tools for [Pi coding agent](https://pi.dev), powered by an external [`ast-grep`](https://ast-grep.github.io/) CLI installation.

## Tools

| Tool | Purpose |
|---|---|
| `ast_outline` | Extract AST-based symbols, signatures, imports, exports, members, and exact line ranges from files or directories (`ast-grep outline`). |
| `ast_search` | Search by AST pattern (`$A`, `$$$ARGS`), tree-sitter node kind / ESQuery, or inline YAML relational rules (`inside`, `has`, `not`, `follows`, `precedes`), plus `debugQuery` AST inspection. |
| `ast_rewrite` | Dry-run diff preview (`apply: false`, default) and atomic-queued cross-file structural rewrites (`apply: true`) using patterns or inline YAML rules with `fix`. |

Also registers the `/ast-grep-doctor` slash command to verify binary availability, version, and `outline` support inside Pi.

## Requirements

This package follows a **zero-runtime-dependency external binary model**: it does **not** bundle `ast-grep`.

- **Pi coding agent**: `>= 1.0.0` (`@earendil-works/pi-coding-agent`)
- **Node.js**: `>= 20.0.0`
- **External `ast-grep` CLI**: `>= 0.44.0` (required for `ast-grep outline`)

Install `ast-grep` separately and ensure `ast-grep` is on your `PATH`:

```bash
# macOS / Linux (Homebrew)
brew install ast-grep

# Cross-platform (npm)
npm install -g @ast-grep/cli

# Cargo
cargo install ast-grep --locked

# Windows (Scoop / Winget)
scoop install ast-grep
# or
winget install ast-grep.ast-grep
```

## Installation

### From npm

```bash
pi install npm:@uiuedsdh/pi-ast-grep
```

### From GitHub

```bash
pi install git:github.com/uiuedsdh/pi-ast-grep@v0.1.0
# or
pi install https://github.com/uiuedsdh/pi-ast-grep
```

### Try once without installing

```bash
pi -e npm:@uiuedsdh/pi-ast-grep
# or from a local checkout
pi --no-extensions -e ./pi-ast-grep
```

> **Migrating from a single-file extension?** If you previously had `~/.pi/agent/extensions/ast-grep.ts`, remove or move it before installing this package to avoid duplicate tool registration.

## Verify Setup

Inside Pi:

```text
/ast-grep-doctor
```

Or from your terminal:

```bash
npx --package @uiuedsdh/pi-ast-grep pi-ast-grep-doctor
# or from a local checkout
npm run doctor
```

## Configuration

| Environment Variable | Default | Description |
|---|---|---|
| `PI_AST_GREP_BIN` | `ast-grep` | Custom executable name or absolute path to the `ast-grep` binary. |
| `PI_AST_GREP_OVERRIDE_BASH_HINT` | `1` (enabled) | By default, when `bash` and 3+ navigation tools are active, this extension refines the `bash` tool snippet and adds a prompt guideline encouraging dedicated navigation tools over shell `grep`/`sed`/`cat`. Set to `0` or `false` to opt out. |

## Development

```bash
npm test
npm run doctor
npm pack --dry-run
```

For full TypeScript type checking in development:

```bash
npm install
npm run typecheck
```

## License

MIT
