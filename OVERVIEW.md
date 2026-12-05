# Remote Sessions

Connect Paseo Claude Code and Codex sessions to the official Anthropic and OpenAI Remote Control applications while sharing one active runtime and conversation context.

## What it adds

- Settings page under **Settings → Remote Sessions** (all remote features are off by default, including `Import remote sessions` and Codex pairing).
- Automatic or manual import of existing local Claude Remote Control transcripts and shared Codex daemon remote threads into Paseo as normal chats.
- Workspace header Remote Control icon button and session popover (works with custom sidebar views and mobile layouts), plus a compact Remote Control icon badge on workspace rows in the built-in sidebar overview for connected, connecting, errored, and imported remote sessions.
- Command Center actions to open a Claude Remote Control session, toggle Claude Remote Control on a live session, import remote sessions, or open plugin settings.
- Launch wrappers for interactive Claude Code (`stream-json` `remote_control` + `--replay-user-messages` + live `rename_session` title sync) and Codex (shared `codex app-server` daemon per canonical `CODEX_HOME` + `thread/name/set` title sync).

## Requirements

- Standalone Node.js on `PATH` (Node 20 or newer).
- Signed-in local Claude Code CLI and/or Codex CLI with Remote Control permitted by your account and organization settings.

## ZeroSub compatibility

The plugin works with or without ZeroSub. It reads the effective `CLAUDE_CONFIG_DIR`, `CLAUDE_SECURESTORAGE_CONFIG_DIR`, `CODEX_HOME`, and `CODEX_SQLITE_HOME` inside each wrapped process and never copies credentials or modifies ZeroSub directories. If a managed Codex home symlinks daemon or pairing state back to `~/.codex`, the plugin warns and falls back to Paseo's standard single-agent Codex process.

## Privacy and external connections

Remote access stays disabled until you enable it in **Settings → Remote Sessions**. When enabled, Claude Code connects to Anthropic's Remote Control service and Codex connects to OpenAI's Remote Control relay using your existing CLI logins. The plugin never logs or persists tokens, pairing codes, or conversation content.

## Known limitations

- Windows limits `AF_UNIX` socket paths to 107 UTF-8 bytes; Codex homes whose control socket path exceeds this limit fall back to Paseo's standard per-agent Codex process.
- Paseo allows one launch wrapper per agent open; if another plugin already wraps the agent, Remote Sessions does not overwrite it.
- Codex launches with process-bound API key, base URL, or proxy overrides fall back transparently to a dedicated `codex app-server` process so per-agent settings stay isolated.
- Externally started Claude Code CLI processes cannot be live-attached in v1; Claude Remote Control applies to sessions opened through Paseo.
