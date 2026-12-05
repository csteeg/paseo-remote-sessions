import { z } from "zod";
import { RemoteSessionsSettingsSchema } from "./settings";

export const RemoteSessionStatusSchema = z.enum([
  "disabled",
  "connecting",
  "connected",
  "disconnected",
  "unsupported",
  "error",
]);

export type RemoteSessionStatus = z.infer<typeof RemoteSessionStatusSchema>;

export const RemoteProviderSchema = z.enum(["claude", "codex"]);
export type RemoteProvider = z.infer<typeof RemoteProviderSchema>;

export const CodexPairingStatusSchema = z.enum([
  "unknown",
  "not_running",
  "ready",
  "connecting",
  "connected",
  "disabled",
  "unsupported",
  "error",
]);
export type CodexPairingStatus = z.infer<typeof CodexPairingStatusSchema>;

export const AgentRemoteStateSchema = z.object({
  agentId: z.string(),
  workspaceId: z.string().nullable(),
  provider: RemoteProviderSchema,
  status: RemoteSessionStatusSchema,
  enabled: z.boolean(),
  isRemoteSession: z.boolean().default(false),
  canToggle: z.boolean(),
  sessionUrl: z.string().nullable(),
  connectUrl: z.string().nullable(),
  bridgeSessionId: z.string().nullable(),
  accountLabel: z.string().nullable(),
  accountHome: z.string().nullable(),
  codexSocketPath: z.string().nullable(),
  codexServerName: z.string().nullable(),
  codexEnvironmentId: z.string().nullable(),
  codexSharedDaemonActive: z.boolean(),
  pairingStatus: CodexPairingStatusSchema.nullable(),
  error: z.string().nullable(),
  updatedAt: z.string(),
});

export type AgentRemoteState = z.infer<typeof AgentRemoteStateSchema>;

export const RemoteImportSummarySchema = z.object({
  lastImportAt: z.string().nullable(),
  importedCount: z.number().int().nonnegative(),
  skippedActiveExternalCount: z.number().int().nonnegative(),
  error: z.string().nullable(),
});

export type RemoteImportSummary = z.infer<typeof RemoteImportSummarySchema>;

export const CodexDaemonAccountStateSchema = z.object({
  accountKey: z.string(),
  accountLabel: z.string(),
  accountHome: z.string(),
  status: RemoteSessionStatusSchema,
  running: z.boolean(),
  remoteControlStatus: z.string().nullable(),
  serverName: z.string().nullable(),
  environmentId: z.string().nullable(),
  socketPath: z.string(),
  socketPathBytes: z.number().int().nonnegative(),
  socketPathTooLong: z.boolean(),
  managedCodexVersion: z.string().nullable(),
  appServerVersion: z.string().nullable(),
  cliVersion: z.string().nullable(),
  isolationWarning: z.string().nullable(),
  activeAgentIds: z.array(z.string()),
  error: z.string().nullable(),
  updatedAt: z.string(),
});

export type CodexDaemonAccountState = z.infer<typeof CodexDaemonAccountStateSchema>;

export const RemoteSessionsSnapshotSchema = z.object({
  settings: RemoteSessionsSettingsSchema,
  agents: z.record(z.string(), AgentRemoteStateSchema),
  codexDaemons: z.record(z.string(), CodexDaemonAccountStateSchema),
  lastImport: RemoteImportSummarySchema,
  zeroSubDetected: z.boolean(),
  nodeAvailable: z.boolean(),
  nodeError: z.string().nullable(),
});

export type RemoteSessionsSnapshot = z.infer<typeof RemoteSessionsSnapshotSchema>;

export const REMOTE_STATUS_LABELS: Record<RemoteSessionStatus, string> = {
  disabled: "Disabled",
  connecting: "Connecting",
  connected: "Connected",
  disconnected: "Disconnected",
  unsupported: "Unsupported",
  error: "Error",
};

export const AGENT_METADATA_KEY = "paseo-remote-sessions.state";
