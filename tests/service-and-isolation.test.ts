import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import {
  checkCodexSocketPath,
  CodexDaemonManager,
  inspectCodexHomeIsolation,
  type CodexCommandRunner,
} from "../server/codex-daemon";
import { RemoteSessionsService } from "../server/service";

function makeOpenRequest(
  overrides: Partial<PluginSessionOpenRequest> = {},
): PluginSessionOpenRequest {
  return {
    agentId: "agent-1",
    workspaceId: "ws-1",
    provider: "claude",
    cwd: "D:\\Projects\\sample",
    reason: "create",
    purpose: "interactive",
    title: "Test agent",
    background: false,
    labels: {},
    metadata: {},
    tools: [],
    mcpServers: {},
    env: {},
    ...overrides,
  };
}

describe("Codex directory isolation & Windows socket length guards", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("enforces Windows 108-byte AF_UNIX socket path limit (107 UTF-8 bytes)", () => {
    const shortCheck = checkCodexSocketPath("C:\\Users\\chris\\.codex", "win32");
    expect(shortCheck.tooLong).toBe(false);
    expect(shortCheck.warning).toBeNull();

    const longHome =
      "C:\\Users\\ChrisvandeSteeg\\.paseo\\plugins\\zerosub\\homes\\codex-12345678";
    const longCheck = checkCodexSocketPath(longHome, "win32");
    expect(longCheck.byteLength).toBeGreaterThan(107);
    expect(longCheck.tooLong).toBe(true);
    expect(longCheck.warning).toMatch(/107 bytes/);

    // On Linux/macOS, the Windows-specific 107-byte guard does not reject long Windows paths.
    expect(checkCodexSocketPath(longHome, "linux").tooLong).toBe(false);
  });

  it("reproduces ZeroSub symlinked app-server-daemon / app-server-control sharing and blocks shared daemon without modifying files", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "prs-iso-"));
    tempDirs.push(root);
    const mainHome = path.join(root, "main-codex");
    const linkedAccount = path.join(root, "zerosub-codex-a");
    const isolatedAccount = path.join(root, "zerosub-codex-b");

    await mkdir(path.join(mainHome, "app-server-daemon"), { recursive: true });
    await mkdir(path.join(mainHome, "app-server-control"), { recursive: true });
    await writeFile(path.join(mainHome, "installation_id"), "11111111-1111-4111-8111-111111111111");

    await mkdir(linkedAccount, { recursive: true });
    // Simulate ZeroSub v1.35.0 overlay behavior where app-server-daemon/control are junctioned to main.
    await symlink(
      path.join(mainHome, "app-server-daemon"),
      path.join(linkedAccount, "app-server-daemon"),
      process.platform === "win32" ? "junction" : "dir",
    );
    await symlink(
      path.join(mainHome, "app-server-control"),
      path.join(linkedAccount, "app-server-control"),
      process.platform === "win32" ? "junction" : "dir",
    );

    await mkdir(path.join(isolatedAccount, "app-server-daemon"), { recursive: true });
    await mkdir(path.join(isolatedAccount, "app-server-control"), { recursive: true });
    await writeFile(
      path.join(isolatedAccount, "installation_id"),
      "22222222-2222-4222-8222-222222222222",
    );

    // Main home is always allowed.
    expect((await inspectCodexHomeIsolation(mainHome, mainHome)).isolated).toBe(true);

    // Linked ZeroSub home MUST be flagged as non-isolated!
    const bad = await inspectCodexHomeIsolation(linkedAccount, mainHome);
    expect(bad.isolated).toBe(false);
    expect(bad.sharedEntries).toContain("app-server-daemon");
    expect(bad.sharedEntries).toContain("app-server-control");
    expect(bad.warning).toMatch(/cross-account/i);

    // Properly isolated secondary account passes!
    const good = await inspectCodexHomeIsolation(isolatedAccount, mainHome);
    expect(good.isolated).toBe(true);
    expect(good.sharedEntries).toEqual([]);
  });
});

describe("CodexDaemonManager reuse, multi-account isolation, and pairing", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("reuses one daemon per canonical CODEX_HOME, isolates two accounts, and never stops daemon on single agent detach", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "prs-dm-"));
    tempDirs.push(root);
    const homeA = path.join(root, "a");
    const homeB = path.join(root, "b");
    await mkdir(homeA, { recursive: true });
    await mkdir(homeB, { recursive: true });

    const calls: { codexHome: string; args: readonly string[] }[] = [];
    const runner: CodexCommandRunner = async (_cmd, args, opts) => {
      const codexHome = String(opts.env.CODEX_HOME ?? "");
      calls.push({ codexHome, args });
      if (args[0] === "remote-control" && args[1] === "start") {
        await new Promise((r) => setTimeout(r, 30));
        return {
          code: 0,
          stderr: "",
          timedOut: false,
          stdout: JSON.stringify({
            daemon: {
              status: "started",
              socketPath: path.join(codexHome, "app-server-control", "app-server-control.sock"),
              cliVersion: "0.172.0",
              appServerVersion: "0.172.0",
              managedCodexVersion: "0.172.0",
            },
            remoteControl: {
              status: "connected",
              serverName: `srv-${path.basename(codexHome)}`,
              environmentId: `env_${path.basename(codexHome)}`,
            },
          }),
        };
      }
      if (args[0] === "remote-control" && args[1] === "pair") {
        return {
          code: 0,
          stderr: "",
          timedOut: false,
          stdout: JSON.stringify({
            pairingCode: "ephemeral-code",
            manualPairingCode: "ABCD-EFGH",
            environmentId: `env_${path.basename(codexHome)}`,
            expiresAt: 1_900_000_000,
          }),
        };
      }
      if (args[0] === "app-server" && args[1] === "daemon" && args[2] === "version") {
        return {
          code: 0,
          stderr: "",
          timedOut: false,
          stdout: JSON.stringify({
            status: "running",
            socketPath: path.join(codexHome, "app-server-control", "app-server-control.sock"),
            cliVersion: "0.172.0",
            appServerVersion: "0.172.0",
          }),
        };
      }
      return { code: 1, stdout: "", stderr: "unexpected command", timedOut: false };
    };

    const manager = new CodexDaemonManager({
      mainHome: homeA,
      platform: "linux",
      runner,
    });

    // Concurrent calls for account A must deduplicate into ONE start!
    const [a1, a2] = await Promise.all([
      manager.ensureDaemon({ codexHome: homeA, remoteControlEnabled: true }),
      manager.ensureDaemon({ codexHome: homeA, remoteControlEnabled: true }),
    ]);
    expect(a1.running).toBe(true);
    expect(a2.socketPath).toBe(a1.socketPath);
    expect(calls.filter((c) => c.codexHome === a1.accountHome)).toHaveLength(1);

    manager.attachAgent(a1.accountKey, "agent-a1");
    manager.attachAgent(a1.accountKey, "agent-a2");

    // Detaching agent-a1 keeps agent-a2 attached and NEVER runs stop!
    manager.detachAgent("agent-a1");
    expect(manager.getAccountState(a1.accountKey)?.activeAgentIds).toEqual(["agent-a2"]);
    expect(calls.some((c) => c.args.includes("stop"))).toBe(false);

    // Account B gets its own separate daemon!
    const b1 = await manager.ensureDaemon({ codexHome: homeB, remoteControlEnabled: true });
    expect(b1.running).toBe(true);
    expect(b1.socketPath).not.toBe(a1.socketPath);
    expect(b1.environmentId).toBe("env_b");

    // Pairing returns ephemeral manual code
    const pairing = await manager.startPairing(homeA);
    expect(pairing.ok).toBe(true);
    expect(pairing.manualPairingCode).toBe("ABCD-EFGH");
  });

  it("handles plain-text daemon start output and preserves running local socket when remote-control relay errors", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "prs-daemon-relay-"));
    tempDirs.push(root);
    const homePlain = path.join(root, "plain");
    const homeRelayErr = path.join(root, "relayerr");
    await mkdir(homePlain, { recursive: true });
    await mkdir(homeRelayErr, { recursive: true });

    const manager = new CodexDaemonManager({
      mainHome: path.join(root, "main-codex"),
      platform: "linux",
      runner: async (_cmd, args, options) => {
        const home = options.env.CODEX_HOME!;
        const sock = path.join(home, "app-server-control", "app-server-control.sock");
        if (args[0] === "app-server" && args[2] === "start") {
          return { code: 0, stdout: "Started Codex app-server daemon\n", stderr: "", timedOut: false };
        }
        if (args[0] === "remote-control" && args[1] === "start") {
          return {
            code: 1,
            stdout: "",
            stderr: "Error: Remote control is enabled on HOST but the connection is errored.\n",
            timedOut: false,
          };
        }
        if (args[0] === "app-server" && args[2] === "version") {
          return {
            code: 0,
            stdout: JSON.stringify({
              status: "running",
              socketPath: sock,
              managedCodexVersion: "0.172.0",
              appServerVersion: "0.172.0",
              cliVersion: "0.172.0",
            }),
            stderr: "",
            timedOut: false,
          };
        }
        return { code: 1, stdout: "", stderr: "unexpected", timedOut: false };
      },
    });

    const plainState = await manager.ensureDaemon({
      codexHome: homePlain,
      remoteControlEnabled: false,
    });
    expect(plainState.running).toBe(true);
    expect(plainState.status).toBe("connected");
    expect(plainState.appServerVersion).toBe("0.172.0");

    const relayErrState = await manager.ensureDaemon({
      codexHome: homeRelayErr,
      remoteControlEnabled: true,
    });
    expect(relayErrState.running).toBe(true);
    expect(relayErrState.status).toBe("error");
    expect(relayErrState.remoteControlStatus).toBe("errored");
    expect(relayErrState.socketPath).toContain("app-server-control.sock");
    expect(relayErrState.error).toMatch(/connection is errored/i);
  });
});

describe("RemoteSessionsService hooks and ZeroSub compatibility", () => {
  const services: RemoteSessionsService[] = [];

  afterEach(async () => {
    while (services.length > 0) {
      await services.pop()!.stop();
    }
  });

  it("leaves Paseo untouched by default, skips history-only and background opens, and never overwrites another plugin wrap", async () => {
    const service = new RemoteSessionsService({
      resolveNode: async () => ({ nodePath: process.execPath, error: null }),
      materializeWrapper: async () => path.resolve("fake-wrapper.mjs"),
    });
    services.push(service);

    // Default settings: all remote access disabled -> returns undefined!
    expect(await service.onAgentOpenBefore(makeOpenRequest())).toBeUndefined();

    // Enable Claude Remote Control
    service.setSettingsForTest({ claudeRemoteControlEnabled: true, claudeAutoEnable: true });

    // History-only open MUST NOT be wrapped.
    expect(
      await service.onAgentOpenBefore(makeOpenRequest({ purpose: "history" })),
    ).toBeUndefined();

    // Background agent MUST NOT be wrapped.
    expect(
      await service.onAgentOpenBefore(makeOpenRequest({ background: true })),
    ).toBeUndefined();

    // Non-Claude/Codex provider MUST NOT be wrapped.
    expect(
      await service.onAgentOpenBefore(makeOpenRequest({ provider: "opencode" })),
    ).toBeUndefined();

    // Existing wrap from another plugin MUST NOT be overwritten!
    const withExistingWrap = makeOpenRequest({
      agentId: "agent-sandboxed",
      wrap: ["/usr/local/bin/other-sandbox", "--strict"],
    });
    expect(await service.onAgentOpenBefore(withExistingWrap)).toBeUndefined();
    expect(service.getSnapshot().agents["agent-sandboxed"]?.status).toBe("unsupported");
    expect(service.getSnapshot().agents["agent-sandboxed"]?.error).toMatch(/launch wrap/i);

    // Eligible Claude interactive session without ZeroSub -> gets wrapped cleanly!
    const wrapped = await service.onAgentOpenBefore(
      makeOpenRequest({
        agentId: "agent-standalone",
        env: { CUSTOM_VAR: "keep-me" },
      }),
    );
    expect(wrapped).toBeDefined();
    expect(wrapped?.wrap?.[0]).toBe(process.execPath);
    expect(wrapped?.wrap).toContain("--mode");
    expect(wrapped?.wrap).toContain("claude");
    expect(wrapped?.wrap).toContain("--auto-enable");
    expect(wrapped?.env).toEqual({ CUSTOM_VAR: "keep-me" });
    expect(service.getSnapshot().zeroSubDetected).toBe(false);

    // Eligible Claude session with ZeroSub env -> preserves ZeroSub env and detects ZeroSub!
    const wrappedZeroSub = await service.onAgentOpenBefore(
      makeOpenRequest({
        agentId: "agent-zs",
        env: {
          CLAUDE_CONFIG_DIR: "C:\\Users\\me\\.paseo\\plugins\\zerosub\\homes\\claude-abc",
          CLAUDE_SECURESTORAGE_CONFIG_DIR:
            "C:\\Users\\me\\.paseo\\plugins\\zerosub\\homes\\claude-abc",
        },
        metadata: { "zerosub.account": { label: "Work Max" } },
      }),
    );
    expect(wrappedZeroSub?.env.CLAUDE_CONFIG_DIR).toContain("claude-abc");
    expect(service.getSnapshot().zeroSubDetected).toBe(true);
    expect(service.getSnapshot().agents["agent-zs"]?.accountLabel).toBe("Work Max");
  });

  it("handles ZeroSub account failover cleanly on Claude reopen", async () => {
    const service = new RemoteSessionsService({
      resolveNode: async () => ({ nodePath: process.execPath, error: null }),
      materializeWrapper: async () => path.resolve("fake-wrapper.mjs"),
    });
    services.push(service);
    service.setSettingsForTest({ claudeRemoteControlEnabled: true, claudeAutoEnable: true });

    await service.onAgentOpenBefore(
      makeOpenRequest({
        agentId: "agent-failover",
        env: { CLAUDE_CONFIG_DIR: "C:\\homes\\claude-account-a" },
        metadata: { "zerosub.account": { label: "Account A" } },
      }),
    );
    expect(service.getSnapshot().agents["agent-failover"]?.accountLabel).toBe("Account A");

    // ZeroSub closes old runtime and reopens under Account B
    service.onAgentClosed("agent-failover");
    expect(service.getSnapshot().agents["agent-failover"]?.status).toBe("disconnected");

    await service.onAgentOpenBefore(
      makeOpenRequest({
        agentId: "agent-failover",
        reason: "refresh",
        env: { CLAUDE_CONFIG_DIR: "C:\\homes\\claude-account-b" },
        metadata: { "zerosub.account": { label: "Account B" } },
      }),
    );
    expect(service.getSnapshot().agents["agent-failover"]?.accountLabel).toBe("Account B");
    expect(service.getSnapshot().agents["agent-failover"]?.status).toBe("connecting");
    expect(service.getSnapshot().agents["agent-failover"]?.workspaceId).toBe("ws-1");
  });
});

describe("Workspace row badge state selection", () => {
  it("picks connected > connecting > error icon tones per workspace", async () => {
    const { selectWorkspaceBadgeState } = await import("../client/workspace-badge");
    const base = {
      provider: "claude" as const,
      enabled: true,
      canToggle: true,
      sessionUrl: null,
      connectUrl: null,
      bridgeSessionId: null,
      accountLabel: null,
      accountHome: null,
      codexSocketPath: null,
      codexServerName: null,
      codexEnvironmentId: null,
      codexSharedDaemonActive: false,
      pairingStatus: null,
      error: null,
      updatedAt: "2026-12-03T00:00:00Z",
    };

    expect(selectWorkspaceBadgeState({}, "ws-1")).toBeNull();
    expect(
      selectWorkspaceBadgeState(
        {
          a1: { ...base, agentId: "a1", workspaceId: "ws-1", status: "disabled" },
          a2: { ...base, agentId: "a2", workspaceId: "ws-2", status: "connected" },
        },
        "ws-1",
      ),
    ).toBeNull();
    expect(
      selectWorkspaceBadgeState(
        {
          a1: { ...base, agentId: "a1", workspaceId: "ws-1", status: "error" },
          a2: { ...base, agentId: "a2", workspaceId: "ws-1", status: "connected" },
        },
        "ws-1",
      )?.tone,
    ).toBe("success");
    expect(
      selectWorkspaceBadgeState(
        {
          a1: { ...base, agentId: "a1", workspaceId: "ws-1", status: "connecting" },
        },
        "ws-1",
      )?.tone,
    ).toBe("info");
    expect(
      selectWorkspaceBadgeState(
        {
          a1: { ...base, agentId: "a1", workspaceId: "ws-1", status: "error" },
        },
        "ws-1",
      )?.tone,
    ).toBe("danger");
  });
});
