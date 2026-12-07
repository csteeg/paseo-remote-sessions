import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmod, mkdtemp, rm, unlink } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import {
  JsonLineSplitter,
  type ServerToWrapperMessage,
  type WrapperMode,
  type WrapperToServerMessage,
} from "./wrapper/protocol";

const DEFAULT_AUTH_TIMEOUT_MS = 5_000;
const MAX_CONTROL_LINE_BYTES = 1_048_576;

export interface ControlServerCallbacks {
  onMessage(
    message: WrapperToServerMessage,
    reply: (response: ServerToWrapperMessage) => void,
  ): void;
  onWrapperDisconnected(agentId: string): void;
}

export interface ControlServerOptions {
  /** Parent directory for the private POSIX socket directory (defaults to `os.tmpdir()`). */
  parentDir?: string;
  /** Maximum time (ms) a newly connected peer has to authenticate with `hello`. */
  authTimeoutMs?: number;
}

interface IssuedAgentToken {
  token: string;
  provider: WrapperMode;
}

function tokensEqual(expected: string, provided: string): boolean {
  const expectedBuf = Buffer.from(expected, "utf8");
  const providedBuf = Buffer.from(provided, "utf8");
  if (expectedBuf.length !== providedBuf.length) return false;
  return timingSafeEqual(expectedBuf, providedBuf);
}

/**
 * Local IPC server used by launch wrapper processes to report live Remote Control status,
 * request Codex daemon preparation under the final merged environment, and accept
 * mid-session enable/disable commands without restarting the provider process.
 *
 * Security model:
 * - On POSIX, the Unix domain socket is bound inside a freshly created owner-only (0700)
 *   directory and restricted to mode 0600 (failing closed if permissions cannot be applied).
 * - On all platforms (including Windows named pipes), every connecting peer MUST authenticate
 *   in its first `hello` message with a per-launch 256-bit token bound to `(agentId, provider)`.
 *   Unauthenticated connections, mismatched identities, and oversized frames are closed immediately.
 */
export class WrapperControlServer {
  private _pipePath: string | null = null;
  private socketDir: string | null = null;
  private readonly parentDir: string;
  private readonly authTimeoutMs: number;
  private readonly server: net.Server;
  private readonly socketsByAgent = new Map<string, net.Socket>();
  private readonly allSockets = new Set<net.Socket>();
  private readonly issuedTokens = new Map<string, IssuedAgentToken>();
  private started = false;
  private closed = false;

  constructor(
    private readonly callbacks: ControlServerCallbacks,
    options: ControlServerOptions = {},
  ) {
    this.parentDir = options.parentDir ?? os.tmpdir();
    this.authTimeoutMs = options.authTimeoutMs ?? DEFAULT_AUTH_TIMEOUT_MS;
    this.server = net.createServer((socket) => {
      this.handleConnection(socket);
    });
  }

  get pipePath(): string {
    if (!this._pipePath) {
      throw new Error("WrapperControlServer has not been started");
    }
    return this._pipePath;
  }

  /**
   * Issues a fresh 256-bit authentication token bound to `(agentId, provider)` for a launched wrapper.
   */
  issueAgentToken(agentId: string, provider: WrapperMode): string {
    const token = randomBytes(32).toString("hex");
    this.issuedTokens.set(agentId, { token, provider });
    return token;
  }

  /**
   * Revokes the authentication token for `agentId` so no new connections can authenticate as it.
   */
  revokeAgentToken(agentId: string): void {
    this.issuedTokens.delete(agentId);
  }

  async start(): Promise<void> {
    if (this.started) return;
    if (this.closed) {
      throw new Error("WrapperControlServer has been stopped");
    }

    let createdSocketDir: string | null = null;
    let candidatePath: string;
    if (process.platform === "win32") {
      const suffix = `${process.pid}-${randomBytes(16).toString("hex")}`;
      candidatePath = `\\\\.\\pipe\\paseo-remote-sessions-${suffix}`;
    } else {
      createdSocketDir = await mkdtemp(path.join(this.parentDir, "paseo-rs-"));
      await chmod(createdSocketDir, 0o700);
      candidatePath = path.join(createdSocketDir, "control.sock");
    }

    try {
      await new Promise<void>((resolve, reject) => {
        const onError = (err: Error) => {
          this.server.off("listening", onListening);
          reject(err);
        };
        const onListening = () => {
          this.server.off("error", onError);
          resolve();
        };
        this.server.once("error", onError);
        this.server.once("listening", onListening);
        this.server.listen(candidatePath);
      });

      if (process.platform !== "win32") {
        await chmod(candidatePath, 0o600);
      }

      this.socketDir = createdSocketDir;
      this._pipePath = candidatePath;
      this.started = true;
    } catch (error) {
      await new Promise<void>((resolve) => {
        if (this.server.listening) {
          this.server.close(() => resolve());
        } else {
          resolve();
        }
      });
      if (createdSocketDir) {
        await rm(createdSocketDir, { recursive: true, force: true }).catch(() => undefined);
      }
      throw error;
    }
  }

  sendToAgent(agentId: string, message: ServerToWrapperMessage): boolean {
    const socket = this.socketsByAgent.get(agentId);
    if (!socket || socket.destroyed || !socket.writable) return false;
    socket.write(`${JSON.stringify(message)}\n`);
    return true;
  }

  hasConnectedAgent(agentId: string): boolean {
    const socket = this.socketsByAgent.get(agentId);
    return Boolean(socket && !socket.destroyed && socket.writable);
  }

  async stop(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.issuedTokens.clear();
    for (const socket of this.allSockets) {
      socket.destroy();
    }
    this.allSockets.clear();
    this.socketsByAgent.clear();

    if (this.started) {
      await new Promise<void>((resolve) => {
        this.server.close(() => resolve());
      });
      if (process.platform !== "win32") {
        if (this._pipePath) {
          await unlink(this._pipePath).catch(() => undefined);
        }
        if (this.socketDir) {
          await rm(this.socketDir, { recursive: true, force: true }).catch(() => undefined);
        }
      }
    }
  }

  private handleConnection(socket: net.Socket): void {
    this.allSockets.add(socket);
    const splitter = new JsonLineSplitter();
    let authenticated = false;
    let boundAgentId: string | null = null;
    let boundProvider: WrapperMode | null = null;
    let bufferedBytes = 0;

    const authTimer = setTimeout(() => {
      if (!authenticated && !socket.destroyed) {
        socket.destroy();
      }
    }, this.authTimeoutMs);
    authTimer.unref?.();

    const reply = (response: ServerToWrapperMessage) => {
      if (!socket.destroyed && socket.writable) {
        socket.write(`${JSON.stringify(response)}\n`);
      }
    };

    const rejectSocket = () => {
      clearTimeout(authTimer);
      if (!socket.destroyed) {
        socket.destroy();
      }
    };

    const handleLine = (line: string) => {
      if (socket.destroyed) return;
      if (Buffer.byteLength(line, "utf8") > MAX_CONTROL_LINE_BYTES) {
        rejectSocket();
        return;
      }
      const trimmed = line.trim();
      if (!trimmed) return;
      let parsed: WrapperToServerMessage;
      try {
        parsed = JSON.parse(trimmed) as WrapperToServerMessage;
      } catch {
        if (!authenticated) rejectSocket();
        return;
      }
      if (
        !parsed ||
        typeof parsed !== "object" ||
        typeof parsed.type !== "string" ||
        typeof parsed.agentId !== "string" ||
        parsed.agentId.length === 0
      ) {
        if (!authenticated) rejectSocket();
        return;
      }

      if (!authenticated) {
        if (
          parsed.type !== "hello" ||
          typeof parsed.authToken !== "string" ||
          parsed.authToken.length === 0 ||
          (parsed.provider !== "claude" && parsed.provider !== "codex")
        ) {
          rejectSocket();
          return;
        }
        const expected = this.issuedTokens.get(parsed.agentId);
        if (
          !expected ||
          expected.provider !== parsed.provider ||
          !tokensEqual(expected.token, parsed.authToken)
        ) {
          rejectSocket();
          return;
        }

        authenticated = true;
        clearTimeout(authTimer);
        boundAgentId = parsed.agentId;
        boundProvider = parsed.provider;
        this.socketsByAgent.set(parsed.agentId, socket);

        // Omit authToken before forwarding to application callbacks.
        const { authToken: _redacted, ...sanitizedHello } = parsed;
        this.callbacks.onMessage(sanitizedHello, reply);
        return;
      }

      // Authenticated peer checks: prevent agentId/provider spoofing or duplicate handshakes.
      if (parsed.type === "hello" || parsed.agentId !== boundAgentId) {
        rejectSocket();
        return;
      }
      if (parsed.type === "status" && parsed.provider !== boundProvider) {
        rejectSocket();
        return;
      }
      if (parsed.type === "codex_prepare" && boundProvider !== "codex") {
        rejectSocket();
        return;
      }

      this.callbacks.onMessage(parsed, reply);
    };

    socket.on("data", (chunk: Buffer) => {
      if (socket.destroyed) return;
      const lastNewline = chunk.lastIndexOf(0x0a);
      if (lastNewline === -1) {
        bufferedBytes += chunk.length;
      } else {
        bufferedBytes = chunk.length - lastNewline - 1;
      }
      if (bufferedBytes > MAX_CONTROL_LINE_BYTES) {
        rejectSocket();
        return;
      }
      for (const line of splitter.push(chunk)) {
        handleLine(line);
        if (socket.destroyed) break;
      }
    });

    socket.on("end", () => {
      if (socket.destroyed) return;
      for (const line of splitter.flush()) {
        handleLine(line);
        if (socket.destroyed) break;
      }
    });

    socket.on("error", () => {
      // ignore peer reset
    });

    socket.on("close", () => {
      clearTimeout(authTimer);
      this.allSockets.delete(socket);
      if (authenticated && boundAgentId && this.socketsByAgent.get(boundAgentId) === socket) {
        this.socketsByAgent.delete(boundAgentId);
        this.callbacks.onWrapperDisconnected(boundAgentId);
      }
    });
  }
}
