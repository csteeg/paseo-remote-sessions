import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";
import { AgentRemoteStateSchema, RemoteSessionsSnapshotSchema } from "./model";

export const getStateRpc = defineRpc({
  name: "remote_sessions.state.get",
  input: z.object({}).default({}),
  output: RemoteSessionsSnapshotSchema,
});

export const refreshStateRpc = defineRpc({
  name: "remote_sessions.state.refresh",
  input: z.object({
    agentId: z.string().optional(),
  }),
  output: RemoteSessionsSnapshotSchema,
});

export const setAgentRemoteControlRpc = defineRpc({
  name: "remote_sessions.agent.set_enabled",
  input: z.object({
    agentId: z.string().min(1),
    enabled: z.boolean(),
  }),
  output: z.object({
    ok: z.boolean(),
    state: AgentRemoteStateSchema.nullable(),
    message: z.string().nullable(),
  }),
});

export const startCodexPairingRpc = defineRpc({
  name: "remote_sessions.codex.pair",
  input: z.object({
    agentId: z.string().optional(),
    accountHome: z.string().optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    pairingCode: z.string().nullable(),
    manualPairingCode: z.string().nullable(),
    environmentId: z.string().nullable(),
    expiresAt: z.number().nullable(),
    accountLabel: z.string().nullable(),
    message: z.string().nullable(),
  }),
});

export const importRemoteSessionsRpc = defineRpc({
  name: "remote_sessions.import.run",
  input: z.object({}).default({}),
  output: z.object({
    ok: z.boolean(),
    importedCount: z.number().int().nonnegative(),
    skippedActiveExternalCount: z.number().int().nonnegative(),
    importedAgentIds: z.array(z.string()),
    message: z.string().nullable(),
    snapshot: RemoteSessionsSnapshotSchema,
  }),
});

export const stateWatchSubscription = defineSubscription({
  name: "remote_sessions.state.watch",
  input: z.object({}).default({}),
  event: RemoteSessionsSnapshotSchema,
});
