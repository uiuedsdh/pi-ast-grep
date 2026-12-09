# Changelog

All notable changes to `@uiuedsdh/pi-ast-grep` will be documented in this file.

## [0.1.0] - 2026-12-09

### Added
- Packaged `ast_outline`, `ast_search`, and `ast_rewrite` tools as a distributable zero-runtime-dependency Pi package.
- Added external `ast-grep` binary discovery, minimum version validation (`>= 0.44.0` for `ast-grep outline`), and actionable install/upgrade guidance.
- Added `/ast-grep-doctor` slash command and standalone `pi-ast-grep-doctor` CLI diagnostic script.
- Added startup advisory check on `session_start` when `ast-grep` is missing or too old.
- Added `PI_AST_GREP_OVERRIDE_BASH_HINT=0` opt-out for the `before_agent_start` bash prompt hint override.
