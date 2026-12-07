import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { RemoteSessionStatus } from "../../shared/model";

export type WrapperMode = "claude" | "codex";

export const CONTROL_TOKEN_ENV = "PASEO_REMOTE_SESSIONS_CONTROL_TOKEN";

export interface WrappedProcessTarget {
  kind: "claude_stream_json" | "codex_app_server" | "passthrough";
  reason: string;
}

/**
 * Splits arbitrary UTF-8 byte/string chunks into complete newline-delimited lines
 * without corrupting multi-byte UTF-8 sequences or JSON objects split across chunks.
 */
export class JsonLineSplitter {
  private readonly decoder = new StringDecoder("utf8");
  private buffer = "";

  push(chunk: Buffer | string): string[] {
    const text = typeof chunk === "string" ? chunk : this.decoder.write(chunk);
    if (!text) return [];
    this.buffer += text;
    return this.drainLines();
  }

  flush(): string[] {
    const tail = this.decoder.end();
    if (tail) this.buffer += tail;
    const lines = this.drainLines();
    if (this.buffer.length > 0) {
      lines.push(stripTrailingCr(this.buffer));
      this.buffer = "";
    }
    return lines;
  }

  private drainLines(): string[] {
    const lines: string[] = [];
    let newlineIndex = this.buffer.indexOf("\n");
    while (newlineIndex !== -1) {
      lines.push(stripTrailingCr(this.buffer.slice(0, newlineIndex)));
      this.buffer = this.buffer.slice(newlineIndex + 1);
      newlineIndex = this.buffer.indexOf("\n");
    }
    return lines;
  }
}

function stripTrailingCr(line: string): string {
  return line.endsWith("\r") ? line.slice(0, -1) : line;
}

function normalizedBasename(executable: string): string {
  return path.basename(executable).toLowerCase();
}

function hasFlagWithValue(args: readonly string[], flag: string, expected: string): boolean {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === flag && args[i + 1] === expected) return true;
    if (arg === `${flag}=${expected}`) return true;
  }
  return false;
}

export function hasFlag(args: readonly string[], flag: string): boolean {
  return args.some((arg) => arg === flag || arg.startsWith(`${flag}=`));
}

function isClaudeExecutable(command: string, args: readonly string[]): boolean {
  const base = normalizedBasename(command);
  if (
    base === "claude" ||
    base === "claude.exe" ||
    base === "claude.cmd" ||
    base === "claude.bat" ||
    base === "claude-code" ||
    base === "claude-code.exe"
  ) {
    return true;
  }
  if (
    base === "node" ||
    base === "node.exe" ||
    base === "bun" ||
    base === "bun.exe" ||
    base === "paseo.exe" ||
    base === "electron.exe"
  ) {
    const scriptArg = args.find((arg) => !arg.startsWith("-"));
    if (!scriptArg) return false;
    const lower = scriptArg.replace(/\\/g, "/").toLowerCase();
    return (
      lower.includes("@anthropic-ai/claude-code") ||
      lower.includes("@anthropic-ai/claude-agent-sdk") ||
      lower.endsWith("/claude/cli.js") ||
      lower.endsWith("/claude-code/cli.js")
    );
  }
  return false;
}

function isCodexExecutable(command: string, args: readonly string[]): boolean {
  const base = normalizedBasename(command);
  if (
    base === "codex" ||
    base === "codex.exe" ||
    base === "codex.cmd" ||
    base === "codex.bat"
  ) {
    return true;
  }
  if (base === "node" || base === "node.exe" || base === "bun" || base === "bun.exe") {
    const scriptArg = args.find((arg) => !arg.startsWith("-"));
    if (!scriptArg) return false;
    const lower = scriptArg.replace(/\\/g, "/").toLowerCase();
    return lower.includes("@openai/codex") || lower.endsWith("/codex.js") || lower.endsWith("/codex.mjs");
  }
  return false;
}

/**
 * Classifies the process Paseo is launching behind the wrap.
 * Non-relevant processes (MCP stdio servers, version probes, helper tools) MUST be passed through untouched.
 */
export function classifyWrappedProcess(
  mode: WrapperMode,
  command: string,
  args: readonly string[],
): WrappedProcessTarget {
  if (mode === "claude") {
    if (!isClaudeExecutable(command, args)) {
      return { kind: "passthrough", reason: "executable is not Claude Code" };
    }
    const isStreamJson =
      hasFlagWithValue(args, "--output-format", "stream-json") &&
      hasFlagWithValue(args, "--input-format", "stream-json");
    if (!isStreamJson) {
      return { kind: "passthrough", reason: "not a stream-json Claude SDK invocation" };
    }
    return { kind: "claude_stream_json", reason: "Claude Code stream-json session" };
  }

  if (mode === "codex") {
    if (!isCodexExecutable(command, args)) {
      return { kind: "passthrough", reason: "executable is not Codex CLI" };
    }
    const appServerIndex = args.indexOf("app-server");
    if (appServerIndex === -1) {
      return { kind: "passthrough", reason: "not a codex app-server invocation" };
    }
    // Never intercept subcommands such as `codex app-server daemon ...`, `proxy`, or `generate-ts`.
    const nextToken = args[appServerIndex + 1];
    if (
      nextToken &&
      !nextToken.startsWith("-") &&
      ["daemon", "proxy", "generate-ts", "generate-json-schema", "help"].includes(nextToken)
    ) {
      return { kind: "passthrough", reason: `codex app-server subcommand (${nextToken})` };
    }
    return { kind: "codex_app_server", reason: "Codex app-server stdio session" };
  }

  return { kind: "passthrough", reason: "unknown wrapper mode" };
}

export type WrapperToServerMessage =
  | {
      type: "hello";
      authToken?: string;
      agentId: string;
      provider: WrapperMode;
      pid: number;
      accountHome: string | null;
      claudeConfigDir?: string | null;
      claudeSecureStorageDir?: string | null;
      codexHome?: string | null;
      codexSqliteHome?: string | null;
      sharedDaemonActive?: boolean;
      codexSocketPath?: string | null;
    }
  | {
      type: "status";
      agentId: string;
      provider: WrapperMode;
      status: RemoteSessionStatus;
      enabled: boolean;
      sessionUrl?: string | null;
      connectUrl?: string | null;
      bridgeSessionId?: string | null;
      codexSocketPath?: string | null;
      codexServerName?: string | null;
      codexEnvironmentId?: string | null;
      sharedDaemonActive?: boolean;
      error?: string | null;
    }
  | {
      type: "codex_prepare";
      requestId: string;
      agentId: string;
      codexHome: string;
      codexSqliteHome: string | null;
      processBoundEnvKeys: string[];
      args: string[];
    }
  | {
      type: "log";
      agentId: string;
      level: "debug" | "info" | "warn" | "error";
      message: string;
    }
  | {
      type: "exit";
      agentId: string;
      code: number | null;
      signal: string | null;
    };

export type ServerToWrapperMessage =
  | {
      type: "set_remote_control";
      enabled: boolean;
    }
  | {
      type: "rename_session";
      title: string;
    }
  | {
      type: "codex_ready";
      requestId: string;
      socketPath: string | null;
      fallbackReason: string | null;
      serverName?: string | null;
      environmentId?: string | null;
    }
  | {
      type: "ping";
    };
