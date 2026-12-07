import { randomUUID } from "node:crypto";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { runClaudeWrappedProcess } from "./claude-proxy";
import { runCodexBridgeProcess, spawnTransparentFallback } from "./codex-bridge";
import {
  classifyWrappedProcess,
  CONTROL_TOKEN_ENV,
  JsonLineSplitter,
  type ServerToWrapperMessage,
  type WrapperMode,
  type WrapperToServerMessage,
} from "./protocol";

interface ParsedWrapperArgs {
  mode: WrapperMode;
  agentId: string;
  controlPipe: string | null;
  autoEnable: boolean;
  diagnostic: boolean;
  codexSocketPath: string | null;
  codexFallbackReason: string | null;
  targetCommand: string;
  targetArgs: string[];
}

function parseWrapperArgs(argv: readonly string[]): ParsedWrapperArgs {
  let mode: WrapperMode = "claude";
  let agentId = "unknown";
  let controlPipe: string | null = null;
  let autoEnable = false;
  let diagnostic = false;
  let codexSocketPath: string | null = null;
  let codexFallbackReason: string | null = null;

  let separatorIndex = argv.indexOf("--");
  if (separatorIndex === -1) {
    throw new Error("Missing '--' separator before wrapped command");
  }

  for (let i = 0; i < separatorIndex; i++) {
    const arg = argv[i]!;
    if (arg === "--mode" && argv[i + 1]) {
      const value = argv[++i];
      if (value === "claude" || value === "codex") mode = value;
    } else if (arg === "--agent-id" && argv[i + 1]) {
      agentId = argv[++i]!;
    } else if (arg === "--control-pipe" && argv[i + 1]) {
      controlPipe = argv[++i]!;
    } else if (arg === "--auto-enable") {
      autoEnable = true;
    } else if (arg === "--diagnostic") {
      diagnostic = true;
    } else if (arg === "--codex-socket" && argv[i + 1]) {
      codexSocketPath = argv[++i]!;
    } else if (arg === "--codex-fallback-reason" && argv[i + 1]) {
      codexFallbackReason = argv[++i]!;
    }
  }

  const targetCommand = argv[separatorIndex + 1];
  if (!targetCommand) {
    throw new Error("Missing wrapped executable after '--'");
  }
  const targetArgs = argv.slice(separatorIndex + 2);

  return {
    mode,
    agentId,
    controlPipe,
    autoEnable,
    diagnostic,
    codexSocketPath,
    codexFallbackReason,
    targetCommand,
    targetArgs,
  };
}

class ControlPipeClient {
  private socket: net.Socket | null = null;
  private readonly splitter = new JsonLineSplitter();
  private readonly queued: string[] = [];
  private commandHandler: ((message: ServerToWrapperMessage) => void) | null = null;
  private disconnectHandler: (() => void) | null = null;
  private closed = false;
  private keepAlive = false;

  constructor(private readonly pipePath: string | null) {
    if (!pipePath) return;
    this.connect();
  }

  ref(): void {
    this.keepAlive = true;
    this.socket?.ref();
  }

  unref(): void {
    this.keepAlive = false;
    this.socket?.unref();
  }

  onMessage(handler: (message: ServerToWrapperMessage) => void): void {
    this.commandHandler = handler;
  }

  onDisconnect(handler: (() => void) | null): void {
    this.disconnectHandler = handler;
  }

  send(message: WrapperToServerMessage): void {
    if (!this.pipePath || this.closed) return;
    const line = `${JSON.stringify(message)}\n`;
    if (this.socket && !this.socket.destroyed && this.socket.writable) {
      this.socket.write(line);
    } else if (this.queued.length < 64) {
      this.queued.push(line);
    }
  }

  close(): void {
    this.closed = true;
    if (this.socket && !this.socket.destroyed) {
      try {
        this.socket.end();
      } catch {
        // ignore
      }
    }
    this.socket = null;
  }

  private connect(): void {
    if (!this.pipePath || this.closed) return;
    const socket = net.createConnection({ path: this.pipePath });
    if (!this.keepAlive) {
      socket.unref();
    }
    this.socket = socket;
    socket.on("connect", () => {
      if (this.keepAlive) socket.ref();
      else socket.unref();
      while (this.queued.length > 0 && !socket.destroyed) {
        const next = this.queued.shift()!;
        socket.write(next);
      }
    });
    socket.on("data", (chunk: Buffer) => {
      for (const line of this.splitter.push(chunk)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const parsed = JSON.parse(trimmed) as ServerToWrapperMessage;
          this.commandHandler?.(parsed);
        } catch {
          // ignore malformed control messages
        }
      }
    });
    socket.on("error", () => {
      // Control channel is best-effort; never fail the provider session if it disconnects.
      this.socket = null;
      this.disconnectHandler?.();
    });
    socket.on("close", () => {
      if (this.socket === socket) this.socket = null;
      this.disconnectHandler?.();
    });
  }
}

function resolveEffectiveClaudeHome(): {
  accountHome: string;
  claudeConfigDir: string | null;
  claudeSecureStorageDir: string | null;
} {
  const claudeConfigDir = process.env.CLAUDE_CONFIG_DIR?.trim() || null;
  const claudeSecureStorageDir = process.env.CLAUDE_SECURESTORAGE_CONFIG_DIR?.trim() || null;
  const accountHome = path.resolve(
    claudeConfigDir ?? path.join(os.homedir(), ".claude"),
  );
  return { accountHome, claudeConfigDir, claudeSecureStorageDir };
}

function resolveEffectiveCodexHome(): {
  accountHome: string;
  codexHome: string | null;
  codexSqliteHome: string | null;
} {
  const codexHome = process.env.CODEX_HOME?.trim() || null;
  const codexSqliteHome = process.env.CODEX_SQLITE_HOME?.trim() || null;
  const accountHome = path.resolve(codexHome ?? path.join(os.homedir(), ".codex"));
  return { accountHome, codexHome, codexSqliteHome };
}

function exitWithChildResult(result: { code: number | null; signal: NodeJS.Signals | null }): never {
  if (result.code !== null) {
    process.exit(result.code);
  }
  if (result.signal) {
    try {
      process.kill(process.pid, result.signal);
    } catch {
      process.exit(1);
    }
  }
  process.exit(0);
}

async function main(): Promise<void> {
  // Read and immediately strip the control auth token so child/passthrough processes never inherit it.
  const controlToken = process.env[CONTROL_TOKEN_ENV]?.trim() || null;
  delete process.env[CONTROL_TOKEN_ENV];

  const parsed = parseWrapperArgs(process.argv.slice(2));
  const classification = classifyWrappedProcess(
    parsed.mode,
    parsed.targetCommand,
    parsed.targetArgs,
  );

  // Non-relevant processes (MCP stdio servers, probes, helpers) are spawned untouched.
  if (classification.kind === "passthrough") {
    const result = await spawnTransparentFallback(parsed.targetCommand, parsed.targetArgs);
    exitWithChildResult(result);
  }

  const control = new ControlPipeClient(parsed.controlPipe && controlToken ? parsed.controlPipe : null);
  const log = (level: "debug" | "info" | "warn" | "error", message: string) => {
    if (level === "debug" && !parsed.diagnostic) return;
    control.send({ type: "log", agentId: parsed.agentId, level, message });
  };

  if (classification.kind === "claude_stream_json") {
    const home = resolveEffectiveClaudeHome();
    control.send({
      type: "hello",
      authToken: controlToken ?? undefined,
      agentId: parsed.agentId,
      provider: "claude",
      pid: process.pid,
      accountHome: home.accountHome,
      claudeConfigDir: home.claudeConfigDir,
      claudeSecureStorageDir: home.claudeSecureStorageDir,
    });

    const result = await runClaudeWrappedProcess({
      command: parsed.targetCommand,
      args: parsed.targetArgs,
      autoEnable: parsed.autoEnable,
      diagnostic: parsed.diagnostic,
      onStatus(update) {
        control.send({
          type: "status",
          agentId: parsed.agentId,
          provider: "claude",
          status: update.status,
          enabled: update.enabled,
          sessionUrl: update.sessionUrl,
          connectUrl: update.connectUrl,
          bridgeSessionId: update.bridgeSessionId,
          error: update.error,
        });
      },
      onLog: log,
      registerCommandHandler(handler) {
        control.onMessage((message) => {
          if (message.type === "set_remote_control" || message.type === "rename_session") {
            handler(message);
          }
        });
      },
    });

    control.send({
      type: "exit",
      agentId: parsed.agentId,
      code: result.code,
      signal: result.signal,
    });
    control.close();
    exitWithChildResult(result);
  }

  if (classification.kind === "codex_app_server") {
    const home = resolveEffectiveCodexHome();
    control.send({
      type: "hello",
      authToken: controlToken ?? undefined,
      agentId: parsed.agentId,
      provider: "codex",
      pid: process.pid,
      accountHome: home.accountHome,
      codexHome: home.codexHome,
      codexSqliteHome: home.codexSqliteHome,
      codexSocketPath: parsed.codexSocketPath,
    });

    let socketPath = parsed.codexSocketPath;
    let fallbackReason = parsed.codexFallbackReason;
    let serverName: string | null = null;
    let environmentId: string | null = null;
    let bufferedTitle: string | null = null;

    if (!socketPath && !fallbackReason && parsed.controlPipe && controlToken) {
      const prepResult = await requestCodexPrepare(
        control,
        {
          agentId: parsed.agentId,
          codexHome: home.accountHome,
          codexSqliteHome: home.codexSqliteHome,
          processBoundEnvKeys: collectProcessBoundCodexEnvKeys(),
          args: parsed.targetArgs,
        },
        (title) => {
          bufferedTitle = title;
        },
      );
      socketPath = prepResult.socketPath;
      fallbackReason = prepResult.fallbackReason;
      serverName = prepResult.serverName ?? null;
      environmentId = prepResult.environmentId ?? null;
    }

    const result = await runCodexBridgeProcess({
      command: parsed.targetCommand,
      args: parsed.targetArgs,
      socketPath,
      fallbackReason,
      initialTitle: bufferedTitle,
      diagnostic: parsed.diagnostic,
      onStatus(update) {
        control.send({
          type: "status",
          agentId: parsed.agentId,
          provider: "codex",
          status: update.status,
          enabled: update.enabled,
          sharedDaemonActive: update.sharedDaemonActive,
          codexSocketPath: update.codexSocketPath,
          codexServerName: serverName,
          codexEnvironmentId: environmentId,
          error: update.error,
        });
      },
      onLog: log,
      registerCommandHandler(handler) {
        control.onMessage((message) => {
          if (message.type === "rename_session") {
            handler(message);
          }
        });
      },
    });

    control.send({
      type: "exit",
      agentId: parsed.agentId,
      code: result.code,
      signal: result.signal,
    });
    control.close();
    exitWithChildResult(result);
  }
}

const PROCESS_BOUND_CHECK_KEYS = [
  "CODEX_EXEC_SERVER_URL",
  "OPENAI_API_KEY",
  "OPENAI_BASE_URL",
  "AZURE_OPENAI_API_KEY",
  "CODEX_API_KEY",
  "CODEX_ACCESS_TOKEN",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
] as const;

function collectProcessBoundCodexEnvKeys(): string[] {
  const present: string[] = [];
  for (const key of PROCESS_BOUND_CHECK_KEYS) {
    const val = process.env[key];
    if (typeof val === "string" && val.trim().length > 0) {
      present.push(key);
    }
  }
  return present;
}

function requestCodexPrepare(
  control: ControlPipeClient,
  input: {
    agentId: string;
    codexHome: string;
    codexSqliteHome: string | null;
    processBoundEnvKeys: string[];
    args: string[];
  },
  onTitle?: (title: string) => void,
): Promise<{
  socketPath: string | null;
  fallbackReason: string | null;
  serverName?: string | null;
  environmentId?: string | null;
}> {
  const requestId = `cdx-prep-${randomUUID()}`;
  control.ref();
  return new Promise((resolve) => {
    let settled = false;
    const done = (value: {
      socketPath: string | null;
      fallbackReason: string | null;
      serverName?: string | null;
      environmentId?: string | null;
    }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      control.onDisconnect(null);
      control.unref();
      resolve(value);
    };

    const timer = setTimeout(() => {
      done({
        socketPath: null,
        fallbackReason: "Timed out preparing shared Codex daemon",
      });
    }, 30_000);

    control.onDisconnect(() => {
      done({
        socketPath: null,
        fallbackReason: "Control channel disconnected before shared Codex daemon was ready",
      });
    });

    control.onMessage((message) => {
      if (message.type === "rename_session") {
        onTitle?.(message.title);
      } else if (message.type === "codex_ready" && message.requestId === requestId) {
        done({
          socketPath: message.socketPath,
          fallbackReason: message.fallbackReason,
          serverName: message.serverName,
          environmentId: message.environmentId,
        });
      }
    });

    control.send({
      type: "codex_prepare",
      requestId,
      agentId: input.agentId,
      codexHome: input.codexHome,
      codexSqliteHome: input.codexSqliteHome,
      processBoundEnvKeys: input.processBoundEnvKeys,
      args: input.args,
    });
  });
}

void main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`[paseo-remote-sessions] wrapper failed: ${message}\n`);
  process.exit(1);
});
