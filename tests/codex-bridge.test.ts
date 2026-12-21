import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ensureMaterializedWrapperScript } from "../server/node-runtime";
import {
  checkCodexLaunchCompatibility,
  spawnTransparentFallback,
} from "../server/wrapper/codex-bridge";
import { UnixWebSocketClient } from "../server/wrapper/codex-ws";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

function encodeServerTextFrame(text: string): Buffer {
  const payload = Buffer.from(text, "utf8");
  const len = payload.length;
  if (len < 126) {
    return Buffer.concat([Buffer.from([0x81, len]), payload]);
  }
  const header = Buffer.alloc(4);
  header[0] = 0x81;
  header[1] = 126;
  header.writeUInt16BE(len, 2);
  return Buffer.concat([header, payload]);
}

/**
 * Minimal fake Codex App Server daemon listening on a real AF_UNIX socket with RFC 6455 WebSocket.
 * Supports multiple concurrent clients, per-client initialize, thread/start, turn/start, and
 * thread-scoped notifications so we can verify multi-agent sharing and thread isolation on Windows.
 */
async function startFakeCodexDaemon(socketPath: string): Promise<{
  close(): Promise<void>;
  getConnectionCount(): number;
  getTotalConnectionsSeen(): number;
}> {
  let activeConnections = 0;
  let totalConnections = 0;
  let threadSeq = 0;
  const loadedThreads = new Set<string>();

  const server = net.createServer((socket) => {
    activeConnections++;
    totalConnections++;
    let upgraded = false;
    let buf: Buffer = Buffer.alloc(0);
    const ownedThreads = new Set<string>();

    socket.on("close", () => {
      activeConnections--;
    });

    socket.on("data", (chunk: Buffer) => {
      buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk]);
      if (!upgraded) {
        const end = buf.indexOf("\r\n\r\n");
        if (end === -1) return;
        const headers = buf.subarray(0, end).toString("latin1");
        buf = buf.subarray(end + 4);
        const keyMatch = /sec-websocket-key:\s*([^\r\n]+)/i.exec(headers);
        const key = keyMatch?.[1]?.trim() ?? "";
        const accept = createHash("sha1").update(`${key}${WS_GUID}`).digest("base64");
        socket.write(
          `HTTP/1.1 101 Switching Protocols\r\n` +
            `Upgrade: websocket\r\n` +
            `Connection: Upgrade\r\n` +
            `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
        );
        upgraded = true;
      }

      while (buf.length >= 2) {
        const b0 = buf[0]!;
        const b1 = buf[1]!;
        const opcode = b0 & 0x0f;
        const masked = (b1 & 0x80) !== 0;
        let len = b1 & 0x7f;
        let offset = 2;
        if (len === 126) {
          if (buf.length < 4) return;
          len = buf.readUInt16BE(2);
          offset = 4;
        }
        const maskLen = masked ? 4 : 0;
        if (buf.length < offset + maskLen + len) return;
        const payload = Buffer.from(buf.subarray(offset + maskLen, offset + maskLen + len));
        if (masked) {
          const mask = buf.subarray(offset, offset + 4);
          for (let i = 0; i < len; i++) payload[i] = payload[i]! ^ mask[i & 3]!;
        }
        buf = buf.subarray(offset + maskLen + len);

        if (opcode === 0x8) {
          socket.end();
          return;
        }
        if (opcode !== 0x1) continue;

        const msg = JSON.parse(payload.toString("utf8")) as {
          id?: number | string;
          method?: string;
          params?: Record<string, unknown>;
        };

        if (msg.method === "initialize") {
          socket.write(
            encodeServerTextFrame(
              JSON.stringify({
                id: msg.id,
                result: { userAgent: "fake-codex/0.172.0" },
              }),
            ),
          );
        } else if (msg.method === "thread/loaded/list") {
          socket.write(encodeServerTextFrame(JSON.stringify({
            id: msg.id, result: { data: [...loadedThreads], nextCursor: null },
          })));
        } else if (msg.method === "thread/resume") {
          const threadId = String(msg.params?.threadId);
          ownedThreads.add(threadId);
          socket.write(encodeServerTextFrame(JSON.stringify({
            id: msg.id, result: { thread: { id: threadId } },
          })));
        } else if (msg.method === "thread/start") {
          const threadId = `thr_${++threadSeq}`;
          loadedThreads.add(threadId);
          ownedThreads.add(threadId);
          socket.write(
            encodeServerTextFrame(
              JSON.stringify({
                id: msg.id,
                result: { thread: { id: threadId, cwd: msg.params?.cwd ?? null } },
              }),
            ),
          );
          socket.write(
            encodeServerTextFrame(
              JSON.stringify({
                method: "thread/started",
                params: { thread: { id: threadId } },
              }),
            ),
          );
        } else if (msg.method === "turn/start") {
          const threadId = String(msg.params?.threadId ?? "");
          socket.write(
            encodeServerTextFrame(
              JSON.stringify({
                id: msg.id,
                result: { turn: { id: `turn_${threadId}_1` } },
              }),
            ),
          );
          // Echo a UTF-8 notification scoped strictly to this connection's thread.
          if (!ownedThreads.has(threadId)) continue;
          socket.write(
            encodeServerTextFrame(
              JSON.stringify({
                method: "item/completed",
                params: {
                  threadId,
                  item: {
                    type: "agentMessage",
                    id: `msg_${threadId}`,
                    text: `Reply for ${threadId} — ✅`,
                  },
                },
              }),
            ),
          );
          socket.write(encodeServerTextFrame(JSON.stringify({
            method: "turn/completed", params: { threadId, turn: { id: `turn_${threadId}_1`, status: "completed" } },
          })));
        }
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => {
      server.off("error", reject);
      resolve();
    });
  });

  return {
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
    getConnectionCount: () => activeConnections,
    getTotalConnectionsSeen: () => totalConnections,
  };
}

describe("checkCodexLaunchCompatibility", () => {
  it("accepts standard Paseo codex app-server launches and rejects incompatible CLI flags or env", () => {
    expect(checkCodexLaunchCompatibility(["app-server"]).compatible).toBe(true);
    expect(checkCodexLaunchCompatibility(["app-server", "--enable", "goals"]).compatible).toBe(
      true,
    );
    expect(
      checkCodexLaunchCompatibility(["-c", "model=o3", "app-server"]).compatible,
    ).toBe(false);
    expect(
      checkCodexLaunchCompatibility(["app-server"], { AZURE_OPENAI_API_KEY: "secret" })
        .compatible,
    ).toBe(false);
  });
});

describe("spawnTransparentFallback", () => {
  it.skipIf(process.platform !== "win32")(
    "starts an npm-style .cmd shim on Windows and passes its arguments through",
    async () => {
      const dir = await mkdtemp(path.join(os.tmpdir(), "prs-cmd-shim-"));
      try {
        const outPath = path.join(dir, "args.json");
        const script = path.join(dir, "echo-args.js");
        await writeFile(
          script,
          "require('fs').writeFileSync(process.argv[2], JSON.stringify(process.argv.slice(3)));process.exit(7);",
        );
        const shim = path.join(dir, "fake cli.cmd");
        await writeFile(shim, `@"${process.execPath}" "${script}" "${outPath}" %*\r\n`);

        const args = ["plain", "with space", "a&b|c", "100%", 'say "hi"', "caret^"];
        const result = await spawnTransparentFallback(shim, args);

        expect(result.code).toBe(7);
        expect(JSON.parse(await readFile(outPath, "utf8"))).toEqual(args);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  );
});

describe("Codex UnixWebSocketClient & shared daemon bridge", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("connects multiple concurrent Paseo Codex bridge clients to one shared daemon and keeps client 2 alive when client 1 closes", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "prs-cdx-"));
    tempDirs.push(dir);
    const socketPath =
      process.platform === "win32"
        ? `\\\\.\\pipe\\prs-fake-codex-${process.pid}-${Date.now()}`
        : path.join(dir, "app.sock");
    const daemon = await startFakeCodexDaemon(socketPath);
    const wrapperPath = await ensureMaterializedWrapperScript(dir);

    const fakeCodexExe = path.join(dir, "codex.js");
    await writeFile(fakeCodexExe, `process.exit(99);`, "utf8");

    const spawnBridge = (agentId: string) =>
      spawn(
        process.execPath,
        [
          wrapperPath,
          "--mode",
          "codex",
          "--agent-id",
          agentId,
          "--codex-socket",
          socketPath,
          "--",
          process.execPath,
          fakeCodexExe,
          "app-server",
          "--enable",
          "goals",
        ],
        { cwd: dir, stdio: ["pipe", "pipe", "pipe"] },
      );

    const readJsonLines = (proc: ReturnType<typeof spawn>) => {
      const lines: Record<string, unknown>[] = [];
      let buf = "";
      proc.stdout!.setEncoding("utf8");
      proc.stdout!.on("data", (chunk: string) => {
        buf += chunk;
        let idx: number;
        while ((idx = buf.indexOf("\n")) !== -1) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (line) lines.push(JSON.parse(line) as Record<string, unknown>);
        }
      });
      return lines;
    };

    const waitForCount = async (arr: unknown[], count: number) => {
      const start = Date.now();
      while (arr.length < count) {
        if (Date.now() - start > 5_000) {
          throw new Error(`Timed out waiting for ${count} messages (got ${arr.length})`);
        }
        await new Promise((r) => setTimeout(r, 25));
      }
    };

    const clientA = spawnBridge("codex-agent-a");
    const clientB = spawnBridge("codex-agent-b");
    const linesA = readJsonLines(clientA);
    const linesB = readJsonLines(clientB);

    try {
      // Both clients initialize and start separate threads on the SAME shared daemon.
      clientA.stdin!.write(`${JSON.stringify({ id: 1, method: "initialize", params: {} })}\n`);
      clientB.stdin!.write(`${JSON.stringify({ id: 1, method: "initialize", params: {} })}\n`);
      await Promise.all([waitForCount(linesA, 1), waitForCount(linesB, 1)]);

      clientA.stdin!.write(`${JSON.stringify({ method: "initialized" })}\n`);
      clientB.stdin!.write(`${JSON.stringify({ method: "initialized" })}\n`);

      clientA.stdin!.write(
        `${JSON.stringify({ id: 2, method: "thread/start", params: { cwd: "D:\\proj-a" } })}\n`,
      );
      clientB.stdin!.write(
        `${JSON.stringify({ id: 2, method: "thread/start", params: { cwd: "D:\\proj-b" } })}\n`,
      );
      await Promise.all([waitForCount(linesA, 3), waitForCount(linesB, 3)]);

      expect(daemon.getTotalConnectionsSeen()).toBe(2);
      expect(daemon.getConnectionCount()).toBe(2);

      const threadA = ((linesA[1]!.result as Record<string, unknown>).thread as Record<string, unknown>).id;
      const threadB = ((linesB[1]!.result as Record<string, unknown>).thread as Record<string, unknown>).id;
      expect(threadA).not.toBe(threadB);

      // Close Agent A — Agent B and the shared daemon MUST remain alive!
      clientA.stdin!.end();
      const exitA = await new Promise<number | null>((resolve) => clientA.once("close", resolve));
      expect(exitA).toBe(0);

      // Agent B continues running turns normally on the shared daemon.
      clientB.stdin!.write(
        `${JSON.stringify({ id: 3, method: "turn/start", params: { threadId: threadB } })}\n`,
      );
      await waitForCount(linesB, 5);
      const itemNotif = linesB[4]!;
      expect(itemNotif.method).toBe("item/completed");
      expect((itemNotif.params as Record<string, unknown>).threadId).toBe(threadB);
      expect(
        ((itemNotif.params as Record<string, unknown>).item as Record<string, unknown>).text,
      ).toContain("✅");

      const resumed = spawnBridge("codex-agent-a");
      try {
        const replies = readJsonLines(resumed);
        const send = (request: object) => resumed.stdin!.write(JSON.stringify(request) + "\n");
        send({ id: 1, method: "initialize", params: {} });
        await waitForCount(replies, 1);
        send({ method: "initialized" });
        send({ id: 2, method: "thread/loaded/list", params: {} });
        await waitForCount(replies, 2);
        expect(replies[1]!.result).toEqual({ data: [], nextCursor: null });
        send({ id: 3, method: "thread/resume", params: { threadId: threadA } });
        await waitForCount(replies, 3);
        send({ id: 4, method: "turn/start", params: { threadId: threadA } });
        await waitForCount(replies, 6);
        expect(replies[4]).toMatchObject({ method: "item/completed", params: { threadId: threadA } });
        expect(replies[5]).toMatchObject({ method: "turn/completed", params: { threadId: threadA } });
        send({ id: 5, method: "thread/loaded/list", params: {} });
        await waitForCount(replies, 7);
        expect(replies[6]!.result).toEqual({ data: [threadA, threadB].sort(), nextCursor: null });
      } finally {
        resumed.stdin!.end();
      }

      clientB.stdin!.end();
      const exitB = await new Promise<number | null>((resolve) => clientB.once("close", resolve));
      expect(exitB).toBe(0);
    } finally {
      clientA.stdin!.end();
      clientB.stdin!.end();
      await daemon.close();
    }
  });

  it("handles UnixWebSocketClient directly and falls back transparently when socket is unavailable", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "prs-cdx-fb-"));
    tempDirs.push(dir);
    const missingSocket =
      process.platform === "win32"
        ? `\\\\.\\pipe\\prs-missing-codex-${process.pid}-${Date.now()}`
        : path.join(dir, "missing.sock");

    await expect(
      UnixWebSocketClient.connect({ socketPath: missingSocket, connectTimeoutMs: 500 }),
    ).rejects.toThrow();

    const wrapperPath = await ensureMaterializedWrapperScript(dir);
    const fakeCodex = path.join(dir, "codex.js");
    await writeFile(fakeCodex, `process.stdout.write("DEDICATED_FALLBACK\\n"); process.exit(0);`, "utf8");

    const proc = spawn(
      process.execPath,
      [
        wrapperPath,
        "--mode",
        "codex",
        "--agent-id",
        "agent-fb-1",
        "--codex-socket",
        missingSocket,
        "--",
        process.execPath,
        fakeCodex,
        "app-server",
      ],
      { cwd: dir, stdio: ["pipe", "pipe", "pipe"] },
    );

    let out = "";
    proc.stdout.setEncoding("utf8");
    proc.stdout.on("data", (d: string) => {
      out += d;
    });
    const code = await new Promise<number | null>((resolve) => proc.once("close", resolve));
    expect(code).toBe(0);
    expect(out.trim()).toBe("DEDICATED_FALLBACK");
  });
});
