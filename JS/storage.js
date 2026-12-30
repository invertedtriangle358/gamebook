import { endingIds, legacyEndingId } from "./scenario.js";

export const SAVE_KEY = "nostr-gamebook:vol0:endings:v1";
export const ENDING_KEY_PREFIX = "nostr-gamebook:vol0:ending:v2:";
const LEGACY_KEY = "endings";
export const endingKey = id => ENDING_KEY_PREFIX + encodeURIComponent(id);

export function createEndingStore(scenes, storage, onError = () => {}) {
  const known = endingIds(scenes);
  const unlocked = new Set();
  let warned = false;
  function warn() {
    if (warned) return;
    warned = true;
    onError("保存データを読み書きできません。今回のプレイは続けられます。");
  }
  function persist(id) {
    try {
      if (!storage) throw new Error("Storage unavailable");
      // One independent key per achievement: concurrent tabs cannot overwrite
      // a different ending, even if they save at exactly the same time.
      storage.setItem(endingKey(id), "1");
    } catch { warn(); }
  }

  try {
    if (!storage) throw new Error("Storage unavailable");
    const current = storage.getItem(SAVE_KEY);
    const raw = current ?? storage.getItem(LEGACY_KEY);
    if (raw !== null) {
      const values = JSON.parse(raw);
      if (!Array.isArray(values)) throw new Error("Invalid save");
      for (const value of values) {
        const id = current === null ? legacyEndingId(scenes, value) : value;
        if (known.has(id)) { unlocked.add(id); persist(id); }
      }
    }
  } catch { warn(); }

  function has(id) {
    if (!known.has(id)) return false;
    if (unlocked.has(id)) return true;
    try {
      if (storage?.getItem(endingKey(id)) === "1") {
        unlocked.add(id);
        return true;
      }
    } catch { warn(); }
    return false;
  }

  return {
    has,
    unlock(id) {
      if (!known.has(id) || has(id)) return false;
      unlocked.add(id);
      persist(id);
      return true;
    }
  };
}
