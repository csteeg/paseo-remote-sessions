import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import net from "node:net";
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
import { CONTROL_TOKEN_ENV } from "../server/wrapper/protocol";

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

describe("CodexDaemonManager reuse and multi-account isolation", () => {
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

    await manager.ensureDaemon({ codexHome: homeA, remoteControlEnabled: true });
    expect(calls.at(-1)?.args).toEqual(["app-server", "daemon", "version"]);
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
  });

  it("prepares a local session while relay registration is still pending", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "prs-prepare-"));
    tempDirs.push(home);
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    let started!: () => void;
    const starting = new Promise<void>((resolve) => { started = resolve; });
    const manager = new CodexDaemonManager({
      mainHome: home,
      runner: async (_command, args) => {
        if (args[0] === "remote-control") {
          started();
          await pending;
          return { code: null, timedOut: true, stdout: "", stderr: "" };
        }
        expect(args).toEqual(["app-server", "daemon", "version"]);
        return { code: 0, timedOut: false, stdout: '{"status":"running"}', stderr: "" };
      },
    });
    const input = { codexHome: home, remoteControlEnabled: true };
    const registration = manager.ensureDaemon(input);
    await starting;
    try {
      expect((await manager.prepareSession(input)).running).toBe(true);
    } finally {
      release();
    }
    expect(await registration).toMatchObject({ running: true, remoteControlStatus: "errored" });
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
    expect(wrapped?.env.CUSTOM_VAR).toBe("keep-me");
    expect(wrapped?.env[CONTROL_TOKEN_ENV]).toMatch(/^[a-f0-9]{64}$/);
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

  it("rejects codex_prepare over the control socket when shared Codex is disabled", async () => {
    const runnerCalls: Array<readonly string[]> = [];
    const codexDaemon = new CodexDaemonManager({
      platform: "linux",
      runner: async (_cmd, args) => {
        runnerCalls.push(args);
        return { code: 0, stdout: "{}", stderr: "", timedOut: false };
      },
    });
    const service = new RemoteSessionsService({
      codexDaemon,
      resolveNode: async () => ({ nodePath: process.execPath, error: null }),
      materializeWrapper: async () => path.resolve("fake-wrapper.mjs"),
    });
    services.push(service);

    // Enable shared Codex briefly to obtain an authenticated launch token, then disable it
    // before the wrapper sends codex_prepare.
    service.setSettingsForTest({ codexSharedDaemonEnabled: true, codexRemoteControlEnabled: false });
    const wrapped = await service.onAgentOpenBefore(
      makeOpenRequest({
        agentId: "agent-codex-disabled",
        provider: "codex",
      }),
    );
    expect(wrapped).toBeDefined();
    const token = wrapped!.env[CONTROL_TOKEN_ENV];
    expect(token).toMatch(/^[a-f0-9]{64}$/);

    // Disable shared Codex before codex_prepare arrives.
    service.setSettingsForTest({ codexSharedDaemonEnabled: false, codexRemoteControlEnabled: false });

    const reply = await new Promise<Record<string, unknown>>((resolve, reject) => {
      const socket = net.createConnection({ path: service.getControlPipePath() });
      let buf = "";
      socket.on("error", reject);
      socket.on("connect", () => {
        socket.write(
          `${JSON.stringify({
            type: "hello",
            authToken: token,
            agentId: "agent-codex-disabled",
            provider: "codex",
            pid: process.pid,
            accountHome: path.resolve(".codex"),
          })}\n`,
        );
        socket.write(
          `${JSON.stringify({
            type: "codex_prepare",
            requestId: "req-disabled-1",
            agentId: "agent-codex-disabled",
            codexHome: path.resolve(".codex"),
            codexSqliteHome: null,
            processBoundEnvKeys: [],
            args: ["app-server"],
          })}\n`,
        );
      });
      socket.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        let nl = buf.indexOf("\n");
        while (nl !== -1) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (line) {
            const parsed = JSON.parse(line) as Record<string, unknown>;
            if (parsed.type === "codex_ready") {
              socket.destroy();
              resolve(parsed);
              return;
            }
          }
          nl = buf.indexOf("\n");
        }
      });
    });

    expect(reply.type).toBe("codex_ready");
    expect(reply.requestId).toBe("req-disabled-1");
    expect(reply.socketPath).toBeNull();
    expect(String(reply.fallbackReason)).toMatch(/disabled/i);
    expect(runnerCalls).toHaveLength(0);
  });
});

describe("Workspace row badge state selection", () => {
  it("picks connected > connecting > error > muted (remote session) icon tones per workspace", async () => {
    const { selectWorkspaceBadgeState } = await import("../client/workspace-badge");
    const base = {
      provider: "claude" as const,
      enabled: true,
      isRemoteSession: false,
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
          a2: { ...base, agentId: "a2", workspaceId: "ws-1", status: "disconnected", isRemoteSession: false },
          a3: { ...base, agentId: "a3", workspaceId: "ws-2", status: "connected", isRemoteSession: true },
        },
        "ws-1",
      ),
    ).toBeNull();
    expect(
      selectWorkspaceBadgeState(
        {
          a1: { ...base, agentId: "a1", workspaceId: "ws-1", status: "disconnected", isRemoteSession: true },
        },
        "ws-1",
      )?.tone,
    ).toBe("muted");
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

  it("registers, updates in place, and removes workspace header buttons as remote session state changes", async () => {
    vi.doMock("react-native", () => ({
      View: "View",
      Text: "Text",
      Pressable: "Pressable",
      Linking: { openURL: vi.fn() },
      Platform: { OS: "web" },
    }));

    const {
      contributeWorkspaceHeaderButtons,
      resolveBadgeToneColor,
      selectWorkspaceRemoteAgents,
    } = await import("../client/header-button");
    const { DEFAULT_REMOTE_SESSIONS_SETTINGS } = await import("../shared/settings");

    const base = {
      provider: "claude" as const,
      enabled: true,
      isRemoteSession: false,
      canToggle: true,
      sessionUrl: "https://claude.ai/code/session_01TEST",
      connectUrl: null,
      bridgeSessionId: "session_01TEST",
      accountLabel: "Default Claude (~/.claude)",
      accountHome: "/tmp/claude",
      codexSocketPath: null,
      codexServerName: null,
      codexEnvironmentId: null,
      codexSharedDaemonActive: false,
      pairingStatus: null,
      error: null,
      updatedAt: "2026-12-05T10:00:00Z",
    };

    const sessions = selectWorkspaceRemoteAgents(
      {
        ignoredLocal: {
          ...base,
          agentId: "local-1",
          workspaceId: "ws-1",
          status: "disabled",
          enabled: false,
          isRemoteSession: false,
        },
        importedIdle: {
          ...base,
          agentId: "imp-1",
          workspaceId: "ws-1",
          status: "disconnected",
          enabled: false,
          isRemoteSession: true,
          updatedAt: "2026-12-05T10:01:00Z",
        },
        liveConnected: {
          ...base,
          agentId: "live-1",
          workspaceId: "ws-1",
          status: "connected",
          isRemoteSession: true,
          updatedAt: "2026-12-05T09:59:00Z",
        },
        otherWorkspace: {
          ...base,
          agentId: "other-1",
          workspaceId: "ws-2",
          status: "connected",
          isRemoteSession: true,
        },
      },
      "ws-1",
    );
    expect(sessions.map((s) => s.agentId)).toEqual(["live-1", "imp-1"]);

    const fakeTheme = {
      colors: {
        surface0: "#000",
        surface1: "#111",
        surface2: "#222",
        border: "#333",
        foreground: "#fff",
        foregroundMuted: "#888",
        accent: "#3b82f6",
        accentForeground: "#fff",
        statusSuccess: "#22c55e",
        statusWarning: "#f59e0b",
        statusDanger: "#ef4444",
      },
    };
    expect(resolveBadgeToneColor("success", fakeTheme, "#999")).toBe("#22c55e");
    expect(resolveBadgeToneColor("info", fakeTheme, "#999")).toBe("#3b82f6");
    expect(resolveBadgeToneColor("danger", fakeTheme, "#999")).toBe("#ef4444");
    expect(resolveBadgeToneColor("muted", fakeTheme, "#999")).toBe("#999");

    const listeners = new Set<() => void>();
    let currentAgents: Record<string, typeof base & { agentId: string; workspaceId: string | null; status: "disabled" | "connecting" | "connected" | "disconnected" | "unsupported" | "error" }> = {
      a1: { ...base, agentId: "a1", workspaceId: "ws-1", status: "connecting" },
      a2: { ...base, agentId: "a2", workspaceId: "ws-local", status: "disabled", enabled: false },
    };

    const fakeStore = {
      getSnapshot: () => ({
        settings: DEFAULT_REMOTE_SESSIONS_SETTINGS,
        agents: currentAgents,
        codexDaemons: {},
        lastImport: {
          lastImportAt: null,
          importedCount: 0,
          skippedActiveExternalCount: 0,
          error: null,
        },
        zeroSubDetected: false,
        nodeAvailable: true,
        nodeError: null,
      }),
      subscribe: (fn: () => void) => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
      refresh: async () => {},
      start: () => {},
      stop: () => {},
    };

    const added: Array<{
      workspaceId: string;
      title: string;
      updates: Array<Record<string, unknown>>;
      removed: number;
    }> = [];

    const fakeClient = {
      addHeaderButton(input: { workspaceId: string; button: { title: string } }) {
        const record = {
          workspaceId: input.workspaceId,
          title: input.button.title,
          updates: [] as Array<Record<string, unknown>>,
          removed: 0,
        };
        added.push(record);
        return {
          update(patch: Record<string, unknown>) {
            record.updates.push(patch);
            if (typeof patch.title === "string") record.title = patch.title;
          },
          remove() {
            record.removed += 1;
          },
        };
      },
    } as unknown as Parameters<typeof contributeWorkspaceHeaderButtons>[0];

    const cleanup = contributeWorkspaceHeaderButtons(fakeClient, fakeStore, () => {});
    expect(added).toHaveLength(1);
    expect(added[0]?.workspaceId).toBe("ws-1");
    expect(added[0]?.title).toBe("Remote Control connecting");

    // Transition connecting -> connected updates existing registration in place without re-adding
    currentAgents = {
      a1: { ...base, agentId: "a1", workspaceId: "ws-1", status: "connected" },
    };
    listeners.forEach((fn) => fn());
    expect(added).toHaveLength(1);
    expect(added[0]?.updates).toEqual([{ title: "Remote Control connected" }]);
    expect(added[0]?.removed).toBe(0);

    // Disabling non-imported remote state removes the header button
    currentAgents = {
      a1: {
        ...base,
        agentId: "a1",
        workspaceId: "ws-1",
        status: "disabled",
        enabled: false,
        isRemoteSession: false,
      },
    };
    listeners.forEach((fn) => fn());
    expect(added[0]?.removed).toBe(1);

    // Re-importing or reconnecting adds again, and plugin cleanup removes remaining buttons
    currentAgents = {
      a1: {
        ...base,
        agentId: "a1",
        workspaceId: "ws-1",
        status: "disconnected",
        enabled: false,
        isRemoteSession: true,
      },
    };
    listeners.forEach((fn) => fn());
    expect(added).toHaveLength(2);
    expect(added[1]?.title).toBe("Remote session");

    cleanup();
    expect(added[1]?.removed).toBe(1);
  });
});

describe("Existing remote session discovery, hydration, and import", () => {
  const tempDirs: string[] = [];
  const services: RemoteSessionsService[] = [];

  afterEach(async () => {
    while (services.length > 0) {
      await services.pop()!.stop();
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("discovers Claude bridge transcripts and Codex remote threads while ignoring ordinary offline sessions", async () => {
    const {
      discoverClaudeRemoteTranscripts,
      discoverCodexRemoteThreads,
    } = await import("../server/remote-session-importer");

    const root = await mkdtemp(path.join(os.tmpdir(), "prs-import-disc-"));
    tempDirs.push(root);
    const claudeHome = path.join(root, "claude");
    const projectDir = path.join(claudeHome, "projects", "proj-a");
    const realWorkdir = path.join(root, "repo-a");
    await mkdir(projectDir, { recursive: true });
    await mkdir(realWorkdir, { recursive: true });

    // 1) Normal non-remote Claude transcript -> must NOT be discovered.
    await writeFile(
      path.join(projectDir, "11111111-1111-4111-8111-111111111111.jsonl"),
      [
        JSON.stringify({ type: "user", sessionId: "11111111-1111-4111-8111-111111111111", cwd: realWorkdir }),
        JSON.stringify({ type: "assistant", sessionId: "11111111-1111-4111-8111-111111111111" }),
      ].join("\n") + "\n",
    );

    // 2) Remote Control Claude transcript with bridge-session -> MUST be discovered!
    await writeFile(
      path.join(projectDir, "22222222-2222-4222-8222-222222222222.jsonl"),
      [
        JSON.stringify({ type: "user", sessionId: "22222222-2222-4222-8222-222222222222", cwd: realWorkdir }),
        JSON.stringify({
          type: "bridge-session",
          sessionId: "22222222-2222-4222-8222-222222222222",
          bridgeSessionId: "session_01TESTBRIDGE",
        }),
      ].join("\n") + "\n",
    );

    const claudeFound = await discoverClaudeRemoteTranscripts([claudeHome]);
    expect(claudeFound).toHaveLength(1);
    expect(claudeFound[0]?.sessionId).toBe("22222222-2222-4222-8222-222222222222");
    expect(claudeFound[0]?.sessionUrl).toBe("https://claude.ai/code/session_01TESTBRIDGE");
    expect(claudeFound[0]?.cwd).toBe(realWorkdir);

    // 3) Codex daemon discovery: keeps loaded & remote-env threads, skips offline/ephemeral/subagent/metadata threads.
    const codexFound = await discoverCodexRemoteThreads({
      accountHome: path.join(root, "codex"),
      socketPath: "/tmp/fake.sock",
      connectSocket: async () => {
        const messageHandlers: Array<(t: string) => void> = [];
        return {
          on(event, handler) {
            if (event === "message") messageHandlers.push(handler as (t: string) => void);
          },
          sendText(payload: string) {
            const req = JSON.parse(payload) as { id: number; method: string };
            queueMicrotask(() => {
              let result: unknown = {};
              if (req.method === "thread/loaded/list") {
                result = { data: ["codex-live-1"] };
              } else if (req.method === "thread/list") {
                result = {
                  data: [
                    { id: "codex-live-1", cwd: realWorkdir, environments: null, ephemeral: false, updatedAt: 100 },
                    { id: "codex-remote-env", cwd: realWorkdir, environments: [{ id: "env_1" }], ephemeral: false, updatedAt: 200 },
                    { id: "codex-offline-old", cwd: realWorkdir, environments: null, ephemeral: false, updatedAt: 300 },
                    { id: "codex-subagent", cwd: realWorkdir, parentThreadId: "codex-live-1", environments: [{ id: "env_1" }], updatedAt: 400 },
                    {
                      id: "codex-meta-gen",
                      cwd: realWorkdir,
                      environments: [{ id: "env_1" }],
                      preview: "Generate metadata for a coding agent based on the user prompt.",
                      updatedAt: 500,
                    },
                  ],
                };
              }
              for (const h of messageHandlers) {
                h(JSON.stringify({ jsonrpc: "2.0", id: req.id, result }));
              }
            });
          },
          close: vi.fn(),
        };
      },
    });

    expect(codexFound.map((t) => t.sessionId).sort()).toEqual(["codex-live-1", "codex-remote-env"]);
  });

  it("hydrates existing Paseo remote chats on reload and imports unimported remote sessions while skipping active external Claude PIDs", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "prs-import-svc-"));
    tempDirs.push(root);
    const claudeHome = path.join(root, "claude");
    const codexHome = path.join(root, "codex");
    const sessionsDir = path.join(claudeHome, "sessions");
    const projectDir = path.join(claudeHome, "projects", "proj");
    const repoExisting = path.join(root, "repo-existing");
    const repoImportable = path.join(root, "repo-importable");
    const repoExternalLive = path.join(root, "repo-external-live");
    await mkdir(sessionsDir, { recursive: true });
    await mkdir(projectDir, { recursive: true });
    await mkdir(codexHome, { recursive: true });
    await mkdir(repoExisting, { recursive: true });
    await mkdir(repoImportable, { recursive: true });
    await mkdir(repoExternalLive, { recursive: true });

    // A) Active Claude session that is ALREADY in Paseo (simulating plugin reload with live Claude bridge)
    await writeFile(
      path.join(sessionsDir, "1001.json"),
      JSON.stringify({
        pid: 1001,
        sessionId: "sid-existing-paseo",
        cwd: repoExisting,
        entrypoint: "sdk-cli",
        bridgeSessionId: "session_01EXISTING",
        updatedAt: 1000,
      }),
    );

    // B) Active EXTERNAL Claude session NOT in Paseo (PID 2002 is alive -> must skip importing while alive!)
    await writeFile(
      path.join(sessionsDir, "2002.json"),
      JSON.stringify({
        pid: 2002,
        sessionId: "sid-external-live",
        cwd: repoExternalLive,
        entrypoint: "remote-control",
        bridgeSessionId: "session_01EXTLIVE",
        updatedAt: 2000,
      }),
    );

    // C) Completed Claude remote transcript NOT in Paseo -> MUST be imported!
    await writeFile(
      path.join(projectDir, "sid-import-me.jsonl"),
      [
        JSON.stringify({ type: "user", sessionId: "sid-import-me", cwd: repoImportable }),
        JSON.stringify({
          type: "bridge-session",
          sessionId: "sid-import-me",
          bridgeSessionId: "session_01IMPORTME",
        }),
      ].join("\n") + "\n",
    );

    const importedCalls: Array<{ provider: string; sessionId: string; cwd: string }> = [];
    const metadataWrites: Array<{ agentId: string; patch: Record<string, unknown> }> = [];

    const codexDaemon = new CodexDaemonManager({
      mainHome: codexHome,
      platform: "linux",
      runner: async () => ({ code: 1, stdout: "", stderr: "not running", timedOut: false }),
    });

    const service = new RemoteSessionsService({
      codexDaemon,
      claudeHomes: [claudeHome],
      codexHomes: [codexHome],
      resolveNode: async () => ({ nodePath: process.execPath, error: null }),
      materializeWrapper: async () => path.resolve("fake-wrapper.mjs"),
      isProcessAlive: (pid) => pid === 1001 || pid === 2002,
      importExecutor: async (req) => {
        importedCalls.push(req);
        return {
          status: "imported",
          agentId: "paseo-imported-1",
          error: null,
        };
      },
    });
    services.push(service);

    const fakeAgents: any[] = [
      {
        id: "paseo-existing-1",
        provider: "claude",
        cwd: repoExisting,
        workspaceId: "ws-existing",
        status: "idle",
        title: "Existing chat",
        persistence: { provider: "claude", sessionId: "sid-existing-paseo" },
        metadata: {},
      },
    ];

    const fakePaseo: any = {
      agents: {
        subscribe: () => () => {},
        list: async (opts?: { subscribe?: object }) => ({
          requestId: "r1",
          entries: fakeAgents.map((agent) => ({ agent })),
          pageInfo: { hasMore: false, nextCursor: null },
          ...(opts?.subscribe
            ? {
                subscriptionId: "sub-1",
                subscription: { release: async () => {} },
              }
            : {}),
        }),
        ref: (id: string) => ({
          refresh: async () => {
            if (id === "paseo-imported-1") {
              return {
                agent: {
                  id: "paseo-imported-1",
                  provider: "claude",
                  cwd: repoImportable,
                  workspaceId: "ws-imported",
                  status: "idle",
                  persistence: { provider: "claude", sessionId: "sid-import-me" },
                },
                project: null,
              };
            }
            return null;
          },
          setMetadata: async (patch: Record<string, unknown>) => {
            metadataWrites.push({ agentId: id, patch });
          },
        }),
      },
    };

    const result = await service.importRemoteSessionsNow(fakePaseo);
    expect(result.ok).toBe(true);
    expect(result.importedCount).toBe(1);
    expect(result.skippedActiveExternalCount).toBe(1);
    expect(importedCalls).toEqual([
      { provider: "claude", sessionId: "sid-import-me", cwd: repoImportable },
    ]);

    const snap = service.getSnapshot();
    // 1) Existing Paseo Claude session with live PID 1001 hydrated as `connected`!
    expect(snap.agents["paseo-existing-1"]?.status).toBe("connected");
    expect(snap.agents["paseo-existing-1"]?.workspaceId).toBe("ws-existing");
    expect(snap.agents["paseo-existing-1"]?.sessionUrl).toBe(
      "https://claude.ai/code/session_01EXISTING",
    );

    // 2) Newly imported Claude remote session marked as `isRemoteSession: true` on `ws-imported`!
    expect(snap.agents["paseo-imported-1"]?.isRemoteSession).toBe(true);
    expect(snap.agents["paseo-imported-1"]?.workspaceId).toBe("ws-imported");
    expect(snap.agents["paseo-imported-1"]?.sessionUrl).toBe(
      "https://claude.ai/code/session_01IMPORTME",
    );
    expect(metadataWrites.some((w) => w.agentId === "paseo-imported-1")).toBe(true);

    // 3) Second run deduplicates and imports 0 additional sessions!
    const second = await service.importRemoteSessionsNow(fakePaseo);
    expect(second.importedCount).toBe(0);
    expect(importedCalls).toHaveLength(1);
  });

  it("starts the shared Codex daemon during import when enabled and imports its remote threads", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "prs-import-codex-"));
    tempDirs.push(root);
    const codexHome = path.join(root, "codex");
    const repo = path.join(root, "repo");
    await mkdir(codexHome, { recursive: true });
    await mkdir(repo, { recursive: true });

    let daemonStarted = false;
    const codexDaemon = new CodexDaemonManager({
      mainHome: path.join(root, "main-codex"),
      platform: "linux",
      runner: async (_cmd, args, options) => {
        const sock = path.join(options.env.CODEX_HOME!, "app-server-control", "app-server-control.sock");
        if (args[0] === "app-server" && args[2] === "start") {
          daemonStarted = true;
          return { code: 0, stdout: "Started\n", stderr: "", timedOut: false };
        }
        if (args[0] === "app-server" && args[2] === "version" && daemonStarted) {
          return {
            code: 0,
            stdout: JSON.stringify({ status: "running", socketPath: sock, cliVersion: "0.172.0" }),
            stderr: "",
            timedOut: false,
          };
        }
        return { code: 1, stdout: "", stderr: "not running", timedOut: false };
      },
    });

    const importedCalls: Array<{ provider: string; sessionId: string; cwd: string }> = [];
    const service = new RemoteSessionsService({
      codexDaemon,
      claudeHomes: [path.join(root, "claude")],
      codexHomes: [codexHome],
      resolveNode: async () => ({ nodePath: process.execPath, error: null }),
      materializeWrapper: async () => path.resolve("fake-wrapper.mjs"),
      importExecutor: async (req) => {
        importedCalls.push(req);
        return { status: "imported", agentId: "paseo-codex-1", error: null };
      },
      codexSocketConnector: async () => {
        const handlers: Array<(t: string) => void> = [];
        return {
          on(event, handler) {
            if (event === "message") handlers.push(handler as (t: string) => void);
          },
          sendText(payload: string) {
            const req = JSON.parse(payload) as { id: number; method: string };
            const result =
              req.method === "thread/list"
                ? { data: [{ id: "codex-rc-1", cwd: repo, environments: [{ id: "env_1" }], updatedAt: 1 },
                    { id: "archived-thread", cwd: repo, environments: [{ id: "env_1" }] }] }
                : { data: [] };
            queueMicrotask(() => handlers.forEach((h) => h(JSON.stringify({ id: req.id, result }))));
          },
          close: vi.fn(),
        };
      },
    });
    services.push(service);
    service.setSettingsForTest({ codexSharedDaemonEnabled: true });

    const list = vi.fn(async (opts: any) => {
      if (opts.subscribe) return { entries: [], subscription: { release: async () => {} } };
      expect(opts.filter.includeArchived).toBe(true);
      if (!opts.page.cursor) return { entries: [], pageInfo: { hasMore: true, nextCursor: "next" } };
      return {
        entries: [{ agent: { id: "archived", provider: "codex", archivedAt: "2026-12-01",
          persistence: { nativeHandle: "archived-thread" } } }],
        pageInfo: { hasMore: false, nextCursor: null },
      };
    });
    const paseo = { agents: { list, subscribe: () => () => {},
      ref: () => ({ refresh: async () => null, setMetadata: async () => {} }) } };
    const result = await service.importRemoteSessionsNow(paseo as any);
    expect(daemonStarted).toBe(true);
    expect(result.importedCount).toBe(1);
    expect(importedCalls).toEqual([{ provider: "codex", sessionId: "codex-rc-1", cwd: repo }]);
  });
});
