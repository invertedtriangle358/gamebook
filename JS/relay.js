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

export function createNostrClient({ loadLibrary = () => import("./vendor/nostr.js"), urls = RELAY_URLS } = {}) {
  async function withRelay(url, Relay, task) {
    const relay = new Relay(url, { enableReconnect: false, enablePing: false });
    try {
      await relay.connect({ timeout: CONNECT_TIMEOUT });
      return await task(relay);
    } finally {
      relay.close();
    }
  }

  async function getHistory(relay, pubkey, scenes) {
    return new Promise((resolve, reject) => {
      const found = new Set();
      let count = 0;
      let sub;
      let done = false;
      const finish = error => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        sub?.close();
        if (error) reject(error); else resolve(found);
      };
      const timer = setTimeout(() => finish(new Error("History timeout")), READ_TIMEOUT);
      try {
        sub = relay.subscribe([{ kinds: [1], authors: [pubkey], "#t": ["novelgame"], limit: MAX_EVENTS }], {
          eoseTimeout: READ_TIMEOUT + 1000,
          onevent(event) {
            if (done) return;
            const id = readEnding(event, pubkey, scenes);
            if (id) found.add(id);
            if (++count >= MAX_EVENTS) finish();
          },
          oneose: () => finish(),
          onclose: () => finish(new Error("Subscription closed"))
        });
        if (done) sub.close();
      } catch (error) {
        finish(error);
      }
    });
  }

  return {
    async connect(signer, scenes) {
      if (typeof signer?.getPublicKey !== "function" || typeof signer?.signEvent !== "function") {
        throw new Error("Nostr署名拡張が見つかりません。");
      }
      const pubkey = await deadline(signer.getPublicKey(), SIGNER_TIMEOUT);
      if (!isPubkey(pubkey)) throw new Error("公開鍵が不正です。");
      const { Relay } = await loadLibrary();
      const results = await Promise.allSettled(urls.map(url =>
        withRelay(url, Relay, relay => getHistory(relay, pubkey, scenes))
      ));
      const endings = new Set();
      let success = 0;
      for (const result of results) {
        if (result.status === "fulfilled") {
          success++;
          for (const id of result.value) endings.add(id);
        }
      }
      return { pubkey, endings, success, total: urls.length };
    },

    async publish(signer, pubkey, scene) {
      if (!isPubkey(pubkey) || typeof signer?.signEvent !== "function") {
        throw new Error("Nostrに接続してください。");
      }
      const { Relay, verifyEvent } = await loadLibrary();
      const template = makeResultEvent(scene);
      const request = { ...template, tags: template.tags.map(tag => [...tag]) };
      const signed = signedFields(await deadline(signer.signEvent(request), SIGNER_TIMEOUT));
      if (signed.pubkey !== pubkey || signed.kind !== template.kind ||
          signed.created_at !== template.created_at || signed.content !== template.content ||
          JSON.stringify(signed.tags) !== JSON.stringify(template.tags) || !verifyEvent(signed)) {
        throw new Error("署名結果またはアカウントが一致しません。再接続してください。");
      }
      const results = await Promise.allSettled(urls.map(url =>
        withRelay(url, Relay, relay => {
          relay.publishTimeout = PUBLISH_TIMEOUT;
          return deadline(relay.publish(signed), PUBLISH_TIMEOUT + 1000);
        })
      ));
      return { success: results.filter(result => result.status === "fulfilled").length, total: urls.length };
    }
  };
}
