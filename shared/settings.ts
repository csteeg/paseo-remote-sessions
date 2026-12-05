import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const RemoteSessionsSettingsSchema = z.object({
  claudeRemoteControlEnabled: z.boolean().default(false),
  claudeAutoEnable: z.boolean().default(false),
  codexRemoteControlEnabled: z.boolean().default(false),
  codexSharedDaemonEnabled: z.boolean().default(false),
  importRemoteSessions: z.boolean().default(false),
  diagnosticLogging: z.boolean().default(false),
});

export type RemoteSessionsSettings = z.infer<typeof RemoteSessionsSettingsSchema>;

export const DEFAULT_REMOTE_SESSIONS_SETTINGS: RemoteSessionsSettings =
  RemoteSessionsSettingsSchema.parse({});

export const remoteSessionsSettings = defineSettings({
  id: "remote-sessions",
  scope: "host",
  version: 1,
  schema: RemoteSessionsSettingsSchema,
});
