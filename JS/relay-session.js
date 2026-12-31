import { boundedWebSocket, CONNECT_TIMEOUT } from "./relay-transport.js";

// One session owns the account's selected sockets. Discovery still uses
// short-lived connections; history and publishing share these sockets.
export function createRelaySession(targetUrls, { onProgress, retryBase = 3000 } = {}) {
  const entries = new Map(targetUrls.map(url => [url, { url, attempts: 0 }]));
  let active = true;
  function report(entry, phase) {
    if (active) onProgress?.(entry.url, phase);
  }
  function clearRetry(entry) {
    clearTimeout(entry.timer);
    entry.timer = undefined;
  }
  function retire(entry, relay) {
    if (entry.relay !== relay) return;
    entry.relay = undefined;
    entry.promise = undefined;
    entry.ready = false;
    entry.abort?.abort();
    entry.abort = undefined;
    relay.onclose = null;
    relay.close();
  }
  function retry(entry, Relay) {
    if (!active || entry.timer || entry.blocked) return;
    report(entry, "reconnecting");
    const ms = Math.min(60000, retryBase * 2 ** Math.min(entry.attempts++, 5));
    entry.timer = setTimeout(() => {
      entry.timer = undefined;
      if (active) void ensure(entry, Relay).catch(() => {});
    }, ms);
  }
  async function ensure(entry, Relay) {
    if (!active) throw new Error("relay session closed");
    if (entry.blocked) throw new Error("receive limit");
    if (entry.ready && entry.relay?.connected !== false) return entry.relay;
    if (entry.promise) return entry.promise;
    clearRetry(entry);
    if (entry.relay) retire(entry, entry.relay);
    const relay = new Relay(entry.url, { enableReconnect: false, enablePing: false,
      websocketImplementation: boundedWebSocket(() => {
        if (!active || entry.relay !== relay) return;
        entry.blocked = true;
        report(entry, "blocked");
      })
    });
    const abort = new AbortController();
    entry.relay = relay;
    relay.onnotice = () => {};
    entry.abort = abort;
    report(entry, "connecting");
    relay.onclose = () => {
      if (entry.relay !== relay) return;
      retire(entry, relay);
      retry(entry, Relay);
    };
    const promise = (async () => {
      try {
        await Promise.resolve().then(() => {
          if (!active || entry.relay !== relay) throw new Error("relay session closed");
          return relay.connect({ timeout: CONNECT_TIMEOUT, abort: abort.signal });
        });
        if (!active || entry.relay !== relay) throw new Error("relay session closed");
        entry.ready = true;
        entry.attempts = 0;
        report(entry, "connected");
        return relay;
      } catch (error) {
        if (entry.relay === relay) {
          retire(entry, relay);
          retry(entry, Relay);
        }
        throw error;
      } finally {
        if (entry.relay === relay) entry.promise = undefined;
      }
    })();
    entry.promise = promise;
    return promise;
  }
  return {
    async run(url, Relay, task) {
      const entry = entries.get(url);
      if (!active || !entry) throw new Error("relay session closed or relay not selected");
      const relay = await ensure(entry, Relay);
      if (!active || entry.relay !== relay) throw new Error("relay session closed");
      return task(relay);
    },
    close() {
      if (!active) return;
      active = false;
      for (const entry of entries.values()) {
        clearRetry(entry);
        if (entry.relay) retire(entry, entry.relay);
      }
      entries.clear();
    }
  };
}
