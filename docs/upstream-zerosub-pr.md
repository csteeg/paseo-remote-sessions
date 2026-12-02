# Upstream ZeroSub PR: Isolate Codex App Server Daemon & Remote Control State

- **Target repository:** `kapybara-org/zerosub`
- **Base commit verified against:** `0a2abe28a93e288d4bf74726720ea723d1d24220` (`v1.35.0`)
- **Branch:** `fix/codex-daemon-isolation`
- **Patch file:** [`upstream-zerosub-codex-isolation.patch`](./upstream-zerosub-codex-isolation.patch)

## Problem

In `server/homes.ts`, `prepareCodexHome` symlinks (or junctions on Windows) every entry in `~/.codex` that is not listed in `CODEX_PRIVATE`. Current Codex CLI versions (`codex-cli 0.172.0`+) store per-home daemon, control socket, pairing identity, and runtime lock state directly inside `CODEX_HOME`:

- `app-server-daemon/` (daemon PID, lock, metadata, remote-control state)
- `app-server-control/` (Unix domain control socket `app-server-control.sock`)
- `installation_id` (per-installation UUID used for daemon/remote pairing identity)
- `packages/` (managed daemon package binaries & state)
- `process_manager/` (per-daemon process manager runtime state)
- `project-metadata-locks/` (per-home metadata locks)
- `.app-server-state-reconciled-v1` (per-home reconciliation marker)

Because these entries are missing from `CODEX_PRIVATE`, ZeroSub symlinks them back to the user's main `~/.codex` home. When a shared Codex App Server daemon or Codex Remote Control is used across multiple accounts, two managed accounts end up sharing the same control socket, daemon state, and `installation_id`, risking cross-account daemon and pairing bleed.

## Solution

1. Add the 7 daemon/runtime entries above to `CODEX_PRIVATE` in `server/homes.ts` so newly synced Codex account homes keep them private per account.
2. Add `unlinkStaleCodexPrivateLinks(home, main)` inside `prepareCodexHome` so existing ZeroSub Codex account homes created by older versions have stale main-pointing symlinks/junctions unlinked on next sync without touching any real per-account files or directories.
3. Add two regression tests in `server/homes.test.ts`:
   - `isolates app-server daemon, control socket, packages, and installation_id per Codex account`
   - `unlinks stale main-pointing daemon symlinks in existing Codex homes without removing own state`

## Verification

- `npx vitest run server/homes.test.ts -t "prepareCodexHome"` — 6/6 passed
- `npx tsc --noEmit` — passed with 0 errors
