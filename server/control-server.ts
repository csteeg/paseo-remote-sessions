import { randomBytes } from "node:crypto";
import { chmod, unlink } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import {
  JsonLineSplitter,
  type ServerToWrapperMessage,
  type WrapperToServerMessage,
} from "./wrapper/protocol";

export interface ControlServerCallbacks {
  onMessage(
    message: WrapperToServerMessage,
    reply: (response: ServerToWrapperMessage) => void,
  ): void;
  onWrapperDisconnected(agentId: string): void;
}

/**
 * Local IPC server used by launch wrapper processes to report live Remote Control status,
 * request Codex daemon preparation under the final merged environment, and accept
 * mid-session enable/disable commands without restarting the provider process.
 */
export class WrapperControlServer {
  readonly pipePath: string;
  private readonly server: net.Server;
  private readonly socketsByAgent = new Map<string, net.Socket>();
  private readonly allSockets = new Set<net.Socket>();
  private started = false;
  private closed = false;

  constructor(private readonly callbacks: ControlServerCallbacks) {
    const token = `${process.pid}-${randomBytes(6).toString("hex")}`;
    this.pipePath =
      process.platform === "win32"
        ? `\\\\.\\pipe\\paseo-remote-sessions-${token}`
        : path.join(os.tmpdir(), `paseo-rs-${token}.sock`);

    this.server = net.createServer((socket) => {
      this.handleConnection(socket);
    });
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    await new Promise<void>((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(this.pipePath, () => {
        this.server.off("error", reject);
        resolve();
      });
    });
    if (process.platform !== "win32") {
      await chmod(this.pipePath, 0o600).catch(() => undefined);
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
        await unlink(this.pipePath).catch(() => undefined);
      }
    }
  }

  private handleConnection(socket: net.Socket): void {
    this.allSockets.add(socket);
    const splitter = new JsonLineSplitter();
    let boundAgentId: string | null = null;

    const reply = (response: ServerToWrapperMessage) => {
      if (!socket.destroyed && socket.writable) {
        socket.write(`${JSON.stringify(response)}\n`);
      }
    };

    const handleLine = (line: string) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let parsed: WrapperToServerMessage;
      try {
        parsed = JSON.parse(trimmed) as WrapperToServerMessage;
      } catch {
        return;
      }
      if (!parsed || typeof parsed !== "object" || typeof parsed.agentId !== "string") {
        return;
      }
      if (parsed.type === "hello") {
        boundAgentId = parsed.agentId;
        this.socketsByAgent.set(parsed.agentId, socket);
      }
      this.callbacks.onMessage(parsed, reply);
    };

    socket.on("data", (chunk: Buffer) => {
      for (const line of splitter.push(chunk)) {
        handleLine(line);
      }
    });

    socket.on("end", () => {
      for (const line of splitter.flush()) {
        handleLine(line);
      }
    });

    socket.on("error", () => {
      // ignore peer reset
    });

    socket.on("close", () => {
      this.allSockets.delete(socket);
      if (boundAgentId && this.socketsByAgent.get(boundAgentId) === socket) {
        this.socketsByAgent.delete(boundAgentId);
        this.callbacks.onWrapperDisconnected(boundAgentId);
      }
    });
  }
}
