import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import type { RemoteSessionStatus } from "../../shared/model";
import { hasFlag, JsonLineSplitter } from "./protocol";

export interface ClaudeRemoteControlUpdate {
  status: RemoteSessionStatus;
  enabled: boolean;
  sessionUrl: string | null;
  connectUrl: string | null;
  bridgeSessionId: string | null;
  error: string | null;
}

export interface ClaudeProxyCallbacks {
  sendToChild(line: string): void;
  sendToParent(line: string): void;
  onStatus(update: ClaudeRemoteControlUpdate): void;
  onLog?: (level: "debug" | "info" | "warn" | "error", message: string) => void;
}

export interface ClaudeProxyOptions {
  autoEnable: boolean;
  initialTitle?: string | null;
  requestTimeoutMs?: number;
  idGenerator?: () => string;
}

export type ClaudeWrapperCommand =
  | { type: "set_remote_control"; enabled: boolean }
  | { type: "rename_session"; title: string };

interface PendingRemoteControlRequest {
  enabled: boolean;
  timer: ReturnType<typeof setTimeout>;
}

const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
const MAX_TRACKED_UUIDS = 1024;
const UNSUPPORTED_PATTERNS = [
  /not supported/i,
  /unsupported/i,
  /unknown.*subtype/i,
  /invalid.*subtype/i,
  /disabled by.*policy/i,
  /organization.*policy/i,
  /admin.*disabled/i,
  /subscription.*required/i,
  /requires.*claude.*subscription/i,
  /api key.*not supported/i,
  /remote control.*not available/i,
  /not logged in/i,
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function readNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function isUnsupportedError(message: string): boolean {
  return UNSUPPORTED_PATTERNS.some((pattern) => pattern.test(message));
}

export function ensureReplayUserMessagesFlag(args: readonly string[]): {
  args: string[];
  added: boolean;
} {
  if (hasFlag(args, "--replay-user-messages")) {
    return { args: [...args], added: false };
  }
  return { args: [...args, "--replay-user-messages"], added: true };
}

/**
 * Pure stream-json protocol interceptor for Claude Code Remote Control.
 *
 * Responsibilities:
 * - Forwards all Paseo <-> Claude protocol lines untouched.
 * - Detects SDK initialize completion and optionally triggers `remote_control` enabled=true.
 * - Supports dynamic enable/disable requests during a live session.
 * - Intercepts ONLY `control_response` frames for requests created by this wrapper.
 * - Deduplicates self-sent `user` replay messages so prompts are never duplicated or re-sent.
 * - Tracks `system/bridge_state` transitions for connection loss and recovery.
 */
export class ClaudeRemoteControlProxy {
  private readonly callbacks: ClaudeProxyCallbacks;
  private readonly requestTimeoutMs: number;
  private readonly idGenerator: () => string;

  private initializeRequestIds = new Set<string>();
  private sdkInitialized = false;
  private desiredEnabled: boolean;
  private currentTitle: string | null = null;
  private lastSentTitle: string | null = null;

  private readonly pendingRequests = new Map<string, PendingRemoteControlRequest>();
  private readonly pendingRenameRequests = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly timedOutRequestIds = new Set<string>();
  private readonly sentUserMessageUuids = new Set<string>();

  private state: ClaudeRemoteControlUpdate;

  constructor(callbacks: ClaudeProxyCallbacks, options: ClaudeProxyOptions) {
    this.callbacks = callbacks;
    this.desiredEnabled = options.autoEnable;
    this.currentTitle = readNonEmptyString(options.initialTitle);
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.idGenerator = options.idGenerator ?? (() => `prs-rc-${randomUUID()}`);
    this.state = {
      status: options.autoEnable ? "connecting" : "disabled",
      enabled: false,
      sessionUrl: null,
      connectUrl: null,
      bridgeSessionId: null,
      error: null,
    };
  }

  getState(): ClaudeRemoteControlUpdate {
    return { ...this.state };
  }

  /**
   * Handle a single newline-delimited message from Paseo (parent stdin) -> Claude (child stdin).
   */
  handleParentLine(line: string): void {
    const trimmed = line.trim();
    if (trimmed.length > 0) {
      const parsed = tryParseJson(trimmed);
      if (parsed) {
        if (
          parsed.type === "control_request" &&
          typeof parsed.request_id === "string" &&
          isRecord(parsed.request) &&
          parsed.request.subtype === "initialize"
        ) {
          this.initializeRequestIds.add(parsed.request_id);
        } else if (parsed.type === "user" && typeof parsed.uuid === "string" && parsed.uuid.length > 0) {
          this.rememberSentUserUuid(parsed.uuid);
        }
      }
    }
    this.callbacks.sendToChild(line);
  }

  /**
   * Handle a single newline-delimited message from Claude (child stdout) -> Paseo (parent stdout).
   */
  handleChildLine(line: string): void {
    const trimmed = line.trim();
    if (trimmed.length === 0) {
      this.callbacks.sendToParent(line);
      return;
    }
    const parsed = tryParseJson(trimmed);
    if (!parsed) {
      this.callbacks.sendToParent(line);
      return;
    }

    if (parsed.type === "control_response" && isRecord(parsed.response)) {
      const requestId = readNonEmptyString(parsed.response.request_id);
      if (requestId && this.handleOwnControlResponse(requestId, parsed.response)) {
        // Intercepted: belongs to this wrapper, must NOT reach Paseo.
        return;
      }

      // Forward Paseo's own control_response first, then act on initialize completion.
      this.callbacks.sendToParent(line);
      if (requestId && this.initializeRequestIds.has(requestId)) {
        this.initializeRequestIds.delete(requestId);
        if (parsed.response.subtype === "success") {
          this.sdkInitialized = true;
          this.callbacks.onLog?.("debug", "Claude SDK initialized");
          if (this.desiredEnabled) {
            this.sendRemoteControlRequest(true);
          } else if (this.currentTitle && this.currentTitle !== this.lastSentTitle) {
            this.sendRenameSessionRequest(this.currentTitle);
          }
        }
      }
      return;
    }

    if (parsed.type === "system" && parsed.subtype === "bridge_state") {
      this.handleBridgeStateEvent(parsed);
      this.callbacks.sendToParent(line);
      return;
    }

    if (parsed.type === "user" && parsed.isReplay === true) {
      const uuid = readNonEmptyString(parsed.uuid);
      // Never re-send replay messages to Claude; drop exact self-sent echoes already shown by Paseo.
      if (uuid && this.sentUserMessageUuids.has(uuid)) {
        this.callbacks.onLog?.("debug", `Deduplicated self-sent user replay (${uuid})`);
        return;
      }
    }

    this.callbacks.sendToParent(line);
  }

  /**
   * Request enabling or disabling Remote Control on the running Claude process.
   */
  setRemoteControlEnabled(enabled: boolean): void {
    this.desiredEnabled = enabled;
    if (!this.sdkInitialized) {
      this.updateState({
        ...this.state,
        status: enabled ? "connecting" : "disabled",
        enabled: false,
        error: null,
      });
      return;
    }
    this.sendRemoteControlRequest(enabled);
  }

  /**
   * Synchronize the Paseo agent title to Claude Code so Remote Control shows the same title.
   */
  setSessionTitle(rawTitle: string): void {
    const title = readNonEmptyString(rawTitle);
    if (!title) return;
    this.currentTitle = title;
    if (!this.sdkInitialized) return;
    if (title === this.lastSentTitle) return;
    this.sendRenameSessionRequest(title);
  }

  dispose(): void {
    for (const pending of this.pendingRequests.values()) {
      clearTimeout(pending.timer);
    }
    this.pendingRequests.clear();
    for (const timer of this.pendingRenameRequests.values()) {
      clearTimeout(timer);
    }
    this.pendingRenameRequests.clear();
  }

  private sendRenameSessionRequest(title: string): void {
    const requestId = `prs-rename-${randomUUID()}`;
    const timer = setTimeout(() => {
      if (!this.pendingRenameRequests.has(requestId)) return;
      this.pendingRenameRequests.delete(requestId);
      this.timedOutRequestIds.add(requestId);
      this.callbacks.onLog?.("debug", `Timed out syncing Claude session title (${requestId})`);
    }, this.requestTimeoutMs);
    timer.unref?.();

    this.pendingRenameRequests.set(requestId, timer);
    this.lastSentTitle = title;

    const payload = JSON.stringify({
      type: "control_request",
      request_id: requestId,
      request: {
        subtype: "rename_session",
        title,
      },
    });
    this.callbacks.onLog?.("debug", `Syncing Claude session title (${requestId})`);
    this.callbacks.sendToChild(payload);
  }

  private sendRemoteControlRequest(enabled: boolean): void {
    const requestId = this.idGenerator();
    const timer = setTimeout(() => {
      const pending = this.pendingRequests.get(requestId);
      if (!pending) return;
      this.pendingRequests.delete(requestId);
      this.timedOutRequestIds.add(requestId);
      const message = enabled
        ? "Timed out enabling Claude Remote Control"
        : "Timed out disabling Claude Remote Control";
      this.callbacks.onLog?.("warn", `${message} (request_id=${requestId})`);
      this.updateState({
        ...this.state,
        status: "error",
        enabled: this.state.enabled,
        error: message,
      });
    }, this.requestTimeoutMs);
    timer.unref?.();

    this.pendingRequests.set(requestId, { enabled, timer });

    if (enabled) {
      this.updateState({
        ...this.state,
        status: "connecting",
        error: null,
      });
    }

    const requestBody: Record<string, unknown> = {
      subtype: "remote_control",
      enabled,
    };
    if (enabled && this.currentTitle) {
      requestBody.name = this.currentTitle;
      this.lastSentTitle = this.currentTitle;
    }

    const payload = JSON.stringify({
      type: "control_request",
      request_id: requestId,
      request: requestBody,
    });
    this.callbacks.onLog?.("debug", `Sending remote_control enabled=${enabled} (${requestId})`);
    this.callbacks.sendToChild(payload);
  }

  private handleOwnControlResponse(
    requestId: string,
    response: Record<string, unknown>,
  ): boolean {
    if (this.timedOutRequestIds.has(requestId)) {
      this.timedOutRequestIds.delete(requestId);
      this.callbacks.onLog?.("debug", `Swallowed late response for timed-out request ${requestId}`);
      return true;
    }

    const pendingRenameTimer = this.pendingRenameRequests.get(requestId);
    if (pendingRenameTimer) {
      this.pendingRenameRequests.delete(requestId);
      clearTimeout(pendingRenameTimer);
      const subtype = readNonEmptyString(response.subtype);
      if (subtype !== "success") {
        const rawError =
          readNonEmptyString(response.error) ??
          (isRecord(response.error) ? readNonEmptyString(response.error.message) : null) ??
          "unknown error";
        this.callbacks.onLog?.("debug", `Claude session rename ignored: ${rawError}`);
      } else {
        this.callbacks.onLog?.("debug", "Synced Claude session title");
      }
      return true;
    }

    const pending = this.pendingRequests.get(requestId);
    if (!pending) return false;
    this.pendingRequests.delete(requestId);
    clearTimeout(pending.timer);

    const subtype = readNonEmptyString(response.subtype);
    if (subtype === "success") {
      const body = isRecord(response.response) ? response.response : {};
      if (pending.enabled) {
        const sessionUrl = readNonEmptyString(body.session_url) ?? this.state.sessionUrl;
        const connectUrl = readNonEmptyString(body.connect_url) ?? this.state.connectUrl;
        const bridgeSessionId =
          readNonEmptyString(body.bridge_session_id) ?? this.state.bridgeSessionId;
        this.callbacks.onLog?.("info", "Claude Remote Control connected");
        this.updateState({
          status: "connected",
          enabled: true,
          sessionUrl,
          connectUrl,
          bridgeSessionId,
          error: null,
        });
      } else {
        this.callbacks.onLog?.("info", "Claude Remote Control disabled");
        this.updateState({
          status: "disabled",
          enabled: false,
          sessionUrl: null,
          connectUrl: null,
          bridgeSessionId: null,
          error: null,
        });
      }
      return true;
    }

    const rawError =
      readNonEmptyString(response.error) ??
      (isRecord(response.error) ? readNonEmptyString(response.error.message) : null) ??
      "Claude Remote Control request failed";
    const status: RemoteSessionStatus = isUnsupportedError(rawError) ? "unsupported" : "error";
    this.callbacks.onLog?.("warn", `Claude Remote Control ${status}: ${rawError}`);
    this.updateState({
      ...this.state,
      status,
      enabled: pending.enabled ? false : this.state.enabled,
      error: rawError,
    });
    return true;
  }

  private handleBridgeStateEvent(event: Record<string, unknown>): void {
    const bridgeState = readNonEmptyString(event.state)?.toLowerCase();
    if (!bridgeState) return;
    if (bridgeState === "ready" || bridgeState === "connected") {
      this.updateState({
        ...this.state,
        status: "connected",
        enabled: true,
        error: null,
      });
    } else if (bridgeState === "connecting" || bridgeState === "reconnecting") {
      this.updateState({
        ...this.state,
        status: "connecting",
        error: null,
      });
    } else if (bridgeState === "disconnected" || bridgeState === "closed" || bridgeState === "stopped") {
      this.updateState({
        ...this.state,
        status: this.desiredEnabled ? "disconnected" : "disabled",
        enabled: this.desiredEnabled ? this.state.enabled : false,
      });
    } else if (bridgeState === "error" || bridgeState === "failed") {
      const error = readNonEmptyString(event.error) ?? "Claude Remote Control bridge error";
      this.updateState({
        ...this.state,
        status: isUnsupportedError(error) ? "unsupported" : "error",
        error,
      });
    }
  }

  private rememberSentUserUuid(uuid: string): void {
    if (this.sentUserMessageUuids.size >= MAX_TRACKED_UUIDS) {
      const oldest = this.sentUserMessageUuids.values().next().value;
      if (oldest) this.sentUserMessageUuids.delete(oldest);
    }
    this.sentUserMessageUuids.add(uuid);
  }

  private updateState(next: ClaudeRemoteControlUpdate): void {
    this.state = next;
    this.callbacks.onStatus({ ...next });
  }
}

function tryParseJson(line: string): Record<string, unknown> | null {
  if (!line.startsWith("{")) return null;
  try {
    const parsed: unknown = JSON.parse(line);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export interface RunClaudeProxyOptions {
  command: string;
  args: readonly string[];
  autoEnable: boolean;
  initialTitle?: string | null;
  diagnostic?: boolean;
  onStatus: (update: ClaudeRemoteControlUpdate) => void;
  onLog?: (level: "debug" | "info" | "warn" | "error", message: string) => void;
  registerCommandHandler: (handler: (command: ClaudeWrapperCommand) => void) => void;
}

export function runClaudeWrappedProcess(options: RunClaudeProxyOptions): Promise<{
  code: number | null;
  signal: NodeJS.Signals | null;
}> {
  const { args: spawnArgs, added } = ensureReplayUserMessagesFlag(options.args);
  if (added && options.diagnostic) {
    options.onLog?.("debug", "Added --replay-user-messages to Claude CLI args");
  }

  const child: ChildProcessWithoutNullStreams = spawn(options.command, spawnArgs, {
    cwd: process.cwd(),
    env: process.env,
    stdio: ["pipe", "pipe", "pipe"],
    shell: false,
    windowsHide: true,
  });

  const stdinSplitter = new JsonLineSplitter();
  const stdoutSplitter = new JsonLineSplitter();

  let childExited = false;

  const proxy = new ClaudeRemoteControlProxy(
    {
      sendToChild(line: string) {
        if (!childExited && !child.stdin.destroyed && child.stdin.writable) {
          child.stdin.write(`${line}\n`);
        }
      },
      sendToParent(line: string) {
        if (!process.stdout.destroyed && process.stdout.writable) {
          process.stdout.write(`${line}\n`);
        }
      },
      onStatus: options.onStatus,
      onLog: options.onLog,
    },
    { autoEnable: options.autoEnable, initialTitle: options.initialTitle },
  );

  options.registerCommandHandler((command) => {
    if (command.type === "set_remote_control") {
      proxy.setRemoteControlEnabled(command.enabled);
    } else if (command.type === "rename_session") {
      proxy.setSessionTitle(command.title);
    }
  });

  child.stdin.on("error", () => {
    // Ignore EPIPE when child exits while parent writes.
  });
  process.stdout.on("error", () => {
    // Ignore EPIPE when parent closes stdout.
  });

  // Pass stderr through unchanged.
  child.stderr.pipe(process.stderr);

  child.stdout.on("data", (chunk: Buffer) => {
    for (const line of stdoutSplitter.push(chunk)) {
      proxy.handleChildLine(line);
    }
  });
  child.stdout.on("end", () => {
    for (const line of stdoutSplitter.flush()) {
      proxy.handleChildLine(line);
    }
  });

  process.stdin.on("data", (chunk: Buffer) => {
    for (const line of stdinSplitter.push(chunk)) {
      proxy.handleParentLine(line);
    }
  });
  process.stdin.on("end", () => {
    for (const line of stdinSplitter.flush()) {
      proxy.handleParentLine(line);
    }
    if (!childExited && !child.stdin.destroyed) {
      child.stdin.end();
    }
  });

  const terminateChild = (signal: NodeJS.Signals) => {
    if (childExited) return;
    try {
      child.stdin.end();
    } catch {
      // ignore
    }
    try {
      child.kill(signal);
    } catch {
      // ignore
    }
    const forceTimer = setTimeout(() => {
      if (childExited) return;
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
    }, 3_000);
    forceTimer.unref?.();
  };

  const onSigTerm = () => terminateChild("SIGTERM");
  const onSigInt = () => terminateChild("SIGINT");
  process.on("SIGTERM", onSigTerm);
  process.on("SIGINT", onSigInt);

  return new Promise((resolve, reject) => {
    child.on("error", (error) => {
      childExited = true;
      proxy.dispose();
      process.off("SIGTERM", onSigTerm);
      process.off("SIGINT", onSigInt);
      reject(error);
    });
    child.on("close", (code, signal) => {
      childExited = true;
      proxy.dispose();
      process.off("SIGTERM", onSigTerm);
      process.off("SIGINT", onSigInt);
      resolve({ code, signal });
    });
  });
}
