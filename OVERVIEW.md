# Remote Sessions

Remote Sessions connects Paseo Claude Code and Codex sessions to the official Anthropic (`claude.ai/code` and Claude mobile) and OpenAI (Codex desktop and mobile) Remote Control applications while sharing one active runtime and conversation context.

- Control interactive Claude Code and Codex sessions from both Paseo and the official provider Remote Control clients without starting duplicate agent processes or extra model calls.
- Import existing local Claude Remote Control transcripts and shared Codex daemon remote threads into Paseo as normal chats, manually or automatically.
- View Remote Control connection state at a glance via a compact icon badge on workspace rows in the sidebar and a workspace header button with a session popover, and synchronize Paseo session titles to Claude and Codex automatically.

## How it works

Remote access stays off until you enable it in plugin settings. When enabled, the plugin registers an `agent.open.before` launch wrapper for interactive non-background Claude Code and Codex sessions:

- **Claude Code**: Waits for the Claude SDK `stream-json` initialization handshake, sends Claude Code's native `remote_control` control request, ensures `--replay-user-messages` is present so remote prompts stream into the Paseo timeline, filters out self-sent local user replay echoes, and keeps session titles synchronized through `rename_session`. You can toggle Remote Control live on an open Claude session without restarting the process.
- **Codex**: Ensures at most one shared `codex app-server` daemon per canonical `CODEX_HOME`, bridges Paseo's JSON-RPC stdio transport to the daemon's local WebSocket control socket (using `codex app-server proxy --sock` on Windows for Winsock `AF_UNIX`), and synchronizes Paseo agent titles through `thread/name/set`. Closing an individual Paseo agent detaches cleanly without stopping the shared daemon.
- **ZeroSub and multi-account isolation**: The plugin works standalone or alongside ZeroSub without depending on it. Each wrapper resolves the effective `CLAUDE_CONFIG_DIR`, `CLAUDE_SECURESTORAGE_CONFIG_DIR`, `CODEX_HOME`, and `CODEX_SQLITE_HOME` inside the launched process. If a non-default Codex account directory links `app-server-daemon`, `app-server-control`, `installation_id`, or `packages` outside that account home (such as back to `~/.codex`), the plugin reports an isolation warning and falls back to Paseo's standard single-agent `codex app-server` process.

## Setup

- **Operating systems**: macOS, Linux, and Windows.
- **Paseo**: `>=0.19.0`.
- **Node.js**: Standalone Node.js `>=20` on `PATH` on the daemon host (required because Paseo Desktop's Electron binary cannot run standalone launch wrapper scripts as Node).
- **Provider CLIs and accounts**: Official `claude` CLI and/or `codex` CLI installed and signed in on the daemon host, using an account and organization policy where Remote Control is permitted.
- **Configuration**: Open **Settings > Plugins > Remote Sessions** in Paseo and turn on only the features you want. Every remote setting defaults to off. For CLI usage and development details, see the [repository README](https://github.com/csteeg/paseo-remote-sessions#readme).

## Capabilities and settings

Settings are stored per daemon host (`remote-sessions`) and default to off:

| Setting | Default | Behavior |
| --- | --- | --- |
| Import remote sessions | Off | Periodically scans local Claude Remote Control sessions and isolated running Codex daemons on the host and imports unimported sessions as normal Paseo chats. |
| Enable Remote Control for Claude | Off | Attaches the Claude `stream-json` launch wrapper to interactive Claude Code sessions so Remote Control can be enabled automatically or toggled per session. |
| Auto-enable for eligible Claude sessions | Off | Automatically activates Claude Remote Control after SDK startup on interactive non-background Claude sessions. |
| Enable shared Codex daemon | Off | Connects compatible Paseo Codex sessions to one shared `codex app-server` daemon per canonical `CODEX_HOME`. |
| Enable Remote Control for Codex | Off | Starts the shared Codex daemon with official Remote Control enabled (`codex remote-control start --json`) and unlocks short-lived pairing code generation in settings. |
| Enable diagnostic logging | Off | Writes lifecycle diagnostics to Paseo plugin logs without recording tokens, pairing codes, or conversation text. |

Interface contributions:

- **Workspace row badge**: Displays a compact `Radio` badge on workspace rows for connected (green), connecting (blue), errored (red), and imported or disconnected remote sessions (muted).
- **Workspace header button and popover**: Adds a status-colored `Radio` button to the header of workspaces with remote sessions. Opening the popover shows each session's provider, status, account, `claude.ai/code` URL (`Open in Claude` and `Copy URL`), live Claude `Enable/Disable Remote Control` toggle, Codex pairing code generator (`Generate pairing code` and `Copy code`), and a shortcut to plugin settings.
- **Command Center**: Adds `Remote Sessions: Open in Claude`, `Remote Sessions: Toggle Claude Remote Control`, `Remote Sessions: Import Remote Sessions`, and `Remote Sessions: Settings`.
- **Codex pairing**: Generates short-lived pairing codes via `codex remote-control pair --json` and shows them in memory only inside the workspace popover or settings screen.

## Data access and permissions

Remote Sessions runs on the daemon host with your user permissions, sends no telemetry to the plugin author, and requires no separate OAuth login or API key.

- **External network connections**: Plugin code makes no direct external HTTP or WebSocket calls of its own. When you enable Remote Control for Claude or Codex, the official `claude` CLI connects to Anthropic's Remote Control service (`claude.ai`) and the official `codex` CLI/daemon connects to OpenAI's Remote Control relay using your existing CLI login. Prompts, tool inputs and outputs, and session titles synchronize with those official provider services under your provider account and organization terms. Opening a Claude Remote Control link launches its `https://claude.ai/code/...` URL in your system browser.
- **Local commands executed on the daemon host** (spawned directly without a shell):
  - Standalone `node` running the plugin's launch wrapper around interactive `claude` and `codex` agent processes.
  - `codex app-server daemon start`, `codex app-server daemon version`, `codex remote-control start --json`, `codex remote-control pair --json`, and (on Windows) `codex app-server proxy --sock <socket>` against each isolated `CODEX_HOME`.
  - `paseo agent import --provider <claude|codex> --cwd <dir> <sessionId> --json` when you trigger or enable remote session import.
- **Files and local sockets on the daemon host**:
  - Reads `<claudeHome>/sessions/*.json` and bounded chunks of recent `<claudeHome>/projects/*/*.jsonl` files to detect `bridge-session` Remote Control metadata and working directories. Never reads `.credentials.json`, `auth.json`, or `*.key` files.
  - Checks `lstat`/`realpath` on `<codexHome>/app-server-daemon`, `app-server-control`, `installation_id`, and `packages`, and connects to `<codexHome>/app-server-control/app-server-control.sock` to bridge Codex JSON-RPC traffic and list active remote threads.
  - Writes the unminified launch wrapper (`launch-wrapper-<hash>.mjs`, mode `0600`) inside `<tmpdir>/paseo-remote-sessions/` (mode `0700`) and opens a per-instance local IPC endpoint (Windows Named Pipe or `0600` Unix socket in `<tmpdir>`) between the plugin server and active wrappers.
  - Stores non-sensitive session badge metadata (`remoteSessions`) on Paseo agents and host settings (`remote-sessions`) through Paseo's plugin API. Access tokens, pairing codes, and conversation content are never logged or persisted by the plugin.

## Limitations

- **Windows Unix socket path length**: Winsock limits `AF_UNIX` socket paths to 107 UTF-8 bytes. Codex account homes whose `<codexHome>/app-server-control/app-server-control.sock` path exceeds 107 bytes cannot use the shared Codex daemon on Windows and fall back to Paseo's dedicated single-agent process.
- **Windows background daemon job restrictions**: Starting Codex's background daemon on Windows requires a host environment that permits `CREATE_BREAKAWAY_FROM_JOB` (standard non-elevated Paseo Desktop sessions support this; restricted sandboxes or elevated shells may block breakaway).
- **One launch wrapper per agent open**: Paseo supports one `wrap` command per `agent.open.before`. If another plugin already sets a different wrapper on an agent, Remote Sessions leaves that wrapper intact and skips wrapping.
- **Per-agent Codex environment overrides**: Launches with process-bound credentials, custom base URLs, proxy variables (`OPENAI_API_KEY`, `OPENAI_BASE_URL`, `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, etc.), or unsupported per-process CLI flags automatically fall back to Paseo's dedicated single-agent `codex app-server` process so per-agent settings remain isolated.
- **Externally running Claude CLI processes**: Claude Code has no shared local daemon socket to attach to an already-running external `claude` process. Live Claude Remote Control applies to sessions opened in Paseo, and session import skips externally running Claude PIDs until they exit.
- **One-way title synchronization**: Renaming a session in Paseo updates Claude (`rename_session`) and Codex (`thread/name/set`), whereas renames made inside remote provider apps are not written back to Paseo.
