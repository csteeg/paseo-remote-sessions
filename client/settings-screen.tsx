import {
  type PluginSurfaceProps,
  useRpc,
  useSettings,
} from "@getpaseo/plugin/client";
import {
  SettingsAction,
  SettingsCard,
  SettingsRow,
  SettingsSection,
  SettingsSwitch,
} from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useState } from "react";
import { Text, View } from "react-native";
import { REMOTE_STATUS_LABELS, type RemoteSessionsSnapshot } from "../shared/model";
import { importRemoteSessionsRpc, startCodexPairingRpc } from "../shared/rpc";
import {
  remoteSessionsSettings,
  type RemoteSessionsSettings,
} from "../shared/settings";
import type { RemoteSessionsStore } from "./store";

interface SettingsScreenProps extends PluginSurfaceProps {
  store: RemoteSessionsStore;
}

interface EphemeralPairing {
  code: string;
  accountLabel: string | null;
  expiresAt: number | null;
}

export function RemoteSessionsSettingsScreen({
  theme,
  store,
}: SettingsScreenProps) {
  const settings = useSettings(remoteSessionsSettings);
  const startCodexPairing = useRpc(startCodexPairingRpc);
  const runImportRemoteSessions = useRpc(importRemoteSessionsRpc);
  const [snapshot, setSnapshot] = useState<RemoteSessionsSnapshot>(() => store.getSnapshot());
  const [pairingBusy, setPairingBusy] = useState(false);
  const [pairingError, setPairingError] = useState<string | null>(null);
  const [ephemeralPairing, setEphemeralPairing] = useState<EphemeralPairing | null>(null);
  const [importBusy, setImportBusy] = useState(false);
  const [importFeedback, setImportFeedback] = useState<string | null>(null);
  const [importError, setImportError] = useState<string | null>(null);

  useEffect(() => {
    setSnapshot(store.getSnapshot());
    return store.subscribe(() => setSnapshot(store.getSnapshot()));
  }, [store]);

  const styles = useMemo(
    () => ({
      container: {
        gap: 16,
      },
      noticeText: {
        color: theme.colors.foregroundMuted,
        fontSize: 13,
        lineHeight: 18,
      },
      errorText: {
        color: theme.colors.statusDanger,
        fontSize: 13,
        lineHeight: 18,
      },
      codeBox: {
        paddingVertical: 8,
        paddingHorizontal: 12,
        borderRadius: 8,
        backgroundColor: theme.colors.surface2,
      },
      codeText: {
        color: theme.colors.foreground,
        fontSize: 16,
        fontWeight: "600" as const,
      },
      valueText: {
        color: theme.colors.foreground,
        fontSize: 13,
      },
    }),
    [theme],
  );

  if (settings.status === "loading") {
    return (
      <View style={styles.container}>
        <Text style={styles.noticeText}>Loading Remote Sessions settings…</Text>
      </View>
    );
  }

  if (settings.status === "error" || settings.status === "invalid") {
    return (
      <View style={styles.container}>
        <SettingsSection title="Remote Sessions">
          <SettingsCard>
            <SettingsRow
              label="Settings unavailable"
              error={String(settings.error)}
            />
            <SettingsAction
              label="Reset to defaults"
              hint="Restore default settings (all remote access disabled)."
              actionLabel="Reset"
              onPress={() => {
                void settings.reset();
              }}
            />
          </SettingsCard>
        </SettingsSection>
      </View>
    );
  }

  const values = settings.values;
  const updateFlag = <K extends keyof RemoteSessionsSettings>(
    key: K,
    nextValue: RemoteSessionsSettings[K],
  ) => {
    void settings.save({ ...values, [key]: nextValue }, settings.revision);
  };

  const handlePair = async (accountHome?: string) => {
    setPairingBusy(true);
    setPairingError(null);
    setEphemeralPairing(null);
    try {
      const result = await startCodexPairing(accountHome ? { accountHome } : {});
      if (result.ok && (result.manualPairingCode || result.pairingCode)) {
        setEphemeralPairing({
          code: result.manualPairingCode ?? result.pairingCode ?? "",
          accountLabel: result.accountLabel,
          expiresAt: result.expiresAt,
        });
      } else {
        setPairingError(result.message ?? "Could not generate a Codex pairing code.");
      }
    } catch (error) {
      setPairingError(error instanceof Error ? error.message : String(error));
    } finally {
      setPairingBusy(false);
    }
  };

  const handleImportNow = async () => {
    setImportBusy(true);
    setImportError(null);
    setImportFeedback(null);
    try {
      const result = await runImportRemoteSessions({});
      if (result.ok) {
        setImportFeedback(result.message ?? "Remote session sync completed.");
      } else {
        setImportError(result.message ?? "Failed to import remote sessions.");
      }
    } catch (error) {
      setImportError(error instanceof Error ? error.message : String(error));
    } finally {
      setImportBusy(false);
    }
  };

  const codexDaemons = Object.values(snapshot.codexDaemons);
  const defaultImportHint = snapshot.lastImport.lastImportAt
    ? `Last checked at ${new Date(snapshot.lastImport.lastImportAt).toLocaleTimeString()} · ${snapshot.lastImport.importedCount} imported`
    : "Scans local Claude Remote Control sessions and running Codex daemons and adds them as normal Paseo chats.";

  return (
    <View style={styles.container}>
      {!snapshot.nodeAvailable && snapshot.nodeError ? (
        <SettingsSection title="Runtime requirement">
          <SettingsCard>
            <SettingsRow label="Node.js runtime missing" error={snapshot.nodeError} />
          </SettingsCard>
        </SettingsSection>
      ) : null}

      <SettingsSection title="Existing Remote Sessions">
        <SettingsCard>
          <SettingsSwitch
            label="Import remote sessions"
            hint="Automatically imports existing Claude and Codex remote sessions on this host as normal Paseo chats with a Remote icon badge."
            value={values.importRemoteSessions}
            disabled={settings.saving}
            onValueChange={(next) => updateFlag("importRemoteSessions", next)}
          />
          <SettingsAction
            label="Import remote sessions now"
            hint={importFeedback ?? defaultImportHint}
            error={importError ?? snapshot.lastImport.error ?? undefined}
            actionLabel={importBusy ? "Importing…" : "Import now"}
            disabled={importBusy}
            onPress={() => {
              void handleImportNow();
            }}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="Claude Code Remote Control">
        <SettingsCard>
          <SettingsSwitch
            label="Enable Remote Control for Claude"
            hint="Wraps interactive Claude Code sessions so they can be controlled from claude.ai/code and the Claude mobile app. Disabled by default."
            value={values.claudeRemoteControlEnabled}
            disabled={settings.saving}
            onValueChange={(next) => updateFlag("claudeRemoteControlEnabled", next)}
          />
          <SettingsSwitch
            label="Auto-enable for eligible Claude sessions"
            hint="Automatically registers interactive non-background Claude sessions after SDK startup."
            value={values.claudeAutoEnable}
            disabled={settings.saving || !values.claudeRemoteControlEnabled}
            onValueChange={(next) => updateFlag("claudeAutoEnable", next)}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="Codex Remote Control">
        <SettingsCard>
          <SettingsSwitch
            label="Enable shared Codex daemon"
            hint="Connects Paseo Codex sessions to at most one official shared Codex App Server daemon per canonical CODEX_HOME."
            value={values.codexSharedDaemonEnabled}
            disabled={settings.saving}
            onValueChange={(next) => updateFlag("codexSharedDaemonEnabled", next)}
          />
          <SettingsSwitch
            label="Enable Remote Control for Codex"
            hint="Starts the shared Codex daemon with official Remote Control enabled for Codex desktop/mobile clients."
            value={values.codexRemoteControlEnabled}
            disabled={settings.saving}
            onValueChange={(next) => updateFlag("codexRemoteControlEnabled", next)}
          />
          {values.codexRemoteControlEnabled ? (
            <SettingsAction
              label="Pair Codex Remote Control"
              hint="Generates a short-lived pairing code for the default Codex account. Codes are never persisted or logged."
              actionLabel={pairingBusy ? "Pairing…" : "Generate code"}
              disabled={pairingBusy}
              onPress={() => {
                void handlePair();
              }}
            />
          ) : null}
          {ephemeralPairing ? (
            <SettingsRow
              label={`Pairing code${ephemeralPairing.accountLabel ? ` (${ephemeralPairing.accountLabel})` : ""}`}
              hint={
                ephemeralPairing.expiresAt
                  ? `Expires at ${new Date(ephemeralPairing.expiresAt * 1000).toLocaleTimeString()}`
                  : "Short-lived code — shown in memory only."
              }
            >
              <View style={styles.codeBox}>
                <Text selectable style={styles.codeText}>
                  {ephemeralPairing.code}
                </Text>
              </View>
            </SettingsRow>
          ) : null}
          {pairingError ? (
            <SettingsRow label="Pairing failed" error={pairingError} />
          ) : null}
        </SettingsCard>
      </SettingsSection>

      {codexDaemons.length > 0 ? (
        <SettingsSection title="Codex daemons by account">
          <SettingsCard>
            {codexDaemons.map((daemon) => (
              <SettingsRow
                key={daemon.accountKey}
                label={daemon.accountLabel}
                hint={`${REMOTE_STATUS_LABELS[daemon.status]} · ${daemon.activeAgentIds.length} active agent(s)`}
                error={daemon.isolationWarning ?? daemon.error ?? undefined}
              />
            ))}
          </SettingsCard>
        </SettingsSection>
      ) : null}

      <SettingsSection title="Diagnostics & privacy">
        <SettingsCard>
          <SettingsSwitch
            label="Enable diagnostic logging"
            hint="Logs lifecycle events to Paseo plugin logs without recording tokens, pairing codes, or conversation text."
            value={values.diagnosticLogging}
            disabled={settings.saving}
            onValueChange={(next) => updateFlag("diagnosticLogging", next)}
          />
          <SettingsRow
            label="External connectivity notice"
            hint="Remote Control connects your local session runtime to Anthropic (Claude) or OpenAI (Codex) infrastructure so official apps can view and control active sessions."
          />
          {settings.saveError ? (
            <SettingsRow label="Save error" error={settings.saveError} />
          ) : null}
        </SettingsCard>
      </SettingsSection>
    </View>
  );
}
