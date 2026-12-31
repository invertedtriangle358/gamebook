import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { validateScenario, loadScenario, endingIds, legacyEndingId } from "../JS/scenario.js";
import { createEndingStore, SAVE_KEY, LEGACY_IMPORTED_KEY, endingKey } from "../JS/storage.js";
import { GAME_ID, makeResultEvent, readEnding, createNostrClient } from "../JS/relay.js";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";

const raw = JSON.parse(await readFile(new URL("./fixtures/sample.json", import.meta.url), "utf8"));
const scenes = validateScenario(raw);
const secret = generateSecretKey();
const pubkey = getPublicKey(secret);
const memory = (initial = {}) => {
  const data = new Map(Object.entries(initial));
  return { getItem: key => data.get(key) ?? null, setItem: (key, value) => data.set(key, value),
    removeItem: key => data.delete(key), get length() { return data.size; }, key: i => [...data.keys()][i] ?? null };
};
const sign = event => finalizeEvent(structuredClone(event), secret);

test("existing JSON: all 9 scenes reachable, all 5 endings present", () => {
  const seen = new Set();
  function visit(id) {
    if (seen.has(id)) return;
    seen.add(id);
    for (const choice of scenes.get(id).choices ?? []) visit(choice.next);
  }
  visit("start");
  assert.equal(seen.size, scenes.size);
  assert.equal(scenes.size, 9);
  assert.equal(endingIds(scenes).size, 5);
});

test("rejects missing start, invalid choices, broken links and mixed ending/choice", () => {
  for (const invalid of [
    {}, { start: { text: "x" } },
    { start: { text: "x", choices: [{ label: "x", next: "missing" }] } },
    { start: { text: "x", choices: [{ label: 4, next: "start" }] } },
    { start: { text: "x", end: "end", choices: [] } }
  ]) assert.throws(() => validateScenario(invalid));
});

test("loops are allowed, inherited properties aren't valid scene IDs", () => {
  assert.equal(validateScenario({ start: { text: "x", choices: [{ label: "x", next: "start" }] } }).size, 1);
  assert.throws(() => validateScenario({ start: { text: "x", choices: [{ label: "x", next: "toString" }] } }));
});

test("loading checks HTTP status and malformed JSON", async () => {
  await assert.rejects(loadScenario(async () => ({ ok: false, status: 404 })), /404/);
  await assert.rejects(loadScenario(async () => ({ ok: true, json: async () => { throw new SyntaxError("bad"); } })));
});

test("old display-name saves migrate to stable IDs and reject unknown records", () => {
  const storage = memory({ endings: JSON.stringify([raw.swim.end, "unknown"]) });
  const store = createEndingStore(scenes, storage);
  assert.equal(store.has("swim"), true);
  assert.equal(storage.getItem(endingKey("swim")), "1");
  assert.equal(store.unlock("unknown"), false);
  assert.equal(store.unlock("swim"), false);
  assert.equal(store.unlock("bridge"), true);
  const edited = validateScenario({ ...raw, bridge: { ...raw.bridge, end: "new label" } });
  assert.equal(createEndingStore(edited, storage).has("bridge"), true);
});

test("ambiguous legacy names are not migrated", () => {
  const edited = validateScenario({ ...raw, bridge: { ...raw.bridge, end: raw.swim.end } });
  assert.equal(legacyEndingId(edited, raw.swim.end), undefined);
});

test("corrupt or inaccessible storage does not stop gameplay", () => {
  const warnings = [];
  const bad = createEndingStore(scenes, memory({ [SAVE_KEY]: "bad JSON" }), message => warnings.push(message));
  assert.equal(bad.unlock("swim"), true);
  const unavailable = createEndingStore(scenes, undefined, message => warnings.push(message));
  assert.equal(unavailable.unlock("bridge"), true);
  assert.equal(unavailable.has("bridge"), true);
  assert.ok(warnings.length >= 2);
});

test("game events use stable IDs, filter foreign games, accounts, unknown and malformed IDs", () => {
  const good = sign(makeResultEvent(scenes.get("swim")));
  assert.equal(readEnding(good, pubkey, scenes), "swim");
  assert.equal(readEnding(good, "different", scenes), undefined);
  for (const tags of [
    [["t","novelgame"],["game","other"],["ending","swim"]],
    [["t","novelgame"],["game",GAME_ID],["ending","unknown"]],
    [["t","novelgame"],["game",GAME_ID],["ending",5]],
    [["t","novelgame"],["game",GAME_ID],["ending","swim"],["ending","bridge"]]
  ]) assert.equal(readEnding({ ...good, tags }, pubkey, scenes), undefined);
  assert.equal(readEnding({ ...good, tags: [["t","novelgame"],["ending",raw.swim.end]] }, pubkey, scenes), "swim");
});

test("relay failures are isolated; subscriptions and sockets close", async () => {
  const closed = [], subscribed = [];
  class FakeRelay {
    constructor(url) { this.url = url; }
    async connect(options) { assert.ok(options.timeout > 0); if (this.url === "bad") throw Error("offline"); }
    close() { closed.push(this.url); }
    subscribe(filters, options) {
      assert.deepEqual(filters[0].authors, [pubkey]);
      assert.equal(filters[0].limit, 50);
      queueMicrotask(() => {
        options.onevent(sign(makeResultEvent(scenes.get("swim"))));
        options.onevent(sign(makeResultEvent(scenes.get("swim"))));
        options.oneose();
      });
      return { close() { subscribed.push("closed"); options.onclose(); } };
    }
  }
  const client = createNostrClient({ urls: ["ok", "bad"], loadLibrary: async () => ({ Relay: FakeRelay }) });
  const result = await client.connect({ getPublicKey: async () => pubkey, signEvent: sign }, scenes);
  assert.equal(result.success, 1);
  assert.deepEqual([...result.endings], ["swim"]);
  assert.deepEqual(closed.sort(), ["bad", "ok"]);
  assert.equal(subscribed.length, 1);
});

test("publishing verifies signed fields and signature before connecting", async () => {
  let connections = 0;
  class FakeRelay {
    async connect() { connections++; }
    close() {}
    async publish(event) { assert.equal(event.pubkey, pubkey); }
  }
  const library = await import("../JS/vendor/nostr.js");
  const client = createNostrClient({ urls: ["ok"], loadLibrary: async () => ({ ...library, Relay: FakeRelay }) });
  const scene = scenes.get("swim");
  await assert.rejects(client.publish({ signEvent: async event => sign({ ...event, content: "changed" }) }, pubkey, scene), /一致しません/);
  await assert.rejects(client.publish({ signEvent: async event => ({ ...sign(event), sig: "0".repeat(128) }) }, pubkey, scene), /一致しません/);
  assert.equal(connections, 0);
  const result = await client.publish({ signEvent: async event => sign(event) }, pubkey, scene);
  assert.equal(result.success, 1);
  assert.equal(connections, 1);
});

test("the editable production scenario also validates", async () => {
  const current = JSON.parse(await readFile(new URL("../scenario.json", import.meta.url), "utf8"));
  assert.doesNotThrow(() => validateScenario(current));
});

test("v1 ID migration and independent keys preserve both concurrent tab records", () => {
  const storage = memory({[SAVE_KEY]:JSON.stringify(["swim","unknown"])});
  const a = createEndingStore(scenes, storage), b = createEndingStore(scenes, storage);
  assert.equal(a.has("swim"),true);
  assert.equal(a.unlock("bridge"),true);
  assert.equal(b.unlock("bush"),true);
  assert.equal(a.has("bush"),true);
  assert.equal(b.has("bridge"),true);
  const restored=createEndingStore(scenes,storage);
  for(const id of ["swim","bridge","bush"]) assert.equal(restored.has(id),true);
});

test("received valid history survives a closed/partial subscription", async () => {
  class FakeRelay {
    async connect() {}
    close() {}
    subscribe(filters, options) {
      queueMicrotask(() => {
        options.onevent(sign(makeResultEvent(scenes.get("bridge"))));
        options.onclose("closed");
      });
      return {close(){}};
    }
  }
  const client=createNostrClient({urls:["ok"],loadLibrary:async()=>({Relay:FakeRelay})});
  const result=await client.history(pubkey,scenes);
  assert.equal(result.partial,1);
  assert.equal(result.success,0);
  assert.deepEqual([...result.endings],["bridge"]);
  assert.equal(result.results[0].status,"partial");
});

test("unacknowledged publication retries the exact event without a second signature",async()=>{
  let fail=true, signatures=0;const ids=[];
  class FakeRelay {
    async connect(){}
    close(){}
    async publish(event){ids.push(event.id);if(fail)throw Error("timed out");}
  }
  const library=await import("../JS/vendor/nostr.js");
  const client=createNostrClient({urls:["relay"],loadLibrary:async()=>({...library,Relay:FakeRelay})});
  const signer={getPublicKey:async()=>pubkey,signEvent:async event=>{signatures++;return sign(event);}};
  const first=await client.publish(signer,pubkey,scenes.get("swim"));
  assert.equal(first.success,0);
  fail=false;
  const second=await client.publish(signer,pubkey,scenes.get("swim"));
  assert.equal(second.success,1);
  assert.equal(signatures,1);
  assert.equal(ids[0],ids[1]);
});

test("account switch during signing prevents publication",async()=>{
  const library=await import("../JS/vendor/nostr.js");
  let connections=0;
  class FakeRelay {async connect(){connections++;} close(){}}
  const client=createNostrClient({urls:["ok"],loadLibrary:async()=>({...library,Relay:FakeRelay})});
  let current=true;
  await assert.rejects(client.publish({signEvent:async event=>{current=false;return sign(event);}},pubkey,scenes.get("swim"),{isCurrent:()=>current}),/一致しません/);
  assert.equal(connections,0);
});

test("plain notes have no game tags; changed content and invalid text cannot be sent", async () => {
  const { makeNoteEvent, MAX_NOTE_LENGTH } = await import("../JS/relay.js");
  assert.throws(() => makeNoteEvent("   "));
  assert.throws(() => makeNoteEvent("a".repeat(MAX_NOTE_LENGTH + 1)));
  assert.deepEqual(makeNoteEvent("hello", 123000), { kind: 1, created_at: 123, tags: [], content: "hello" });
  let connections = 0;
  class FakeRelay { async connect() { connections++; } close() {} }
  const library = await import("../JS/vendor/nostr.js");
  const client = createNostrClient({ urls: ["ok"], loadLibrary: async () => ({ ...library, Relay: FakeRelay }) });
  await assert.rejects(client.publishNote({ signEvent: async event => sign({ ...event, content: "changed" }) }, pubkey, "hello"), /一致しません/);
  assert.equal(connections, 0);
  assert.equal(readEnding(sign(makeNoteEvent("hello")), pubkey, scenes), undefined);
});

test("NIP-65 signed list normalizes endpoints, combines modes and rejects unsafe URLs", async () => {
  const { readRelayList, MAX_USER_RELAYS } = await import("../JS/relay.js");
  const { verifyEvent } = await import("../JS/vendor/nostr.js");
  const tags = [["r","wss://one.example/","read"],["r","wss://ONE.example","write"],
    ["r","wss://two.example/path","write"],["r","wss://read.example","read"],
    ["r","ws://insecure.example"],["r","wss://127.0.0.1"],["r","wss://localhost"],
    ["r","wss://host.local"],["r","wss://host.intranet"],["r","wss://user:secret@bad.example"],
    ["r","wss://bad.example?q=secret"],["r","wss://bad.example","other"]];
  const event = sign({kind:10002,created_at:100,tags,content:""});
  assert.deepEqual(readRelayList(event,pubkey,verifyEvent).entries,[
    {url:"wss://one.example",read:true,write:true},
    {url:"wss://two.example/path",read:false,write:true},
    {url:"wss://read.example",read:true,write:false}
  ]);
  assert.equal(readRelayList(event,"0".repeat(64),verifyEvent),undefined);
  const invalid = {...event, sig:"0".repeat(128)};
  assert.equal(readRelayList(invalid,pubkey,verifyEvent),undefined);
  const future=sign({kind:10002,created_at:Math.floor(Date.now()/1000)+601,tags,content:""});
  assert.equal(readRelayList(future,pubkey,verifyEvent),undefined);
  const large = sign({kind:10002,created_at:100,content:"",tags:Array.from({length:20},(_,i)=>["r",`wss://relay${i}.example`])});
  assert.equal(readRelayList(large,pubkey,verifyEvent).entries.length,MAX_USER_RELAYS);
  assert.equal(readRelayList(large,pubkey,verifyEvent).truncated,true);
});

test("relay discovery selects the latest signed list, preserves partial results and returns no relays if absent", async () => {
  const library = await import("../JS/vendor/nostr.js");
  const old = sign({kind:10002,created_at:100,tags:[["r","wss://old.example"]],content:""});
  const latest = sign({kind:10002,created_at:200,tags:[["r","wss://new.example","write"]],content:""});
  let absent = false;
  class FakeRelay {
    constructor(url){ this.url=url; }
    async connect(){}
    close(){}
    subscribe(filters, handlers) {
      assert.deepEqual(filters[0].kinds,[10002]);
      queueMicrotask(()=>{
        if (!absent) handlers.onevent(this.url==="first" ? old : latest);
        if (this.url==="second") handlers.onclose("closed");
        else handlers.oneose();
      });
      return {close(){}};
    }
  }
  const client=createNostrClient({urls:["first","second"],loadLibrary:async()=>({...library,Relay:FakeRelay})});
  const list=await client.fetchRelayList(pubkey);
  assert.equal(list.source,"nip65");
  assert.deepEqual(list.entries,[{url:"wss://new.example",read:false,write:true}]);
  absent=true;
  assert.deepEqual(await client.fetchRelayList(pubkey),{source:"none",entries:[]});
});

test("persistent relay session shares a connection and cancels backoff on close", async () => {
  const { createRelaySession } = await import("../JS/relay.js");
  const instances=[], phases=[];
  class FakeRelay {
    constructor(){instances.push(this);this.connected=false;}
    async connect(){this.connected=true;}
    close(){this.connected=false;}
    drop(){this.connected=false;this.onclose?.();}
  }
  const session=createRelaySession(["selected"],{retryBase:15,onProgress:(_,phase)=>phases.push(phase)});
  try {
    const [a,b]=await Promise.all([
      session.run("selected",FakeRelay,relay=>relay),
      session.run("selected",FakeRelay,relay=>relay)
    ]);
    assert.equal(a,b);
    assert.equal(instances.length,1);
    assert.equal(a.connected,true);
    await assert.rejects(session.run("other",FakeRelay,()=>{}),/not selected/);
    a.drop();
    assert.equal(phases.at(-1),"reconnecting");
    session.close();
    await new Promise(resolve=>setTimeout(resolve,40));
    assert.equal(instances.length,1);
    assert.equal(a.connected,false);
    await assert.rejects(session.run("selected",FakeRelay,()=>{}),/closed/);
  } finally { session.close(); }
});

test("closing relay session during connection prevents task execution", async () => {
  const { createRelaySession } = await import("../JS/relay.js");
  let calls = 0;
  class FakeRelay {
    async connect({abort}) { await new Promise((_,reject)=>abort.addEventListener("abort",()=>reject(Error("aborted")),{once:true})); }
    close(){}
  }
  const session=createRelaySession(["selected"],{retryBase:10});
  const pending=session.run("selected",FakeRelay,()=>calls++);
  await Promise.resolve();
  session.close();
  await assert.rejects(pending);
  assert.equal(calls,0);
});

test("reset clears current, obsolete and migrated endings without touching unrelated keys", () => {
  const storage = memory({ [SAVE_KEY]: JSON.stringify(["swim"]), endings: JSON.stringify([raw.bridge.end]),
    [endingKey("obsolete")]: "1", "keytten:login": "keep" });
  const a = createEndingStore(scenes, storage), b = createEndingStore(scenes, storage);
  assert.equal(a.has("swim"), true);
  assert.equal(b.has("swim"), true);
  assert.equal(a.unlock("bridge"), true);
  assert.equal(a.reset(), true);
  b.sync(endingKey("swim"), null);
  for (const id of ["swim","bridge","obsolete"]) assert.equal(storage.getItem(endingKey(id)), null);
  assert.equal(b.has("swim"), false);
  assert.equal(storage.getItem(SAVE_KEY), null);
  assert.equal(storage.getItem("endings"), JSON.stringify([raw.bridge.end]));
  assert.equal(storage.getItem(LEGACY_IMPORTED_KEY), "1");
  assert.equal(storage.getItem("keytten:login"), "keep");
  assert.equal(createEndingStore(scenes, storage).has("swim"), false);
  assert.equal(a.unlock("swim"), true);
});

test("generic legacy storage is migrated once but never deleted or restored after reset", () => {
  const legacy = JSON.stringify([raw.swim.end, "other app data"]);
  const storage = memory({ endings: legacy });
  const store = createEndingStore(scenes, storage);
  assert.equal(store.has("swim"), true);
  assert.equal(store.reset(), true);
  assert.equal(storage.getItem("endings"), legacy);
  assert.equal(createEndingStore(scenes, storage).has("swim"), false);
});

test("receive budget rejects oversized, binary and excessive messages and refills", async () => {
  const { createReceiveBudget, MAX_MESSAGE_LENGTH } = await import("../JS/relay-transport.js");
  let now = 0;
  const frame = createReceiveBudget(() => now);
  assert.equal(frame(new Uint8Array(1)), false);
  assert.equal(frame("x".repeat(MAX_MESSAGE_LENGTH + 1)), false);
  for (let i=0;i<128;i++) assert.equal(frame("x"), true);
  assert.equal(frame("x"), false);
  now += 1000;
  assert.equal(frame("x"), true);
  const data = createReceiveBudget(() => now);
  for (let i=0;i<8;i++) assert.equal(data("x".repeat(MAX_MESSAGE_LENGTH)), true);
  assert.equal(data("x"), false);
  now += 1000;
  assert.equal(data("x"), true);
});

test("relay discovery abort closes in-flight connections", async () => {
  const controller = new AbortController();
  let closed = 0, subscribed = 0;
  class FakeRelay {
    async connect() {}
    close() { closed++; this.handlers?.onclose(); }
    subscribe(filters, handlers) { subscribed++; this.handlers = handlers; return {close(){}}; }
  }
  const client=createNostrClient({discoveryUrls:["one","two"],loadLibrary:async()=>({Relay:FakeRelay,verifyEvent:()=>true})});
  const operation=client.fetchRelayList(pubkey,{signal:controller.signal});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(subscribed,2);
  controller.abort();
  assert.deepEqual(await operation,{source:"none",entries:[]});
  assert.ok(closed>=2);
});

test("Keytten warning adapter emits only allowlisted fixed messages", async () => {
  const { createLogin } = await import("../JS/auth.js");
  const warnings=[];
  const options=await createLogin(async()=>({createKeytten:opts=>opts}),message=>warnings.push(message));
  options.logger.warn("nip46_session_client_key_unprotected",{secret:"TEST_SECRET"});
  options.logger.warn("TEST_SECRET");
  options.logger.error("TEST_SECRET");
  assert.equal(warnings.length,1);
  assert.match(warnings[0],/暗号化されず/);
  assert.ok(!warnings[0].includes("TEST_SECRET"));
});
