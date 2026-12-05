# Paseo Remote Sessions

`paseo-remote-sessions` is an independent, MIT-licensed [Paseo](https://github.com/getpaseo/paseo) plugin that lets you operate Paseo **Claude Code** and **Codex** sessions from both Paseo and the official Anthropic (Claude Web / Mobile) and OpenAI (Codex) Remote Control apps — sharing one active runtime and one conversation context.

It works standalone with default CLI logins and is designed to interoperate cleanly with [ZeroSub](https://github.com/kapybara-org/zerosub) without depending on it.

## Highlights

- **Single runtime, single context** — no duplicate provider processes, no extra LLM calls, no custom OAuth or account pool, and no Paseo fork.
- **Claude Remote Control (native stream-json)** — activates Claude Code's native `remote_control` control request after SDK initialization, syncs the Paseo agent title (`name` + native `rename_session`), injects `--replay-user-messages` only when missing, deduplicates self-sent user replay echoes, surfaces the official `https://claude.ai/code/session_...` URL, and supports live enable/disable toggling without restarting Claude.
- **Codex Remote Control (official shared App Server daemon)** — manages at most one shared `codex app-server` daemon per canonical `CODEX_HOME`, bridges Paseo's stdio provider to the daemon's official RFC 6455 WebSocket-over-Unix-socket control protocol (using `codex app-server proxy --sock` on Windows for Winsock `AF_UNIX`), syncs Paseo agent titles via `thread/name/set`, preserves per-agent configuration (falling back transparently if unsafe process-bound overrides are detected), and exposes official `codex remote-control pair` without ever persisting pairing codes.
- **Disabled by default** — remote access is strictly opt-in via plugin settings.
- **ZeroSub-aware, not ZeroSub-dependent** — reads effective `CLAUDE_CONFIG_DIR`, `CLAUDE_SECURESTORAGE_CONFIG_DIR`, `CODEX_HOME`, and `CODEX_SQLITE_HOME` inside the wrapped process so plugin hook ordering never matters, and refuses to enable a shared Codex daemon on a non-isolated `CODEX_HOME`.
- **Windows-first, cross-platform** — verified live on Windows 11 with Paseo Desktop, Claude Code, and Codex CLI.

## Architecture

The plugin intentionally avoids unnecessary generic provider abstractions and consists of three focused parts:

1. **Shared Paseo layer (`shared/`, `server/service.ts`, `server/control-server.ts`, `client/`)**
   - Host-scoped opt-in settings (`defineSettings`), typed RPC contracts (`shared/rpc.ts`), and live state subscription (`remote_sessions.state.watch`).
   - Local IPC channel (Windows Named Pipe / POSIX `0600` Unix socket) between the plugin server and active launch wrappers.
   - Native Paseo UI contributions: Settings screen, workspace header Remote Control icon button + session popover (`addHeaderButton`), sidebar overview Remote Control icon badge (`WorkspaceRowBadge`), and Command Center actions (`Remote Sessions: Settings`, `Remote Sessions: Import Remote Sessions`, `Remote Sessions: Toggle Claude Remote Control`, `Remote Sessions: Open in Claude`).
2. **Claude adapter (`server/wrapper/claude-proxy.ts`)**
   - Activated via Paseo's `agent.open.before` `wrap` hook for interactive Claude sessions only (history-only opens, background agents, and non-Claude helper/MCP processes are passed through untouched).
   - Waits for Claude SDK `initialize` `control_response`, then sends `{"type":"control_request","request_id":"...","request":{"subtype":"remote_control","enabled":true,"name":"<paseoTitle>"}}` (omitting `name` only while Paseo has no title yet) and keeps titles synchronized via Claude's native `rename_session` control request whenever Paseo generates or updates the agent title.
   - Intercepts only responses matching wrapper-originated `request_id`s; forwards all other frames verbatim.
   - Adds `--replay-user-messages` when absent, filters out self-sent `isReplay: true` echoes that match recently forwarded local user messages, and lets remote user prompts flow into Paseo without echoing them back to Claude stdin.
3. **Codex adapter (`server/codex-daemon.ts`, `server/wrapper/codex-ws.ts`, `server/wrapper/codex-bridge.ts`)**
   - Resolves the canonical `CODEX_HOME` inside the wrapper process, checks isolation and Windows 108-byte `AF_UNIX` socket path limits, and asks the plugin server (`codex_prepare`) to ensure at most one shared daemon per canonical `CODEX_HOME` (`codex remote-control start --json` or `codex app-server daemon start` + `codex app-server daemon version`).
   - Bridges Paseo's JSON-RPC stdio stream to the shared daemon's WebSocket control socket (`CODEX_HOME/app-server-control/app-server-control.sock`). On Windows, uses official `codex app-server proxy --sock <path>` as the byte relay because Node.js `net.createConnection` targets Named Pipes rather than Winsock `AF_UNIX`.
   - Falls back transparently to Paseo's normal single-agent `codex app-server` process if incompatible CLI flags, process-bound credentials/proxy env vars (`OPENAI_API_KEY`, `HTTP_PROXY`, etc.), isolation warnings, or Windows socket-path length limits apply.
   - Never stops a shared daemon when an individual Paseo agent closes.

## Prerequisites & Verified Versions

Tested and verified empirically on **Windows 11 (x64)** with:

| Component | Verified version / commit |
| --- | --- |
| Paseo | `0.19.0` (`@getpaseo/plugin` `0.19.1`) |
| Claude Code | `2.1.334` (`claude.exe`) |
| Codex CLI | `0.172.0` (`codex.exe`, upstream `openai/codex@7670578418503a5d8f259cdf8295891ea901d607`) |
| ZeroSub (audited) | `v1.35.0` (`kapybara-org/zerosub@0a2abe28a93e288d4bf74726720ea723d1d24220`) |
| Node.js | `v26.12.1` (standalone `node` required on `PATH` because Paseo Desktop's Electron binary cannot act as `NODE` for child wrappers) |

You must already be signed in to Claude Code (`claude`) and/or Codex (`codex`) with an account/plan where Remote Control is permitted by your provider and organization settings.

## Installation

Make sure plugins are enabled in Paseo (`~/.paseo/config.json`: `"pluginsEnabled": true`), then install from GitHub or a local checkout:

```bash
# From GitHub
paseo plugin install https://github.com/csteeg/paseo-remote-sessions

# Or from a local directory
paseo plugin install /path/to/paseo-remote-sessions
```

Verify installation:

```bash
paseo plugin ls
```

Reload after local changes:

```bash
paseo plugin reload paseo-remote-sessions
```

## Configuration

Open **Settings → Remote Sessions** in Paseo. All remote capabilities default to **off**:

| Setting | Default | Description |
| --- | --- | --- |
| `claudeRemoteControlEnabled` | `false` | Enables the Claude stream-json Remote Control wrapper for interactive Claude sessions. |
| `claudeAutoEnable` | `false` | Automatically enables Claude Remote Control when an interactive Claude session starts. When `false`, you can still toggle it per agent from the workspace header popover or Command Center. |
| `codexRemoteControlEnabled` | `false` | Enables Codex Remote Control on the shared Codex App Server daemon (`codex remote-control start --json`). |
| `codexSharedDaemonEnabled` | `false` | Connects Paseo Codex agents to one shared Codex App Server daemon per canonical `CODEX_HOME`. |
| `importRemoteSessions` | `false` | Automatically imports existing Claude Remote Control transcripts and shared Codex daemon remote threads on this host (starting the shared Codex daemon first when `codexSharedDaemonEnabled` or `codexRemoteControlEnabled` is on) as normal Paseo chats with the Remote icon badge. |
| `diagnosticLogging` | `false` | Emits concise technical lifecycle events to `paseo plugin logs paseo-remote-sessions` (never tokens, pairing codes, or conversation text). |

## UI & Per-Agent Controls

- **Workspace header button & popover (`addHeaderButton`)**: Shows a compact `Radio` icon button in the workspace header (works with any custom sidebar view, as well as mobile/compact layouts via the workspace `···` menu) whenever a workspace has a connected, connecting, errored, or imported remote session. Clicking it opens a popover with the session status, Claude session URL (`Open in Claude` + `Copy URL`), live Claude Remote Control toggle, Codex pairing code generator, and a shortcut to settings.
- **Sidebar overview icon (`WorkspaceRowBadge`)**: Displays a compact `Radio` icon badge on workspace rows in Paseo's built-in sidebar overview when a Remote Control session is connected (green), connecting (blue), in error state (red), or an imported/inactive remote session (muted).
- **Command Center**: Search for `Remote Sessions: Open in Claude`, `Remote Sessions: Toggle Claude Remote Control`, `Remote Sessions: Import Remote Sessions`, or `Remote Sessions: Settings`.
- **Settings → Remote Sessions**: Configure Claude and Codex flags, enable automatic `Import remote sessions` (or run `Import now`), inspect shared Codex daemon status per account, and generate short-lived Codex Remote Control pairing codes.
- **Automatic title sync**: Paseo agent titles (both initial/auto-generated titles and manual renames) are synced live to Claude (`remote_control` `name` + `rename_session`) and Codex (`thread/name/set`). Note: Paseo's public plugin `PaseoAgentHandle` does not currently expose a `setTitle` method, so renaming a session inside Claude Web/Mobile is not yet synced back into Paseo.

## ZeroSub Compatibility & Upstream Isolation Patch

`paseo-remote-sessions` leaves account selection, credentials, quota monitoring, and failover entirely to ZeroSub:

- Inside the wrapper process, the plugin reads the final effective `CLAUDE_CONFIG_DIR`, `CLAUDE_SECURESTORAGE_CONFIG_DIR`, `CODEX_HOME`, and `CODEX_SQLITE_HOME` so it is unaffected by plugin hook execution order.
- It never reads or copies credential files and never mutates ZeroSub account directories.
- If another plugin already provides a different `wrap` in `agent.open.before`, `paseo-remote-sessions` leaves that wrap intact and logs a warning instead of overwriting it. (Verified: ZeroSub `v1.35.0` does not use `wrap`.)

### Codex Account Directory Isolation Finding (ZeroSub `v1.35.0`)

During technical validation of `kapybara-org/zerosub@0a2abe28a93e288d4bf74726720ea723d1d24220`, we found that `CODEX_PRIVATE` in `server/homes.ts` does not isolate Codex's newer daemon and Remote Control state:

- `app-server-daemon/`
- `app-server-control/`
- `installation_id`
- `packages/`
- `process_manager/`
- `project-metadata-locks/`
- `.app-server-state-reconciled-v1`

Because ZeroSub symlinks/junctions non-private entries back to `~/.codex`, multiple managed Codex accounts would otherwise share the same control socket, daemon metadata, and `installation_id`.

**Safety guardrail in this plugin:** `inspectCodexHomeIsolation` detects any symlink/junction pointing to the main `~/.codex` home for `app-server-daemon`, `app-server-control`, or `installation_id`, warns the user, and disables the shared Codex daemon for that account (falling back cleanly to Paseo's normal single-agent process) without modifying ZeroSub's directories.

**Upstream fix prepared:** A ready-to-submit patch with regression tests (including cleanup of stale main-pointing symlinks on upgrade) is included in:

- [`docs/upstream-zerosub-codex-isolation.patch`](./docs/upstream-zerosub-codex-isolation.patch)
- [`docs/upstream-zerosub-pr.md`](./docs/upstream-zerosub-pr.md)

## Externally Started Sessions (POC Findings)

It is important to distinguish three different operations:

1. **History import** — reading an existing transcript/rollout from disk into Paseo.
2. **Thread resume** — starting a new provider process that loads an existing conversation ID.
3. **Live runtime attachment** — attaching a second client to an already-running runtime and receiving live events.

Our Windows POC against `codex-cli 0.172.0` on a shared App Server daemon confirmed:

- `thread/loaded/list` and `thread/read` immediately expose a live thread created by an external client on the shared daemon even before its first turn is persisted.
- `thread/list` and `thread/resume` attach a second client live once a rollout file exists on disk (after the first turn; before that, `thread/resume` returns `-32600 no rollout found`).
- Therefore, when `codexSharedDaemonEnabled` is active, importing/resuming a Codex session in Paseo (`paseo agent import <thread-id>`) attaches Paseo to the **same shared daemon** as external Codex clients.
- For **Claude Code**, there is no local shared daemon socket to attach to an independently launched external `claude` CLI process; v1 therefore scopes Claude Remote Control strictly to sessions started or opened through Paseo.

## Security & Privacy

- **External provider connections:** When you explicitly enable Remote Control, Claude Code connects to Anthropic's Remote Control service (`claude.ai`) and Codex connects to OpenAI's Remote Control relay using your existing CLI login. Prompts, replies, and session state are synchronized with the official provider apps according to your provider account and organization policies.
- **No secret logging or storage:** Access tokens, refresh tokens, `auth.json` / `.credentials.json`, pairing codes, full prompts, and sensitive tool I/O are never logged or persisted to disk by this plugin. Codex manual pairing codes are returned transiently to the requesting Paseo UI session only.
- **Local control channel security:** On POSIX systems, the wrapper IPC socket directory is created with `0700` permissions and the socket file is `chmod 0600`. On Windows, a per-instance random named pipe is created inside the current user session.

## Known Limitations & Troubleshooting

- **Windows 108-byte Unix socket path limit (`AF_UNIX`):** Winsock limits `sun_path` to 107 UTF-8 bytes (+ NUL). Default `%USERPROFILE%\.codex\app-server-control\app-server-control.sock` typically fits (e.g. 74 bytes), but deep custom `CODEX_HOME` paths (such as long ZeroSub paths under `\.paseo\plugins\zerosub\homes\codex-<id>\...`) can exceed 107 bytes. The plugin detects this up front, surfaces the exact byte count, and falls back to Paseo's normal single-agent Codex process rather than creating fragile symlink/junction workarounds.
- **Windows background daemon launch restrictions:** Starting Codex's managed background daemon (`codex remote-control start` / `codex app-server daemon start`) requires a non-elevated host environment that permits `CREATE_BREAKAWAY_FROM_JOB`. Verified working from Paseo Desktop on Windows 11; certain sandboxed shells or elevated terminals may reject breakaway with `Access is denied (os error 5)`.
- **Paseo single `wrap` hook limit:** Paseo allows at most one distinct `wrap` command per `agent.open.before`. If another installed plugin also sets a different `wrap`, `paseo-remote-sessions` yields to it and logs a warning.
- **Standalone Node.js required:** Paseo Desktop runs on Electron and strips `ELECTRON_RUN_AS_NODE` from external processes. Make sure standalone `node` (Node.js 20+) is installed and on `PATH`.
- **Claude idle / external-turn status in Paseo:** Paseo keeps the Claude SDK query alive while idle, so Remote Control remains connected between turns. Note that Paseo's built-in Claude provider (`0.19.0-beta.1`) triggers `startAutonomousTurn()` on `system/init` frames; external turns arriving from Claude Web/Mobile during idle still stream through the live session, and if a future Claude Code version omits `system/init` on subsequent remote turns, live timeline items still arrive while Paseo's running-spinner transition depends on upstream Paseo handling.
- **Codex process-bound overrides:** If an agent launch includes process-bound environment overrides (`OPENAI_API_KEY`, `OPENAI_BASE_URL`, `AZURE_OPENAI_API_KEY`, `CODEX_API_KEY`, `CODEX_ACCESS_TOKEN`, `CODEX_EXEC_SERVER_URL`, or `HTTP(S)_PROXY` / `ALL_PROXY`) or unrecognized CLI flags, the wrapper transparently falls back to Paseo's dedicated single-agent `codex app-server` process so per-agent configuration is never silently altered.

## Development

```bash
npm install
npm run verify   # rebuilds bundled wrapper, runs tsc --noEmit, runs vitest suite
```

## License

MIT — see [LICENSE](./LICENSE).
