// Limits apply before nostr-tools parses JSON or verifies signatures.
// Native WebSocket may already have buffered data; these limits reduce
// application-level work, not all network-layer denial of service.
export const CONNECT_TIMEOUT = 5000;
export const MAX_MESSAGE_LENGTH = 256 * 1024; // UTF-16 code units
const MESSAGE_BURST = 128;
const MESSAGES_PER_SECOND = 40;
const DATA_BURST = 2 * 1024 * 1024;
const DATA_PER_SECOND = 256 * 1024;

export function createReceiveBudget(now = () => performance.now()) {
  let last = now(), messages = MESSAGE_BURST, data = DATA_BURST;
  return value => {
    if (typeof value !== "string" || value.length > MAX_MESSAGE_LENGTH) return false;
    const current = now();
    const elapsed = Math.max(0, current - last) / 1000;
    last = current;
    messages = Math.min(MESSAGE_BURST, messages + elapsed * MESSAGES_PER_SECOND);
    data = Math.min(DATA_BURST, data + elapsed * DATA_PER_SECOND);
    if (messages < 1 || data < value.length) return false;
    messages--;
    data -= value.length;
    return true;
  };
}

// Register a listener before nostr-tools installs its onmessage handler.
export function boundedWebSocket(onLimit, Socket = globalThis.WebSocket) {
  if (!Socket) return undefined;
  return class extends Socket {
    constructor(...args) {
      super(...args);
      const accept = createReceiveBudget();
      let blocked = false;
      this.addEventListener("message", event => {
        if (!blocked && accept(event.data)) return;
        event.stopImmediatePropagation();
        if (blocked) return;
        blocked = true;
        onLimit?.();
        // Browser close() only permits 1000 or application codes 3000–4999.
        this.close(4008, "receive limit");
      });
    }
  };
}
