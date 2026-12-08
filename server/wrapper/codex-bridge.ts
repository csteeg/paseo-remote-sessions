import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import type { RemoteSessionStatus } from "../../shared/model";
import { UnixWebSocketClient } from "./codex-ws";
import { JsonLineSplitter } from "./protocol";

export interface CodexSharedDaemonCompatibility {
  compatible: boolean;
  reason: string | null;
}

const PROCESS_BOUND_CODEX_ENV_KEYS = [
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

/**
 * Checks whether a `codex app-server` launch can safely be routed to a shared daemon
 * without silently losing per-agent process-bound configuration.
 */
export function checkCodexLaunchCompatibility(
  args: readonly string[],
  launchEnvOverrides?: Readonly<Record<string, string>>,
): CodexSharedDaemonCompatibility {
  if (process.env.CODEX_EXEC_SERVER_URL) {
    return {
      compatible: false,
      reason: "CODEX_EXEC_SERVER_URL is set; preserving dedicated executor process",
    };
  }

  if (launchEnvOverrides) {
    for (const key of PROCESS_BOUND_CODEX_ENV_KEYS) {
      const value = launchEnvOverrides[key];
      if (typeof value === "string" && value.trim().length > 0) {
        return {
          compatible: false,
          reason: `Agent launch sets process-bound environment override ${key}; using dedicated app-server`,
        };
      }
    }
  }

  const appServerIdx = args.indexOf("app-server");
  if (appServerIdx === -1) {
    return { compatible: false, reason: "Command is not codex app-server" };
  }

  // Allow an optional leading script path before `app-server` (e.g. `node codex.js app-server`),
  // while still rejecting any CLI flags before or after `app-server` that a shared daemon would ignore.
  const leadingArgs = args.slice(0, appServerIdx);
  const leadingNonScriptFlags =
    leadingArgs.length === 1 && !leadingArgs[0]!.startsWith("-") ? [] : leadingArgs;
  const extraFlags: string[] = [...leadingNonScriptFlags, ...args.slice(appServerIdx + 1)];

  // Paseo normally spawns `codex app-server` or `codex app-server --enable goals` (or `--stdio` / `--listen stdio://`).
  // Any custom `-c`, `--config`, `--profile`, or non-stdio `--listen` flag would not be honored by a shared daemon.
  for (let i = 0; i < extraFlags.length; i++) {
    const flag = extraFlags[i]!;
    if (flag === "--stdio") continue;
    if (flag === "--listen" && extraFlags[i + 1] === "stdio://") {
      i++;
      continue;
    }
    if (flag === "--listen=stdio://") continue;
    if (flag === "--enable" && extraFlags[i + 1] === "goals") {
      i++;
      continue;
    }
    if (flag === "--enable=goals") continue;
    return {
      compatible: false,
      reason: `Unsupported per-process Codex CLI flag (${flag}) for shared daemon; using dedicated app-server`,
    };
  }

  return { compatible: true, reason: null };
}

export interface RunCodexBridgeOptions {
  command: string;
  args: readonly string[];
  socketPath: string | null;
  fallbackReason?: string | null;
  initialTitle?: string | null;
  diagnostic?: boolean;
  onStatus: (update: {
    status: RemoteSessionStatus;
    enabled: boolean;
    sharedDaemonActive: boolean;
    codexSocketPath: string | null;
    error: string | null;
  }) => void;
  onLog?: (level: "debug" | "info" | "warn" | "error", message: string) => void;
  registerCommandHandler?: (
    handler: (command: { type: "rename_session"; title: string }) => void,
  ) => void;
}

export function spawnTransparentFallback(
  command: string,
  args: readonly string[],
): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  const child = spawn(command, [...args], {
    cwd: process.cwd(),
    env: process.env,
    stdio: "inherit",
    shell: false,
    windowsHide: true,
  });

  let exited = false;
  const forwardSignal = (signal: NodeJS.Signals) => {
    if (exited) return;
    try {
      child.kill(signal);
    } catch {
      // ignore
    }
  };
  const onSigTerm = () => forwardSignal("SIGTERM");
  const onSigInt = () => forwardSignal("SIGINT");
  process.on("SIGTERM", onSigTerm);
  process.on("SIGINT", onSigInt);

  return new Promise((resolve, reject) => {
    child.on("error", (error) => {
      exited = true;
      process.off("SIGTERM", onSigTerm);
      process.off("SIGINT", onSigInt);
      reject(error);
    });
    child.on("close", (code, signal) => {
      exited = true;
      process.off("SIGTERM", onSigTerm);
      process.off("SIGINT", onSigInt);
      resolve({ code, signal });
    });
  });
}

/**
 * Bridges Paseo's stdio JSON-RPC connection to a running shared Codex App Server daemon's
 * AF_UNIX WebSocket control socket. Falls back transparently to launching the original
 * `codex app-server` process if the shared daemon is unavailable or incompatible.
 *
 * Closing this bridge only closes this client's WebSocket connection and NEVER stops
 * the shared Codex daemon.
 */
export async function runCodexBridgeProcess(options: RunCodexBridgeOptions): Promise<{
  code: number | null;
  signal: NodeJS.Signals | null;
}> {
  if (!options.socketPath || options.fallbackReason) {
    const reason = options.fallbackReason ?? "Shared Codex daemon is not active for this account";
    options.onLog?.("warn", `${reason}; falling back to dedicated codex app-server`);
    options.onStatus({
      status: options.fallbackReason ? "unsupported" : "disabled",
      enabled: false,
      sharedDaemonActive: false,
      codexSocketPath: null,
      error: options.fallbackReason ?? null,
    });
    return spawnTransparentFallback(options.command, options.args);
  }

  const compat = checkCodexLaunchCompatibility(options.args);
  if (!compat.compatible) {
    options.onLog?.("warn", compat.reason ?? "Incompatible launch flags for shared Codex daemon");
    options.onStatus({
      status: "unsupported",
      enabled: false,
      sharedDaemonActive: false,
      codexSocketPath: null,
      error: compat.reason,
    });
    return spawnTransparentFallback(options.command, options.args);
  }

  let ws: UnixWebSocketClient;
  try {
    ws = await UnixWebSocketClient.connect({
      socketPath: options.socketPath,
      codexCommand: options.command,
      connectTimeoutMs: 5_000,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    options.onLog?.(
      "warn",
      `Could not connect to shared Codex daemon socket (${message}); falling back to dedicated codex app-server`,
    );
    options.onStatus({
      status: "error",
      enabled: false,
      sharedDaemonActive: false,
      codexSocketPath: options.socketPath,
      error: `Shared Codex daemon unreachable: ${message}`,
    });
    return spawnTransparentFallback(options.command, options.args);
  }

  if (options.diagnostic) {
    options.onLog?.("info", `Connected to shared Codex daemon socket ${options.socketPath}`);
  }
  options.onStatus({
    status: "connected",
    enabled: true,
    sharedDaemonActive: true,
    codexSocketPath: options.socketPath,
    error: null,
  });

  const stdinSplitter = new JsonLineSplitter();
  let activeThreadId: string | null = null;
  let desiredTitle: string | null = options.initialTitle?.trim() || null;
  let lastSentTitle: string | null = null;
  const threadRequestIds = new Set<string>();
  const unattachedListIds = new Set<string>();
  let attached = false;
  const pendingRenameIds = new Set<string>();

  const maybeSyncCodexTitle = () => {
    if (!activeThreadId || !desiredTitle || desiredTitle === lastSentTitle) return;
    const reqId = `prs-rename-${randomUUID()}`;
    pendingRenameIds.add(reqId);
    lastSentTitle = desiredTitle;
    if (options.diagnostic) {
      options.onLog?.("debug", `Syncing Codex thread title (${reqId})`);
    }
    ws.sendText(
      JSON.stringify({
        jsonrpc: "2.0",
        id: reqId,
        method: "thread/name/set",
        params: {
          threadId: activeThreadId,
          name: desiredTitle,
        },
      }),
    );
  };

  options.registerCommandHandler?.((command) => {
    if (command.type === "rename_session") {
      const next = command.title.trim();
      if (!next) return;
      desiredTitle = next;
      maybeSyncCodexTitle();
    }
  });

  const inspectOutgoingLine = (trimmed: string) => {
    if (!trimmed.startsWith("{")) return;
    try {
      const msg = JSON.parse(trimmed) as {
        id?: string | number;
        method?: string;
        params?: Record<string, unknown>;
      };
      if (msg.method === "thread/start" || msg.method === "thread/resume") {
        if (msg.id !== undefined) {
          threadRequestIds.add(String(msg.id));
        }
        const resumedId =
          msg.method === "thread/resume" && typeof msg.params?.threadId === "string"
            ? msg.params.threadId
            : null;
        if (resumedId) {
          activeThreadId = resumedId;
        }
      }
      if (!attached && msg.method === "thread/loaded/list" && msg.id !== undefined) {
        unattachedListIds.add(String(msg.id));
      }
    } catch {
      // ignore non-JSON
    }
  };

  return new Promise((resolve) => {
    let finished = false;
    const finish = (code: number) => {
      if (finished) return;
      finished = true;
      process.off("SIGTERM", onShutdown);
      process.off("SIGINT", onShutdown);
      resolve({ code, signal: null });
    };

    const onShutdown = () => {
      ws.close(1000, "paseo agent closed");
      finish(0);
    };

    process.on("SIGTERM", onShutdown);
    process.on("SIGINT", onShutdown);

    process.stdout.on("error", () => {
      ws.close(1000, "stdout closed");
      finish(0);
    });

    ws.on("message", (text: string) => {
      if (finished || process.stdout.destroyed || !process.stdout.writable) return;
      const trimmed = text.trim();
      if (trimmed.startsWith("{")) {
        try {
          const msg = JSON.parse(trimmed) as {
            id?: string | number;
            result?: { thread?: { id?: string }; data?: unknown[]; nextCursor?: string | null };
          };
          if (msg.id !== undefined) {
            const key = String(msg.id);
            // Paseo skips resume for listed threads, but a fresh socket has no thread subscription.
            if (unattachedListIds.delete(key) && Array.isArray(msg.result?.data)) {
              msg.result.data = [];
              msg.result.nextCursor = null;
              text = JSON.stringify(msg);
            }
            if (pendingRenameIds.has(key)) {
              pendingRenameIds.delete(key);
              return;
            }
            if (threadRequestIds.has(key)) {
              threadRequestIds.delete(key);
              const threadId = msg.result?.thread?.id;
              if (typeof threadId === "string" && threadId.length > 0) {
                attached = true;
                activeThreadId = threadId;
                maybeSyncCodexTitle();
              }
            }
          }
        } catch {
          // forward verbatim on parse error
        }
      }
      // Preserve single newline-delimited JSON-RPC framing expected by Paseo's CodexAppServerClient.
      const normalized = text.endsWith("\n") ? text : `${text}\n`;
      process.stdout.write(normalized);
    });

    ws.on("error", (error: Error) => {
      options.onLog?.("error", `Shared Codex daemon WebSocket error: ${error.message}`);
      options.onStatus({
        status: "disconnected",
        enabled: true,
        sharedDaemonActive: false,
        codexSocketPath: options.socketPath,
        error: error.message,
      });
      finish(1);
    });

    ws.on("close", () => {
      if (!finished) {
        options.onStatus({
          status: "disconnected",
          enabled: false,
          sharedDaemonActive: false,
          codexSocketPath: options.socketPath,
          error: null,
        });
      }
      finish(0);
    });

    process.stdin.on("data", (chunk: Buffer) => {
      for (const line of stdinSplitter.push(chunk)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        inspectOutgoingLine(trimmed);
        ws.sendText(trimmed);
      }
    });

    process.stdin.on("end", () => {
      for (const line of stdinSplitter.flush()) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        inspectOutgoingLine(trimmed);
        ws.sendText(trimmed);
      }
      ws.close(1000, "stdin closed");
      finish(0);
    });
  });
}
