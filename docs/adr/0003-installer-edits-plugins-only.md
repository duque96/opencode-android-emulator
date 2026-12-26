# ADR 0003 — Installer edits only the top-level `plugins` property

- **Status:** Accepted
- **Date:** 2026-12-26
- **Specs:** [004](../specs/004-installation-permissions.md)

## Context

OpenCode global configuration is JSONC (`opencode.jsonc`, sometimes
`opencode.json`) and may contain comments, unrelated settings, provider keys,
permission rules, and other plugins. Asking users to hand-edit it is error-prone,
especially when they need to point at a local clone and merge plugin options.
Conversely, rewriting the whole file as JSON would destroy comments and custom
formatting. The installer must also work without installing dependencies first.

## Decision

- `scripts/install.mjs` is dependency-free Node.js (22+) and edits only the
  top-level `plugins` property of the resolved config file.
- It parses JSONC with comments, trailing commas and BOM, locates the exact
  value span of `plugins` (or inserts the property before the final `}`), and
  rewrites that value as formatted JSON. Properties and comments outside
  `plugins` are preserved; comments **inside** the `plugins` array are not.
- The resulting document is re-parsed and validated before writing. Existing
  configs get a backup `<config>.bak-<timestamp>`. Writes use a temporary file
  plus rename, preserve mode bits, and follow symlinks so dotfile targets are
  updated without replacing the link.
- Entries are matched by local path (string or `{ package }`, relative to the
  config directory, `file://` URL, `realpath`). Options are merged; repeated
  runs are idempotent. `--uninstall` removes only matching entries.
- The installer installs the runtime dependency `@opencode/plugin` with
  `npm install --omit=dev` when missing (unless `--no-deps` or `--dry-run`) and
  prints an environment check that mirrors the plugin's binary discovery order.

## Consequences

- Users keep their comments and unrelated config; the operation is reversible
  via backup or `--uninstall`.
- Comments inside the `plugins` array are lost when the installer rewrites it;
  this is documented in the README and spec.
- The installer is an editor, not a general OpenCode CLI: it does not manage
  npm-published plugins or provider configuration.
- No new runtime dependency is required to bootstrap the plugin.

## Alternatives considered

- **Use a JSONC library.** Easier implementation, but requires `npm install`
  before running the installer and adds a dependency; the minimal parser/editor
  is small and covered by tests.
- **Run `opencode plugin add` only.** It handles package/Git specs but local
  directories must be added directly; it does not cover this local-clone flow
  or the Android toolchain check.
- **Rewrite the config as plain JSON.** Rejected: loses comments and formatting
  users rely on.

## References

- `scripts/install.mjs`, `scripts/lib/jsonc.mjs`,
  `scripts/lib/plugin-config.mjs`, `test/install.test.mjs`
