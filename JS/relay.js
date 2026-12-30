import { legacyEndingId } from "./scenario.js";

export const GAME_ID = "invertedtriangle358/gamebook/vol0";
export const RELAY_URLS = Object.freeze([
  "wss://relay.damus.io",
  "wss://yabu.me",
  "wss://r.kojira.io",
  "wss://relay.barine.co"
]);
const CONNECT_TIMEOUT = 5000;
const READ_TIMEOUT = 5000;
const PUBLISH_TIMEOUT = 5000;
const SIGNER_TIMEOUT = 90000;
const MAX_EVENTS = 50;
export const MAX_NOTE_LENGTH = 4096;
const isPubkey = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);

function deadline(promise, ms) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("Timeout")), ms); })
  ]).finally(() => clearTimeout(timer));
}

export function makeResultEvent(scene, now = Date.now()) {
  if (!scene?.end) throw new Error("終了シーンではありません。");
  return {
    kind: 1,
    created_at: Math.floor(now / 1000),
    tags: [["t", "novelgame"], ["game", GAME_ID], ["ending", scene.id]],
    content: `ゲーム終了: ${scene.end}`
  };
}

export function makeNoteEvent(content, now = Date.now()) {
  if (typeof content !== "string" || !content.trim() || content.length > MAX_NOTE_LENGTH) {
    throw new Error("投稿本文が空か、文字数の上限を超えています。");
  }
  return { kind: 1, created_at: Math.floor(now / 1000), tags: [], content };
}

// Relay subscriptions also verify signatures and match filters in nostr-tools.
// Apply game-level checks independently; a valid signature isn't a valid ending.
export function readEnding(event, pubkey, scenes) {
  if (event?.kind !== 1 || event.pubkey !== pubkey || !Array.isArray(event.tags) ||
      typeof event.content !== "string") return undefined;
  const tags = event.tags;
  if (!tags.every(tag => Array.isArray(tag) && tag.every(value => typeof value === "string"))) return undefined;
  if (!tags.some(tag => tag[0] === "t" && tag[1] === "novelgame")) return undefined;
  const endings = tags.filter(tag => tag[0] === "ending");
  const games = tags.filter(tag => tag[0] === "game");
  if (endings.length !== 1 || typeof endings[0][1] !== "string") return undefined;
  if (games.length === 1 && games[0][1] === GAME_ID) {
    const scene = scenes.get(endings[0][1]);
    return scene?.end ? scene.id : undefined;
  }
  // Compatibility with already-published v0 records. Do not accept foreign game IDs.
  if (games.length !== 0) return undefined;
  const legacy = endings[0][1];
  return event.content === `ゲーム終了: ${legacy}` ? legacyEndingId(scenes, legacy) : undefined;
}

function signedFields(event) {
  if (!event || !Array.isArray(event.tags)) throw new Error("署名結果が不正です。");
  return {
    kind: event.kind, created_at: event.created_at, content: event.content,
    tags: event.tags.map(tag => Array.isArray(tag) ? [...tag] : tag),
    pubkey: event.pubkey, id: event.id, sig: event.sig
  };
}

// Classify untrusted relay errors; never display the raw remote message.
function failureReason(error) {
  const message = String(error?.message ?? error ?? "").toLowerCase();
  if (/timeout|timed out/.test(message)) return "タイムアウト";
  if (/auth|required.*auth/.test(message)) return "認証が必要";
  if (/rate.limit|too many/.test(message)) return "レート制限";
  if (/restricted|blocked|payment|whitelist|forbidden/.test(message)) return "投稿・取得制限";
  if (/closed|disconnect/.test(message)) return "接続終了";
  return "通信・リレー応答エラー";
}

export function createNostrClient({ loadLibrary = () => import("./vendor/nostr.js"), urls = RELAY_URLS } = {}) {
  // Keep signed events in memory after an unacknowledged publish. A retry
  // must use the exact same ID, since a relay may have stored the first event.
  const pending = new Map();
  // Only one unsent free-form draft is cached; game results have separate keys.
  let pendingNote;
  async function withRelay(url, Relay, task, onProgress) {
    const relay = new Relay(url, { enableReconnect: false, enablePing: false });
    try {
      onProgress?.(url, "connecting");
      await relay.connect({ timeout: CONNECT_TIMEOUT });
      onProgress?.(url, "connected");
      return await task(relay);
    } finally {
      relay.close();
      onProgress?.(url, "closed");
    }
  }

  async function getHistory(relay, pubkey, scenes) {
    return new Promise(resolve => {
      const found = new Set();
      let count = 0;
      let sub;
      let done = false;
      const finish = (status, reason = "") => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        sub?.close();
        resolve({ status: status === "failed" && found.size ? "partial" : status,
          reason, endings: found, count });
      };
      const timer = setTimeout(() => finish("failed", "履歴取得タイムアウト"), READ_TIMEOUT);
      try {
        sub = relay.subscribe([{ kinds: [1], authors: [pubkey], "#t": ["novelgame"], limit: MAX_EVENTS }], {
          eoseTimeout: READ_TIMEOUT + 1000,
          onevent(event) {
            if (done) return;
            const id = readEnding(event, pubkey, scenes);
            if (id) found.add(id);
            if (++count >= MAX_EVENTS) finish("partial", "取得上限");
          },
          oneose: () => finish("success"),
          onclose: reason => finish("failed", failureReason(reason))
        });
        if (done) sub.close();
      } catch (error) {
        finish("failed", failureReason(error));
      }
    });
  }

  async function history(pubkey, scenes, { onProgress } = {}) {
    if (!isPubkey(pubkey)) throw new Error("公開鍵が不正です。");
    const { Relay } = await loadLibrary();
    const results = await Promise.all(urls.map(async url => {
      try {
        return { url, ...(await withRelay(url, Relay, relay => getHistory(relay, pubkey, scenes), onProgress)) };
      } catch (error) {
        return { url, status: "failed", reason: "接続失敗: " + failureReason(error), endings: new Set(), count: 0 };
      }
    }));
    const endings = new Set(results.flatMap(result => [...result.endings]));
    return { pubkey, endings, results, success: results.filter(r => r.status === "success").length,
      partial: results.filter(r => r.status === "partial").length, total: urls.length };
  }

  async function publishTemplate(signer, pubkey, template, key, isNote,
      { isCurrent = () => true, signerTimeout = SIGNER_TIMEOUT, onProgress } = {}) {
    if (!isPubkey(pubkey) || typeof signer?.signEvent !== "function") {
      throw new Error("Nostrに接続してください。");
    }
    const { Relay, verifyEvent } = await loadLibrary();
    let signed = isNote ? (pendingNote?.key === key ? pendingNote.event : undefined) : pending.get(key);
    if (signed) {
      // Reuse only for the same currently selected account.
      if (typeof signer.getPublicKey !== "function" ||
          await deadline(signer.getPublicKey(), signerTimeout) !== pubkey || !isCurrent()) {
        throw new Error("署名結果またはアカウントが一致しません。再接続してください。");
      }
    } else {
      const request = { ...template, tags: template.tags.map(tag => [...tag]) };
      signed = signedFields(await deadline(signer.signEvent(request), signerTimeout));
      if (signed.pubkey !== pubkey || signed.kind !== template.kind ||
          signed.created_at !== template.created_at || signed.content !== template.content ||
          JSON.stringify(signed.tags) !== JSON.stringify(template.tags) || !verifyEvent(signed) || !isCurrent()) {
        throw new Error("署名結果またはアカウントが一致しません。再接続してください。");
      }
      if (isNote) pendingNote = { key, event: signed };
      else pending.set(key, signed);
    }
    if (!isCurrent()) throw new Error("アカウントが変更されました。");
    const results = await Promise.all(urls.map(async url => {
      try {
        await withRelay(url, Relay, relay => {
          if (!isCurrent()) throw new Error("account changed");
          relay.publishTimeout = PUBLISH_TIMEOUT;
          return deadline(relay.publish(signed), PUBLISH_TIMEOUT + 1000);
        }, onProgress);
        return { url, status: "success", reason: "" };
      } catch (error) {
        return { url, status: "failed", reason: failureReason(error) };
      }
    }));
    const success = results.filter(result => result.status === "success").length;
    if (success) {
      if (isNote) { if (pendingNote?.key === key) pendingNote = undefined; }
      else pending.delete(key);
    }
    return { success, total: urls.length, results, eventId: signed.id };
  }

  return {
    history,
    async connect(signer, scenes) {
      if (typeof signer?.getPublicKey !== "function" || typeof signer?.signEvent !== "function") {
        throw new Error("Nostr署名拡張が見つかりません。");
      }
      const pubkey = await deadline(signer.getPublicKey(), SIGNER_TIMEOUT);
      return history(pubkey, scenes);
    },

    publish(signer, pubkey, scene, options) {
      return publishTemplate(signer, pubkey, makeResultEvent(scene), JSON.stringify([pubkey, scene.id]), false, options);
    },
    publishNote(signer, pubkey, content, options) {
      return publishTemplate(signer, pubkey, makeNoteEvent(content), JSON.stringify([pubkey, content]), true, options);
    },
    clearNoteRetry() { pendingNote = undefined; }
  };
}
