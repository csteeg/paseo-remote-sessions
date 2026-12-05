import type { PluginClientContext } from "@getpaseo/plugin/client";
import { importRemoteSessionsRpc, setAgentRemoteControlRpc } from "./shared/rpc";
import { contributeWorkspaceHeaderButtons } from "./client/header-button";
import { RemoteSessionsSettingsScreen } from "./client/settings-screen";
import { createRemoteSessionsStore } from "./client/store";
import { openExternal } from "./client/web";
import { createWorkspaceRowBadgeComponent } from "./client/workspace-badge";

export default function contribute(client: PluginClientContext) {
  const store = createRemoteSessionsStore(client);
  store.start();

  const openSettings = () => {
    client.openSettings("general");
  };

  const removeSettings = client.addSettingsScreen({
    id: "general",
    title: "Remote Sessions",
    icon: "Radio",
    Component: (props) => <RemoteSessionsSettingsScreen {...props} store={store} />,
  });

  const removeWorkspaceBadge =
    typeof client.addWorkspaceRowBadgeItem === "function"
      ? client.addWorkspaceRowBadgeItem({
          id: "remote-control",
          title: "Remote Control",
          icon: "Radio",
          Component: createWorkspaceRowBadgeComponent(store),
        })
      : () => {};

  const removeHeaderButtons = contributeWorkspaceHeaderButtons(
    client,
    store,
    openSettings,
  );

  const removeOpenSettingsCommand = client.addCommandCenterItem({
    id: "open-settings",
    title: "Remote Sessions: Settings",
    icon: "Radio",
    context: "global",
    onSelect() {
      openSettings();
    },
  });

  const removeImportRemoteSessionsCommand = client.addCommandCenterItem({
    id: "import-remote-sessions",
    title: "Remote Sessions: Import Remote Sessions",
    icon: "Radio",
    context: "global",
    async onSelect({ rpc }) {
      await rpc(importRemoteSessionsRpc, {});
    },
  });

  const removeToggleClaudeCommand = client.addCommandCenterItem({
    id: "toggle-claude-remote-control",
    title: "Remote Sessions: Toggle Claude Remote Control",
    icon: "Radio",
    context: "agent",
    async onSelect({ agent, rpc }) {
      const current = store.getSnapshot().agents[agent.id];
      const nextEnabled = !(current?.enabled === true);
      await rpc(setAgentRemoteControlRpc, { agentId: agent.id, enabled: nextEnabled });
    },
  });

  const removeOpenInClaudeCommand = client.addCommandCenterItem({
    id: "open-in-claude",
    title: "Remote Sessions: Open in Claude",
    icon: "ExternalLink",
    context: "agent",
    async onSelect({ agent }) {
      const url = store.getSnapshot().agents[agent.id]?.sessionUrl;
      if (url) {
        await openExternal(url);
      }
    },
  });

  return () => {
    removeOpenInClaudeCommand();
    removeToggleClaudeCommand();
    removeImportRemoteSessionsCommand();
    removeOpenSettingsCommand();
    removeHeaderButtons();
    removeWorkspaceBadge();
    removeSettings();
    store.stop();
  };
}
