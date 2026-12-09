# Changelog

Newest first. Versions follow semver; before 1.0, a change to default behavior
is a minor bump. See "Releasing" in the README.

## 0.2.0 - 2026-12-09

Behavior changes to know before upgrading:

- **Writes are limited to the board's scope.** `assign`, `comment`, `attach`,
  `release`, `done`, `decide`, `block`, `unblock` and `link` now refuse an
  issue that is not in scope (exit 3, before any write, also under
  `--dry-run`). Pass `--allow-outside` to act on one outside issue, as jac
  behaved before. See "Scope: teams sharing a Jira project" in the README.
- **`drift` no longer searches the whole project for Epics that no initiative
  lists.** That check is now opt-in with `drift.unlistedEpics: true`.
- **`release` adds the fix version instead of replacing the issue's fix
  versions.** An issue already in the version is a no-op success.
- **Unknown keys under `scope` and `drift` in the config are rejected** with a
  config error that names the key, so a typo no longer passes silently.
- **The Unblocked ping skips an issue outside scope.** jac posts nothing,
  leaves the flag, and prints the comment text so you can post it yourself.

### Added

- Write-scope guard and the `--allow-outside` flag on every command that
  writes to a named issue.
- `scope.label` (default `null`): issues of the configured project that carry
  the label are in scope, and jac adds the label to every issue it creates.
- `drift.unlistedEpics` (default `false`).
- `doctor` reports `scope.label` and `drift.unlistedEpics`.
- `LICENSE` (MIT), `SECURITY.md`, a test workflow and dependency updates for
  the workflow.
- This changelog and the release workflow.
- README install and update docs for the plugin: install from GitHub, turning
  on auto-update, manual update and `/reload-plugins`, pinning to a release,
  and team setup. Plugin users receive an update when the version in
  `plugin.json` changes on `main`, so unreleased merges do not reach them.
- `bin/jac`, so a plugin install provides the `jac` command that the hooks
  name (`bin/jac.js` still works). `npm link` is only for using `jac` in your
  own terminal.
- Manifest metadata (`author`, `homepage`, `repository`, a marketplace
  description and `network.hosts`).

### Changed

- `done` on a Verify step refuses when the item it hands back to is outside
  scope.
- A sub-task whose parent jac cannot read is refused as outside scope instead
  of showing the raw Jira error.
- Help lists `--allow-outside` for each command that takes it.
- The stale-copy hint now names the update command and `/reload-plugins`.

## 0.1.0 - 2026-11-23

Initial version: the Jira-native board model with GitHub and GitLab code
hosts, the `jac` command line, the session digest hooks, and the
`tool.minVersion` stale-copy guard.
