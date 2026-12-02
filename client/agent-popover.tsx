import {
  type PluginButtonContentProps,
  useRpc,
} from "@getpaseo/plugin/client";
import { useEffect, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  REMOTE_STATUS_LABELS,
  type AgentRemoteState,
  type RemoteSessionsSnapshot,
} from "../shared/model";
import { setAgentRemoteControlRpc, startCodexPairingRpc } from "../shared/rpc";
import type { RemoteSessionsStore } from "./store";
import { openExternal } from "./web";

type AgentPopoverProps = PluginButtonContentProps & {
  store: RemoteSessionsStore;
  agentId: string;
  provider: "claude" | "codex";
  onOpenSettings: () => void;
};

export function AgentRemotePopover({
  theme,
  close,
  store,
  agentId,
  provider,
  onOpenSettings,
}: AgentPopoverProps) {
  const setAgentRemoteControl = useRpc(setAgentRemoteControlRpc);
  const startCodexPairing = useRpc(startCodexPairingRpc);

  const [snapshot, setSnapshot] = useState<RemoteSessionsSnapshot>(() => store.getSnapshot());
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [pairingCode, setPairingCode] = useState<string | null>(null);

  useEffect(() => {
    setSnapshot(store.getSnapshot());
    return store.subscribe(() => setSnapshot(store.getSnapshot()));
  }, [store]);

  const state: AgentRemoteState | undefined = snapshot.agents[agentId];
  const status = state?.status ?? "disabled";
  const statusLabel = REMOTE_STATUS_LABELS[status];

  const styles = useMemo(
    () => ({
      root: {
        gap: 10,
        minWidth: 260,
        maxWidth: 340,
      },
      header: {
        flexDirection: "row" as const,
        justifyContent: "space-between" as const,
        alignItems: "center" as const,
        gap: 8,
      },
      title: {
        color: theme.colors.foreground,
        fontSize: 14,
        fontWeight: "600" as const,
      },
      badge: {
        color:
          status === "connected"
            ? theme.colors.statusSuccess
            : status === "error" || status === "unsupported"
              ? theme.colors.statusDanger
              : theme.colors.foregroundMuted,
        fontSize: 12,
        fontWeight: "600" as const,
      },
      meta: {
        color: theme.colors.foregroundMuted,
        fontSize: 12,
        lineHeight: 17,
      },
      error: {
        color: theme.colors.statusDanger,
        fontSize: 12,
        lineHeight: 17,
      },
      codeBox: {
        paddingVertical: 8,
        paddingHorizontal: 10,
        borderRadius: 6,
        backgroundColor: theme.colors.surface2,
      },
      codeText: {
        color: theme.colors.foreground,
        fontSize: 15,
        fontWeight: "600" as const,
      },
      actions: {
        gap: 6,
      },
      button: {
        paddingVertical: 8,
        paddingHorizontal: 10,
        borderRadius: 6,
        backgroundColor: theme.colors.surface2,
      },
      primaryButton: {
        paddingVertical: 8,
        paddingHorizontal: 10,
        borderRadius: 6,
        backgroundColor: theme.colors.accent,
      },
      buttonText: {
        color: theme.colors.foreground,
        fontSize: 13,
        fontWeight: "500" as const,
      },
      primaryButtonText: {
        color: theme.colors.accentForeground,
        fontSize: 13,
        fontWeight: "600" as const,
      },
    }),
    [theme, status],
  );

  const handleToggleClaude = async (enabled: boolean) => {
    setBusy(true);
    setFeedback(null);
    try {
      const result = await setAgentRemoteControl({ agentId, enabled });
      setFeedback(result.message);
    } catch (error) {
      setFeedback(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };

  const handlePairCodex = async () => {
    setBusy(true);
    setFeedback(null);
    setPairingCode(null);
    try {
      const result = await startCodexPairing({
        agentId,
        accountHome: state?.accountHome ?? undefined,
      });
      if (result.ok && (result.manualPairingCode || result.pairingCode)) {
        setPairingCode(result.manualPairingCode ?? result.pairingCode ?? null);
        setFeedback(result.message);
      } else {
        setFeedback(result.message ?? "Codex pairing failed.");
      }
    } catch (error) {
      setFeedback(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };

  return (
    <View style={styles.root}>
      <View style={styles.header}>
        <Text style={styles.title}>
          {provider === "claude" ? "Claude Remote Control" : "Codex Remote Control"}
        </Text>
        <Text style={styles.badge}>{statusLabel}</Text>
      </View>

      {state?.accountLabel ? (
        <Text style={styles.meta}>Account: {state.accountLabel}</Text>
      ) : null}

      {provider === "codex" && state?.pairingStatus ? (
        <Text style={styles.meta}>
          Daemon pairing: {state.pairingStatus}
          {state.codexServerName ? ` (${state.codexServerName})` : ""}
        </Text>
      ) : null}

      {state?.error ? <Text style={styles.error}>{state.error}</Text> : null}
      {feedback ? <Text style={styles.meta}>{feedback}</Text> : null}

      {pairingCode ? (
        <View style={styles.codeBox}>
          <Text selectable style={styles.codeText}>
            {pairingCode}
          </Text>
        </View>
      ) : null}

      <View style={styles.actions}>
        {provider === "claude" ? (
          <>
            {state?.sessionUrl ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Open in Claude"
                style={styles.primaryButton}
                onPress={() => {
                  void openExternal(state.sessionUrl!);
                  close();
                }}
              >
                <Text style={styles.primaryButtonText}>Open in Claude</Text>
              </Pressable>
            ) : null}

            <Pressable
              accessibilityRole="button"
              accessibilityLabel={
                state?.enabled ? "Disable Remote Control" : "Enable Remote Control"
              }
              disabled={busy}
              style={styles.button}
              onPress={() => {
                void handleToggleClaude(!state?.enabled);
              }}
            >
              <Text style={styles.buttonText}>
                {busy
                  ? "Updating…"
                  : state?.enabled
                    ? "Disable Remote Control"
                    : "Enable Remote Control"}
              </Text>
            </Pressable>
          </>
        ) : (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Start Codex pairing"
            disabled={busy || !snapshot.settings.codexRemoteControlEnabled}
            style={styles.button}
            onPress={() => {
              void handlePairCodex();
            }}
          >
            <Text style={styles.buttonText}>
              {busy ? "Requesting pairing code…" : "Generate Codex pairing code"}
            </Text>
          </Pressable>
        )}

        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Open Remote Sessions settings"
          style={styles.button}
          onPress={() => {
            close();
            onOpenSettings();
          }}
        >
          <Text style={styles.buttonText}>Remote Sessions settings</Text>
        </Pressable>
      </View>
    </View>
  );
}
