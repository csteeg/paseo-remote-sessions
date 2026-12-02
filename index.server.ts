import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  getStateRpc,
  refreshStateRpc,
  setAgentRemoteControlRpc,
  startCodexPairingRpc,
  stateWatchSubscription,
} from "./shared/rpc";
import { remoteSessionsSettings } from "./shared/settings";
import { RemoteSessionsService } from "./server/service";

export default function contribute(server: PluginServerContext) {
  const service = new RemoteSessionsService();

  const settingsHandle = server.registerSettings(remoteSessionsSettings);
  void settingsHandle
    .read()
    .then((state) => service.applySettings(state))
    .catch((error: unknown) => {
      console.error("[RemoteSessions] Failed to read settings", error);
    });
  const stopSettings = settingsHandle.subscribe((next) => {
    service.applySettings(next);
  });

  void service.start().catch((error: unknown) => {
    console.error("[RemoteSessions] Startup failed", error);
  });

  const removeOpenHook = server.addHook("agent.open.before", async ({ request }, context) => {
    return service.onAgentOpenBefore(request, context);
  });

  const removeCloseHook = server.addHook("agent.close.after", async ({ agent }) => {
    service.onAgentClosed(agent.id);
  });

  const removeArchiveHook = server.addHook("agent.archive.after", async ({ agent }) => {
    service.onAgentArchived(agent.id);
  });

  server.handle(getStateRpc, async () => service.getSnapshot());

  server.handle(refreshStateRpc, async ({ agentId }) => service.refreshState(agentId));

  server.handle(setAgentRemoteControlRpc, async ({ agentId, enabled }, { paseo }) =>
    service.setAgentRemoteControl(agentId, enabled, paseo),
  );

  server.handle(startCodexPairingRpc, async ({ agentId, accountHome }) =>
    service.startCodexPairing({ agentId, accountHome }),
  );

  server.handle(stateWatchSubscription, (_input, { push, signal }) => {
    void push(service.getSnapshot()).catch(() => undefined);
    const unsubscribe = service.subscribe(() => {
      if (!signal.aborted) {
        void push(service.getSnapshot()).catch(() => undefined);
      }
    });
    signal.addEventListener("abort", () => unsubscribe(), { once: true });
  });

  return async () => {
    stopSettings();
    removeOpenHook();
    removeCloseHook();
    removeArchiveHook();
    await service.stop();
  };
}
