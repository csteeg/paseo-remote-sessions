import { spawn } from "node:child_process";
import { lstat, realpath } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { CodexDaemonAccountState } from "../shared/model";

/**
 * Windows AF_UNIX `sun_path` fits 108 bytes including NUL terminator (107 UTF-8 bytes max).
 * Codex's own `codex-app-server-daemon` refuses automatic attachment past this limit and
 * does not trust mutable junction aliases.
 */
export const MAX_WINDOWS_AF_UNIX_PATH_BYTES = 107;

/**
 * Entries inside a Codex home that MUST remain isolated per account when running
 * a shared Codex App Server daemon or Codex Remote Control.
 */
export const CODEX_ISOLATED_ENTRIES = [
  "app-server-daemon",
  "app-server-control",
  "installation_id",
  "packages",
] as const;

export interface CodexIsolationCheckResult {
  isolated: boolean;
  isMainHome: boolean;
  sharedEntries: string[];
  warning: string | null;
}

export interface CodexSocketPathCheck {
  socketPath: string;
  byteLength: number;
  tooLong: boolean;
  warning: string | null;
}

export interface CodexPairingResult {
  ok: boolean;
  pairingCode: string | null;
  manualPairingCode: string | null;
  environmentId: string | null;
  expiresAt: number | null;
  message: string | null;
}

export function defaultCodexHome(): string {
  return path.resolve(path.join(os.homedir(), ".codex"));
}

export async function canonicalizeCodexHome(codexHome: string): Promise<string> {
  const resolved = path.resolve(codexHome);
  return realpath(resolved).catch(() => resolved);
}

export function codexAccountKey(canonicalHome: string, platform: NodeJS.Platform = process.platform): string {
  return platform === "win32" ? canonicalHome.toLowerCase() : canonicalHome;
}

export function codexAccountLabel(canonicalHome: string, mainHome: string = defaultCodexHome()): string {
  const key = codexAccountKey(canonicalHome);
  const mainKey = codexAccountKey(path.resolve(mainHome));
  if (key === mainKey) return "Default Codex (~/.codex)";
  return path.basename(canonicalHome) || canonicalHome;
}

export function checkCodexSocketPath(
  canonicalHome: string,
  platform: NodeJS.Platform = process.platform,
): CodexSocketPathCheck {
  const socketPath = path.join(canonicalHome, "app-server-control", "app-server-control.sock");
  const byteLength = Buffer.byteLength(socketPath, "utf8");
  const tooLong = platform === "win32" && byteLength > MAX_WINDOWS_AF_UNIX_PATH_BYTES;
  const warning = tooLong
    ? `Canonical Codex socket path is ${byteLength} bytes (Windows AF_UNIX limit is ${MAX_WINDOWS_AF_UNIX_PATH_BYTES} bytes). Move this account's CODEX_HOME to a shorter path to enable the shared Codex daemon.`
    : null;
  return { socketPath, byteLength, tooLong, warning };
}

function isInsideDir(parent: string, child: string, platform: NodeJS.Platform = process.platform): boolean {
  const normParent = platform === "win32" ? parent.toLowerCase() : parent;
  const normChild = platform === "win32" ? child.toLowerCase() : child;
  const rel = path.relative(normParent, normChild);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/**
 * Verifies that a non-main Codex account directory does NOT symlink/junction
 * daemon runtime, control socket, packages, or installation_id entries to another home
 * (such as `~/.codex`). Never modifies any files or directories.
 */
export async function inspectCodexHomeIsolation(
  codexHome: string,
  mainHome: string = defaultCodexHome(),
  platform: NodeJS.Platform = process.platform,
): Promise<CodexIsolationCheckResult> {
  const canonicalHome = await canonicalizeCodexHome(codexHome);
  const canonicalMain = await canonicalizeCodexHome(mainHome);

  if (codexAccountKey(canonicalHome, platform) === codexAccountKey(canonicalMain, platform)) {
    return {
      isolated: true,
      isMainHome: true,
      sharedEntries: [],
      warning: null,
    };
  }

  const sharedEntries: string[] = [];
  for (const entry of CODEX_ISOLATED_ENTRIES) {
    const entryPath = path.join(canonicalHome, entry);
    const info = await lstat(entryPath).catch(() => null);
    if (!info) continue;
    if (info.isSymbolicLink()) {
      const target = await realpath(entryPath).catch(() => null);
      if (!target || !isInsideDir(canonicalHome, target, platform)) {
        sharedEntries.push(entry);
      }
    }
  }

  if (sharedEntries.length > 0) {
    return {
      isolated: false,
      isMainHome: false,
      sharedEntries,
      warning: `Shared Codex daemon disabled for ${path.basename(canonicalHome)}: ${sharedEntries.join(", ")} link outside this account home (for example into ~/.codex). Isolating these entries in ZeroSub is required to prevent cross-account daemon sharing.`,
    };
  }

  return {
    isolated: true,
    isMainHome: false,
    sharedEntries: [],
    warning: null,
  };
}

export interface CommandRunnerResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export type CodexCommandRunner = (
  command: string,
  args: readonly string[],
  options: { env: NodeJS.ProcessEnv; timeoutMs: number },
) => Promise<CommandRunnerResult>;

export function defaultCodexCommandRunner(
  command: string,
  args: readonly string[],
  options: { env: NodeJS.ProcessEnv; timeoutMs: number },
): Promise<CommandRunnerResult> {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;

    const child = spawn(command, [...args], {
      env: options.env,
      stdio: ["ignore", "pipe", "pipe"],
      shell: false,
      windowsHide: true,
    });

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill("SIGTERM");
      } catch {
        // ignore
      }
      setTimeout(() => {
        if (!settled) {
          try {
            child.kill("SIGKILL");
          } catch {
            // ignore
          }
        }
      }, 2_000).unref?.();
    }, options.timeoutMs);
    timer.unref?.();

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });

    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, stdout, stderr, timedOut });
    };

    child.on("error", (error) => {
      stderr = stderr ? `${stderr}\n${error.message}` : error.message;
      finish(1);
    });
    child.on("close", (code) => {
      finish(code);
    });
  });
}

function parseLastJsonObject(output: string): Record<string, unknown> | null {
  const trimmed = output.trim();
  if (!trimmed) return null;
  try {
    const direct: unknown = JSON.parse(trimmed);
    if (direct && typeof direct === "object" && !Array.isArray(direct)) {
      return direct as Record<string, unknown>;
    }
  } catch {
    // Fall back to scanning line by line from the end in case progress lines precede JSON.
  }
  const lines = trimmed.split(/\r?\n/).reverse();
  for (const line of lines) {
    const candidate = line.trim();
    if (!candidate.startsWith("{")) continue;
    try {
      const parsed: unknown = JSON.parse(candidate);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      continue;
    }
  }
  return null;
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function asNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function firstErrorLine(stderr: string, stdout: string, fallback: string): string {
  const combined = `${stderr}\n${stdout}`
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const errorLine = combined.find((line) => /^error:/i.test(line)) ?? combined[0];
  return errorLine ?? fallback;
}

export interface CodexDaemonManagerOptions {
  codexCommand?: string;
  mainHome?: string;
  platform?: NodeJS.Platform;
  runner?: CodexCommandRunner;
  onChange?: () => void;
  onLog?: (level: "debug" | "info" | "warn" | "error", message: string) => void;
}

/**
 * Manages at most one shared Codex App Server daemon per canonical `CODEX_HOME`.
 * Serializes startup operations per account, enforces account isolation and Windows
 * AF_UNIX path length limits, tracks active Paseo agents, and NEVER stops a shared
 * daemon when an individual agent closes.
 */
export class CodexDaemonManager {
  private readonly codexCommand: string;
  private readonly mainHome: string;
  private readonly platform: NodeJS.Platform;
  private readonly runner: CodexCommandRunner;
  private readonly onChange?: () => void;
  private readonly onLog?: (level: "debug" | "info" | "warn" | "error", message: string) => void;

  private readonly accounts = new Map<string, CodexDaemonAccountState>();
  private readonly inflight = new Map<string, Promise<CodexDaemonAccountState>>();
  private readonly activeAgentsByAccount = new Map<string, Set<string>>();

  constructor(options: CodexDaemonManagerOptions = {}) {
    this.codexCommand = options.codexCommand ?? "codex";
    this.mainHome = options.mainHome ?? defaultCodexHome();
    this.platform = options.platform ?? process.platform;
    this.runner = options.runner ?? defaultCodexCommandRunner;
    this.onChange = options.onChange;
    this.onLog = options.onLog;
  }

  snapshot(): Record<string, CodexDaemonAccountState> {
    const out: Record<string, CodexDaemonAccountState> = {};
    for (const [key, state] of this.accounts.entries()) {
      out[key] = {
        ...state,
        activeAgentIds: [...(this.activeAgentsByAccount.get(key) ?? [])],
      };
    }
    return out;
  }

  getAccountState(accountKey: string): CodexDaemonAccountState | null {
    const state = this.accounts.get(accountKey);
    if (!state) return null;
    return {
      ...state,
      activeAgentIds: [...(this.activeAgentsByAccount.get(accountKey) ?? [])],
    };
  }

  attachAgent(accountKey: string, agentId: string): void {
    let set = this.activeAgentsByAccount.get(accountKey);
    if (!set) {
      set = new Set();
      this.activeAgentsByAccount.set(accountKey, set);
    }
    set.add(agentId);
    this.syncActiveAgentIds(accountKey);
  }

  detachAgent(agentId: string): void {
    for (const [key, set] of this.activeAgentsByAccount.entries()) {
      if (set.delete(agentId)) {
        this.syncActiveAgentIds(key);
      }
    }
  }

  /**
   * Ensures a shared Codex daemon is running for `codexHome`, serialized per canonical account home.
   * Returns the updated account state (with `running=true` and `socketPath` if ready, or a clear
   * warning/error explaining why dedicated `codex app-server` fallback must be used).
   */
  async ensureDaemon(input: {
    codexHome: string;
    codexSqliteHome?: string | null;
    remoteControlEnabled: boolean;
  }): Promise<CodexDaemonAccountState> {
    const canonicalHome = await canonicalizeCodexHome(input.codexHome);
    const key = codexAccountKey(canonicalHome, this.platform);

    const existingPromise = this.inflight.get(key);
    if (existingPromise) {
      return existingPromise;
    }

    const work = this.ensureDaemonInner(canonicalHome, key, input).finally(() => {
      if (this.inflight.get(key) === work) {
        this.inflight.delete(key);
      }
    });
    this.inflight.set(key, work);
    return work;
  }

  async probeDaemon(codexHome: string): Promise<CodexDaemonAccountState> {
    const canonicalHome = await canonicalizeCodexHome(codexHome);
    const key = codexAccountKey(canonicalHome, this.platform);
    const label = codexAccountLabel(canonicalHome, this.mainHome);
    const socketCheck = checkCodexSocketPath(canonicalHome, this.platform);
    const isolation = await inspectCodexHomeIsolation(canonicalHome, this.mainHome, this.platform);

    const env: NodeJS.ProcessEnv = { ...process.env, CODEX_HOME: canonicalHome };
    const versionResult = await this.runner(
      this.codexCommand,
      ["app-server", "daemon", "version"],
      { env, timeoutMs: 8_000 },
    );
    const parsed = parseLastJsonObject(versionResult.stdout);
    const running = versionResult.code === 0 && parsed !== null;
    const prev = this.accounts.get(key);

    const state: CodexDaemonAccountState = {
      accountKey: key,
      accountLabel: label,
      accountHome: canonicalHome,
      status: !isolation.isolated || socketCheck.tooLong
        ? "unsupported"
        : running
          ? prev?.status === "connected"
            ? "connected"
            : "disconnected"
          : "disabled",
      running,
      remoteControlStatus: prev?.remoteControlStatus ?? null,
      serverName: prev?.serverName ?? null,
      environmentId: prev?.environmentId ?? null,
      socketPath: asString(parsed?.socketPath) ?? socketCheck.socketPath,
      socketPathBytes: socketCheck.byteLength,
      socketPathTooLong: socketCheck.tooLong,
      managedCodexVersion: asString(parsed?.managedCodexVersion) ?? prev?.managedCodexVersion ?? null,
      appServerVersion: asString(parsed?.appServerVersion) ?? null,
      cliVersion: asString(parsed?.cliVersion) ?? prev?.cliVersion ?? null,
      isolationWarning: isolation.warning,
      activeAgentIds: [...(this.activeAgentsByAccount.get(key) ?? [])],
      error: isolation.warning ?? socketCheck.warning ?? null,
      updatedAt: new Date().toISOString(),
    };
    this.accounts.set(key, state);
    this.onChange?.();
    return state;
  }

  /**
   * Starts a short-lived manual pairing flow via `codex remote-control pair --json`.
   * Pairing codes are returned ephemerally and NEVER persisted or logged.
   */
  async startPairing(codexHome: string): Promise<CodexPairingResult> {
    const canonicalHome = await canonicalizeCodexHome(codexHome);
    const isolation = await inspectCodexHomeIsolation(canonicalHome, this.mainHome, this.platform);
    if (!isolation.isolated) {
      return {
        ok: false,
        pairingCode: null,
        manualPairingCode: null,
        environmentId: null,
        expiresAt: null,
        message: isolation.warning,
      };
    }

    const socketCheck = checkCodexSocketPath(canonicalHome, this.platform);
    if (socketCheck.tooLong) {
      return {
        ok: false,
        pairingCode: null,
        manualPairingCode: null,
        environmentId: null,
        expiresAt: null,
        message: socketCheck.warning,
      };
    }

    // Ensure the daemon with Remote Control is running before requesting a pairing code.
    const daemonState = await this.ensureDaemon({
      codexHome: canonicalHome,
      remoteControlEnabled: true,
    });
    if (!daemonState.running) {
      return {
        ok: false,
        pairingCode: null,
        manualPairingCode: null,
        environmentId: null,
        expiresAt: null,
        message: daemonState.error ?? "Shared Codex daemon is not running for this account.",
      };
    }

    const env: NodeJS.ProcessEnv = { ...process.env, CODEX_HOME: canonicalHome };
    const result = await this.runner(
      this.codexCommand,
      ["remote-control", "pair", "--json"],
      { env, timeoutMs: 40_000 },
    );

    if (result.timedOut) {
      return {
        ok: false,
        pairingCode: null,
        manualPairingCode: null,
        environmentId: null,
        expiresAt: null,
        message: "Timed out waiting for Codex pairing code.",
      };
    }

    const parsed = parseLastJsonObject(result.stdout);
    if (result.code !== 0 || !parsed) {
      const message = firstErrorLine(
        result.stderr,
        result.stdout,
        "Codex remote-control pairing failed.",
      );
      return {
        ok: false,
        pairingCode: null,
        manualPairingCode: null,
        environmentId: null,
        expiresAt: null,
        message,
      };
    }

    const pairing = asRecord(parsed.pairing) ?? parsed;
    const pairingCode = asString(pairing.pairingCode ?? pairing.pairing_code);
    const manualPairingCode = asString(pairing.manualPairingCode ?? pairing.manual_pairing_code);
    const environmentId = asString(pairing.environmentId ?? pairing.environment_id);
    const expiresAt = asNumber(pairing.expiresAt ?? pairing.expires_at);

    return {
      ok: Boolean(pairingCode || manualPairingCode),
      pairingCode,
      manualPairingCode,
      environmentId,
      expiresAt,
      message:
        pairingCode || manualPairingCode
          ? "Short-lived pairing code generated. Enter it in the official Codex client."
          : "Codex returned a pairing response without a code.",
    };
  }

  private async ensureDaemonInner(
    canonicalHome: string,
    key: string,
    input: {
      codexHome: string;
      codexSqliteHome?: string | null;
      remoteControlEnabled: boolean;
    },
  ): Promise<CodexDaemonAccountState> {
    const label = codexAccountLabel(canonicalHome, this.mainHome);
    const socketCheck = checkCodexSocketPath(canonicalHome, this.platform);
    const isolation = await inspectCodexHomeIsolation(canonicalHome, this.mainHome, this.platform);

    if (!isolation.isolated) {
      this.onLog?.("warn", isolation.warning ?? "Codex account home is not isolated");
      return this.saveAccountState({
        accountKey: key,
        accountLabel: label,
        accountHome: canonicalHome,
        status: "unsupported",
        running: false,
        remoteControlStatus: null,
        serverName: null,
        environmentId: null,
        socketPath: socketCheck.socketPath,
        socketPathBytes: socketCheck.byteLength,
        socketPathTooLong: socketCheck.tooLong,
        managedCodexVersion: null,
        appServerVersion: null,
        cliVersion: null,
        isolationWarning: isolation.warning,
        activeAgentIds: [...(this.activeAgentsByAccount.get(key) ?? [])],
        error: isolation.warning,
        updatedAt: new Date().toISOString(),
      });
    }

    if (socketCheck.tooLong) {
      this.onLog?.("warn", socketCheck.warning ?? "Codex socket path exceeds Windows AF_UNIX limit");
      return this.saveAccountState({
        accountKey: key,
        accountLabel: label,
        accountHome: canonicalHome,
        status: "unsupported",
        running: false,
        remoteControlStatus: null,
        serverName: null,
        environmentId: null,
        socketPath: socketCheck.socketPath,
        socketPathBytes: socketCheck.byteLength,
        socketPathTooLong: true,
        managedCodexVersion: null,
        appServerVersion: null,
        cliVersion: null,
        isolationWarning: null,
        activeAgentIds: [...(this.activeAgentsByAccount.get(key) ?? [])],
        error: socketCheck.warning,
        updatedAt: new Date().toISOString(),
      });
    }

    const env: NodeJS.ProcessEnv = { ...process.env, CODEX_HOME: canonicalHome };
    if (input.codexSqliteHome) {
      env.CODEX_SQLITE_HOME = input.codexSqliteHome;
    }

    // First check if a compatible daemon is already running and reachable so we reuse it
    // without risking an unnecessary restart when active agents are attached.
    const existingActiveCount = this.activeAgentsByAccount.get(key)?.size ?? 0;
    const prev = this.accounts.get(key);
    if (prev?.running && !input.remoteControlEnabled) {
      const probe = await this.runner(
        this.codexCommand,
        ["app-server", "daemon", "version"],
        { env, timeoutMs: 5_000 },
      );
      const parsedProbe = parseLastJsonObject(probe.stdout);
      if (probe.code === 0 && parsedProbe) {
        return this.saveAccountState({
          ...prev,
          running: true,
          socketPath: asString(parsedProbe.socketPath) ?? prev.socketPath,
          appServerVersion: asString(parsedProbe.appServerVersion) ?? prev.appServerVersion,
          cliVersion: asString(parsedProbe.cliVersion) ?? prev.cliVersion,
          managedCodexVersion:
            asString(parsedProbe.managedCodexVersion) ?? prev.managedCodexVersion,
          error: null,
          updatedAt: new Date().toISOString(),
        });
      }
    }

    if (prev?.running && prev.status === "connected" && input.remoteControlEnabled && existingActiveCount > 0) {
      const probe = await this.runner(
        this.codexCommand,
        ["app-server", "daemon", "version"],
        { env, timeoutMs: 5_000 },
      );
      if (probe.code === 0) {
        return prev;
      }
    }

    const args = input.remoteControlEnabled
      ? ["remote-control", "start", "--json"]
      : ["app-server", "daemon", "start"];

    this.onLog?.("info", `Ensuring shared Codex daemon for ${label} (${args.join(" ")})`);
    const result = await this.runner(this.codexCommand, args, { env, timeoutMs: 25_000 });
    const parsed = parseLastJsonObject(result.stdout);

    if (result.timedOut) {
      const error = "Timed out starting shared Codex daemon.";
      return this.saveAccountState({
        accountKey: key,
        accountLabel: label,
        accountHome: canonicalHome,
        status: "error",
        running: false,
        remoteControlStatus: null,
        serverName: null,
        environmentId: null,
        socketPath: socketCheck.socketPath,
        socketPathBytes: socketCheck.byteLength,
        socketPathTooLong: false,
        managedCodexVersion: null,
        appServerVersion: null,
        cliVersion: null,
        isolationWarning: null,
        activeAgentIds: [...(this.activeAgentsByAccount.get(key) ?? [])],
        error,
        updatedAt: new Date().toISOString(),
      });
    }

    if (result.code === 0 && !parsed && !input.remoteControlEnabled) {
      // `codex app-server daemon start` emits plain text, whereas `daemon version` emits JSON.
      const probe = await this.runner(
        this.codexCommand,
        ["app-server", "daemon", "version"],
        { env, timeoutMs: 5_000 },
      );
      const parsedProbe = parseLastJsonObject(probe.stdout);
      const resolvedSocket =
        asString(parsedProbe?.socketPath ?? parsedProbe?.socket_path) ?? socketCheck.socketPath;
      return this.saveAccountState({
        accountKey: key,
        accountLabel: label,
        accountHome: canonicalHome,
        status: "connected",
        running: true,
        remoteControlStatus: null,
        serverName: null,
        environmentId: null,
        socketPath: resolvedSocket,
        socketPathBytes: Buffer.byteLength(resolvedSocket, "utf8"),
        socketPathTooLong: false,
        managedCodexVersion: asString(parsedProbe?.managedCodexVersion),
        appServerVersion: asString(parsedProbe?.appServerVersion),
        cliVersion: asString(parsedProbe?.cliVersion),
        isolationWarning: null,
        activeAgentIds: [...(this.activeAgentsByAccount.get(key) ?? [])],
        error: null,
        updatedAt: new Date().toISOString(),
      });
    }

    if (result.code !== 0 || !parsed) {
      const rawError = firstErrorLine(
        result.stderr,
        result.stdout,
        "Failed to start shared Codex daemon.",
      );
      const isHostRestriction =
        /prevents background processes from outliving it|elevated|not supported|disabled by.*requirements/i.test(
          rawError,
        );

      // Even if `codex remote-control start` reports a relay/connection error, the local
      // shared app-server daemon itself may already be running and accepting local sockets.
      if (!isHostRestriction) {
        const probe = await this.runner(
          this.codexCommand,
          ["app-server", "daemon", "version"],
          { env, timeoutMs: 5_000 },
        );
        const parsedProbe = parseLastJsonObject(probe.stdout);
        const probeRunning =
          probe.code === 0 &&
          parsedProbe !== null &&
          asString(parsedProbe.status)?.toLowerCase() === "running";
        if (probeRunning) {
          const resolvedSocket =
            asString(parsedProbe.socketPath ?? parsedProbe.socket_path) ?? socketCheck.socketPath;
          return this.saveAccountState({
            accountKey: key,
            accountLabel: label,
            accountHome: canonicalHome,
            status: input.remoteControlEnabled ? "error" : "connected",
            running: true,
            remoteControlStatus: input.remoteControlEnabled ? "errored" : null,
            serverName: null,
            environmentId: null,
            socketPath: resolvedSocket,
            socketPathBytes: Buffer.byteLength(resolvedSocket, "utf8"),
            socketPathTooLong: false,
            managedCodexVersion: asString(parsedProbe.managedCodexVersion),
            appServerVersion: asString(parsedProbe.appServerVersion),
            cliVersion: asString(parsedProbe.cliVersion),
            isolationWarning: null,
            activeAgentIds: [...(this.activeAgentsByAccount.get(key) ?? [])],
            error: input.remoteControlEnabled ? rawError : null,
            updatedAt: new Date().toISOString(),
          });
        }
      }

      return this.saveAccountState({
        accountKey: key,
        accountLabel: label,
        accountHome: canonicalHome,
        status: isHostRestriction ? "unsupported" : "error",
        running: false,
        remoteControlStatus: null,
        serverName: null,
        environmentId: null,
        socketPath: socketCheck.socketPath,
        socketPathBytes: socketCheck.byteLength,
        socketPathTooLong: false,
        managedCodexVersion: null,
        appServerVersion: null,
        cliVersion: null,
        isolationWarning: null,
        activeAgentIds: [...(this.activeAgentsByAccount.get(key) ?? [])],
        error: rawError,
        updatedAt: new Date().toISOString(),
      });
    }

    // `codex remote-control start --json` returns `{ daemon: {...}, remoteControl: {...} }`
    // whereas `codex app-server daemon start` returns flat lifecycle fields.
    const daemonObj = asRecord(parsed.daemon) ?? parsed;
    const rcObj = asRecord(parsed.remoteControl ?? parsed.remote_control);
    const resolvedSocket = asString(daemonObj.socketPath ?? daemonObj.socket_path) ?? socketCheck.socketPath;
    const rcStatusRaw = asString(rcObj?.status)?.toLowerCase() ?? null;
    const serverName = asString(rcObj?.serverName ?? rcObj?.server_name);
    const environmentId = asString(rcObj?.environmentId ?? rcObj?.environment_id);

    let status: CodexDaemonAccountState["status"] = "connected";
    if (input.remoteControlEnabled) {
      if (rcStatusRaw === "connected") status = "connected";
      else if (rcStatusRaw === "connecting") status = "connecting";
      else if (rcStatusRaw === "disabled") status = "disabled";
      else if (rcStatusRaw === "errored" || rcStatusRaw === "error") status = "error";
      else status = "connected";
    }

    return this.saveAccountState({
      accountKey: key,
      accountLabel: label,
      accountHome: canonicalHome,
      status,
      running: true,
      remoteControlStatus: rcStatusRaw,
      serverName,
      environmentId,
      socketPath: resolvedSocket,
      socketPathBytes: Buffer.byteLength(resolvedSocket, "utf8"),
      socketPathTooLong: false,
      managedCodexVersion: asString(daemonObj.managedCodexVersion ?? daemonObj.managed_codex_version),
      appServerVersion: asString(daemonObj.appServerVersion ?? daemonObj.app_server_version),
      cliVersion: asString(daemonObj.cliVersion ?? daemonObj.cli_version),
      isolationWarning: null,
      activeAgentIds: [...(this.activeAgentsByAccount.get(key) ?? [])],
      error: status === "error" ? `Codex Remote Control status: ${rcStatusRaw ?? "error"}` : null,
      updatedAt: new Date().toISOString(),
    });
  }

  private syncActiveAgentIds(accountKey: string): void {
    const existing = this.accounts.get(accountKey);
    if (!existing) return;
    existing.activeAgentIds = [...(this.activeAgentsByAccount.get(accountKey) ?? [])];
    existing.updatedAt = new Date().toISOString();
    this.onChange?.();
  }

  private saveAccountState(state: CodexDaemonAccountState): CodexDaemonAccountState {
    this.accounts.set(state.accountKey, state);
    this.onChange?.();
    return state;
  }
}
