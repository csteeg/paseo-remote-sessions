import type { PluginTheme } from "@getpaseo/plugin";
import {
  type PluginButtonContentProps,
  type PluginButtonIconProps,
  type PluginButtonRegistration,
  type PluginClientContext,
  useAgent,
  useRpc,
} from "@getpaseo/plugin/client";
import {
  copyText,
  Icon,
  ScrollView,
  type WorkspaceRowBadgeTone,
} from "@getpaseo/plugin/client/ui";
import { useMemo, useState, useSyncExternalStore } from "react";
import { Pressable, Text, View } from "react-native";
import {
  REMOTE_STATUS_LABELS,
  type AgentRemoteState,
  type RemoteSessionStatus,
} from "../shared/model";
import { setAgentRemoteControlRpc, startCodexPairingRpc } from "../shared/rpc";
import type { RemoteSessionsStore } from "./store";
import { openExternal } from "./web";
import { selectWorkspaceBadgeState } from "./workspace-badge";

const STATUS_PRIORITY: Readonly<Record<RemoteSessionStatus, number>> = {
  connected: 0,
  connecting: 1,
  error: 2,
  disconnected: 3,
  disabled: 4,
  unsupported: 5,
};

export function selectWorkspaceRemoteAgents(
  agents: Readonly<Record<string, AgentRemoteState>>,
  workspaceId: string,
): AgentRemoteState[] {
  const matching: AgentRemoteState[] = [];
  for (const agent of Object.values(agents)) {
    if (agent.workspaceId !== workspaceId) continue;
    if (
      agent.status === "connected" ||
      agent.status === "connecting" ||
      agent.status === "error" ||
      agent.isRemoteSession
    ) {
      matching.push(agent);
    }
  }
  matching.sort((left, right) => {
    const byStatus = STATUS_PRIORITY[left.status] - STATUS_PRIORITY[right.status];
    if (byStatus !== 0) return byStatus;
    return right.updatedAt.localeCompare(left.updatedAt);
  });
  return matching;
}

export function resolveBadgeToneColor(
  tone: WorkspaceRowBadgeTone,
  theme: PluginTheme,
  fallbackColor: string,
): string {
  switch (tone) {
    case "success":
      return theme.colors.statusSuccess;
    case "info":
      return theme.colors.accent;
    case "warning":
      return theme.colors.statusWarning;
    case "danger":
      return theme.colors.statusDanger;
    case "muted":
    default:
      return fallbackColor;
  }
}

function createHeaderIconComponent(store: RemoteSessionsStore) {
  return function RemoteSessionsHeaderIcon({
    workspaceId,
    size,
    color,
    theme,
  }: PluginButtonIconProps) {
    const snapshot = useSyncExternalStore(
      store.subscribe,
      store.getSnapshot,
      store.getSnapshot,
    );
    const badge = selectWorkspaceBadgeState(snapshot.agents, workspaceId);
    const iconColor = badge
      ? resolveBadgeToneColor(badge.tone, theme, color)
      : color;
    return <Icon name="Radio" size={size} color={iconColor} />;
  };
}

interface SessionCardProps {
  state: AgentRemoteState;
  showDivider: boolean;
  codexRemoteControlEnabled: boolean;
  theme: PluginTheme;
  close: () => void;
}

function SessionCard({
  state,
  showDivider,
  codexRemoteControlEnabled,
  theme,
  close,
}: SessionCardProps) {
  const agentTitle = useAgent(state.agentId, (agent) => agent.title);
  const setAgentRemoteControl = useRpc(setAgentRemoteControlRpc);
  const startCodexPairing = useRpc(startCodexPairingRpc);

  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<"url" | "code" | null>(null);
  const [pairingCode, setPairingCode] = useState<string | null>(null);

  const statusColor =
    state.status === "connected"
      ? theme.colors.statusSuccess
      : state.status === "connecting"
        ? theme.colors.accent
        : state.status === "error" || state.status === "unsupported"
          ? theme.colors.statusDanger
          : theme.colors.foregroundMuted;

  const statusText =
    state.status === "disconnected" && state.isRemoteSession
      ? "Remote session (inactive)"
      : REMOTE_STATUS_LABELS[state.status];

  const styles = useMemo(
    () => ({
      card: {
        gap: 8,
        paddingTop: showDivider ? 10 : 0,
        borderTopWidth: showDivider ? 1 : 0,
        borderTopColor: theme.colors.border,
      },
      headerRow: {
        flexDirection: "row" as const,
        justifyContent: "space-between" as const,
        alignItems: "center" as const,
        gap: 8,
      },
      providerLabel: {
        color: theme.colors.foreground,
        fontSize: 13,
        fontWeight: "600" as const,
        flexShrink: 1,
      },
      statusLabel: {
        color: statusColor,
        fontSize: 12,
        fontWeight: "600" as const,
      },
      agentTitle: {
        color: theme.colors.foreground,
        fontSize: 12,
        fontWeight: "500" as const,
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
      urlBox: {
        paddingVertical: 6,
        paddingHorizontal: 8,
        borderRadius: 6,
        backgroundColor: theme.colors.surface2,
      },
      urlText: {
        color: theme.colors.foregroundMuted,
        fontSize: 11,
        lineHeight: 15,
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
      buttonRow: {
        flexDirection: "row" as const,
        flexWrap: "wrap" as const,
        gap: 6,
      },
      actions: {
        gap: 6,
      },
      button: {
        paddingVertical: 7,
        paddingHorizontal: 10,
        borderRadius: 6,
        backgroundColor: theme.colors.surface2,
      },
      primaryButton: {
        paddingVertical: 7,
        paddingHorizontal: 10,
        borderRadius: 6,
        backgroundColor: theme.colors.accent,
      },
      buttonText: {
        color: theme.colors.foreground,
        fontSize: 12,
        fontWeight: "500" as const,
      },
      primaryButtonText: {
        color: theme.colors.accentForeground,
        fontSize: 12,
        fontWeight: "600" as const,
      },
    }),
    [theme, showDivider, statusColor],
  );

  const handleCopy = async (value: string, key: "url" | "code") => {
    try {
      await copyText(value);
      setCopiedKey(key);
      setTimeout(() => {
        setCopiedKey((current) => (current === key ? null : current));
      }, 1800);
    } catch (error) {
      setFeedback(error instanceof Error ? error.message : String(error));
    }
  };

  const handleToggleClaude = async (enabled: boolean) => {
    setBusy(true);
    setFeedback(null);
    try {
      const result = await setAgentRemoteControl({
        agentId: state.agentId,
        enabled,
      });
      if (!enabled && result.ok) {
        close();
        return;
      }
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
        agentId: state.agentId,
        accountHome: state.accountHome ?? undefined,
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
    <View style={styles.card}>
      <View style={styles.headerRow}>
        <Text style={styles.providerLabel}>
          {state.provider === "claude"
            ? "Claude Remote Control"
            : "Codex Remote Control"}
        </Text>
        <Text style={styles.statusLabel}>{statusText}</Text>
      </View>

      {agentTitle ? (
        <Text numberOfLines={1} style={styles.agentTitle}>
          {agentTitle}
        </Text>
      ) : null}

      {state.accountLabel ? (
        <Text style={styles.meta}>Account: {state.accountLabel}</Text>
      ) : null}

      {state.provider === "codex" && state.pairingStatus ? (
        <Text style={styles.meta}>
          Daemon: {state.pairingStatus}
          {state.codexServerName ? ` (${state.codexServerName})` : ""}
        </Text>
      ) : null}

      {state.sessionUrl ? (
        <View style={styles.urlBox}>
          <Text selectable numberOfLines={2} style={styles.urlText}>
            {state.sessionUrl}
          </Text>
        </View>
      ) : null}

      {state.error ? <Text style={styles.error}>{state.error}</Text> : null}
      {feedback ? <Text style={styles.meta}>{feedback}</Text> : null}

      {pairingCode ? (
        <View style={styles.codeBox}>
          <Text selectable style={styles.codeText}>
            {pairingCode}
          </Text>
        </View>
      ) : null}

      <View style={styles.actions}>
        {state.provider === "claude" ? (
          <>
            {state.sessionUrl ? (
              <View style={styles.buttonRow}>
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
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Copy Claude session URL"
                  style={styles.button}
                  onPress={() => {
                    void handleCopy(state.sessionUrl!, "url");
                  }}
                >
                  <Text style={styles.buttonText}>
                    {copiedKey === "url" ? "Copied!" : "Copy URL"}
                  </Text>
                </Pressable>
              </View>
            ) : null}

            {state.canToggle ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={
                  state.enabled
                    ? "Disable Remote Control"
                    : "Enable Remote Control"
                }
                disabled={busy}
                style={styles.button}
                onPress={() => {
                  void handleToggleClaude(!state.enabled);
                }}
              >
                <Text style={styles.buttonText}>
                  {busy
                    ? "Updating…"
                    : state.enabled
                      ? "Disable Remote Control"
                      : "Enable Remote Control"}
                </Text>
              </Pressable>
            ) : null}
          </>
        ) : (
          <>
            {codexRemoteControlEnabled ? (
              <View style={styles.buttonRow}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Generate Codex pairing code"
                  disabled={busy}
                  style={styles.button}
                  onPress={() => {
                    void handlePairCodex();
                  }}
                >
                  <Text style={styles.buttonText}>
                    {busy ? "Requesting code…" : "Generate pairing code"}
                  </Text>
                </Pressable>
                {pairingCode ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="Copy Codex pairing code"
                    style={styles.button}
                    onPress={() => {
                      void handleCopy(pairingCode, "code");
                    }}
                  >
                    <Text style={styles.buttonText}>
                      {copiedKey === "code" ? "Copied!" : "Copy code"}
                    </Text>
                  </Pressable>
                ) : null}
              </View>
            ) : null}
          </>
        )}
      </View>
    </View>
  );
}

function createWorkspacePopoverComponent(
  store: RemoteSessionsStore,
  onOpenSettings: () => void,
) {
  return function WorkspaceRemotePopover({
    workspaceId,
    theme,
    layout,
    close,
  }: PluginButtonContentProps) {
    const snapshot = useSyncExternalStore(
      store.subscribe,
      store.getSnapshot,
      store.getSnapshot,
    );
    const sessions = useMemo(
      () => selectWorkspaceRemoteAgents(snapshot.agents, workspaceId),
      [snapshot.agents, workspaceId],
    );

    const styles = useMemo(
      () => ({
        scroll: {
          maxHeight: layout.compact ? undefined : 420,
        },
        root: {
          padding: 12,
          gap: 12,
          minWidth: layout.compact ? undefined : 280,
          maxWidth: layout.compact ? undefined : 360,
        },
        emptyText: {
          color: theme.colors.foregroundMuted,
          fontSize: 12,
          lineHeight: 17,
        },
        footer: {
          paddingTop: 10,
          borderTopWidth: 1,
          borderTopColor: theme.colors.border,
        },
        settingsButton: {
          paddingVertical: 7,
          paddingHorizontal: 10,
          borderRadius: 6,
          backgroundColor: theme.colors.surface2,
          alignSelf: "flex-start" as const,
        },
        settingsButtonText: {
          color: theme.colors.foreground,
          fontSize: 12,
          fontWeight: "500" as const,
        },
      }),
      [theme, layout.compact],
    );

    return (
      <ScrollView style={styles.scroll} contentContainerStyle={styles.root}>
        {sessions.length === 0 ? (
          <Text style={styles.emptyText}>
            No active remote sessions in this workspace.
          </Text>
        ) : (
          sessions.map((session, index) => (
            <SessionCard
              key={session.agentId}
              state={session}
              showDivider={index > 0}
              codexRemoteControlEnabled={
                snapshot.settings.codexRemoteControlEnabled
              }
              theme={theme}
              close={close}
            />
          ))
        )}

        <View style={styles.footer}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Open Remote Sessions settings"
            style={styles.settingsButton}
            onPress={() => {
              close();
              onOpenSettings();
            }}
          >
            <Text style={styles.settingsButtonText}>
              Remote Sessions settings
            </Text>
          </Pressable>
        </View>
      </ScrollView>
    );
  };
}

export function contributeWorkspaceHeaderButtons(
  client: PluginClientContext,
  store: RemoteSessionsStore,
  onOpenSettings: () => void,
): () => void {
  if (typeof client.addHeaderButton !== "function") {
    return () => {};
  }

  const HeaderIcon = createHeaderIconComponent(store);
  const WorkspacePopover = createWorkspacePopoverComponent(
    store,
    onOpenSettings,
  );
  const registrations = new Map<
    string,
    { registration: PluginButtonRegistration; title: string }
  >();
  let stopped = false;

  const sync = () => {
    if (stopped) return;
    const snapshot = store.getSnapshot();
    const candidateWorkspaces = new Set<string>(registrations.keys());
    for (const agent of Object.values(snapshot.agents)) {
      if (agent.workspaceId) {
        candidateWorkspaces.add(agent.workspaceId);
      }
    }

    for (const workspaceId of candidateWorkspaces) {
      const badge = selectWorkspaceBadgeState(snapshot.agents, workspaceId);
      const existing = registrations.get(workspaceId);

      if (!badge) {
        if (existing) {
          existing.registration.remove();
          registrations.delete(workspaceId);
        }
        continue;
      }

      if (!existing) {
        const registration = client.addHeaderButton({
          id: "remote-control",
          workspaceId,
          button: {
            title: badge.accessibilityLabel,
            icon: HeaderIcon,
            behavior: {
              kind: "popover",
              Content: WorkspacePopover,
            },
          },
        });
        registrations.set(workspaceId, {
          registration,
          title: badge.accessibilityLabel,
        });
      } else if (existing.title !== badge.accessibilityLabel) {
        existing.registration.update({
          title: badge.accessibilityLabel,
        });
        existing.title = badge.accessibilityLabel;
      }
    }
  };

  const unsubscribe = store.subscribe(sync);
  sync();

  return () => {
    stopped = true;
    unsubscribe();
    for (const { registration } of registrations.values()) {
      registration.remove();
    }
    registrations.clear();
  };
}
