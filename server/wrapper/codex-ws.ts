import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import net from "node:net";
import { spawnProcess, terminateProcess } from "@getpaseo/plugin/server";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const OPCODE_CONTINUATION = 0x0;
const OPCODE_TEXT = 0x1;
const OPCODE_BINARY = 0x2;
const OPCODE_CLOSE = 0x8;
const OPCODE_PING = 0x9;
const OPCODE_PONG = 0xa;

export interface UnixWebSocketOptions {
  socketPath: string;
  /**
   * Optional path to the `codex` executable used on Windows to bridge Winsock AF_UNIX sockets
   * via `codex app-server proxy --sock <socketPath>` (because Node.js `net.createConnection` on
   * Windows only supports Named Pipes, not Winsock AF_UNIX filesystem sockets).
   */
  codexCommand?: string;
  requestPath?: string;
  connectTimeoutMs?: number;
}

interface RawTransport {
  write(chunk: Buffer | string): void;
  end(): void;
  destroy(): void;
  onData(handler: (chunk: Buffer) => void): void;
  onError(handler: (error: Error) => void): void;
  onClose(handler: () => void): void;
  onReady(handler: () => void): void;
}

function isWindowsNamedPipe(target: string): boolean {
  return target.startsWith("\\\\.\\pipe\\") || target.startsWith("//./pipe/");
}

function createDirectSocketTransport(socketPath: string): RawTransport {
  const socket = net.createConnection({ path: socketPath });
  return {
    write(chunk) {
      if (!socket.destroyed) socket.write(chunk);
    },
    end() {
      if (!socket.destroyed) socket.end();
    },
    destroy() {
      socket.destroy();
    },
    onData(handler) {
      socket.on("data", handler);
    },
    onError(handler) {
      socket.on("error", handler);
    },
    onClose(handler) {
      socket.on("close", handler);
    },
    onReady(handler) {
      socket.once("connect", handler);
    },
  };
}

function createWindowsProxyTransport(codexCommand: string, socketPath: string): RawTransport {
  const child: ChildProcessWithoutNullStreams = spawnProcess(
    codexCommand,
    ["app-server", "proxy", "--sock", socketPath],
    {
      env: process.env,
      stdio: "pipe",
    },
  );
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    stderr = (stderr + chunk).slice(-2048);
  });
  child.stdin.on("error", () => {
    // ignore EPIPE on shutdown
  });

  const killChild = () => {
    try {
      if (!child.stdin.destroyed) child.stdin.end();
    } catch {
      // ignore
    }
    if (child.exitCode === null && child.signalCode === null) {
      void terminateProcess(child, "SIGTERM").catch(() => {});
    }
  };

  return {
    write(chunk) {
      if (!child.stdin.destroyed && child.stdin.writable) {
        child.stdin.write(chunk);
      }
    },
    end() {
      killChild();
    },
    destroy() {
      killChild();
    },
    onData(handler) {
      child.stdout.on("data", handler);
    },
    onError(handler) {
      child.on("error", handler);
      child.on("close", (code) => {
        if (code && code !== 0 && stderr.trim()) {
          handler(new Error(stderr.trim().split(/\r?\n/)[0] ?? `codex proxy exited with ${code}`));
        }
      });
    },
    onClose(handler) {
      child.on("close", () => handler());
    },
    onReady(handler) {
      child.once("spawn", handler);
    },
  };
}

/**
 * Minimal RFC 6455 WebSocket client for Codex App Server control sockets.
 * - On macOS/Linux (and Windows named pipes), connects directly via `node:net`.
 * - On Windows for Winsock AF_UNIX `.sock` files, relays raw bytes through
 *   `codex app-server proxy --sock <path>` (official Codex Rust UDS relay).
 */
export class UnixWebSocketClient extends EventEmitter {
  private readonly transport: RawTransport;
  private upgraded = false;
  private closed = false;
  private rawBuffer: Buffer = Buffer.alloc(0);
  private fragmentedOpcode: number | null = null;
  private fragmentedChunks: Buffer[] = [];

  private constructor(transport: RawTransport) {
    super();
    this.transport = transport;
  }

  static connect(options: UnixWebSocketOptions): Promise<UnixWebSocketClient> {
    const requestPath = options.requestPath ?? "/";
    const connectTimeoutMs = options.connectTimeoutMs ?? 5_000;

    const useWindowsProxy =
      process.platform === "win32" && !isWindowsNamedPipe(options.socketPath);
    const transport = useWindowsProxy
      ? createWindowsProxyTransport(options.codexCommand ?? "codex", options.socketPath)
      : createDirectSocketTransport(options.socketPath);

    return new Promise((resolve, reject) => {
      const key = randomBytes(16).toString("base64");
      const expectedAccept = createHash("sha1")
        .update(`${key}${WS_GUID}`)
        .digest("base64");

      const client = new UnixWebSocketClient(transport);
      let settled = false;

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        transport.destroy();
        reject(new Error(`Timed out connecting to Codex socket ${options.socketPath}`));
      }, connectTimeoutMs);
      timer.unref?.();

      const fail = (error: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        transport.destroy();
        reject(error);
      };

      transport.onError((error) => {
        if (!settled) {
          fail(error);
        } else if (!client.closed) {
          client.closed = true;
          client.emit("error", error);
        }
      });

      transport.onReady(() => {
        const handshake =
          `GET ${requestPath} HTTP/1.1\r\n` +
          `Host: localhost\r\n` +
          `Upgrade: websocket\r\n` +
          `Connection: Upgrade\r\n` +
          `Sec-WebSocket-Key: ${key}\r\n` +
          `Sec-WebSocket-Version: 13\r\n` +
          `\r\n`;
        transport.write(handshake);
      });

      transport.onData((chunk: Buffer) => {
        client.rawBuffer =
          client.rawBuffer.length === 0
            ? chunk
            : Buffer.concat([client.rawBuffer, chunk]);

        if (!client.upgraded) {
          const headerEnd = client.rawBuffer.indexOf("\r\n\r\n");
          if (headerEnd === -1) {
            if (client.rawBuffer.length > 16_384) {
              fail(new Error("WebSocket handshake response header too large"));
            }
            return;
          }
          const headerText = client.rawBuffer.subarray(0, headerEnd).toString("latin1");
          client.rawBuffer = client.rawBuffer.subarray(headerEnd + 4);

          const lines = headerText.split("\r\n");
          const statusLine = lines[0] ?? "";
          if (!/^HTTP\/1\.1\s+101\b/i.test(statusLine)) {
            fail(new Error(`WebSocket upgrade rejected: ${statusLine}`));
            return;
          }
          const headers = new Map<string, string>();
          for (const line of lines.slice(1)) {
            const sep = line.indexOf(":");
            if (sep === -1) continue;
            headers.set(line.slice(0, sep).trim().toLowerCase(), line.slice(sep + 1).trim());
          }
          if (headers.get("sec-websocket-accept") !== expectedAccept) {
            fail(new Error("WebSocket upgrade failed: invalid Sec-WebSocket-Accept header"));
            return;
          }

          client.upgraded = true;
          settled = true;
          clearTimeout(timer);
          resolve(client);
        }

        client.drainFrames();
      });

      transport.onClose(() => {
        if (!settled) {
          fail(new Error("Socket closed before WebSocket handshake completed"));
          return;
        }
        if (!client.closed) {
          client.closed = true;
          client.emit("close", 1006, "");
        }
      });
    });
  }

  sendText(text: string): void {
    if (this.closed || !this.upgraded) return;
    const payload = Buffer.from(text, "utf8");
    this.transport.write(encodeClientFrame(OPCODE_TEXT, payload));
  }

  close(code = 1000, reason = ""): void {
    if (this.closed) return;
    this.closed = true;
    if (this.upgraded) {
      const reasonBuf = Buffer.from(reason, "utf8");
      const payload = Buffer.allocUnsafe(2 + reasonBuf.length);
      payload.writeUInt16BE(code, 0);
      reasonBuf.copy(payload, 2);
      try {
        this.transport.write(encodeClientFrame(OPCODE_CLOSE, payload));
      } catch {
        // ignore write errors during close
      }
    }
    this.transport.end();
    this.emit("close", code, reason);
  }

  private drainFrames(): void {
    while (!this.closed) {
      if (this.rawBuffer.length < 2) return;
      const b0 = this.rawBuffer[0]!;
      const b1 = this.rawBuffer[1]!;
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLength = b1 & 0x7f;
      let offset = 2;

      if (payloadLength === 126) {
        if (this.rawBuffer.length < offset + 2) return;
        payloadLength = this.rawBuffer.readUInt16BE(offset);
        offset += 2;
      } else if (payloadLength === 127) {
        if (this.rawBuffer.length < offset + 8) return;
        const hi = this.rawBuffer.readUInt32BE(offset);
        const lo = this.rawBuffer.readUInt32BE(offset + 4);
        const bigLength = hi * 0x1_0000_0000 + lo;
        if (!Number.isSafeInteger(bigLength)) {
          this.failProtocol(new Error("WebSocket frame length exceeds safe integer limit"));
          return;
        }
        payloadLength = bigLength;
        offset += 8;
      }

      const maskLength = masked ? 4 : 0;
      if (this.rawBuffer.length < offset + maskLength + payloadLength) return;

      let payload = this.rawBuffer.subarray(
        offset + maskLength,
        offset + maskLength + payloadLength,
      );
      if (masked) {
        const mask = this.rawBuffer.subarray(offset, offset + 4);
        const unmasked = Buffer.allocUnsafe(payloadLength);
        for (let i = 0; i < payloadLength; i++) {
          unmasked[i] = payload[i]! ^ mask[i & 3]!;
        }
        payload = unmasked;
      } else {
        payload = Buffer.from(payload);
      }

      this.rawBuffer = this.rawBuffer.subarray(offset + maskLength + payloadLength);
      this.handleFrame(fin, opcode, payload);
    }
  }

  private handleFrame(fin: boolean, opcode: number, payload: Buffer): void {
    if (opcode === OPCODE_PING) {
      this.transport.write(encodeClientFrame(OPCODE_PONG, payload));
      return;
    }
    if (opcode === OPCODE_PONG) {
      return;
    }
    if (opcode === OPCODE_CLOSE) {
      const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1000;
      const reason = payload.length > 2 ? payload.subarray(2).toString("utf8") : "";
      this.close(code, reason);
      return;
    }

    if (opcode === OPCODE_TEXT || opcode === OPCODE_BINARY) {
      if (fin) {
        if (opcode === OPCODE_TEXT) {
          this.emit("message", payload.toString("utf8"));
        }
      } else {
        this.fragmentedOpcode = opcode;
        this.fragmentedChunks = [payload];
      }
      return;
    }

    if (opcode === OPCODE_CONTINUATION && this.fragmentedOpcode !== null) {
      this.fragmentedChunks.push(payload);
      if (fin) {
        const combined = Buffer.concat(this.fragmentedChunks);
        const completedOpcode = this.fragmentedOpcode;
        this.fragmentedOpcode = null;
        this.fragmentedChunks = [];
        if (completedOpcode === OPCODE_TEXT) {
          this.emit("message", combined.toString("utf8"));
        }
      }
    }
  }

  private failProtocol(error: Error): void {
    if (this.closed) return;
    this.closed = true;
    this.transport.destroy();
    this.emit("error", error);
  }
}

export function encodeClientFrame(opcode: number, payload: Buffer): Buffer {
  const length = payload.length;
  let headerLength = 2;
  if (length >= 126 && length <= 65_535) {
    headerLength += 2;
  } else if (length > 65_535) {
    headerLength += 8;
  }

  const mask = randomBytes(4);
  const frame = Buffer.allocUnsafe(headerLength + 4 + length);
  frame[0] = 0x80 | (opcode & 0x0f);

  if (length < 126) {
    frame[1] = 0x80 | length;
  } else if (length <= 65_535) {
    frame[1] = 0x80 | 126;
    frame.writeUInt16BE(length, 2);
  } else {
    frame[1] = 0x80 | 127;
    const hi = Math.floor(length / 0x1_0000_0000);
    const lo = length >>> 0;
    frame.writeUInt32BE(hi, 2);
    frame.writeUInt32BE(lo, 6);
  }

  mask.copy(frame, headerLength);
  const dataOffset = headerLength + 4;
  for (let i = 0; i < length; i++) {
    frame[dataOffset + i] = payload[i]! ^ mask[i & 3]!;
  }
  return frame;
}
