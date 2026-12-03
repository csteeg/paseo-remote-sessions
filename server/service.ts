import os from "node:os";
import path from "node:path";
import type {
  PluginHookContext,
  PluginLaunchWrap,
  PluginSessionOpenRequest,
  PluginSettingsState,
} from "@getpaseo/plugin/server";
import {
  AGENT_METADATA_KEY,
  type AgentRemoteState,
  type CodexPairingStatus,
  type RemoteProvider,
  type RemoteSessionsSnapshot,
  type RemoteSessionStatus,
} from "../shared/model";
import {
  DEFAULT_REMOTE_SESSIONS_SETTINGS,
  type RemoteSessionsSettings,
} from "../shared/settings";
import {
  canonicalizeCodexHome,
  codexAccountKey,
  codexAccountLabel,
  CodexDaemonManager,
  defaultCodexHome,
  type CodexPairingResult,
} from "./codex-daemon";
import { WrapperControlServer } from "./control-server";
import {
  ensureMaterializedWrapperScript,
  resolveNodeExecutable,
} from "./node-runtime";
import { checkCodexLaunchCompatibility } from "./wrapper/codex-bridge";
import type {
  ServerToWrapperMessage,
  WrapperToServerMessage,
} from "./wrapper/protocol";

export interface RemoteSessionsServiceOptions {
  codexDaemon?: CodexDaemonManager;
  resolveNode?: typeof resolveNodeExecutable;
  materializeWrapper?: typeof ensureMaterializedWrapperScript;
}

const PROCESS_BOUND_ENV_KEYS_SET = new Set([
  "CODEX_EXEC_SERVER_URL",
  "OPENAI_API_KEY",
  "OPENAI_BASE_URL",
  "AZURE_OPENAI_API_KEY",
  "CODEX_API_KEY",
  "CODEX_ACCESS_TOKEN",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
]);

function defaultClaudeHome(): string {
  return path.resolve(path.join(os.homedir(), ".claude"));
}

function deriveClaudeAccountLabel(
  accountHome: string | null,
  metadata?: Readonly<Record<string, unknown>>,
): string | null {
  const zeroSubLabel = readZeroSubAccountLabel(metadata);
  if (zeroSubLabel) return zeroSubLabel;
  if (!accountHome) return null;
  const resolved = path.resolve(accountHome);
  const main = defaultClaudeHome();
  const same =
    process.platform === "win32"
      ? resolved.toLowerCase() === main.toLowerCase()
      : resolved === main;
  if (same) return "Default Claude (~/.claude)";
  return path.basename(resolved) || resolved;
}

function readZeroSubAccountLabel(metadata?: Readonly<Record<string, unknown>>): string | null {
  if (!metadata) return null;
  const account = metadata["zerosub.account"];
  if (typeof account === "string" && account.trim()) return account.trim();
  if (account && typeof account === "object" && !Array.isArray(account)) {
    const record = account as Record<string, unknown>;
    if (typeof record.label === "string" && record.label.trim()) return record.label.trim();
    if (typeof record.email === "string" && record.email.trim()) return record.email.trim();
    if (typeof record.id === "string" && record.id.trim()) return record.id.trim();
  }
  return null;
}

function looksLikeZeroSubHome(homePath: string | null | undefined): boolean {
  if (!homePath) return false;
  const normalized = homePath.replace(/\\/g, "/").toLowerCase();
  return normalized.includes("/zerosub/homes/") || normalized.includes("/.zerosub/");
}

function toCodexPairingStatus(
  status: RemoteSessionStatus,
  running: boolean,
  remoteControlStatus: string | null,
): CodexPairingStatus {
  if (status === "unsupported") return "unsupported";
  if (status === "error") return "error";
  if (!running) return "not_running";
  if (remoteControlStatus === "connected" || status === "connected") return "connected";
  if (remoteControlStatus === "connecting" || status === "connecting") return "connecting";
  if (remoteControlStatus === "disabled" || status === "disabled") return "disabled";
  return "ready";
}

export class RemoteSessionsService {
  private settings: RemoteSessionsSettings = { ...DEFAULT_REMOTE_SESSIONS_SETTINGS };
  private readonly agents = new Map<string, AgentRemoteState>();
  private readonly claudeAgentOverrides = new Map<string, boolean>();
  private readonly agentMetadataCache = new Map<string, Record<string, unknown>>();
  private readonly agentTitles = new Map<string, string>();
  private readonly listeners = new Set<() => void>();

  private readonly controlServer: WrapperControlServer;
  private readonly codexDaemon: CodexDaemonManager;
  private readonly resolveNodeFn: typeof resolveNodeExecutable;
  private readonly materializeWrapperFn: typeof ensureMaterializedWrapperScript;

  private nodePath: string | null = null;
  private nodeError: string | null = null;
  private wrapperScriptPath: string | null = null;
  private zeroSubDetected = false;
  private paseo: PluginHookContext["paseo"] | null = null;
  private attachedPaseo: PluginHookContext["paseo"] | null = null;
  private agentUpdateUnsub: (() => void) | null = null;
  private agentListSubscriptionRelease: (() => Promise<void> | void) | null = null;
  private startPromise: Promise<void> | null = null;

  constructor(options: RemoteSessionsServiceOptions = {}) {
    this.resolveNodeFn = options.resolveNode ?? resolveNodeExecutable;
    this.materializeWrapperFn = options.materializeWrapper ?? ensureMaterializedWrapperScript;
    this.codexDaemon =
      options.codexDaemon ??
      new CodexDaemonManager({
        onChange: () => this.notifyListeners(),
        onLog: (level, message) => this.log(level, `[Codex] ${message}`),
      });
    this.controlServer = new WrapperControlServer({
      onMessage: (message, reply) => {
        void this.handleWrapperMessage(message, reply).catch((error: unknown) => {
          this.log(
            "error",
            `Error handling wrapper message (${message.type}): ${error instanceof Error ? error.message : String(error)}`,
          );
        });
      },
      onWrapperDisconnected: (agentId) => {
        this.handleWrapperDisconnected(agentId);
      },
    });
  }

  async start(): Promise<void> {
    if (!this.startPromise) {
      this.startPromise = this.startInner();
    }
    await this.startPromise;
  }

  private async startInner(): Promise<void> {
    const [nodeRes, wrapperPath] = await Promise.all([
      this.resolveNodeFn(),
      this.materializeWrapperFn(),
    ]);
    this.nodePath = nodeRes.nodePath;
    this.nodeError = nodeRes.error;
    this.wrapperScriptPath = wrapperPath;
    if (this.nodeError) {
      this.log("warn", this.nodeError);
    }
    await this.controlServer.start();
    this.notifyListeners();
  }

  async stop(): Promise<void> {
    this.detachPaseoTitleWatcher();
    await this.controlServer.stop();
  }

  attachPaseo(paseo: PluginHookContext["paseo"]): void {
    this.paseo = paseo;
    if (this.attachedPaseo === paseo) return;
    this.detachPaseoTitleWatcher();
    this.attachedPaseo = paseo;

    try {
      this.agentUpdateUnsub = paseo.agents.subscribe((update) => {
        if (update.kind === "upsert") {
          this.onAgentTitleObserved(update.agent.id, update.agent.title ?? null);
        }
      });
    } catch {
      this.agentUpdateUnsub = null;
    }

    // Request the daemon to stream live agent_update events (including async title generation & renames).
    void paseo.agents
      .list({ subscribe: {} })
      .then((result) => {
        if (this.attachedPaseo !== paseo) {
          void result.subscription.release();
          return;
        }
        for (const entry of result.entries) {
          if (entry.agent.title) {
            this.onAgentTitleObserved(entry.agent.id, entry.agent.title);
          }
        }
        this.agentListSubscriptionRelease = () => result.subscription.release();
      })
      .catch(() => undefined);
  }

  onAgentTitleObserved(
    agentId: string,
    rawTitle: string | null | undefined,
    context?: Pick<PluginHookContext, "paseo">,
  ): void {
    if (context?.paseo) {
      this.attachPaseo(context.paseo);
    }
    const title = typeof rawTitle === "string" ? rawTitle.trim() : "";
    if (!title) return;
    if (this.agentTitles.get(agentId) === title) return;
    this.agentTitles.set(agentId, title);
    if (this.controlServer.hasConnectedAgent(agentId)) {
      this.controlServer.sendToAgent(agentId, {
        type: "rename_session",
        title,
      });
    }
  }

  private detachPaseoTitleWatcher(): void {
    this.attachedPaseo = null;
    try {
      this.agentUpdateUnsub?.();
    } catch {
      // ignore
    }
    this.agentUpdateUnsub = null;
    try {
      void this.agentListSubscriptionRelease?.();
    } catch {
      // ignore
    }
    this.agentListSubscriptionRelease = null;
  }

  getControlPipePath(): string {
    return this.controlServer.pipePath;
  }

  applySettings(state: PluginSettingsState<typeof import("../shared/settings").RemoteSessionsSettingsSchema>): void {
    if (state.status !== "ready") return;
    this.settings = { ...state.values };
    this.notifyListeners();
  }

  setSettingsForTest(settings: Partial<RemoteSessionsSettings>): void {
    this.settings = { ...this.settings, ...settings };
    this.notifyListeners();
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  getSnapshot(): RemoteSessionsSnapshot {
    const agentsRecord: Record<string, AgentRemoteState> = {};
    for (const [id, state] of this.agents.entries()) {
      agentsRecord[id] = { ...state };
    }
    return {
      settings: { ...this.settings },
      agents: agentsRecord,
      codexDaemons: this.codexDaemon.snapshot(),
      zeroSubDetected: this.zeroSubDetected,
      nodeAvailable: Boolean(this.nodePath),
      nodeError: this.nodeError,
    };
  }

  /**
   * `agent.open.before` lifecycle hook.
   *
   * - Skips non-Claude/non-Codex providers, history-only opens, and background agents.
   * - Never overwrites an existing launch wrap registered by another plugin.
   * - Leaves Paseo completely untouched when Remote Control / shared daemon is disabled.
   */
  async onAgentOpenBefore(
    request: PluginSessionOpenRequest,
    context?: Pick<PluginHookContext, "paseo">,
  ): Promise<PluginSessionOpenRequest | undefined> {
    if (context?.paseo) {
      this.attachPaseo(context.paseo);
    }

    if (request.title && request.title.trim().length > 0) {
      this.agentTitles.set(request.agentId, request.title.trim());
    }

    if (request.provider !== "claude" && request.provider !== "codex") {
      return undefined;
    }

    if (request.metadata && typeof request.metadata === "object") {
      this.agentMetadataCache.set(request.agentId, { ...request.metadata });
      if ("zerosub.account" in request.metadata || "zerosub.agent" in request.metadata) {
        this.zeroSubDetected = true;
      }
    }
    if (
      looksLikeZeroSubHome(request.env?.CLAUDE_CONFIG_DIR) ||
      looksLikeZeroSubHome(request.env?.CODEX_HOME)
    ) {
      this.zeroSubDetected = true;
    }

    // Never activate Remote Control on history-only opens or background agents.
    if (request.purpose !== "interactive" || request.background === true) {
      return undefined;
    }

    const isClaude = request.provider === "claude";
    const isCodex = request.provider === "codex";

    if (isClaude && !this.settings.claudeRemoteControlEnabled) {
      return undefined;
    }
    if (
      isCodex &&
      !this.settings.codexSharedDaemonEnabled &&
      !this.settings.codexRemoteControlEnabled
    ) {
      return undefined;
    }

    await this.start();

    if (!this.nodePath || !this.wrapperScriptPath) {
      this.setAgentState(
        this.createBaseAgentState(request.agentId, request.provider, {
          workspaceId: request.workspaceId ?? null,
          status: "unsupported",
          enabled: false,
          canToggle: false,
          error:
            this.nodeError ??
            "Node.js runtime unavailable for launch wrapper.",
        }),
      );
      return undefined;
    }

    const wrap = this.buildLaunchWrap(request.agentId, request.provider);

    // Paseo allows at most one distinct launch wrap per open. Never silently overwrite
    // another plugin's wrap.
    if (request.wrap && !wrapsEqual(request.wrap, wrap)) {
      const warning =
        "Another plugin already registered a launch wrap for this agent; Remote Sessions will not overwrite it.";
      this.log("warn", `[${request.agentId}] ${warning}`);
      this.setAgentState(
        this.createBaseAgentState(request.agentId, request.provider, {
          workspaceId: request.workspaceId ?? null,
          status: "unsupported",
          enabled: false,
          canToggle: false,
          error: warning,
        }),
      );
      return undefined;
    }

    const autoEnableClaude =
      isClaude &&
      (this.claudeAgentOverrides.get(request.agentId) ?? this.settings.claudeAutoEnable);

    const initialState = this.createBaseAgentState(request.agentId, request.provider, {
      workspaceId: request.workspaceId ?? null,
      status: isClaude ? (autoEnableClaude ? "connecting" : "disabled") : "connecting",
      enabled: isClaude ? autoEnableClaude : true,
      canToggle: isClaude,
      accountLabel: isClaude
        ? deriveClaudeAccountLabel(request.env?.CLAUDE_CONFIG_DIR ?? null, request.metadata)
        : request.env?.CODEX_HOME
          ? codexAccountLabel(path.resolve(request.env.CODEX_HOME))
          : codexAccountLabel(defaultCodexHome()),
      accountHome: isClaude
        ? request.env?.CLAUDE_CONFIG_DIR
          ? path.resolve(request.env.CLAUDE_CONFIG_DIR)
          : defaultClaudeHome()
        : request.env?.CODEX_HOME
          ? path.resolve(request.env.CODEX_HOME)
          : defaultCodexHome(),
    });
    this.setAgentState(initialState);

    return {
      ...request,
      wrap,
    };
  }

  onAgentClosed(agentId: string): void {
    this.codexDaemon.detachAgent(agentId);
    const existing = this.agents.get(agentId);
    if (!existing) return;
    this.setAgentState({
      ...existing,
      status: existing.enabled ? "disconnected" : "disabled",
      enabled: false,
      canToggle: false,
      codexSharedDaemonActive: false,
      updatedAt: new Date().toISOString(),
    });
  }

  onAgentArchived(agentId: string): void {
    this.codexDaemon.detachAgent(agentId);
    this.claudeAgentOverrides.delete(agentId);
    this.agentMetadataCache.delete(agentId);
    this.agentTitles.delete(agentId);
    if (this.agents.delete(agentId)) {
      this.notifyListeners();
    }
  }

  async setAgentRemoteControl(
    agentId: string,
    enabled: boolean,
    paseo?: PluginHookContext["paseo"],
  ): Promise<{ ok: boolean; state: AgentRemoteState | null; message: string | null }> {
    if (paseo) this.paseo = paseo;
    const existing = this.agents.get(agentId);

    if (existing?.provider === "codex") {
      return {
        ok: false,
        state: existing,
        message:
          "Codex Remote Control is controlled at the shared daemon level via plugin settings.",
      };
    }

    if (enabled && !this.settings.claudeRemoteControlEnabled) {
      return {
        ok: false,
        state: existing ?? null,
        message: "Enable 'Remote Control for Claude' in Remote Sessions settings first.",
      };
    }

    this.claudeAgentOverrides.set(agentId, enabled);

    if (this.controlServer.hasConnectedAgent(agentId)) {
      const sent = this.controlServer.sendToAgent(agentId, {
        type: "set_remote_control",
        enabled,
      });
      if (sent) {
        if (existing) {
          this.setAgentState({
            ...existing,
            status: enabled ? "connecting" : "disabled",
            enabled,
            error: null,
            updatedAt: new Date().toISOString(),
          });
        }
        return {
          ok: true,
          state: this.agents.get(agentId) ?? null,
          message: enabled
            ? "Requested Claude Remote Control activation on the live session."
            : "Requested Claude Remote Control deactivation on the live session.",
        };
      }
    }

    // If the agent is currently open without our launch wrapper attached, ask Paseo to reload it
    // only when idle or let the user know it will apply on next reopen.
    if (this.paseo) {
      try {
        const refreshed = await this.paseo.agents.ref(agentId).refresh();
        const agent = refreshed?.agent;
        if (agent && agent.provider === "claude") {
          if (agent.status === "idle" || agent.status === "error") {
            await this.paseo.agents.ref(agentId).reload();
            return {
              ok: true,
              state: this.agents.get(agentId) ?? null,
              message: enabled
                ? "Reloaded idle Claude session to attach Remote Control."
                : "Reloaded idle Claude session with Remote Control disabled.",
            };
          }
          return {
            ok: true,
            state: this.agents.get(agentId) ?? null,
            message:
              "Preference saved. Remote Control will apply automatically when this Claude session next reopens.",
          };
        }
      } catch {
        // fall through to saved preference message
      }
    }

    return {
      ok: true,
      state: this.agents.get(agentId) ?? null,
      message:
        "Preference saved. Remote Control will apply when the Claude process starts.",
    };
  }

  async startCodexPairing(input: {
    agentId?: string;
    accountHome?: string;
  }): Promise<CodexPairingResult & { accountLabel: string | null }> {
    let targetHome = input.accountHome?.trim() || null;
    if (!targetHome && input.agentId) {
      targetHome = this.agents.get(input.agentId)?.accountHome ?? null;
    }
    const resolvedHome = targetHome ? path.resolve(targetHome) : defaultCodexHome();
    const label = codexAccountLabel(resolvedHome);
    const result = await this.codexDaemon.startPairing(resolvedHome);
    return { ...result, accountLabel: label };
  }

  async refreshState(agentId?: string): Promise<RemoteSessionsSnapshot> {
    if (agentId) {
      const existing = this.agents.get(agentId);
      if (existing?.provider === "codex" && existing.accountHome) {
        const daemon = await this.codexDaemon.probeDaemon(existing.accountHome);
        this.syncCodexAgentWithDaemon(agentId, daemon);
      }
    } else if (this.settings.codexSharedDaemonEnabled || this.settings.codexRemoteControlEnabled) {
      const homes = new Set<string>([defaultCodexHome()]);
      for (const agent of this.agents.values()) {
        if (agent.provider === "codex" && agent.accountHome) {
          homes.add(agent.accountHome);
        }
      }
      await Promise.all(
        [...homes].map((home) => this.codexDaemon.probeDaemon(home).catch(() => undefined)),
      );
    }
    return this.getSnapshot();
  }

  private buildLaunchWrap(agentId: string, provider: RemoteProvider): PluginLaunchWrap {
    const args: string[] = [
      this.wrapperScriptPath!,
      "--mode",
      provider,
      "--agent-id",
      agentId,
      "--control-pipe",
      this.controlServer.pipePath,
    ];
    if (provider === "claude") {
      const autoEnable =
        this.claudeAgentOverrides.get(agentId) ?? this.settings.claudeAutoEnable;
      if (autoEnable) args.push("--auto-enable");
    }
    if (this.settings.diagnosticLogging) {
      args.push("--diagnostic");
    }
    args.push("--");
    return [this.nodePath!, ...args];
  }

  private async handleWrapperMessage(
    message: WrapperToServerMessage,
    reply: (response: ServerToWrapperMessage) => void,
  ): Promise<void> {
    if (message.type === "log") {
      this.log(message.level, `[${message.agentId}] ${message.message}`);
      return;
    }

    if (message.type === "hello") {
      if (looksLikeZeroSubHome(message.accountHome)) {
        this.zeroSubDetected = true;
      }
      const prev = this.agents.get(message.agentId);
      const metadata = this.agentMetadataCache.get(message.agentId);
      const accountLabel =
        message.provider === "claude"
          ? deriveClaudeAccountLabel(message.accountHome, metadata)
          : message.accountHome
            ? codexAccountLabel(message.accountHome)
            : null;
      const next = this.createBaseAgentState(message.agentId, message.provider, {
        ...prev,
        accountHome: message.accountHome,
        accountLabel,
        canToggle: message.provider === "claude",
      });
      this.setAgentState(next);

      const knownTitle = this.agentTitles.get(message.agentId);
      if (knownTitle) {
        reply({ type: "rename_session", title: knownTitle });
      }
      return;
    }

    if (message.type === "status") {
      const prev =
        this.agents.get(message.agentId) ??
        this.createBaseAgentState(message.agentId, message.provider);
      const next: AgentRemoteState = {
        ...prev,
        status: message.status,
        enabled: message.enabled,
        canToggle: message.provider === "claude" && this.controlServer.hasConnectedAgent(message.agentId),
        sessionUrl: message.sessionUrl !== undefined ? message.sessionUrl : prev.sessionUrl,
        connectUrl: message.connectUrl !== undefined ? message.connectUrl : prev.connectUrl,
        bridgeSessionId:
          message.bridgeSessionId !== undefined ? message.bridgeSessionId : prev.bridgeSessionId,
        codexSocketPath:
          message.codexSocketPath !== undefined ? message.codexSocketPath : prev.codexSocketPath,
        codexServerName:
          message.codexServerName !== undefined ? message.codexServerName : prev.codexServerName,
        codexEnvironmentId:
          message.codexEnvironmentId !== undefined
            ? message.codexEnvironmentId
            : prev.codexEnvironmentId,
        codexSharedDaemonActive:
          message.sharedDaemonActive !== undefined
            ? message.sharedDaemonActive
            : prev.codexSharedDaemonActive,
        pairingStatus:
          message.provider === "codex"
            ? toCodexPairingStatus(
                message.status,
                message.sharedDaemonActive ?? prev.codexSharedDaemonActive,
                null,
              )
            : null,
        error: message.error !== undefined ? message.error : null,
        updatedAt: new Date().toISOString(),
      };
      this.setAgentState(next);
      this.persistAgentMetadataFireAndForget(next);
      return;
    }

    if (message.type === "codex_prepare") {
      await this.handleCodexPrepare(message, reply);
      return;
    }

    if (message.type === "exit") {
      this.handleWrapperDisconnected(message.agentId);
    }
  }

  private async handleCodexPrepare(
    message: Extract<WrapperToServerMessage, { type: "codex_prepare" }>,
    reply: (response: ServerToWrapperMessage) => void,
  ): Promise<void> {
    const canonicalHome = await canonicalizeCodexHome(message.codexHome);
    if (looksLikeZeroSubHome(canonicalHome)) {
      this.zeroSubDetected = true;
    }

    // Check for per-launch process-bound env overrides that are NOT already in the daemon baseline.
    const extraProcessBoundKeys = message.processBoundEnvKeys.filter((key) => {
      if (!PROCESS_BOUND_ENV_KEYS_SET.has(key)) return false;
      const baseline = process.env[key];
      // Always refuse CODEX_EXEC_SERVER_URL, and refuse any per-account API/proxy keys
      // that the plugin/daemon baseline did not already have.
      if (key === "CODEX_EXEC_SERVER_URL") return true;
      return !baseline || baseline.trim().length === 0;
    });

    if (extraProcessBoundKeys.length > 0) {
      const reason = `Per-agent process-bound environment override (${extraProcessBoundKeys.join(", ")}) cannot be preserved by a shared Codex daemon; using dedicated app-server.`;
      this.log("warn", `[${message.agentId}] ${reason}`);
      reply({
        type: "codex_ready",
        requestId: message.requestId,
        socketPath: null,
        fallbackReason: reason,
      });
      return;
    }

    const compat = checkCodexLaunchCompatibility(message.args);
    if (!compat.compatible) {
      reply({
        type: "codex_ready",
        requestId: message.requestId,
        socketPath: null,
        fallbackReason: compat.reason,
      });
      return;
    }

    const daemonState = await this.codexDaemon.ensureDaemon({
      codexHome: canonicalHome,
      codexSqliteHome: message.codexSqliteHome,
      remoteControlEnabled: this.settings.codexRemoteControlEnabled,
    });

    if (!daemonState.running) {
      reply({
        type: "codex_ready",
        requestId: message.requestId,
        socketPath: null,
        fallbackReason:
          daemonState.error ?? "Shared Codex daemon could not be started for this account.",
      });
      return;
    }

    this.codexDaemon.attachAgent(daemonState.accountKey, message.agentId);
    this.syncCodexAgentWithDaemon(message.agentId, daemonState);

    reply({
      type: "codex_ready",
      requestId: message.requestId,
      socketPath: daemonState.socketPath,
      fallbackReason: null,
      serverName: daemonState.serverName,
      environmentId: daemonState.environmentId,
    });
  }

  private syncCodexAgentWithDaemon(
    agentId: string,
    daemon: ReturnType<CodexDaemonManager["getAccountState"]>,
  ): void {
    if (!daemon) return;
    const prev = this.agents.get(agentId) ?? this.createBaseAgentState(agentId, "codex");
    const next: AgentRemoteState = {
      ...prev,
      status: daemon.status,
      enabled: daemon.running,
      canToggle: false,
      accountLabel: daemon.accountLabel,
      accountHome: daemon.accountHome,
      codexSocketPath: daemon.socketPath,
      codexServerName: daemon.serverName,
      codexEnvironmentId: daemon.environmentId,
      codexSharedDaemonActive: daemon.running,
      pairingStatus: toCodexPairingStatus(
        daemon.status,
        daemon.running,
        daemon.remoteControlStatus,
      ),
      error: daemon.error,
      updatedAt: new Date().toISOString(),
    };
    this.setAgentState(next);
    this.persistAgentMetadataFireAndForget(next);
  }

  private handleWrapperDisconnected(agentId: string): void {
    this.codexDaemon.detachAgent(agentId);
    const prev = this.agents.get(agentId);
    if (!prev) return;
    if (prev.status === "disconnected" || prev.status === "disabled") return;
    this.setAgentState({
      ...prev,
      status: prev.enabled ? "disconnected" : "disabled",
      canToggle: false,
      codexSharedDaemonActive: false,
      updatedAt: new Date().toISOString(),
    });
  }

  private createBaseAgentState(
    agentId: string,
    provider: RemoteProvider,
    overrides: Partial<AgentRemoteState> = {},
  ): AgentRemoteState {
    return {
      agentId,
      workspaceId: null,
      provider,
      status: "disabled",
      enabled: false,
      canToggle: provider === "claude",
      sessionUrl: null,
      connectUrl: null,
      bridgeSessionId: null,
      accountLabel: null,
      accountHome: null,
      codexSocketPath: null,
      codexServerName: null,
      codexEnvironmentId: null,
      codexSharedDaemonActive: false,
      pairingStatus: provider === "codex" ? "unknown" : null,
      error: null,
      updatedAt: new Date().toISOString(),
      ...overrides,
    };
  }

  private setAgentState(state: AgentRemoteState): void {
    this.agents.set(state.agentId, state);
    this.notifyListeners();
  }

  private persistAgentMetadataFireAndForget(state: AgentRemoteState): void {
    if (!this.paseo) return;
    // Never await inside agent.open.before; keep metadata compact and non-sensitive.
    void this.paseo.agents
      .ref(state.agentId)
      .setMetadata({
        [AGENT_METADATA_KEY]: {
          provider: state.provider,
          status: state.status,
          enabled: state.enabled,
          sessionUrl: state.sessionUrl,
          accountLabel: state.accountLabel,
          codexSharedDaemonActive: state.codexSharedDaemonActive,
          updatedAt: state.updatedAt,
        },
      })
      .catch(() => undefined);
  }

  private notifyListeners(): void {
    for (const listener of this.listeners) {
      try {
        listener();
      } catch {
        // ignore listener errors
      }
    }
  }

  private log(level: "debug" | "info" | "warn" | "error", message: string): void {
    if (level === "debug" && !this.settings.diagnosticLogging) return;
    const prefix = "[RemoteSessions]";
    if (level === "error") console.error(prefix, message);
    else if (level === "warn") console.warn(prefix, message);
    else console.log(prefix, message);
  }
}

function wrapsEqual(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((value, idx) => value === b[idx]);
}

export function getCodexAccountKeyForTest(home: string): string {
  return codexAccountKey(path.resolve(home));
}
