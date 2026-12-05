import type { PluginClientContext } from "@getpaseo/plugin/client";
import type { RemoteSessionsSnapshot } from "../shared/model";
import { getStateRpc, refreshStateRpc, stateWatchSubscription } from "../shared/rpc";
import { DEFAULT_REMOTE_SESSIONS_SETTINGS } from "../shared/settings";

export interface RemoteSessionsStore {
  getSnapshot(): RemoteSessionsSnapshot;
  subscribe(listener: () => void): () => void;
  refresh(agentId?: string): Promise<void>;
  start(): void;
  stop(): void;
}

const EMPTY_SNAPSHOT: RemoteSessionsSnapshot = {
  settings: DEFAULT_REMOTE_SESSIONS_SETTINGS,
  agents: {},
  codexDaemons: {},
  lastImport: {
    lastImportAt: null,
    importedCount: 0,
    skippedActiveExternalCount: 0,
    error: null,
  },
  zeroSubDetected: false,
  nodeAvailable: true,
  nodeError: null,
};

export function createRemoteSessionsStore(
  client: PluginClientContext,
): RemoteSessionsStore {
  let snapshot: RemoteSessionsSnapshot = EMPTY_SNAPSHOT;
  const listeners = new Set<() => void>();
  let stopWatch: (() => void) | null = null;
  let stopped = false;

  const publish = (next: RemoteSessionsSnapshot) => {
    snapshot = next;
    for (const listener of listeners) {
      try {
        listener();
      } catch {
        // ignore listener errors
      }
    }
  };

  return {
    getSnapshot() {
      return snapshot;
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    async refresh(agentId?: string) {
      if (stopped) return;
      try {
        const next = await client.rpc(refreshStateRpc, agentId ? { agentId } : {});
        if (!stopped) publish(next);
      } catch {
        // ignore transient refresh failure
      }
    },
    start() {
      if (stopped || stopWatch) return;
      void client
        .rpc(getStateRpc, {})
        .then((next) => {
          if (!stopped) publish(next);
        })
        .catch(() => undefined);

      stopWatch = client.subscribe(
        stateWatchSubscription,
        {},
        (event) => {
          if (!stopped) publish(event);
        },
        {
          onClosed() {
            // Subscription may close on daemon reconnect; user or next open refreshes.
          },
        },
      );
    },
    stop() {
      stopped = true;
      stopWatch?.();
      stopWatch = null;
      listeners.clear();
    },
  };
}
