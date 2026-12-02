import type {
  PluginButton,
  PluginButtonContentProps,
  PluginButtonRegistration,
  PluginClientContext,
} from "@getpaseo/plugin/client";
import {
  REMOTE_STATUS_LABELS,
  type AgentRemoteState,
  type RemoteSessionsSnapshot,
} from "../shared/model";
import { AgentRemotePopover } from "./agent-popover";
import type { RemoteSessionsStore } from "./store";

interface TrackedAgent {
  id: string;
  workspaceId: string;
  provider: "claude" | "codex";
}

function pillPresentation(
  agent: TrackedAgent,
  snapshot: RemoteSessionsSnapshot,
): { visible: boolean; label: string; title: string; icon: string } {
  const state: AgentRemoteState | undefined = snapshot.agents[agent.id];
  const enabledGlobally =
    agent.provider === "claude"
      ? snapshot.settings.claudeRemoteControlEnabled
      : snapshot.settings.codexSharedDaemonEnabled ||
        snapshot.settings.codexRemoteControlEnabled;

  if (!enabledGlobally && !state) {
    return {
      visible: false,
      label: "Remote",
      title: "Remote Sessions",
      icon: "Radio",
    };
  }

  const status = state?.status ?? "disabled";
  const statusLabel = REMOTE_STATUS_LABELS[status];
  const label =
    status === "connected"
      ? "Remote"
      : status === "connecting"
        ? "Remote…"
        : status === "error" || status === "unsupported"
          ? `Remote: ${statusLabel}`
          : "Remote";
  const icon =
    status === "connected"
      ? "Radio"
      : status === "error" || status === "unsupported"
        ? "AlertTriangle"
        : "Radio";

  return {
    visible: true,
    label,
    title: `${agent.provider === "claude" ? "Claude" : "Codex"} Remote Control (${statusLabel})`,
    icon,
  };
}

function createPopoverComponent(
  store: RemoteSessionsStore,
  agent: TrackedAgent,
  onOpenSettings: () => void,
) {
  return function Popover(props: PluginButtonContentProps) {
    return (
      <AgentRemotePopover
        {...props}
        store={store}
        agentId={agent.id}
        provider={agent.provider}
        onOpenSettings={onOpenSettings}
      />
    );
  };
}

export function contributeRemotePills(
  client: PluginClientContext,
  store: RemoteSessionsStore,
  onOpenSettings: () => void,
): () => void {
  const agents = new Map<string, TrackedAgent>();
  const pills = new Map<string, { registration: PluginButtonRegistration; face: string }>();
  const lifetime = new AbortController();
  let stopped = false;

  const track = (agent: { id: string; workspaceId?: string | null; provider: string }) => {
    if (!agent.workspaceId) return;
    if (agent.provider !== "claude" && agent.provider !== "codex") {
      agents.delete(agent.id);
      return;
    }
    agents.set(agent.id, {
      id: agent.id,
      workspaceId: agent.workspaceId,
      provider: agent.provider,
    });
  };

  const sync = () => {
    if (stopped) return;
    const snapshot = store.getSnapshot();

    for (const [id, entry] of pills.entries()) {
      if (!agents.has(id)) {
        entry.registration.remove();
        pills.delete(id);
      }
    }

    for (const agent of agents.values()) {
      const pres = pillPresentation(agent, snapshot);
      const face = `${pres.visible}|${pres.label}|${pres.title}|${pres.icon}`;
      const existing = pills.get(agent.id);

      if (!pres.visible) {
        if (existing) {
          existing.registration.remove();
          pills.delete(agent.id);
        }
        continue;
      }

      if (!existing) {
        const button: PluginButton = {
          title: pres.title,
          label: pres.label,
          icon: pres.icon,
          visible: true,
          behavior: {
            kind: "popover",
            Content: createPopoverComponent(store, agent, onOpenSettings),
          },
        };
        const registration = client.addComposerPill({
          id: "remote-control",
          workspaceId: agent.workspaceId,
          agentId: agent.id,
          button,
        });
        pills.set(agent.id, { registration, face });
      } else if (existing.face !== face) {
        existing.registration.update({
          title: pres.title,
          label: pres.label,
          icon: pres.icon,
          visible: true,
        });
        existing.face = face;
      }
    }
  };

  const unsubscribeStore = store.subscribe(sync);

  void client.paseo.agents
    .list({
      subscribe: {},
      signal: lifetime.signal,
      sort: [{ key: "updated_at", direction: "desc" }],
      page: { limit: 200 },
    })
    .then(({ subscription }) => {
      subscription.subscribe({
        snapshot: ({ entries }) => {
          agents.clear();
          for (const { agent } of entries) track(agent);
          sync();
        },
        update: (message) => {
          if (message.type !== "agent_update") return;
          const update = message.payload;
          if (update.kind === "remove") {
            agents.delete(update.agentId);
          } else {
            track(update.agent);
          }
          sync();
        },
      });
    })
    .catch((error: unknown) => {
      if (!stopped) console.warn("[RemoteSessions] Agent pill subscription failed", error);
    });

  return () => {
    stopped = true;
    lifetime.abort();
    unsubscribeStore();
    for (const pill of pills.values()) {
      pill.registration.remove();
    }
    pills.clear();
  };
}
