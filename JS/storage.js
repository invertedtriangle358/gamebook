import { endingIds, legacyEndingId } from "./scenario.js";

export const SAVE_KEY = "nostr-gamebook:vol0:endings:v1";
const LEGACY_KEY = "endings";

export function createEndingStore(scenes, storage, onError = () => {}) {
  const known = endingIds(scenes);
  const unlocked = new Set();
  function warn() {
    onError("保存データを読み書きできません。今回のプレイは続けられます。");
  }
  function persist() {
    try {
      if (!storage) throw new Error("Storage unavailable");
      storage.setItem(SAVE_KEY, JSON.stringify([...unlocked]));
    } catch {
      warn();
    }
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
        if (known.has(id)) unlocked.add(id);
      }
      if (current === null) persist();
    }
  } catch {
    warn();
  }

  return {
    has: id => unlocked.has(id),
    unlock(id) {
      if (!known.has(id) || unlocked.has(id)) return false;
      unlocked.add(id);
      persist();
      return true;
    }
  };
}
