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
  type RemoteImportSummary,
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
} from "./codex-daemon";
import { WrapperControlServer } from "./control-server";
import {
  ensureMaterializedWrapperScript,
  resolveNodeExecutable,
} from "./node-runtime";
import {
  claudeBridgeSessionUrl,
  defaultIsProcessAlive,
  defaultPaseoImportExecutor,
  discoverClaudeRemoteTranscripts,
  discoverCodexRemoteThreads,
  isExistingDirectory,
  readActiveClaudeSessionRecords,
  type ActiveClaudeSessionRecord,
  type CodexSocketConnector,
  type DiscoveredRemoteSession,
  type PaseoImportExecutor,
  type ProcessAliveChecker,
} from "./remote-session-importer";
import { checkCodexLaunchCompatibility } from "./wrapper/codex-bridge";
import {
  CONTROL_TOKEN_ENV,
  type ServerToWrapperMessage,
  type WrapperToServerMessage,
} from "./wrapper/protocol";

// Managed installs resolve the plugin SDK but not its transitive @getpaseo/client package.
type PaseoAgent = Awaited<ReturnType<PluginHookContext["paseo"]["agents"]["list"]>>["entries"][number]["agent"];

export interface RemoteSessionsServiceOptions {
  codexDaemon?: CodexDaemonManager;
  resolveNode?: typeof resolveNodeExecutable;
  materializeWrapper?: typeof ensureMaterializedWrapperScript;
  claudeHomes?: readonly string[];
  codexHomes?: readonly string[];
  isProcessAlive?: ProcessAliveChecker;
  importExecutor?: PaseoImportExecutor;
  codexSocketConnector?: CodexSocketConnector;
  autoImportIntervalMs?: number;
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

function normalizeRemoteProvider(rawProvider: string | null | undefined): RemoteProvider | null {
  if (!rawProvider) return null;
  const base = rawProvider.split("/")[0]?.trim().toLowerCase();
  if (base === "claude") return "claude";
  if (base === "codex") return "codex";
  return null;
}

function sessionHandleKey(provider: RemoteProvider, sessionId: string): string {
  return `${provider}\0${sessionId}`;
}

export class RemoteSessionsService {
  private settings: RemoteSessionsSettings = { ...DEFAULT_REMOTE_SESSIONS_SETTINGS };
  private readonly agents = new Map<string, AgentRemoteState>();
  private readonly claudeAgentOverrides = new Map<string, boolean>();
  private readonly agentMetadataCache = new Map<string, Record<string, unknown>>();
  private readonly agentTitles = new Map<string, string>();
  private readonly observedClaudeHomes = new Set<string>();
  private readonly observedCodexHomes = new Set<string>();
  private readonly settledImportHandles = new Set<string>();
  private readonly importingCandidatesByCwd = new Map<string, DiscoveredRemoteSession>();
  private readonly listeners = new Set<() => void>();

  private readonly controlServer: WrapperControlServer;
  private readonly codexDaemon: CodexDaemonManager;
  private readonly resolveNodeFn: typeof resolveNodeExecutable;
  private readonly materializeWrapperFn: typeof ensureMaterializedWrapperScript;
  private readonly configuredClaudeHomes: readonly string[] | null;
  private readonly configuredCodexHomes: readonly string[] | null;
  private readonly isProcessAliveFn: ProcessAliveChecker;
  private readonly importExecutorFn: PaseoImportExecutor;
  private readonly codexSocketConnectorFn?: CodexSocketConnector;
  private readonly autoImportIntervalMs: number;

  private lastImport: RemoteImportSummary = {
    lastImportAt: null,
    importedCount: 0,
    skippedActiveExternalCount: 0,
    error: null,
  };
  private nodePath: string | null = null;
  private nodeError: string | null = null;
  private wrapperScriptPath: string | null = null;
  private zeroSubDetected = false;
  private paseo: PluginHookContext["paseo"] | null = null;
  private attachedPaseo: PluginHookContext["paseo"] | null = null;
  private agentUpdateUnsub: (() => void) | null = null;
  private agentListSubscriptionRelease: (() => Promise<void> | void) | null = null;
  private autoImportTimer: ReturnType<typeof setInterval> | null = null;
  private importInflight: Promise<{
    ok: boolean;
    importedCount: number;
    skippedActiveExternalCount: number;
    importedAgentIds: string[];
    message: string | null;
    snapshot: RemoteSessionsSnapshot;
  }> | null = null;
  private startPromise: Promise<void> | null = null;

  constructor(options: RemoteSessionsServiceOptions = {}) {
    this.resolveNodeFn = options.resolveNode ?? resolveNodeExecutable;
    this.materializeWrapperFn = options.materializeWrapper ?? ensureMaterializedWrapperScript;
    this.configuredClaudeHomes = options.claudeHomes ?? null;
    this.configuredCodexHomes = options.codexHomes ?? null;
    this.isProcessAliveFn = options.isProcessAlive ?? defaultIsProcessAlive;
    this.importExecutorFn = options.importExecutor ?? defaultPaseoImportExecutor;
    this.codexSocketConnectorFn = options.codexSocketConnector;
    this.autoImportIntervalMs = options.autoImportIntervalMs ?? 20_000;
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
    this.stopAutoImportLoop();
    this.detachPaseoTitleWatcher();
    await this.controlServer.stop();
  }

  /**
   * Maps a provider id to the built-in provider it runs on. Custom providers declared in the
   * daemon config with `extends: "claude"` (for example a second Claude account with its own
   * CLAUDE_CONFIG_DIR) resolve to "claude".
   */
  private async resolveRemoteProvider(providerId: string): Promise<RemoteProvider | null> {
    if (providerId === "claude" || providerId === "codex") return providerId;
    if (!this.paseo) return null;
    try {
      const { config } = await this.paseo.config.get();
      const visited = new Set<string>();
      let current = providerId;
      while (!visited.has(current)) {
        visited.add(current);
        const entry = config.providers[current];
        if (!entry || !("extends" in entry) || typeof entry.extends !== "string") return null;
        if (entry.extends === "claude" || entry.extends === "codex") return entry.extends;
        current = entry.extends;
      }
    } catch (error) {
      this.log("warn", `Could not resolve provider "${providerId}": ${String(error)}`);
    }
    return null;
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
          void this.reconcilePaseoAgents([update.agent]).catch(() => undefined);
        }
      });
    } catch {
      this.agentUpdateUnsub = null;
    }

    // Request the daemon to stream live agent_update events (including async title generation & renames),
    // and hydrate Remote Control state for existing Paseo chats.
    void paseo.agents
      .list({ subscribe: {} })
      .then(async (result) => {
        if (this.attachedPaseo !== paseo) {
          void result.subscription.release();
          return;
        }
        const snapshots: PaseoAgent[] = [];
        for (const entry of result.entries) {
          snapshots.push(entry.agent);
          if (entry.agent.title) {
            this.onAgentTitleObserved(entry.agent.id, entry.agent.title);
          }
        }
        this.agentListSubscriptionRelease = () => result.subscription.release();
        await this.reconcilePaseoAgents(snapshots);
        if (this.settings.importRemoteSessions) {
          void this.importRemoteSessionsNow().catch(() => undefined);
        }
      })
      .catch(() => undefined);

    this.syncAutoImportLoop();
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
    const wasImporting = this.settings.importRemoteSessions;
    this.settings = { ...state.values };
    this.syncAutoImportLoop();
    if (!wasImporting && this.settings.importRemoteSessions && this.paseo) {
      void this.importRemoteSessionsNow().catch(() => undefined);
    }
    this.notifyListeners();
  }

  setSettingsForTest(settings: Partial<RemoteSessionsSettings>): void {
    const wasImporting = this.settings.importRemoteSessions;
    this.settings = { ...this.settings, ...settings };
    this.syncAutoImportLoop();
    if (!wasImporting && this.settings.importRemoteSessions && this.paseo) {
      void this.importRemoteSessionsNow().catch(() => undefined);
    }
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
      lastImport: { ...this.lastImport },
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

    const provider = await this.resolveRemoteProvider(request.provider);
    if (!provider) {
      return undefined;
    }

    if (request.metadata && typeof request.metadata === "object") {
      this.agentMetadataCache.set(request.agentId, { ...request.metadata });
      if ("zerosub.account" in request.metadata || "zerosub.agent" in request.metadata) {
        this.zeroSubDetected = true;
      }
    }
    if (request.env?.CLAUDE_CONFIG_DIR) {
      this.observedClaudeHomes.add(path.resolve(request.env.CLAUDE_CONFIG_DIR));
    }
    if (request.env?.CODEX_HOME) {
      this.observedCodexHomes.add(path.resolve(request.env.CODEX_HOME));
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

    const isClaude = provider === "claude";
    const isCodex = provider === "codex";
    const pendingImported =
      request.reason === "import"
        ? this.importingCandidatesByCwd.get(`${provider}\0${path.resolve(request.cwd)}`)
        : undefined;

    if (isClaude && !this.settings.claudeRemoteControlEnabled) {
      if (pendingImported) {
        this.setAgentState(
          this.createBaseAgentState(request.agentId, provider, {
            workspaceId: request.workspaceId ?? null,
            status: "disconnected",
            enabled: false,
            isRemoteSession: true,
            canToggle: false,
            bridgeSessionId: pendingImported.bridgeSessionId,
            sessionUrl: pendingImported.sessionUrl,
            accountHome: pendingImported.accountHome,
            accountLabel: deriveClaudeAccountLabel(pendingImported.accountHome, request.metadata),
          }),
        );
      }
      return undefined;
    }
    if (
      isCodex &&
      !this.settings.codexSharedDaemonEnabled &&
      !this.settings.codexRemoteControlEnabled
    ) {
      if (pendingImported) {
        this.setAgentState(
          this.createBaseAgentState(request.agentId, provider, {
            workspaceId: request.workspaceId ?? null,
            status: "disconnected",
            enabled: false,
            isRemoteSession: true,
            canToggle: false,
            accountHome: pendingImported.accountHome,
            accountLabel: codexAccountLabel(pendingImported.accountHome),
          }),
        );
      }
      return undefined;
    }

    await this.start();

    if (!this.nodePath || !this.wrapperScriptPath) {
      this.setAgentState(
        this.createBaseAgentState(request.agentId, provider, {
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

    if (isClaude && pendingImported && !this.claudeAgentOverrides.has(request.agentId)) {
      this.claudeAgentOverrides.set(request.agentId, true);
    }

    const wrap = this.buildLaunchWrap(request.agentId, provider);

    // Paseo allows at most one distinct launch wrap per open. Never silently overwrite
    // another plugin's wrap.
    if (request.wrap && !wrapsEqual(request.wrap, wrap)) {
      const warning =
        "Another plugin already registered a launch wrap for this agent; Remote Sessions will not overwrite it.";
      this.log("warn", `[${request.agentId}] ${warning}`);
      this.setAgentState(
        this.createBaseAgentState(request.agentId, provider, {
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
    const existing = this.agents.get(request.agentId);

    const initialState = this.createBaseAgentState(request.agentId, provider, {
      workspaceId: request.workspaceId ?? existing?.workspaceId ?? null,
      status: isClaude ? (autoEnableClaude ? "connecting" : "disabled") : "connecting",
      enabled: isClaude ? autoEnableClaude : true,
      isRemoteSession:
        Boolean(existing?.isRemoteSession) ||
        Boolean(pendingImported) ||
        (isClaude ? autoEnableClaude : this.settings.codexRemoteControlEnabled),
      canToggle: isClaude,
      bridgeSessionId: pendingImported?.bridgeSessionId ?? existing?.bridgeSessionId ?? null,
      sessionUrl: pendingImported?.sessionUrl ?? existing?.sessionUrl ?? null,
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

    const controlToken = this.controlServer.issueAgentToken(request.agentId, provider);
    return {
      ...request,
      env: {
        ...request.env,
        [CONTROL_TOKEN_ENV]: controlToken,
      },
      wrap,
    };
  }

  onAgentClosed(agentId: string): void {
    this.controlServer.revokeAgentToken(agentId);
    this.codexDaemon.detachAgent(agentId);
    const existing = this.agents.get(agentId);
    if (!existing) return;
    this.setAgentState({
      ...existing,
      status: existing.enabled || existing.isRemoteSession ? "disconnected" : "disabled",
      enabled: false,
      canToggle: false,
      codexSharedDaemonActive: false,
      updatedAt: new Date().toISOString(),
    });
  }

  onAgentArchived(agentId: string): void {
    this.controlServer.revokeAgentToken(agentId);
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
      const nextSessionUrl =
        message.sessionUrl !== undefined ? message.sessionUrl : prev.sessionUrl;
      const nextBridgeSessionId =
        message.bridgeSessionId !== undefined ? message.bridgeSessionId : prev.bridgeSessionId;
      const nextSharedActive =
        message.sharedDaemonActive !== undefined
          ? message.sharedDaemonActive
          : prev.codexSharedDaemonActive;
      const next: AgentRemoteState = {
        ...prev,
        status: message.status,
        enabled: message.enabled,
        isRemoteSession:
          prev.isRemoteSession ||
          message.status === "connected" ||
          Boolean(nextSessionUrl) ||
          Boolean(nextBridgeSessionId) ||
          (message.provider === "codex" &&
            nextSharedActive &&
            this.settings.codexRemoteControlEnabled),
        canToggle: message.provider === "claude" && this.controlServer.hasConnectedAgent(message.agentId),
        sessionUrl: nextSessionUrl,
        connectUrl: message.connectUrl !== undefined ? message.connectUrl : prev.connectUrl,
        bridgeSessionId: nextBridgeSessionId,
        codexSocketPath:
          message.codexSocketPath !== undefined ? message.codexSocketPath : prev.codexSocketPath,
        codexServerName:
          message.codexServerName !== undefined ? message.codexServerName : prev.codexServerName,
        codexEnvironmentId:
          message.codexEnvironmentId !== undefined
            ? message.codexEnvironmentId
            : prev.codexEnvironmentId,
        codexSharedDaemonActive: nextSharedActive,
        pairingStatus:
          message.provider === "codex"
            ? toCodexPairingStatus(message.status, nextSharedActive, null)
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
    if (typeof message.requestId !== "string" || message.requestId.length === 0) {
      return;
    }

    if (!this.settings.codexSharedDaemonEnabled && !this.settings.codexRemoteControlEnabled) {
      const reason = "Shared Codex daemon is disabled in Remote Sessions settings.";
      this.log("warn", `[${message.agentId}] Rejecting codex_prepare: ${reason}`);
      reply({
        type: "codex_ready",
        requestId: message.requestId,
        socketPath: null,
        fallbackReason: reason,
      });
      return;
    }

    if (
      typeof message.codexHome !== "string" ||
      message.codexHome.trim().length === 0 ||
      !Array.isArray(message.processBoundEnvKeys) ||
      !Array.isArray(message.args)
    ) {
      reply({
        type: "codex_ready",
        requestId: message.requestId,
        socketPath: null,
        fallbackReason: "Invalid Codex preparation request.",
      });
      return;
    }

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

    const daemonState = await this.codexDaemon.prepareSession({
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
      isRemoteSession:
        prev.isRemoteSession ||
        (daemon.running &&
          (this.settings.codexRemoteControlEnabled || daemon.remoteControlStatus === "connected")),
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
      status: prev.enabled || prev.isRemoteSession ? "disconnected" : "disabled",
      canToggle: false,
      codexSharedDaemonActive: false,
      updatedAt: new Date().toISOString(),
    });
  }

  private getClaudeHomes(): string[] {
    if (this.configuredClaudeHomes) {
      return [...new Set(this.configuredClaudeHomes.map((h) => path.resolve(h)))];
    }
    return [...new Set([defaultClaudeHome(), ...this.observedClaudeHomes])];
  }

  private getCodexHomes(): string[] {
    if (this.configuredCodexHomes) {
      return [...new Set(this.configuredCodexHomes.map((h) => path.resolve(h)))];
    }
    const homes = new Set<string>([defaultCodexHome(), ...this.observedCodexHomes]);
    for (const agent of this.agents.values()) {
      if (agent.provider === "codex" && agent.accountHome) {
        homes.add(path.resolve(agent.accountHome));
      }
    }
    return [...homes];
  }

  private syncAutoImportLoop(): void {
    if (!this.settings.importRemoteSessions) {
      this.stopAutoImportLoop();
      return;
    }
    if (this.autoImportTimer) return;
    this.autoImportTimer = setInterval(() => {
      if (this.settings.importRemoteSessions && this.paseo) {
        void this.importRemoteSessionsNow().catch(() => undefined);
      }
    }, this.autoImportIntervalMs);
    this.autoImportTimer.unref?.();
  }

  private stopAutoImportLoop(): void {
    if (this.autoImportTimer) {
      clearInterval(this.autoImportTimer);
      this.autoImportTimer = null;
    }
  }

  /**
   * Reconciles Paseo agent snapshots with persisted `AGENT_METADATA_KEY` and live
   * `<claudeHome>/sessions/*.json` bridge metadata so existing Paseo remote sessions
   * retain their Remote badge and `claude.ai/code` URL across reloads and restarts.
   */
  async reconcilePaseoAgents(
    agents: readonly PaseoAgent[],
    preloadedClaudeRecords?: readonly ActiveClaudeSessionRecord[],
  ): Promise<void> {
    if (agents.length === 0) return;

    const claudeRecords =
      preloadedClaudeRecords ??
      (await readActiveClaudeSessionRecords(this.getClaudeHomes(), this.isProcessAliveFn));
    const claudeBySessionId = new Map<string, ActiveClaudeSessionRecord>();
    for (const rec of claudeRecords) {
      claudeBySessionId.set(rec.sessionId, rec);
    }

    let changed = false;

    for (const agent of agents) {
      if (agent.archivedAt) {
        if (this.agents.delete(agent.id)) {
          changed = true;
        }
        continue;
      }

      const provider = normalizeRemoteProvider(agent.provider);
      if (!provider) continue;

      if (agent.metadata && typeof agent.metadata === "object") {
        this.agentMetadataCache.set(agent.id, { ...(agent.metadata as Record<string, unknown>) });
      }

      const prev = this.agents.get(agent.id);
      const workspaceId = agent.workspaceId ?? prev?.workspaceId ?? null;
      const wrapperConnected = this.controlServer.hasConnectedAgent(agent.id);

      // Keep workspaceId up to date on already-connected wrapper sessions without clobbering live state.
      if (wrapperConnected && prev) {
        if (workspaceId && prev.workspaceId !== workspaceId) {
          this.agents.set(agent.id, { ...prev, workspaceId });
          changed = true;
        }
        continue;
      }

      const sessionId = agent.persistence?.sessionId?.trim() || null;
      const liveClaude =
        provider === "claude" && sessionId ? claudeBySessionId.get(sessionId) : undefined;
      const savedMetaRaw = agent.metadata?.[AGENT_METADATA_KEY];
      const savedMeta =
        savedMetaRaw && typeof savedMetaRaw === "object" && !Array.isArray(savedMetaRaw)
          ? (savedMetaRaw as Record<string, unknown>)
          : null;

      const savedSessionUrl =
        typeof savedMeta?.sessionUrl === "string" && savedMeta.sessionUrl.trim()
          ? savedMeta.sessionUrl.trim()
          : null;
      const savedBridgeId =
        typeof savedMeta?.bridgeSessionId === "string" && savedMeta.bridgeSessionId.trim()
          ? savedMeta.bridgeSessionId.trim()
          : null;
      const savedIsRemote =
        savedMeta?.isRemoteSession === true ||
        Boolean(savedSessionUrl) ||
        Boolean(savedBridgeId) ||
        savedMeta?.status === "connected" ||
        (provider === "codex" && savedMeta?.codexSharedDaemonActive === true);

      const liveHasBridge = Boolean(
        liveClaude &&
          (liveClaude.bridgeSessionId || liveClaude.entrypoint === "remote-control"),
      );

      if (!liveHasBridge && !savedIsRemote && !prev?.isRemoteSession) {
        if (prev && workspaceId && prev.workspaceId !== workspaceId) {
          this.agents.set(agent.id, { ...prev, workspaceId });
          changed = true;
        }
        continue;
      }

      const bridgeSessionId =
        liveClaude?.bridgeSessionId ?? prev?.bridgeSessionId ?? savedBridgeId ?? null;
      const sessionUrl =
        liveClaude?.sessionUrl ??
        claudeBridgeSessionUrl(bridgeSessionId) ??
        prev?.sessionUrl ??
        savedSessionUrl ??
        null;

      let status: RemoteSessionStatus = "disconnected";
      let enabled = false;
      if (provider === "claude") {
        if (liveHasBridge && liveClaude?.alive && agent.status !== "closed") {
          status = "connected";
          enabled = true;
        } else if (prev?.status === "connecting") {
          status = "connecting";
          enabled = prev.enabled;
        }
      } else {
        const accountHome = prev?.accountHome ?? defaultCodexHome();
        const daemon = this.codexDaemon.getAccountState(codexAccountKey(accountHome));
        if (daemon?.running && agent.status !== "closed") {
          status = daemon.status;
          enabled = true;
        }
      }

      const next = this.createBaseAgentState(agent.id, provider, {
        ...prev,
        workspaceId,
        status,
        enabled,
        isRemoteSession: true,
        canToggle: provider === "claude" && wrapperConnected,
        bridgeSessionId,
        sessionUrl,
        accountHome:
          liveClaude?.accountHome ??
          prev?.accountHome ??
          (provider === "claude" ? defaultClaudeHome() : defaultCodexHome()),
        accountLabel:
          prev?.accountLabel ??
          (typeof savedMeta?.accountLabel === "string" ? savedMeta.accountLabel : null) ??
          (provider === "claude"
            ? deriveClaudeAccountLabel(
                liveClaude?.accountHome ?? defaultClaudeHome(),
                this.agentMetadataCache.get(agent.id),
              )
            : codexAccountLabel(defaultCodexHome())),
        updatedAt: new Date().toISOString(),
      });

      const changedMeaningfully =
        !prev ||
        prev.workspaceId !== next.workspaceId ||
        prev.status !== next.status ||
        prev.enabled !== next.enabled ||
        prev.isRemoteSession !== next.isRemoteSession ||
        prev.sessionUrl !== next.sessionUrl ||
        prev.bridgeSessionId !== next.bridgeSessionId;

      if (changedMeaningfully) {
        this.agents.set(agent.id, next);
        changed = true;
      }
    }

    if (changed) {
      this.notifyListeners();
    }
  }

  /**
   * Discovers existing Claude and Codex remote sessions on this host and imports
   * any unimported sessions into Paseo as normal chats with the Remote icon badge.
   */
  async importRemoteSessionsNow(paseo?: PluginHookContext["paseo"]): Promise<{
    ok: boolean;
    importedCount: number;
    skippedActiveExternalCount: number;
    importedAgentIds: string[];
    message: string | null;
    snapshot: RemoteSessionsSnapshot;
  }> {
    if (paseo) {
      this.attachPaseo(paseo);
    }
    if (this.importInflight) {
      return this.importInflight;
    }
    const work = this.importRemoteSessionsInner().finally(() => {
      if (this.importInflight === work) {
        this.importInflight = null;
      }
    });
    this.importInflight = work;
    return work;
  }

  private async listAgentsForImport(): Promise<PaseoAgent[]> {
    if (!this.paseo) throw new Error("Paseo agent list unavailable");
    const agents: PaseoAgent[] = [];
    let cursor: string | undefined;
    do {
      const result = await this.paseo.agents.list({
        filter: { includeArchived: true, includeInternal: true, includeBackground: true },
        page: { limit: 100, cursor },
      });
      agents.push(...result.entries.map((entry) => entry.agent));
      cursor = result.pageInfo.hasMore ? result.pageInfo.nextCursor ?? undefined : undefined;
    } while (cursor);
    return agents;
  }

  private async importRemoteSessionsInner(): Promise<{
    ok: boolean;
    importedCount: number;
    skippedActiveExternalCount: number;
    importedAgentIds: string[];
    message: string | null;
    snapshot: RemoteSessionsSnapshot;
  }> {
    const importedAgentIds: string[] = [];
    let skippedActiveExternalCount = 0;

    try {
      const claudeHomes = this.getClaudeHomes();
      const [activeClaudeRecords, transcriptClaudeSessions, paseoAgents] = await Promise.all([
        readActiveClaudeSessionRecords(claudeHomes, this.isProcessAliveFn),
        discoverClaudeRemoteTranscripts(claudeHomes),
        this.listAgentsForImport(),
      ]);

      if (paseoAgents.length > 0) {
        await this.reconcilePaseoAgents(paseoAgents, activeClaudeRecords);
      }

      const knownHandles = new Set<string>();
      for (const agent of paseoAgents) {
        const provider = normalizeRemoteProvider(agent.provider);
        if (!provider) continue;
        const sid = agent.persistence?.sessionId?.trim();
        if (sid) knownHandles.add(sessionHandleKey(provider, sid));
        const nativeHandle = agent.persistence?.nativeHandle?.trim();
        if (nativeHandle) knownHandles.add(sessionHandleKey(provider, nativeHandle));
      }

      // Build unified Claude remote candidates (preferring live session metadata when present).
      const claudeCandidates = new Map<string, DiscoveredRemoteSession>();
      for (const item of transcriptClaudeSessions) {
        claudeCandidates.set(item.sessionId, item);
      }
      for (const rec of activeClaudeRecords) {
        if (!rec.bridgeSessionId && rec.entrypoint !== "remote-control") continue;
        const prev = claudeCandidates.get(rec.sessionId);
        const cwd = rec.cwd ?? prev?.cwd ?? null;
        if (!cwd) continue;
        claudeCandidates.set(rec.sessionId, {
          provider: "claude",
          sessionId: rec.sessionId,
          cwd,
          accountHome: rec.accountHome,
          bridgeSessionId: rec.bridgeSessionId ?? prev?.bridgeSessionId ?? null,
          sessionUrl: rec.sessionUrl ?? prev?.sessionUrl ?? null,
          activePid: rec.alive ? rec.pid : null,
          updatedAtMs: Math.max(rec.updatedAtMs, prev?.updatedAtMs ?? 0),
        });
      }

      // Build Codex remote candidates from isolated shared daemons, starting them when the
      // shared daemon is enabled (imported agents would attach to it anyway).
      const codexCandidates = new Map<string, DiscoveredRemoteSession>();
      const codexHomes = this.getCodexHomes();
      const startCodexDaemon =
        this.settings.codexSharedDaemonEnabled || this.settings.codexRemoteControlEnabled;
      for (const home of codexHomes) {
        const daemon = await (startCodexDaemon
          ? this.codexDaemon.ensureDaemon({
              codexHome: home,
              remoteControlEnabled: this.settings.codexRemoteControlEnabled,
            })
          : this.codexDaemon.probeDaemon(home)
        ).catch((err: unknown) => {
          this.log("warn", `Codex import: daemon check failed for ${home}: ${String(err)}`);
          return null;
        });
        if (!daemon) continue;
        if (!daemon.running || daemon.isolationWarning || daemon.socketPathTooLong) {
          this.log(
            "info",
            `Codex import: skipping ${home}: ${
              daemon.isolationWarning ??
              (daemon.socketPathTooLong ? "socket path too long" : null) ??
              daemon.error ??
              "shared daemon not running"
            }`,
          );
          continue;
        }
        const discovered = await discoverCodexRemoteThreads({
          accountHome: daemon.accountHome,
          socketPath: daemon.socketPath,
          connectSocket: this.codexSocketConnectorFn,
        }).catch((err: unknown) => {
          this.log("warn", `Codex import: listing threads failed for ${home}: ${String(err)}`);
          return [];
        });
        for (const item of discovered) {
          codexCandidates.set(item.sessionId, item);
        }
      }

      const allCandidates = [...claudeCandidates.values(), ...codexCandidates.values()].sort(
        (a, b) => b.updatedAtMs - a.updatedAtMs,
      );

      for (const candidate of allCandidates) {
        const key = sessionHandleKey(candidate.provider, candidate.sessionId);
        if (knownHandles.has(key) || this.settledImportHandles.has(key)) {
          continue;
        }

        if (!(await isExistingDirectory(candidate.cwd))) {
          continue;
        }

        // Never spawn a second `claude --resume` against an external Claude process that is still running.
        if (candidate.provider === "claude" && candidate.activePid !== null) {
          skippedActiveExternalCount += 1;
          continue;
        }

        const cwdLookupKey = `${candidate.provider}\0${path.resolve(candidate.cwd)}`;
        this.importingCandidatesByCwd.set(cwdLookupKey, candidate);
        let outcome: Awaited<ReturnType<PaseoImportExecutor>>;
        try {
          outcome = await this.importExecutorFn({
            provider: candidate.provider,
            sessionId: candidate.sessionId,
            cwd: candidate.cwd,
          });
        } finally {
          if (this.importingCandidatesByCwd.get(cwdLookupKey) === candidate) {
            this.importingCandidatesByCwd.delete(cwdLookupKey);
          }
        }

        if (outcome.status === "already_imported") {
          this.settledImportHandles.add(key);
          knownHandles.add(key);
          continue;
        }

        if (outcome.status === "failed") {
          this.log(
            "warn",
            `Failed importing ${candidate.provider} remote session ${candidate.sessionId}: ${outcome.error}`,
          );
          continue;
        }

        this.settledImportHandles.add(key);
        knownHandles.add(key);

        let resolvedAgentId = outcome.agentId;
        let resolvedWorkspaceId: string | null = null;

        if (this.paseo && resolvedAgentId) {
          const refreshed = await this.paseo.agents
            .ref(resolvedAgentId)
            .refresh()
            .catch(() => null);
          if (refreshed?.agent) {
            resolvedWorkspaceId = refreshed.agent.workspaceId ?? null;
          }
        } else if (this.paseo) {
          const refreshedList = await this.paseo.agents.list().catch(() => null);
          const matched = refreshedList?.entries.find(
            (e) =>
              normalizeRemoteProvider(e.agent.provider) === candidate.provider &&
              (e.agent.persistence?.sessionId === candidate.sessionId ||
                e.agent.persistence?.nativeHandle === candidate.sessionId),
          );
          if (matched) {
            resolvedAgentId = matched.agent.id;
            resolvedWorkspaceId = matched.agent.workspaceId ?? null;
          }
        }

        if (resolvedAgentId) {
          importedAgentIds.push(resolvedAgentId);
          const prev = this.agents.get(resolvedAgentId);
          const next = this.createBaseAgentState(resolvedAgentId, candidate.provider, {
            ...prev,
            workspaceId: resolvedWorkspaceId ?? prev?.workspaceId ?? null,
            status:
              prev?.status === "connected" || prev?.status === "connecting"
                ? prev.status
                : "disconnected",
            enabled: prev?.enabled ?? false,
            isRemoteSession: true,
            bridgeSessionId: candidate.bridgeSessionId ?? prev?.bridgeSessionId ?? null,
            sessionUrl: candidate.sessionUrl ?? prev?.sessionUrl ?? null,
            accountHome: candidate.accountHome,
            accountLabel:
              candidate.provider === "claude"
                ? deriveClaudeAccountLabel(candidate.accountHome)
                : codexAccountLabel(candidate.accountHome),
            updatedAt: new Date().toISOString(),
          });
          this.setAgentState(next);
          this.persistAgentMetadataFireAndForget(next);
        }
      }

      this.lastImport = {
        lastImportAt: new Date().toISOString(),
        importedCount: importedAgentIds.length,
        skippedActiveExternalCount,
        error: null,
      };
      this.notifyListeners();

      const parts: string[] = [];
      if (importedAgentIds.length > 0) {
        parts.push(`Imported ${importedAgentIds.length} remote session(s) into Paseo.`);
      } else {
        parts.push("No new unimported remote sessions found.");
      }
      if (skippedActiveExternalCount > 0) {
        parts.push(
          `Skipped ${skippedActiveExternalCount} externally running Claude session(s) until their external process exits.`,
        );
      }

      return {
        ok: true,
        importedCount: importedAgentIds.length,
        skippedActiveExternalCount,
        importedAgentIds,
        message: parts.join(" "),
        snapshot: this.getSnapshot(),
      };
    } catch (error) {
      const errMsg = error instanceof Error ? error.message : String(error);
      this.lastImport = {
        lastImportAt: new Date().toISOString(),
        importedCount: importedAgentIds.length,
        skippedActiveExternalCount,
        error: errMsg,
      };
      this.notifyListeners();
      return {
        ok: false,
        importedCount: importedAgentIds.length,
        skippedActiveExternalCount,
        importedAgentIds,
        message: errMsg,
        snapshot: this.getSnapshot(),
      };
    }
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
      isRemoteSession: false,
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
          isRemoteSession: state.isRemoteSession,
          bridgeSessionId: state.bridgeSessionId,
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
