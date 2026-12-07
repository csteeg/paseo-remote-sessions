import { open, readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { execCommand } from "@getpaseo/plugin/server";
import type { RemoteProvider } from "../shared/model";
import { UnixWebSocketClient } from "./wrapper/codex-ws";

const METADATA_GENERATION_PROMPT_PREFIX =
  "Generate metadata for a coding agent based on the user prompt.";
const HEAD_SCAN_BYTES = 128 * 1024;
const CHUNK_SCAN_BYTES = 256 * 1024;

export interface ActiveClaudeSessionRecord {
  pid: number;
  alive: boolean;
  sessionId: string;
  cwd: string | null;
  name: string | null;
  status: string | null;
  entrypoint: string | null;
  bridgeSessionId: string | null;
  sessionUrl: string | null;
  accountHome: string;
  updatedAtMs: number;
}

export interface DiscoveredRemoteSession {
  provider: RemoteProvider;
  sessionId: string;
  cwd: string;
  accountHome: string;
  bridgeSessionId: string | null;
  sessionUrl: string | null;
  activePid: number | null;
  updatedAtMs: number;
}

export interface PaseoCliImportResult {
  status: "imported" | "already_imported" | "failed";
  agentId: string | null;
  error: string | null;
}

export type ProcessAliveChecker = (pid: number) => boolean;

export type PaseoImportExecutor = (input: {
  provider: RemoteProvider;
  sessionId: string;
  cwd: string;
}) => Promise<PaseoCliImportResult>;

export interface CodexSocketQueryClient {
  sendText(payload: string): void;
  on(event: "message", handler: (text: string) => void): void;
  on(event: "error", handler: (error: Error) => void): void;
  on(event: "close", handler: () => void): void;
  close(code?: number, reason?: string): void;
}

export type CodexSocketConnector = (options: {
  socketPath: string;
  codexCommand?: string;
  connectTimeoutMs?: number;
}) => Promise<CodexSocketQueryClient>;

export function defaultIsProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (
      error &&
      typeof error === "object" &&
      "code" in error &&
      (error as { code?: string }).code === "EPERM"
    ) {
      return true;
    }
    return false;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function asNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

export function claudeBridgeSessionUrl(bridgeSessionId: string | null | undefined): string | null {
  const id = asNonEmptyString(bridgeSessionId);
  if (!id) return null;
  return `https://claude.ai/code/${encodeURIComponent(id)}`;
}

export async function isExistingDirectory(dirPath: string): Promise<boolean> {
  try {
    const info = await stat(dirPath);
    return info.isDirectory();
  } catch {
    return false;
  }
}

/**
 * Reads `<claudeHome>/sessions/*.json` metadata written by Claude Code 2.1+.
 * Never reads `*.key` or credential files.
 */
export async function readActiveClaudeSessionRecords(
  claudeHomes: readonly string[],
  isAlive: ProcessAliveChecker = defaultIsProcessAlive,
): Promise<ActiveClaudeSessionRecord[]> {
  const bySessionId = new Map<string, ActiveClaudeSessionRecord>();

  for (const rawHome of claudeHomes) {
    const accountHome = path.resolve(rawHome);
    const sessionsDir = path.join(accountHome, "sessions");
    const entries = await readdir(sessionsDir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
      const fullPath = path.join(sessionsDir, entry.name);
      const raw = await readFile(fullPath, "utf8").catch(() => null);
      if (!raw) continue;

      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        continue;
      }
      if (!isRecord(parsed)) continue;

      const sessionId = asNonEmptyString(parsed.sessionId);
      if (!sessionId) continue;

      const pid = typeof parsed.pid === "number" && Number.isInteger(parsed.pid) ? parsed.pid : -1;
      const alive = isAlive(pid);
      const bridgeSessionId = asNonEmptyString(parsed.bridgeSessionId);
      const entrypoint = asNonEmptyString(parsed.entrypoint);
      const updatedAtMs =
        typeof parsed.updatedAt === "number" && Number.isFinite(parsed.updatedAt)
          ? parsed.updatedAt
          : typeof parsed.startedAt === "number" && Number.isFinite(parsed.startedAt)
            ? parsed.startedAt
            : 0;

      const record: ActiveClaudeSessionRecord = {
        pid,
        alive,
        sessionId,
        cwd: asNonEmptyString(parsed.cwd),
        name: asNonEmptyString(parsed.name),
        status: asNonEmptyString(parsed.status),
        entrypoint,
        bridgeSessionId,
        sessionUrl: claudeBridgeSessionUrl(bridgeSessionId),
        accountHome,
        updatedAtMs,
      };

      const existing = bySessionId.get(sessionId);
      if (
        !existing ||
        (record.alive && !existing.alive) ||
        (record.alive === existing.alive && record.updatedAtMs > existing.updatedAtMs)
      ) {
        bySessionId.set(sessionId, record);
      }
    }
  }

  return [...bySessionId.values()];
}

/**
 * Scans recent `<claudeHome>/projects/<project>/<session>.jsonl` transcripts for
 * `"type":"bridge-session"` records (which Claude writes whenever Remote Control connects).
 * Reads bounded chunks so large transcripts never buffer into memory.
 */
export async function discoverClaudeRemoteTranscripts(
  claudeHomes: readonly string[],
  options: { maxTranscripts?: number } = {},
): Promise<DiscoveredRemoteSession[]> {
  const maxTranscripts = options.maxTranscripts ?? 60;
  const candidates: Array<{ filePath: string; accountHome: string; mtimeMs: number }> = [];

  for (const rawHome of claudeHomes) {
    const accountHome = path.resolve(rawHome);
    const projectsRoot = path.join(accountHome, "projects");
    const projectDirs = await readdir(projectsRoot, { withFileTypes: true }).catch(() => []);
    for (const projectDir of projectDirs) {
      if (!projectDir.isDirectory()) continue;
      const projectPath = path.join(projectsRoot, projectDir.name);
      const files = await readdir(projectPath, { withFileTypes: true }).catch(() => []);
      for (const file of files) {
        if (!file.isFile() || !file.name.endsWith(".jsonl")) continue;
        const filePath = path.join(projectPath, file.name);
        const info = await stat(filePath).catch(() => null);
        if (!info || info.size === 0) continue;
        candidates.push({ filePath, accountHome, mtimeMs: info.mtimeMs });
      }
    }
  }

  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const selected = candidates.slice(0, maxTranscripts);
  const results = new Map<string, DiscoveredRemoteSession>();

  for (const candidate of selected) {
    const inspected = await inspectClaudeTranscriptForBridge(candidate.filePath).catch(() => null);
    if (!inspected) continue;
    const existing = results.get(inspected.sessionId);
    if (!existing || candidate.mtimeMs > existing.updatedAtMs) {
      results.set(inspected.sessionId, {
        provider: "claude",
        sessionId: inspected.sessionId,
        cwd: inspected.cwd,
        accountHome: candidate.accountHome,
        bridgeSessionId: inspected.bridgeSessionId,
        sessionUrl: claudeBridgeSessionUrl(inspected.bridgeSessionId),
        activePid: null,
        updatedAtMs: candidate.mtimeMs,
      });
    }
  }

  return [...results.values()];
}

async function inspectClaudeTranscriptForBridge(filePath: string): Promise<{
  sessionId: string;
  cwd: string;
  bridgeSessionId: string;
} | null> {
  const handle = await open(filePath, "r");
  try {
    const info = await handle.stat();
    if (info.size === 0) return null;

    let cwd: string | null = null;
    let sessionId: string | null = null;
    let bridgeSessionId: string | null = null;

    // 1. Read head window to extract cwd and initial sessionId.
    const headBuf = Buffer.allocUnsafe(Math.min(HEAD_SCAN_BYTES, info.size));
    const { bytesRead: headBytes } = await handle.read(headBuf, 0, headBuf.length, 0);
    const headText = headBuf.subarray(0, headBytes).toString("utf8");
    const headLines = headText.split(/\r?\n/);
    // Drop trailing partial line if file is larger than head window.
    if (info.size > headBytes && headLines.length > 1) {
      headLines.pop();
    }
    for (const line of headLines) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("{")) continue;
      try {
        const obj = JSON.parse(trimmed) as Record<string, unknown>;
        if (!cwd) cwd = asNonEmptyString(obj.cwd);
        if (!sessionId) sessionId = asNonEmptyString(obj.sessionId);
        if (obj.type === "bridge-session") {
          const foundBridge = asNonEmptyString(obj.bridgeSessionId);
          if (foundBridge) bridgeSessionId = foundBridge;
        }
        if (cwd && sessionId && info.size <= headBytes && bridgeSessionId) {
          break;
        }
      } catch {
        continue;
      }
    }

    // 2. Scan full file in chunks with 1 KB overlap for `"bridge-session"` if not small enough.
    if (info.size > headBytes || !bridgeSessionId) {
      const overlap = 2048;
      const buf = Buffer.allocUnsafe(CHUNK_SCAN_BYTES);
      let position = 0;
      let carry = "";
      while (position < info.size) {
        const { bytesRead } = await handle.read(buf, 0, buf.length, position);
        if (bytesRead <= 0) break;
        position += bytesRead;
        const chunkText = carry + buf.subarray(0, bytesRead).toString("utf8");
        if (chunkText.includes("bridge-session")) {
          const lines = chunkText.split(/\r?\n/);
          if (position < info.size && lines.length > 1) {
            carry = lines.pop() ?? "";
          } else {
            carry = "";
          }
          for (const line of lines) {
            if (!line.includes("bridge-session")) continue;
            const trimmed = line.trim();
            if (!trimmed.startsWith("{")) continue;
            try {
              const obj = JSON.parse(trimmed) as Record<string, unknown>;
              if (obj.type === "bridge-session") {
                const foundBridge = asNonEmptyString(obj.bridgeSessionId);
                if (foundBridge) bridgeSessionId = foundBridge;
                if (!sessionId) sessionId = asNonEmptyString(obj.sessionId);
              }
            } catch {
              continue;
            }
          }
        } else {
          carry = chunkText.length > overlap ? chunkText.slice(-overlap) : chunkText;
        }
      }
    }

    const fallbackSessionId = path.basename(filePath, ".jsonl");
    const resolvedSessionId = sessionId ?? (fallbackSessionId || null);
    if (!bridgeSessionId || !cwd || !resolvedSessionId) {
      return null;
    }
    return {
      sessionId: resolvedSessionId,
      cwd,
      bridgeSessionId,
    };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

function hasCodexRemoteEnvironment(environments: unknown): boolean {
  if (!environments) return false;
  if (Array.isArray(environments)) return environments.length > 0;
  if (isRecord(environments)) return Object.keys(environments).length > 0;
  return false;
}

/**
 * Queries a running shared Codex App Server daemon socket for threads that are either:
 * - actively loaded in the shared daemon (`thread/loaded/list`) and persisted in `thread/list`, or
 * - explicitly bound to a Codex Remote Control environment (`environments` non-empty).
 */
export async function discoverCodexRemoteThreads(options: {
  accountHome: string;
  socketPath: string;
  codexCommand?: string;
  connectSocket?: CodexSocketConnector;
  timeoutMs?: number;
}): Promise<DiscoveredRemoteSession[]> {
  const connect = options.connectSocket ?? ((opts) => UnixWebSocketClient.connect(opts));
  const timeoutMs = options.timeoutMs ?? 6_000;
  const accountHome = path.resolve(options.accountHome);

  const ws = await connect({
    socketPath: options.socketPath,
    codexCommand: options.codexCommand ?? "codex",
    connectTimeoutMs: Math.min(timeoutMs, 4_000),
  });

  try {
    let nextId = 1;
    const pending = new Map<
      number,
      {
        resolve: (result: unknown) => void;
        reject: (err: Error) => void;
        timer: ReturnType<typeof setTimeout>;
      }
    >();

    ws.on("message", (text: string) => {
      const trimmed = text.trim();
      if (!trimmed.startsWith("{")) return;
      try {
        const msg = JSON.parse(trimmed) as {
          id?: number;
          result?: unknown;
          error?: { message?: string };
        };
        if (typeof msg.id === "number" && pending.has(msg.id)) {
          const waiter = pending.get(msg.id)!;
          pending.delete(msg.id);
          clearTimeout(waiter.timer);
          if (msg.error) {
            waiter.reject(new Error(msg.error.message ?? "Codex JSON-RPC error"));
          } else {
            waiter.resolve(msg.result);
          }
        }
      } catch {
        // ignore non-JSON frames
      }
    });

    const rejectAll = (err: Error) => {
      for (const waiter of pending.values()) {
        clearTimeout(waiter.timer);
        waiter.reject(err);
      }
      pending.clear();
    };
    ws.on("error", (err) => rejectAll(err));
    ws.on("close", () => rejectAll(new Error("Codex socket closed")));

    const rpc = (method: string, params: Record<string, unknown>): Promise<unknown> =>
      new Promise((resolve, reject) => {
        const id = nextId++;
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`Timed out calling Codex ${method}`));
        }, timeoutMs);
        timer.unref?.();
        pending.set(id, { resolve, reject, timer });
        ws.sendText(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
      });

    await rpc("initialize", {
      clientInfo: { name: "paseo-remote-sessions", version: "0.1.0" },
      capabilities: { experimentalApi: true },
    });

    const [loadedRaw, listRaw] = await Promise.all([
      rpc("thread/loaded/list", {}).catch(() => null),
      rpc("thread/list", { limit: 50, sortKey: "updated_at" }).catch(() => null),
    ]);

    const loadedIds = new Set<string>();
    if (isRecord(loadedRaw) && Array.isArray(loadedRaw.data)) {
      for (const item of loadedRaw.data) {
        if (typeof item === "string" && item.trim()) {
          loadedIds.add(item.trim());
        } else if (isRecord(item)) {
          const id = asNonEmptyString(item.id ?? item.threadId);
          if (id) loadedIds.add(id);
        }
      }
    }

    const results: DiscoveredRemoteSession[] = [];
    if (isRecord(listRaw) && Array.isArray(listRaw.data)) {
      for (const rawThread of listRaw.data) {
        if (!isRecord(rawThread)) continue;
        if (rawThread.ephemeral === true) continue;
        if (asNonEmptyString(rawThread.parentThreadId)) continue;
        const preview = asNonEmptyString(rawThread.preview);
        if (preview?.startsWith(METADATA_GENERATION_PROMPT_PREFIX)) continue;

        const threadId = asNonEmptyString(rawThread.id ?? rawThread.sessionId);
        const cwd = asNonEmptyString(rawThread.cwd);
        if (!threadId || !cwd) continue;

        const isLoaded = loadedIds.has(threadId);
        const hasRemoteEnv = hasCodexRemoteEnvironment(rawThread.environments);
        if (!isLoaded && !hasRemoteEnv) continue;

        const updatedSec =
          typeof rawThread.updatedAt === "number"
            ? rawThread.updatedAt
            : typeof rawThread.createdAt === "number"
              ? rawThread.createdAt
              : 0;

        results.push({
          provider: "codex",
          sessionId: threadId,
          cwd,
          accountHome,
          bridgeSessionId: null,
          sessionUrl: null,
          activePid: null,
          updatedAtMs: updatedSec * 1000,
        });
      }
    }

    return results;
  } finally {
    try {
      ws.close(1000, "discovery complete");
    } catch {
      // ignore close errors
    }
  }
}

function parseImportedAgentId(stdout: string): string | null {
  const trimmed = stdout.trim();
  if (!trimmed) return null;
  const candidates = [trimmed, ...trimmed.split(/\r?\n/).reverse()];
  for (const candidate of candidates) {
    const line = candidate.trim();
    if (!line.startsWith("{")) continue;
    try {
      const obj = JSON.parse(line) as Record<string, unknown>;
      const direct =
        asNonEmptyString(obj.id) ??
        asNonEmptyString(obj.Id) ??
        asNonEmptyString(obj.agentId) ??
        (isRecord(obj.agent)
          ? asNonEmptyString(obj.agent.id) ?? asNonEmptyString(obj.agent.Id)
          : null);
      if (direct) return direct;
    } catch {
      continue;
    }
  }
  return null;
}

export const defaultPaseoImportExecutor: PaseoImportExecutor = async ({
  provider,
  sessionId,
  cwd,
}) => {
  if (!sessionId || sessionId.startsWith("-") || /[\0\r\n]/.test(sessionId)) {
    return {
      status: "failed",
      agentId: null,
      error: "Invalid session identifier.",
    };
  }
  try {
    const { stdout } = await execCommand(
      "paseo",
      ["agent", "import", "--provider", provider, "--cwd", cwd, "--json", "--", sessionId],
      {
        env: process.env,
        timeout: 60_000,
      },
    );
    return {
      status: "imported",
      agentId: parseImportedAgentId(stdout),
      error: null,
    };
  } catch (error) {
    const errObj = error as { message?: string; stderr?: string; stdout?: string };
    const combined = `${errObj?.stderr ?? ""}\n${errObj?.stdout ?? ""}\n${errObj?.message ?? String(error)}`;
    if (/already imported/i.test(combined)) {
      return {
        status: "already_imported",
        agentId: null,
        error: null,
      };
    }
    const firstLine =
      combined
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find(Boolean) ?? "Failed to import session into Paseo.";
    return {
      status: "failed",
      agentId: null,
      error: firstLine,
    };
  }
};
