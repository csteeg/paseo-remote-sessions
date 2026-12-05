import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  getStateRpc,
  importRemoteSessionsRpc,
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

  const removeTurnAfterHook = server.addHook("agent.turn.after", async ({ agent }, context) => {
    service.onAgentTitleObserved(agent.id, agent.title, context);
  });

  server.handle(getStateRpc, async (_input, { paseo }) => {
    service.attachPaseo(paseo);
    return service.getSnapshot();
  });

  server.handle(refreshStateRpc, async ({ agentId }, { paseo }) => {
    service.attachPaseo(paseo);
    return service.refreshState(agentId);
  });

  server.handle(setAgentRemoteControlRpc, async ({ agentId, enabled }, { paseo }) => {
    service.attachPaseo(paseo);
    return service.setAgentRemoteControl(agentId, enabled, paseo);
  });

  server.handle(startCodexPairingRpc, async ({ agentId, accountHome }, { paseo }) => {
    service.attachPaseo(paseo);
    return service.startCodexPairing({ agentId, accountHome });
  });

  server.handle(importRemoteSessionsRpc, async (_input, { paseo }) => {
    service.attachPaseo(paseo);
    return service.importRemoteSessionsNow(paseo);
  });

  server.handle(stateWatchSubscription, (_input, { paseo, push, signal }) => {
    service.attachPaseo(paseo);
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
    removeTurnAfterHook();
    await service.stop();
  };
}
