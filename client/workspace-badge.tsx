import { useSyncExternalStore } from "react";
import type { PluginWorkspaceRowBadgeItemProps } from "@getpaseo/plugin/client";
import { WorkspaceRowBadge, type WorkspaceRowBadgeTone } from "@getpaseo/plugin/client/ui";
import type { AgentRemoteState } from "../shared/model";
import type { RemoteSessionsStore } from "./store";

export function selectWorkspaceBadgeState(
  agents: Readonly<Record<string, AgentRemoteState>>,
  workspaceId: string,
): { tone: WorkspaceRowBadgeTone; accessibilityLabel: string } | null {
  let hasConnecting = false;
  let hasError = false;
  let hasDisconnectedRemote = false;

  for (const agent of Object.values(agents)) {
    if (agent.workspaceId !== workspaceId) continue;
    if (agent.status === "connected") {
      return {
        tone: "success",
        accessibilityLabel: "Remote Control connected",
      };
    }
    if (agent.status === "connecting") {
      hasConnecting = true;
    } else if (agent.status === "error") {
      hasError = true;
    } else if (agent.status === "disconnected" && agent.isRemoteSession) {
      hasDisconnectedRemote = true;
    }
  }

  if (hasConnecting) {
    return {
      tone: "info",
      accessibilityLabel: "Remote Control connecting",
    };
  }
  if (hasError) {
    return {
      tone: "danger",
      accessibilityLabel: "Remote Control error",
    };
  }
  if (hasDisconnectedRemote) {
    return {
      tone: "muted",
      accessibilityLabel: "Remote session",
    };
  }
  return null;
}

export function createWorkspaceRowBadgeComponent(store: RemoteSessionsStore) {
  return function RemoteSessionsWorkspaceBadge({
    workspaceId,
  }: PluginWorkspaceRowBadgeItemProps) {
    const snapshot = useSyncExternalStore(
      store.subscribe,
      store.getSnapshot,
      store.getSnapshot,
    );
    const badge = selectWorkspaceBadgeState(snapshot.agents, workspaceId);
    if (!badge) return null;
    return (
      <WorkspaceRowBadge
        icon="Radio"
        tone={badge.tone}
        accessibilityLabel={badge.accessibilityLabel}
      />
    );
  };
}
