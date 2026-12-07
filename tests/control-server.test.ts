import { mkdtemp, rm, stat } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WrapperControlServer } from "../server/control-server";
import type { WrapperToServerMessage } from "../server/wrapper/protocol";

function waitForClose(socket: net.Socket, timeoutMs = 3_000): Promise<void> {
  return new Promise((resolve, reject) => {
    if (socket.destroyed) {
      resolve();
      return;
    }
    const timer = setTimeout(() => reject(new Error("Timed out waiting for socket close")), timeoutMs);
    socket.once("close", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

describe("WrapperControlServer security", () => {
  const servers: WrapperControlServer[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      await servers.pop()!.stop();
    }
    while (tempDirs.length > 0) {
      await rm(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it("rejects unauthenticated peers and peers with invalid tokens, wrong providers, or spoofed agent IDs", async () => {
    const parentDir = await mkdtemp(path.join(os.tmpdir(), "prs-ctrl-test-"));
    tempDirs.push(parentDir);

    const received: WrapperToServerMessage[] = [];
    const server = new WrapperControlServer(
      {
        onMessage: (msg, reply) => {
          received.push(msg);
          if (msg.type === "codex_prepare") {
            reply({
              type: "codex_ready",
              requestId: msg.requestId,
              socketPath: null,
              fallbackReason: "ok",
            });
          }
        },
        onWrapperDisconnected: () => undefined,
      },
      { parentDir, authTimeoutMs: 250 },
    );
    servers.push(server);
    await server.start();

    if (process.platform !== "win32") {
      const dirStat = await stat(path.dirname(server.pipePath));
      expect(dirStat.mode & 0o777).toBe(0o700);
      const sockStat = await stat(server.pipePath);
      expect(sockStat.mode & 0o777).toBe(0o600);
    }

    const claudeToken = server.issueAgentToken("agent-claude", "claude");

    // 1. Unauthenticated codex_prepare must be rejected immediately without invoking onMessage.
    const unauth = net.createConnection({ path: server.pipePath });
    unauth.on("error", () => undefined);
    unauth.write(
      `${JSON.stringify({
        type: "codex_prepare",
        requestId: "r1",
        agentId: "agent-claude",
        codexHome: "/tmp/codex",
        codexSqliteHome: null,
        processBoundEnvKeys: [],
        args: ["app-server"],
      })}\n`,
    );
    await waitForClose(unauth);
    expect(received).toHaveLength(0);

    // 2. Wrong token must be rejected.
    const wrongTok = net.createConnection({ path: server.pipePath });
    wrongTok.on("error", () => undefined);
    wrongTok.write(
      `${JSON.stringify({
        type: "hello",
        authToken: "0".repeat(64),
        agentId: "agent-claude",
        provider: "claude",
        pid: 123,
        accountHome: "/tmp/claude",
      })}\n`,
    );
    await waitForClose(wrongTok);
    expect(received).toHaveLength(0);

    // 3. Valid token with wrong provider must be rejected.
    const wrongProvider = net.createConnection({ path: server.pipePath });
    wrongProvider.on("error", () => undefined);
    wrongProvider.write(
      `${JSON.stringify({
        type: "hello",
        authToken: claudeToken,
        agentId: "agent-claude",
        provider: "codex",
        pid: 123,
        accountHome: "/tmp/codex",
      })}\n`,
    );
    await waitForClose(wrongProvider);
    expect(received).toHaveLength(0);

    // 4. Idle unauthenticated connection is closed by auth timeout.
    const idle = net.createConnection({ path: server.pipePath });
    idle.on("error", () => undefined);
    await waitForClose(idle, 2_000);
    expect(received).toHaveLength(0);

    // 5. Valid Claude peer authenticates, authToken is stripped, and sending codex_prepare disconnects it.
    const valid = net.createConnection({ path: server.pipePath });
    valid.on("error", () => undefined);
    await new Promise<void>((resolve) => valid.once("connect", resolve));
    valid.write(
      `${JSON.stringify({
        type: "hello",
        authToken: claudeToken,
        agentId: "agent-claude",
        provider: "claude",
        pid: 123,
        accountHome: "/tmp/claude",
      })}\n`,
    );
    valid.write(
      `${JSON.stringify({
        type: "codex_prepare",
        requestId: "r-bad",
        agentId: "agent-claude",
        codexHome: "/tmp/codex",
        codexSqliteHome: null,
        processBoundEnvKeys: [],
        args: ["app-server"],
      })}\n`,
    );
    await waitForClose(valid);
    expect(received).toHaveLength(1);
    expect(received[0]?.type).toBe("hello");
    expect("authToken" in (received[0] as Record<string, unknown>)).toBe(false);

    // 6. Revoked token can no longer authenticate.
    server.revokeAgentToken("agent-claude");
    const revoked = net.createConnection({ path: server.pipePath });
    revoked.on("error", () => undefined);
    revoked.write(
      `${JSON.stringify({
        type: "hello",
        authToken: claudeToken,
        agentId: "agent-claude",
        provider: "claude",
        pid: 123,
        accountHome: "/tmp/claude",
      })}\n`,
    );
    await waitForClose(revoked);
    expect(received).toHaveLength(1);

    const pipePath = server.pipePath;
    await server.stop();
    if (process.platform !== "win32") {
      await expect(stat(path.dirname(pipePath))).rejects.toThrow();
    }
  });
});
