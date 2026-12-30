import { endingIds, legacyEndingId } from "./scenario.js";

export const SAVE_KEY = "nostr-gamebook:vol0:endings:v1";
export const ENDING_KEY_PREFIX = "nostr-gamebook:vol0:ending:v2:";
export const LEGACY_KEY = "endings";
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
    // A deletion in another tab must invalidate cached achievements.
    sync(key, newValue) {
      if (key === null) unlocked.clear();
      else if (key.startsWith(ENDING_KEY_PREFIX) && newValue !== "1") {
        for (const id of unlocked) if (endingKey(id) === key) unlocked.delete(id);
      }
    },
    reset() {
      unlocked.clear();
      if (!storage) return true; // memory-only session
      try {
        // Remove legacy data first so reloading cannot migrate it back.
        storage.removeItem(SAVE_KEY);
        storage.removeItem(LEGACY_KEY);
        // Include obsolete scene IDs without touching unrelated app/login keys.
        for (let i = storage.length - 1; i >= 0; i--) {
          const key = storage.key(i);
          if (key?.startsWith(ENDING_KEY_PREFIX)) storage.removeItem(key);
        }
        return true;
      } catch { warn(); return false; }
    },
    unlock(id) {
      if (!known.has(id) || has(id)) return false;
      unlocked.add(id);
      persist(id);
      return true;
    }
  };
}
