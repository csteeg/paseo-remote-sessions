import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ClaudeRemoteControlProxy,
  ensureReplayUserMessagesFlag,
  type ClaudeRemoteControlUpdate,
} from "../server/wrapper/claude-proxy";
import {
  classifyWrappedProcess,
  CONTROL_TOKEN_ENV,
  JsonLineSplitter,
  type WrapperToServerMessage,
} from "../server/wrapper/protocol";
import { ensureMaterializedWrapperScript } from "../server/node-runtime";
import { WrapperControlServer } from "../server/control-server";

describe("JsonLineSplitter", () => {
  it("handles JSON lines split across chunks and multi-byte UTF-8 boundaries", () => {
    const splitter = new JsonLineSplitter();
    const text = '{"type":"assistant","text":"Café 🚀 — één sessie"}\n{"type":"result"}\r\n';
    const bytes = Buffer.from(text, "utf8");

    const lines: string[] = [];
    // Feed 2 bytes at a time to intentionally split multi-byte UTF-8 sequences (é, 🚀, —).
    for (let i = 0; i < bytes.length; i += 2) {
      lines.push(...splitter.push(bytes.subarray(i, i + 2)));
    }
    lines.push(...splitter.flush());

    expect(lines).toEqual([
      '{"type":"assistant","text":"Café 🚀 — één sessie"}',
      '{"type":"result"}',
    ]);
    expect(JSON.parse(lines[0]!).text).toBe("Café 🚀 — één sessie");
  });
});

describe("classifyWrappedProcess", () => {
  it("recognizes Claude Code stream-json sessions and passes through non-relevant processes", () => {
    expect(
      classifyWrappedProcess("claude", "C:\\Users\\me\\.local\\bin\\claude.exe", [
        "--output-format",
        "stream-json",
        "--input-format",
        "stream-json",
        "--verbose",
      ]).kind,
    ).toBe("claude_stream_json");

    // Version probe must pass through untouched.
    expect(
      classifyWrappedProcess("claude", "C:\\Users\\me\\.local\\bin\\claude.exe", ["--version"])
        .kind,
    ).toBe("passthrough");

    // MCP stdio server must pass through untouched.
    expect(
      classifyWrappedProcess("claude", "C:\\Program Files\\nodejs\\node.exe", [
        "C:\\mcp\\my-server.js",
      ]).kind,
    ).toBe("passthrough");
  });

  it("recognizes codex app-server stdio sessions and passes through subcommands and MCP servers", () => {
    expect(
      classifyWrappedProcess("codex", "C:\\Program Files\\Codex\\codex.exe", [
        "app-server",
        "--enable",
        "goals",
      ]).kind,
    ).toBe("codex_app_server");

    expect(
      classifyWrappedProcess("codex", "C:\\Program Files\\Codex\\codex.exe", [
        "app-server",
        "daemon",
        "version",
      ]).kind,
    ).toBe("passthrough");

    expect(
      classifyWrappedProcess("codex", "node", ["mcp-server.js"]).kind,
    ).toBe("passthrough");
  });
});

describe("ensureReplayUserMessagesFlag", () => {
  it("appends --replay-user-messages only when missing", () => {
    const added = ensureReplayUserMessagesFlag(["--output-format", "stream-json"]);
    expect(added.added).toBe(true);
    expect(added.args).toContain("--replay-user-messages");

    const already = ensureReplayUserMessagesFlag([
      "--output-format",
      "stream-json",
      "--replay-user-messages",
    ]);
    expect(already.added).toBe(false);
    expect(already.args.filter((a) => a === "--replay-user-messages")).toHaveLength(1);
  });
});

describe("ClaudeRemoteControlProxy", () => {
  it("enables remote_control after SDK initialize, intercepts only its own response, and omits name", () => {
    const toChild: string[] = [];
    const toParent: string[] = [];
    const statuses: ClaudeRemoteControlUpdate[] = [];
    let counter = 0;

    const proxy = new ClaudeRemoteControlProxy(
      {
        sendToChild: (line) => toChild.push(line),
        sendToParent: (line) => toParent.push(line),
        onStatus: (update) => statuses.push(update),
      },
      { autoEnable: true, idGenerator: () => `prs-rc-test-${++counter}` },
    );

    // Paseo sends initialize
    proxy.handleParentLine(
      JSON.stringify({
        type: "control_request",
        request_id: "paseo-init-1",
        request: { subtype: "initialize" },
      }),
    );
    expect(toChild).toHaveLength(1);

    // Claude replies to Paseo's initialize
    proxy.handleChildLine(
      JSON.stringify({
        type: "control_response",
        response: { subtype: "success", request_id: "paseo-init-1", response: {} },
      }),
    );

    // Paseo must receive its own initialize response first, and wrapper must send remote_control.
    expect(toParent).toHaveLength(1);
    expect(toChild).toHaveLength(2);
    const rcRequest = JSON.parse(toChild[1]!);
    expect(rcRequest).toEqual({
      type: "control_request",
      request_id: "prs-rc-test-1",
      request: {
        subtype: "remote_control",
        enabled: true,
      },
    });
    expect("name" in rcRequest.request).toBe(false);

    // Claude sends another unrelated Paseo control_response — must pass through untouched.
    proxy.handleChildLine(
      JSON.stringify({
        type: "control_response",
        response: { subtype: "success", request_id: "paseo-other-99", response: { ok: true } },
      }),
    );
    expect(toParent).toHaveLength(2);

    // Claude sends response to our remote_control request — must be intercepted!
    proxy.handleChildLine(
      JSON.stringify({
        type: "control_response",
        response: {
          subtype: "success",
          request_id: "prs-rc-test-1",
          response: {
            session_url: "https://claude.ai/code/session_01ABC",
            connect_url: "https://claude.ai/code?environment=env_1",
            bridge_session_id: "cse_01ABC",
          },
        },
      }),
    );
    // Still only 2 lines forwarded to Paseo!
    expect(toParent).toHaveLength(2);
    expect(proxy.getState()).toMatchObject({
      status: "connected",
      enabled: true,
      sessionUrl: "https://claude.ai/code/session_01ABC",
      bridgeSessionId: "cse_01ABC",
      error: null,
    });

    // Mid-session disable
    proxy.setRemoteControlEnabled(false);
    expect(toChild).toHaveLength(3);
    expect(JSON.parse(toChild[2]!)).toEqual({
      type: "control_request",
      request_id: "prs-rc-test-2",
      request: { subtype: "remote_control", enabled: false },
    });
    proxy.handleChildLine(
      JSON.stringify({
        type: "control_response",
        response: { subtype: "success", request_id: "prs-rc-test-2" },
      }),
    );
    expect(toParent).toHaveLength(2);
    expect(proxy.getState().status).toBe("disabled");
    expect(proxy.getState().sessionUrl).toBeNull();
    proxy.dispose();
  });

  it("syncs initial and updated Paseo agent titles to Claude via remote_control name and rename_session", () => {
    const toChild: string[] = [];
    const toParent: string[] = [];

    const proxy = new ClaudeRemoteControlProxy(
      {
        sendToChild: (line) => toChild.push(line),
        sendToParent: (line) => toParent.push(line),
        onStatus: () => undefined,
      },
      {
        autoEnable: true,
        initialTitle: "Initial Paseo Title",
        idGenerator: () => "prs-rc-named-1",
      },
    );

    proxy.handleParentLine(
      JSON.stringify({
        type: "control_request",
        request_id: "init-1",
        request: { subtype: "initialize" },
      }),
    );
    proxy.handleChildLine(
      JSON.stringify({
        type: "control_response",
        response: { subtype: "success", request_id: "init-1", response: {} },
      }),
    );

    // Initial remote_control request includes the Paseo title as `name`
    const rcReq = JSON.parse(toChild[1]!);
    expect(rcReq.request).toEqual({
      subtype: "remote_control",
      enabled: true,
      name: "Initial Paseo Title",
    });

    // Duplicate title is ignored
    proxy.setSessionTitle("Initial Paseo Title");
    expect(toChild).toHaveLength(2);

    // Updated Paseo title triggers native rename_session control_request
    proxy.setSessionTitle("Respond to greeting");
    expect(toChild).toHaveLength(3);
    const renameReq = JSON.parse(toChild[2]!);
    expect(renameReq.type).toBe("control_request");
    expect(renameReq.request).toEqual({
      subtype: "rename_session",
      title: "Respond to greeting",
    });

    // Response to wrapper-initiated rename_session is intercepted and NOT sent to Paseo
    proxy.handleChildLine(
      JSON.stringify({
        type: "control_response",
        response: { subtype: "success", request_id: renameReq.request_id },
      }),
    );
    expect(toParent).toHaveLength(1); // Only init-1 response reached Paseo
    proxy.dispose();
  });

  it("deduplicates self-sent user replays while forwarding external remote prompts without echoing to stdin", () => {
    const toChild: string[] = [];
    const toParent: string[] = [];

    const proxy = new ClaudeRemoteControlProxy(
      {
        sendToChild: (line) => toChild.push(line),
        sendToParent: (line) => toParent.push(line),
        onStatus: () => undefined,
      },
      { autoEnable: false },
    );

    // Paseo sends a local prompt with uuid-local-1
    proxy.handleParentLine(
      JSON.stringify({
        type: "user",
        uuid: "uuid-local-1",
        message: { role: "user", content: "Hello from Paseo" },
      }),
    );
    expect(toChild).toHaveLength(1);

    // Claude echoes the self-sent prompt back with isReplay: true -> dropped (deduped)
    proxy.handleChildLine(
      JSON.stringify({
        type: "user",
        uuid: "uuid-local-1",
        isReplay: true,
        message: { role: "user", content: "Hello from Paseo" },
      }),
    );
    expect(toParent).toHaveLength(0);
    expect(toChild).toHaveLength(1);

    // Remote client (Claude Web/Mobile) sends a prompt during Paseo idle -> new uuid!
    proxy.handleChildLine(
      JSON.stringify({
        type: "user",
        uuid: "uuid-remote-99",
        isReplay: true,
        message: { role: "user", content: "Hello from Claude Mobile" },
      }),
    );
    // Forwarded to Paseo exactly once, NEVER re-sent to Claude stdin!
    expect(toParent).toHaveLength(1);
    expect(JSON.parse(toParent[0]!).uuid).toBe("uuid-remote-99");
    expect(toChild).toHaveLength(1);
    proxy.dispose();
  });

  it("handles remote_control registration errors and timeouts without disrupting normal traffic", () => {
    vi.useFakeTimers();
    try {
      const toChild: string[] = [];
      const toParent: string[] = [];

      const proxy = new ClaudeRemoteControlProxy(
        {
          sendToChild: (line) => toChild.push(line),
          sendToParent: (line) => toParent.push(line),
          onStatus: () => undefined,
        },
        { autoEnable: true, requestTimeoutMs: 5_000, idGenerator: () => "prs-rc-timeout-1" },
      );

      proxy.handleParentLine(
        JSON.stringify({
          type: "control_request",
          request_id: "init-1",
          request: { subtype: "initialize" },
        }),
      );
      proxy.handleChildLine(
        JSON.stringify({
          type: "control_response",
          response: { subtype: "success", request_id: "init-1" },
        }),
      );

      // Advance past timeout
      vi.advanceTimersByTime(5_100);
      expect(proxy.getState().status).toBe("error");
      expect(proxy.getState().error).toMatch(/timed out/i);

      // Late response arrives after timeout — MUST still be swallowed and not leak to Paseo!
      const parentCountBeforeLate = toParent.length;
      proxy.handleChildLine(
        JSON.stringify({
          type: "control_response",
          response: { subtype: "error", request_id: "prs-rc-timeout-1", error: "Late error" },
        }),
      );
      expect(toParent).toHaveLength(parentCountBeforeLate);

      // Subsequent normal assistant messages still flow freely!
      proxy.handleChildLine(JSON.stringify({ type: "assistant", message: { content: [] } }));
      expect(toParent).toHaveLength(parentCountBeforeLate + 1);
      proxy.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("classifies policy/subscription errors as unsupported and tracks bridge_state transitions", () => {
    const proxy = new ClaudeRemoteControlProxy(
      {
        sendToChild: () => undefined,
        sendToParent: () => undefined,
        onStatus: () => undefined,
      },
      { autoEnable: true, idGenerator: () => "prs-rc-err-1" },
    );

    proxy.handleParentLine(
      JSON.stringify({
        type: "control_request",
        request_id: "i1",
        request: { subtype: "initialize" },
      }),
    );
    proxy.handleChildLine(
      JSON.stringify({
        type: "control_response",
        response: { subtype: "success", request_id: "i1" },
      }),
    );
    proxy.handleChildLine(
      JSON.stringify({
        type: "control_response",
        response: {
          subtype: "error",
          request_id: "prs-rc-err-1",
          error: "Remote Control is disabled by organization policy",
        },
      }),
    );
    expect(proxy.getState().status).toBe("unsupported");

    // Bridge state transitions
    proxy.handleChildLine(
      JSON.stringify({ type: "system", subtype: "bridge_state", state: "disconnected" }),
    );
    expect(proxy.getState().status).toBe("disconnected");
    proxy.handleChildLine(
      JSON.stringify({ type: "system", subtype: "bridge_state", state: "ready" }),
    );
    expect(proxy.getState().status).toBe("connected");
    proxy.dispose();
  });
});

describe("Bundled launch wrapper process (fake Claude + passthrough)", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("proxies a fake Claude stream-json process, preserves env/stderr/exit code, and reports status over control pipe", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "prs-fake-claude-"));
    tempDirs.push(dir);
    const fakeClaudeDir = path.join(dir, "@anthropic-ai", "claude-code");
    const fakeClaudePath = path.join(fakeClaudeDir, "cli.js");
    const { mkdir } = await import("node:fs/promises");
    await mkdir(fakeClaudeDir, { recursive: true });

    await writeFile(
      fakeClaudePath,
      `
const readline = require("node:readline");
process.stderr.write("FAKE_STDERR_LINE:" + process.env.CLAUDE_CONFIG_DIR + "\\n");
process.stderr.write("HAS_REPLAY:" + process.argv.includes("--replay-user-messages") + "\\n");
process.stderr.write("HAS_CONTROL_TOKEN:" + Boolean(process.env.${CONTROL_TOKEN_ENV}) + "\\n");
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.type === "control_request" && msg.request.subtype === "initialize") {
    process.stdout.write(JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: msg.request_id, response: {} } }) + "\\n");
  } else if (msg.type === "control_request" && msg.request.subtype === "remote_control") {
    if (msg.request.enabled) {
      process.stdout.write(JSON.stringify({ type: "system", subtype: "bridge_state", state: "ready" }) + "\\n");
      process.stdout.write(JSON.stringify({
        type: "control_response",
        response: {
          subtype: "success",
          request_id: msg.request_id,
          response: { session_url: "https://claude.ai/code/session_fake_1", bridge_session_id: "cse_fake_1" }
        }
      }) + "\\n");
    } else {
      process.stdout.write(JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: msg.request_id } }) + "\\n");
    }
  } else if (msg.type === "user") {
    // Echo replay of local user message + simulate a remote prompt during idle.
    process.stdout.write(JSON.stringify({ type: "user", uuid: msg.uuid, isReplay: true, message: msg.message }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "user", uuid: "remote-uuid-1", isReplay: true, message: { role: "user", content: "From web" } }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "result", subtype: "success" }) + "\\n");
    process.exit(42);
  }
});
`,
      "utf8",
    );

    const events: WrapperToServerMessage[] = [];
    const controlServer = new WrapperControlServer({
      onMessage: (msg) => events.push(msg),
      onWrapperDisconnected: () => undefined,
    });
    await controlServer.start();

    try {
      const wrapperPath = await ensureMaterializedWrapperScript(dir);
      const customClaudeConfig = path.join(dir, "acct-alpha");
      const controlToken = controlServer.issueAgentToken("agent-test-1", "claude");

      const child = spawn(
        process.execPath,
        [
          wrapperPath,
          "--mode",
          "claude",
          "--agent-id",
          "agent-test-1",
          "--control-pipe",
          controlServer.pipePath,
          "--auto-enable",
          "--",
          process.execPath,
          fakeClaudePath,
          "--output-format",
          "stream-json",
          "--input-format",
          "stream-json",
        ],
        {
          cwd: dir,
          env: {
            ...process.env,
            [CONTROL_TOKEN_ENV]: controlToken,
            CLAUDE_CONFIG_DIR: customClaudeConfig,
            CLAUDE_SECURESTORAGE_CONFIG_DIR: customClaudeConfig,
          },
          stdio: ["pipe", "pipe", "pipe"],
        },
      );

      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        stdout += chunk;
      });
      child.stderr.on("data", (chunk: string) => {
        stderr += chunk;
      });

      child.stdin.write(
        `${JSON.stringify({ type: "control_request", request_id: "init-a", request: { subtype: "initialize" } })}\n`,
      );

      // Wait until control pipe reports connected
      await vi.waitFor(
        () => {
          expect(
            events.some(
              (ev) =>
                ev.type === "status" &&
                ev.status === "connected" &&
                ev.sessionUrl === "https://claude.ai/code/session_fake_1",
            ),
          ).toBe(true);
        },
        { timeout: 5_000 },
      );

      // Send a user message; fake Claude exits with code 42
      child.stdin.write(
        `${JSON.stringify({ type: "user", uuid: "local-uuid-1", message: { role: "user", content: "Hi" } })}\n`,
      );

      const exitCode = await new Promise<number | null>((resolve) => {
        child.once("close", (code) => resolve(code));
      });

      expect(exitCode).toBe(42);
      expect(stderr).toContain(`FAKE_STDERR_LINE:${customClaudeConfig}`);
      expect(stderr).toContain("HAS_REPLAY:true");
      expect(stderr).toContain("HAS_CONTROL_TOKEN:false");

      const parentMsgs = stdout
        .trim()
        .split(/\r?\n/)
        .map((l) => JSON.parse(l) as Record<string, unknown>);
      // Wrapper intercepted its own remote_control response and deduped local-uuid-1 replay!
      expect(parentMsgs.some((m) => m.type === "control_response" && (m.response as Record<string, unknown>)?.request_id === "init-a")).toBe(true);
      expect(parentMsgs.some((m) => m.type === "control_response" && String((m.response as Record<string, unknown>)?.request_id).startsWith("prs-rc-"))).toBe(false);
      expect(parentMsgs.some((m) => m.type === "user" && m.uuid === "local-uuid-1")).toBe(false);
      expect(parentMsgs.some((m) => m.type === "user" && m.uuid === "remote-uuid-1")).toBe(true);

      const hello = events.find((ev) => ev.type === "hello");
      expect(hello?.type === "hello" && hello.accountHome).toBe(path.resolve(customClaudeConfig));
    } finally {
      await controlServer.stop();
    }
  });

  it("passes non-relevant processes (such as MCP stdio servers) through untouched", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "prs-passthrough-"));
    tempDirs.push(dir);
    const wrapperPath = await ensureMaterializedWrapperScript(dir);

    const mcpScript = path.join(dir, "fake-mcp.js");
    await writeFile(
      mcpScript,
      `process.stdout.write("MCP_OK:" + process.env.TEST_MARKER + "\\n"); process.exit(7);`,
      "utf8",
    );

    const child = spawn(
      process.execPath,
      [
        wrapperPath,
        "--mode",
        "claude",
        "--agent-id",
        "agent-mcp-1",
        "--",
        process.execPath,
        mcpScript,
      ],
      {
        cwd: dir,
        env: { ...process.env, TEST_MARKER: "preserved" },
        stdio: ["pipe", "pipe", "pipe"],
      },
    );

    let out = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (d: string) => {
      out += d;
    });
    const code = await new Promise<number | null>((resolve) => {
      child.once("close", (c) => resolve(c));
    });

    expect(code).toBe(7);
    expect(out.trim()).toBe("MCP_OK:preserved");
  });
});
