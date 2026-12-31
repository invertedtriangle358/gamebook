import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { resolve, sep } from "node:path";
import { chromium } from "playwright";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { nip19 } from "nostr-tools";
import { GAME_ID } from "../JS/relay.js";

const root = resolve(import.meta.dirname, "..");
const fixture = await readFile(resolve(root, "test/fixtures/sample.json"), "utf8");
const secret = generateSecretKey();
const pubkey = getPublicKey(secret);
const testRelayList = finalizeEvent({ kind: 10002, created_at: 1700000100, content: "",
  tags: ["relay.damus.io", "yabu.me", "r.kojira.io", "relay.barine.co"].map(host => ["r", "wss://" + host])
}, secret);
let server, browser, base;

before(async () => {
  server = createServer(async (req, res) => {
    const pathname = new URL(req.url, "http://localhost").pathname;
    if (pathname === "/embed-test") {
      res.writeHead(200, { "Content-Type": "text/html" }).end('<iframe src="/index.html"></iframe>');
      return;
    }
    const path = resolve(root, "." + (pathname === "/" ? "/index.html" : pathname));
    if (!path.startsWith(root + sep)) { res.writeHead(403).end(); return; }
    try {
      const body = pathname === "/scenario.json" ? fixture : await readFile(path);
      const type = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".json": "application/json" };
      res.writeHead(200, { "Content-Type": type[path.slice(path.lastIndexOf("."))] ?? "text/plain" }).end(body);
    } catch { res.writeHead(404).end(); }
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${server.address().port}/`;
  browser = await chromium.launch({ executablePath: process.env.BROWSER_PATH || undefined, headless: true, args: ["--no-sandbox"] });
});

after(async () => {
  await browser?.close();
  await new Promise(resolve => server?.close(resolve));
});

const click = (page, name) => page.getByRole("button", { name, exact: true }).click();

async function assertHeaderAndCenteredMenu(page) {
  const layout = await page.evaluate(() => {
    const r = id => document.getElementById(id).getBoundingClientRect();
    const game = r("game"), menu = r("choices"), header = r("app-header");
    const title = r("game-title"), login = r("nostr-connect"), log = r("log-panel");
    const centerX = rect => rect.left + rect.width / 2;
    const centerY = rect => rect.top + rect.height / 2;
    return {
      external: !document.getElementById("game").contains(document.getElementById("nostr-connect")) &&
        !document.getElementById("game").contains(document.getElementById("game-title")),
      sameRow: Math.abs(centerY(title) - centerY(login)) <= 1 && title.right <= login.left,
      headerAbove: header.bottom <= Math.min(game.top, log.top),
      titleLeft: title.left - header.left <= 14,
      loginRight: header.right - login.right <= 14,
      menuCenteredX: Math.abs(centerX(game) - centerX(menu)) <= 1,
      menuCenteredY: Math.abs(centerY(game) - centerY(menu)) <= 1,
      noStatus: !document.getElementById("nostr-status"),
    };
  });
  for (const [condition, passed] of Object.entries(layout)) assert.equal(passed, true, condition);
}


test("offline play, save on arrival, reload, mobile layout, safe log rendering", async () => {
  const page = await browser.newPage({ viewport: { width: 360, height: 740 } });
  try {
    const errors = [], sockets = [], requests = [];
    page.on("pageerror", error => errors.push(error.message));
    page.on("websocket", socket => sockets.push(socket.url()));
    page.on("request", request => requests.push(request.url()));
    await page.goto(base);
    await click(page, "ゲームスタート");
    assert.equal(await page.locator("#text").isVisible(), true);
    await click(page, "左の道");
    await click(page, "橋を探す");
    assert.match(await page.locator("#text").textContent(), /橋/);
    assert.equal(await page.getByRole("button", { name: "結果を公開投稿する" }).isDisabled(), true);
    await page.reload();
    await click(page, "エンディング一覧");
    assert.equal(await page.locator("#choices").getByText(`✅ ${JSON.parse(fixture).bridge.end}`, { exact: true }).count(), 1);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await page.evaluate(async () => {
      const { log } = await import("/JS/logger.js");
      log('<img src="invalid" onerror="window.injected=true">', document.querySelector("#log"));
    });
    assert.equal(await page.locator("#log img").count(), 0);
    assert.match(await page.locator("#log").textContent(), /<img/);
    assert.equal(await page.evaluate(() => window.injected), undefined);
    assert.deepEqual(errors, []);
    assert.deepEqual(sockets, []);
    assert.ok(requests.every(url => url.startsWith(base)));
  } finally { await page.close(); }
});

test("invalid JSON displays retry and can recover", async () => {
  const page = await browser.newPage();
  try {
    await page.route("**/scenario.json", route => route.fulfill({ contentType: "application/json", body: "{}" }));
    await page.goto(base);
    await page.getByRole("button", { name: "再試行" }).waitFor();
    await page.unroute("**/scenario.json");
    await click(page, "再試行");
    await page.getByRole("button", { name: "ゲームスタート" }).waitFor();
  } finally { await page.close(); }
});

test("explicit Nostr connect, signed history, public-confirmation and publish through mock relays", async () => {
  const page = await browser.newPage();
  const requested = [], published = [], errors = [];
  let discoveryRequests = 0;
  try {
    page.on("pageerror", error => errors.push(error.message));
    await page.exposeFunction("testPublicKey", () => pubkey);
    await page.exposeFunction("testSign", event => finalizeEvent(event, secret));
    await page.addInitScript(() => {
      window.nostr = { getPublicKey: () => window.testPublicKey(), signEvent: event => window.testSign(event) };
    });
    const history = finalizeEvent({
      kind: 1, created_at: 1700000000, tags: [["t","novelgame"], ["game",GAME_ID], ["ending","bridge"]],
      content: "ゲーム終了: bridge"
    }, secret);
    await page.routeWebSocket(/wss:\/\//, ws => {
      ws.onMessage(message => {
        const event = JSON.parse(message);
        if (event[0] === "REQ") {
          if (event[2].kinds.includes(10002)) {
            discoveryRequests++;
            ws.send(JSON.stringify(["EVENT", event[1], testRelayList]));
          }
          if (event[2].kinds.includes(1)) {
            requested.push(event);
            for (const record of [history, ...published]) ws.send(JSON.stringify(["EVENT", event[1], record]));
          }
          ws.send(JSON.stringify(["EOSE", event[1]]));
        } else if (event[0] === "EVENT") {
          published.push(event[1]);
          ws.send(JSON.stringify(["OK", event[1].id, true, ""]));
        }
      });
    });
    await page.goto(base);
    await page.getByRole("button", { name: "ゲームスタート" }).waitFor();
    assert.equal(await page.getByRole("button", { name: "コンティニュー", exact: true }).isDisabled(), true);
    assert.equal(requested.length, 0);
    await click(page, "Nostrログイン");
    await click(page, "ブラウザー拡張機能");
    await page.getByRole("button", { name: "Nostrアカウント管理" }).waitFor();
    await page.getByText(/リレー接続: 4\/4 完了/).first().waitFor();
    assert.equal(requested.length, 0);
    await click(page, "エンディング一覧");
    assert.equal(await page.locator("#choices").getByText(/✅/).count(), 0);
    await click(page, "タイトルに戻る");
    const discoveryBefore = discoveryRequests;
    await click(page, "コンティニュー");
    await page.getByText(/履歴 4\/4 完了/).first().waitFor();
    assert.equal(discoveryRequests, discoveryBefore);
    assert.equal(requested.length, 4);
    await click(page, "エンディング一覧");
    assert.equal(await page.locator("#choices").getByText(`✅ ${JSON.parse(fixture).bridge.end}`, { exact: true }).count(), 1);
    await click(page, "タイトルに戻る");
    await click(page, "ゲームスタート");
    await click(page, "左の道");
    await click(page, "泳いで渡る");
    const rejectUnexpectedDialog = dialog => { throw new Error("Unexpected app confirmation: " + dialog.type()); };
    page.on("dialog", rejectUnexpectedDialog);
    await click(page, "結果を公開投稿する");
    await page.getByRole("button", { name: "送信済み" }).waitFor();
    assert.equal(published.length, 4);
    assert.equal(new Set(published.map(event => event.id)).size, 1);
    assert.ok(published.every(event => event.pubkey === pubkey && event.tags.some(tag => tag[0] === "ending" && tag[1] === "swim")));
    page.off("dialog", rejectUnexpectedDialog);
    await click(page, "タイトルに戻る");
    // Both locally and remotely recorded endings display only the name.
    await click(page, "エンディング一覧");
    assert.equal(await page.locator("#choices").getByText(`✅ ${JSON.parse(fixture).swim.end}`, { exact: true }).count(), 1);
    await click(page, "タイトルに戻る");
    page.once("dialog", dialog => dialog.accept());
    await click(page, "リセット");
    await page.locator("#log").getByText(/端末のクリアデータをリセットしました/).waitFor();
    await click(page, "エンディング一覧");
    assert.equal(await page.locator("#choices").getByText(/✅/).count(), 0);
    assert.equal(await page.getByRole("button", { name: "Nostrアカウント管理" }).isVisible(), true);
    assert.equal(published.length, 4);
    const socketsBefore = discoveryRequests;
    await click(page, "リレー情報を更新");
    await page.getByText(/リレー接続: 4\/4 完了/).nth(1).waitFor();
    assert.ok(discoveryRequests > socketsBefore);
    assert.equal(requested.length, 4);
    assert.equal(await page.locator("#choices").getByText(/✅/).count(), 0);
    await click(page, "タイトルに戻る");
    await click(page, "コンティニュー");
    await page.getByText(/履歴 4\/4 完了/).nth(1).waitFor();
    assert.equal(requested.length, 8);
    await click(page, "エンディング一覧");
    assert.equal(await page.locator("#choices").getByText(`✅ ${JSON.parse(fixture).swim.end}`, { exact: true }).count(), 1);
    assert.equal(await page.locator("#choices").getByText(`✅ ${JSON.parse(fixture).bridge.end}`, { exact: true }).count(), 1);
    // Reload restores the account and sockets, never history.
    await page.reload();
    await page.getByRole("button", { name: "Nostrアカウント管理" }).waitFor();
    await page.getByText(/リレー接続: 4\/4 完了/).first().waitFor();
    assert.equal(requested.length, 8);
    await click(page, "エンディング一覧");
    assert.equal(await page.locator("#choices").getByText(/✅/).count(), 0);
    assert.equal(await page.locator("#post-text").isDisabled(), false);
    assert.equal(published.length, 4);
    await click(page, "Nostrアカウント管理");
    await click(page, "ログアウト");
    await page.getByRole("button", { name: "Nostrログイン" }).waitFor();
    await page.reload();
    const loginButton = page.getByRole("button", { name: "Nostrログイン", exact: true });
    await loginButton.waitFor();
    await page.waitForFunction(() => !document.getElementById("nostr-connect").disabled);
    assert.equal(await page.locator("#relay-status li").count(), 0);
    assert.equal(await page.locator("#post-text").isDisabled(), true);
    assert.equal(requested.length, 8);
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
});

test("Keytten nsec login without persistence, signing and public-key-only login", async () => {
  for (const readOnly of [false, true]) {
    const page = await browser.newPage();
    const published = [], errors = [];
    page.setDefaultTimeout(8000);
    try {
      page.on("pageerror", error => errors.push(error.message));
      await page.routeWebSocket(/wss:\/\//, ws => ws.onMessage(message => {
        const event = JSON.parse(message);
        if (event[0] === "REQ") {
          if (event[2].kinds.includes(10002)) ws.send(JSON.stringify(["EVENT", event[1], testRelayList]));
          ws.send(JSON.stringify(["EOSE", event[1]]));
        }
        if (event[0] === "EVENT") {
          published.push(event[1]);
          ws.send(JSON.stringify(["OK", event[1].id, true, ""]));
        }
      }));
      await page.goto(base);
      await click(page, "Nostrログイン");
      const dialog = page.getByRole("dialog");
      for (const name of ["秘密鍵（nsec / ncryptsec）", "見るだけ（npub）"]) {
        await dialog.getByRole("button", { name, exact: true }).waitFor();
      }
      if (readOnly) {
        await click(page, "見るだけ（npub）");
        await dialog.getByRole("textbox", { name: "公開鍵（npub）" }).fill(nip19.npubEncode(pubkey));
        await click(page, "見るだけでログイン");
      } else {
        await click(page, "秘密鍵（nsec / ncryptsec）");
        await dialog.getByRole("textbox", { name: "秘密鍵" }).fill(nip19.nsecEncode(secret));
        await dialog.getByRole("radio", { name: "保存しない" }).check();
        assert.equal(await dialog.getByRole("radio", { name: /平文/ }).count(), 0);
        await click(page, "ログイン");
      }
      await page.getByText(/リレー接続: 4\/4 完了/).first().waitFor();
      await click(page, "ゲームスタート");
      await click(page, "左の道");
      await click(page, "泳いで渡る");
      assert.equal(await page.locator("#post-text").isDisabled(), readOnly);
      const button = page.getByRole("button", { name: "結果を公開投稿する" });
      assert.equal(await button.isDisabled(), readOnly);
      if (!readOnly) {
        await button.click();
        await page.getByRole("button", { name: "送信済み" }).waitFor();
        assert.equal(published.length, 4);
        assert.ok(published.every(e => e.pubkey === pubkey));
      }
      const storageAndLog = await page.evaluate(() => JSON.stringify([localStorage, sessionStorage, document.querySelector("#log").textContent]));
      assert.equal(storageAndLog.includes(nip19.nsecEncode(secret)), false);
      assert.equal(storageAndLog.includes(Buffer.from(secret).toString("hex")), false);
      await page.reload();
      if (readOnly) {
        await page.getByRole("button", { name: "Nostrアカウント管理" }).waitFor();
        await page.getByText(/リレー接続: 4\/4 完了/).first().waitFor();
      } else {
        await page.getByRole("button", { name: "Nostrログイン", exact: true }).waitFor();
        await page.waitForFunction(() => !document.getElementById("nostr-connect").disabled);
        assert.equal(await page.locator("#relay-status li").count(), 0);
      }
      assert.equal(await page.locator("#post-text").isDisabled(), true);
      assert.deepEqual(errors, []);
    } finally { await page.close(); }
  }
});

test("saved encrypted nsec requires explicit unlock after reload", async () => {
  const page = await browser.newPage();
  const sockets = [];
  try {
    await page.routeWebSocket(/wss:\/\//, ws => {
      sockets.push(ws.url());
      ws.onMessage(message => {
        const event = JSON.parse(message);
        if (event[0] !== "REQ") return;
        if (event[2].kinds.includes(10002)) ws.send(JSON.stringify(["EVENT", event[1], testRelayList]));
        ws.send(JSON.stringify(["EOSE", event[1]]));
      });
    });
    await page.goto(base);
    await click(page, "Nostrログイン");
    await click(page, "秘密鍵（nsec / ncryptsec）");
    const dialog = page.getByRole("dialog");
    const password = "test-only-password-12345";
    await dialog.getByRole("textbox", { name: "秘密鍵" }).fill(nip19.nsecEncode(secret));
    await dialog.getByRole("radio", { name: "パスワードで暗号化" }).check();
    await dialog.locator("#new-password").fill(password);
    await dialog.locator("#confirm-password").fill(password);
    await click(page, "ログイン");
    await page.getByText(/リレー接続: 4\/4 完了/).first().waitFor();
    const previousSockets = sockets.length;
    await page.reload();
    await page.locator("#log").getByText("保存済みの鍵はNostrログインからロック解除できます。").waitFor();
    assert.equal(await dialog.count(), 0);
    assert.equal(await page.locator("#post-text").isDisabled(), true);
    assert.equal(sockets.length, previousSockets);
    await click(page, "Nostrログイン");
    await dialog.getByLabel("パスワード", { exact: true }).fill(password);
    await click(page, "解除");
    await page.getByText(/リレー接続: 4\/4 完了/).first().waitFor();
    assert.equal(await page.locator("#post-text").isDisabled(), false);
  } finally { await page.close(); }
});

test("multi-tab achievements survive independent saves and update the open list", async () => {
  const context = await browser.newContext();
  try {
    const a = await context.newPage(), b = await context.newPage(), list = await context.newPage();
    await Promise.all([a.goto(base), b.goto(base), list.goto(base)]);
    await click(list, "エンディング一覧");
    for (const page of [a, b]) {
      await click(page, "ゲームスタート");
      await click(page, "左の道");
    }
    await Promise.all([click(a, "橋を探す"), click(b, "泳いで渡る")]);
    await list.locator("#choices").getByText(/橋渡りエンド/).waitFor();
    await list.locator("#choices").getByText(/水死エンド/).waitFor();
    await list.reload();
    await click(list, "エンディング一覧");
    assert.equal(await list.locator("#choices").getByText(/✅/).count(), 2);
    await click(a, "タイトルに戻る");
    await a.evaluate(() => localStorage.setItem("unrelated", "keep"));
    a.once("dialog", async dialog => {
      assert.match(dialog.message(), /^すべてのクリアデータを削除し初期状態にしますか？/);
      await dialog.dismiss();
    });
    await click(a, "リセット");
    assert.equal(await list.locator("#choices").getByText(/✅/).count(), 2);
    a.once("dialog", dialog => dialog.accept());
    await click(a, "リセット");
    await a.locator("#log").getByText(/クリアデータをリセットしました/).waitFor();
    await list.waitForFunction(() => !document.getElementById("choices").textContent.includes("✅"));
    await list.reload();
    await click(list, "エンディング一覧");
    assert.equal(await list.locator("#choices").getByText(/✅/).count(), 0);
    assert.equal(await a.evaluate(() => localStorage.getItem("unrelated")), "keep");
  } finally { await context.close(); }
});

test("four-panel responsive layout and ordinary public note with safe retry", async () => {
  const page = await browser.newPage({ viewport: { width: 1200, height: 800 } });
  const sent = [], historyReplies = [], firstReplies = [];
  let fail = true, signatures = 0;
  try {
    await page.exposeFunction("testPublicKey", () => pubkey);
    await page.exposeFunction("testSign", event => { signatures++; return finalizeEvent(event, secret); });
    await page.addInitScript(() => {
      window.nostr = { getPublicKey: () => window.testPublicKey(), signEvent: event => window.testSign(event) };
    });
    await page.routeWebSocket(/wss:\/\//, ws => ws.onMessage(message => {
      const event = JSON.parse(message);
      if (event[0] === "REQ") {
        if (event[2].kinds.includes(10002)) {
          ws.send(JSON.stringify(["EVENT", event[1], testRelayList]));
          ws.send(JSON.stringify(["EOSE", event[1]]));
        }
        else historyReplies.push(() => ws.send(JSON.stringify(["EOSE", event[1]])));
      }
      if (event[0] === "EVENT") {
        sent.push(event[1]);
        if (fail) firstReplies.push(() => ws.send(JSON.stringify(["OK", event[1].id, false, "blocked: test"])));
        else ws.send(JSON.stringify(["OK", event[1].id, true, ""]));
      }
    }));
    await page.goto(base);
    const startButton = page.getByRole("button", { name: "ゲームスタート", exact: true });
    await startButton.waitFor();
    await page.waitForFunction(() => !document.getElementById("nostr-connect").disabled);
    await assertHeaderAndCenteredMenu(page);
    const startBox = await startButton.boundingBox();
    const endingBox = await page.getByRole("button", { name: "エンディング一覧", exact: true }).boundingBox();
    const postBox = await page.locator("#post-send").boundingBox();
    assert.ok(Math.abs(startBox.width - endingBox.width) <= 1);
    assert.ok(postBox.height / startBox.height >= .75 && postBox.height / startBox.height <= .85);
    const geometry = await page.evaluate(() => {
      const rect = id => {
        const {x,y,width,height}=document.getElementById(id).getBoundingClientRect();
        return {x,y,width,height};
      };
      return {game:rect("game"),log:rect("log-panel"),relay:rect("relay-panel"),post:rect("post-panel")};
    });
    assert.ok(geometry.log.width < geometry.game.width / 2);
    assert.equal(geometry.log.x, geometry.relay.x);
    assert.equal(geometry.game.x, geometry.post.x);
    assert.ok(geometry.log.y + geometry.log.height < geometry.relay.y);
    assert.ok(geometry.relay.y < geometry.post.y);
    const logRatio = geometry.log.height / (geometry.log.height + geometry.relay.height);
    assert.ok(logRatio >= .37 && logRatio <= .43, `log ratio: ${logRatio}`);
    assert.equal(await page.evaluate(() => {
      const a = getComputedStyle(document.getElementById("log-panel"));
      const b = getComputedStyle(document.getElementById("relay-panel"));
      return parseFloat(a.borderBottomWidth) >= 2 && parseFloat(b.borderTopWidth) >= 2;
    }), true);
    const gameRatio = geometry.game.height / (geometry.game.height + geometry.post.height);
    assert.ok(gameRatio >= 0.67 && gameRatio <= 0.73, `game ratio: ${gameRatio}`);
    assert.ok(geometry.post.y + geometry.post.height <= 800);
    await page.setViewportSize({ width: 1200, height: 630 });
    const shortGame = await page.locator("#game").boundingBox();
    const shortPost = await page.locator("#post-panel").boundingBox();
    assert.ok(Math.abs(shortPost.height - geometry.post.height) <= 1);
    assert.ok(Math.abs(geometry.game.height - shortGame.height - 170) <= 1);
    assert.equal(await page.evaluate(() => document.documentElement.scrollHeight <= innerHeight), true);
    assert.equal(await page.evaluate(() => {
      const panel = document.getElementById("post-panel").getBoundingClientRect();
      const button = document.getElementById("post-send").getBoundingClientRect();
      return button.bottom <= panel.bottom;
    }), true);
    await page.setViewportSize({ width: 1200, height: 800 });
    assert.equal(await page.locator("#relay-status li").count(), 0);
    assert.equal(await page.locator("#relay-summary").isVisible(), false);
    assert.equal(await page.locator("#relay-hint").isVisible(), true);
    assert.equal(await page.locator("#relay-hint").textContent(), "Nostrログインをするとリレーリストを取得します");
    assert.equal(await page.locator("#game").getByText(/inverted\.triangle358 © 2025|秘密鍵の直接入力|^Nostrゲームブック$/).count(), 0);
    assert.equal(await page.locator("#text").isVisible(), false);
    assert.equal(await page.locator("#post-send").isDisabled(), true);
    await click(page, "Nostrログイン");
    await click(page, "ブラウザー拡張機能");
    await page.getByText(/リレー接続: 4\/4 完了/).first().waitFor();
    assert.equal(historyReplies.length, 0);
    await click(page, "コンティニュー");
    await page.locator("#log").getByText(/クリア履歴を取得中/).waitFor();
    assert.equal(await page.locator("#relay-hint").isVisible(), false);
    await page.getByText("接続済み", { exact: true }).first().waitFor();
    // Wait until every mock relay has the subscription before replying.
    await page.waitForFunction(() => document.querySelectorAll('#relay-status li[data-phase="connected"]').length === 4);
    for (let i=0;i<40 && historyReplies.length<4;i++) await new Promise(r=>setTimeout(r,25));
    assert.equal(historyReplies.length,4);
    for (const reply of historyReplies) reply();
    await page.getByText(/履歴 4\/4 完了/).first().waitFor();
    assert.equal(await page.locator("#relay-status").getByText("接続済み", { exact: true }).count(), 4);
    const textbox = page.locator("#post-text");
    const send = page.locator("#post-send");
    await textbox.fill("   ");
    assert.equal(await send.isDisabled(), true);
    const content = "公開テスト（模擬リレー）\n2行目 <script>";
    await textbox.fill(content);
    let dialogs = 0;
    page.on("dialog", dialog => { dialogs++; void dialog.dismiss(); });
    await send.click();
    await page.getByRole("button", { name: "投稿中…", exact: true }).waitFor();
    assert.equal(await send.isDisabled(), true);
    assert.equal(await page.locator("#post-status").count(), 0);
    assert.equal(await page.locator("#post-panel").getByText(/リレー情報を取得中|通常投稿中/).count(), 0);
    for (let i=0;i<80 && firstReplies.length<4;i++) await new Promise(r=>setTimeout(r,25));
    assert.equal(firstReplies.length,4);
    for (const reply of firstReplies) reply();
    await page.locator("#log").getByText(/受理を確認できませんでした。本文は保持/).waitFor();
    assert.equal(await page.locator("#post-panel").getByText(/投稿失敗/).count(), 0);
    assert.equal(await textbox.inputValue(), content);
    assert.equal(sent.length, 4);
    fail = false;
    await send.click();
    await page.locator("#log").getByText(/投稿しました（投稿受理 4\/4）/).waitFor();
    assert.equal(await page.locator("#post-panel").getByText(/投稿しました/).count(), 0);
    assert.equal(await textbox.inputValue(), "");
    assert.equal(sent.length, 8);
    assert.equal(signatures, 1);
    assert.equal(dialogs, 0);
    assert.equal(new Set(sent.map(e => e.id)).size, 1);
    assert.ok(sent.every(e => e.kind === 1 && e.pubkey === pubkey && e.content === content && e.tags.length === 0));
    await page.setViewportSize({ width: 360, height: 740 });
    await page.waitForFunction(() => !document.getElementById("log-panel").open && !document.getElementById("relay-panel").open);
    await assertHeaderAndCenteredMenu(page);
    assert.equal(await page.getByRole("button", { name: "Nostrアカウント管理", exact: true }).isVisible(), true);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    const mobile = await page.evaluate(() => {
      const r = id => document.getElementById(id).getBoundingClientRect();
      return {gameHeight:r("game").height, gameBottom:r("game").bottom, postTop:r("post-panel").top,
        postBottom:r("post-panel").bottom, logTop:r("log-panel").top,
        relayTop:r("relay-panel").top, relayBottom:r("relay-panel").bottom,
        viewport:innerHeight};
    });
    const titleGap = await page.evaluate(() => {
      const game = document.getElementById("game");
      const last = document.getElementById("choices").lastElementChild;
      return game.getBoundingClientRect().bottom - last.getBoundingClientRect().bottom;
    });
    assert.ok(titleGap >= 0 && titleGap <= 14, `empty space below title controls: ${titleGap}`);
    assert.ok(mobile.gameBottom <= mobile.postTop);
    assert.ok(mobile.postBottom <= mobile.logTop);
    assert.ok(mobile.relayTop > mobile.logTop);
    assert.ok(mobile.relayBottom <= mobile.viewport + 4);
    assert.equal(await page.evaluate(() => {
      const panel = document.getElementById("post-panel");
      const input = document.getElementById("post-editor");
      const panelStyle = getComputedStyle(panel);
      const innerWidth = panel.clientWidth - parseFloat(panelStyle.paddingLeft) - parseFloat(panelStyle.paddingRight);
      const edged = id => {
        const style = getComputedStyle(document.getElementById(id));
        return style.borderLeftColor === "rgb(0, 255, 0)" && parseFloat(style.borderLeftWidth) >= 2;
      };
      return Math.abs(input.getBoundingClientRect().width - innerWidth) <= 1 &&
        ["relay-panel", "post-panel", "post-editor"].every(edged) &&
        input.contains(document.getElementById("post-count"));
    }), true);
    assert.equal(await page.locator("#game").getByText(/relay\.damus\.io/).count(), 0);
    await page.locator("#log-panel summary").click();
    await page.locator("#log-panel #log").getByText(/relay\.damus\.io: 成功/).first().waitFor();
    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
    assert.ok(await page.evaluate(() => window.scrollY > 0));
    assert.ok(Math.abs(await page.locator("#game").evaluate(el => el.getBoundingClientRect().height) - mobile.gameHeight) <= 1);
    await page.locator("#log-panel summary").click();
    await page.setViewportSize({ width: 360, height: 660 });
    const shorter = await page.evaluate(() => {
      const height = id => document.getElementById(id).getBoundingClientRect().height;
      return {game:height("game"),post:height("post-panel"),log:height("log-panel"),relay:height("relay-panel")};
    });
    // A short title fits its content, regardless of the viewport height.
    assert.ok(Math.abs(mobile.gameHeight - shorter.game) <= 1);
    assert.ok(Math.abs(mobile.postBottom - mobile.postTop - shorter.post) <= 1);
    assert.equal(shorter.log, shorter.relay);
    await page.setViewportSize({ width: 360, height: 740 });
    await page.locator("#relay-panel summary").click();
    await page.locator("#relay-status").getByText("relay.damus.io", { exact: false }).waitFor();
    assert.equal(await page.locator("#nostr-refresh").isVisible(), true);
    await page.locator("#relay-panel summary").click();
    assert.equal(await page.locator("#relay-status").isVisible(), false);
    await page.setViewportSize({ width: 1200, height: 800 });
    await page.waitForFunction(() => document.getElementById("log-panel").open && document.getElementById("relay-panel").open);
  } finally { await page.close(); }
});

test("mobile game hugs short content and scrolls long scenes without resizing the post panel", async () => {
  const page = await browser.newPage({ viewport: { width: 360, height: 740 } });
  try {
    const scenario = JSON.parse(fixture);
    scenario.start.text = Array.from({ length: 60 }, (_, i) => `物語の本文 ${i + 1}`).join("\n");
    await page.route("**/scenario.json", route => route.fulfill({ contentType: "application/json", body: JSON.stringify(scenario) }));
    await page.goto(base);
    await page.waitForFunction(() => !document.getElementById("nostr-connect").disabled);
    const geometry = () => page.evaluate(() => {
      const game = document.getElementById("game");
      const post = document.getElementById("post-panel");
      return {
        gameHeight: game.getBoundingClientRect().height,
        gameScroll: game.scrollHeight - game.clientHeight,
        gap: post.getBoundingClientRect().top - game.getBoundingClientRect().bottom,
        postHeight: post.getBoundingClientRect().height
      };
    });
    const title = await geometry();
    assert.ok(title.gameScroll <= 1);
    await click(page, "ゲームスタート");
    const long = await geometry();
    assert.ok(long.gameHeight > title.gameHeight);
    assert.ok(long.gameScroll > 0);
    assert.equal(long.postHeight, title.postHeight);
    assert.equal(long.gap, 8);
    // The last choice remains reachable by scrolling within the game.
    await click(page, "左の道");
    const short = await geometry();
    assert.ok(short.gameHeight < long.gameHeight);
    assert.ok(short.gameScroll <= 1);
    assert.equal(short.postHeight, title.postHeight);
    assert.equal(short.gap, 8);
  } finally { await page.close(); }
});

test("login discovers NIP-65 relays, queries selected list, publishes only to write relays", async () => {
  const page = await browser.newPage();
  const queries = [], posts = [], sockets = new Map(), closed = [];
  const list = finalizeEvent({
    kind: 10002, created_at: 1700000100, content: "",
    tags: [["r","wss://reader.example","read"],["r","wss://writer.example","write"],["r","wss://both.example"]]
  },secret);
  try {
    await page.exposeFunction("testPublicKey", () => pubkey);
    await page.exposeFunction("testSign", event => finalizeEvent(event, secret));
    await page.addInitScript(() => {
      window.nostr = { getPublicKey: () => window.testPublicKey(), signEvent: event => window.testSign(event) };
    });
    await page.routeWebSocket(/wss:\/\//, ws => {
      const host = new URL(ws.url()).hostname;
      if (host.endsWith(".example")) {
        const instances = sockets.get(host) ?? [];
        instances.push(ws);
        sockets.set(host, instances);
        ws.onClose(() => closed.push(host));
      }
      ws.onMessage(message => {
        const event = JSON.parse(message);
        if (event[0] === "REQ") {
          const kind = event[2].kinds[0];
          queries.push([host,kind]);
          if (kind === 10002 && host === "purplepag.es") ws.send(JSON.stringify(["EVENT",event[1],list]));
          ws.send(JSON.stringify(["EOSE",event[1]]));
        }
        if (event[0] === "EVENT") {
          posts.push({host,event:event[1]});
          ws.send(JSON.stringify(["OK",event[1].id,true,""]));
        }
      });
    });
    await page.goto(base);
    await click(page,"Nostrログイン");
    await click(page,"ブラウザー拡張機能");
    await page.getByText(/リレー接続: 3\/3 完了/).first().waitFor();
    assert.equal(queries.filter(([,kind])=>kind===1).length,0);
    await click(page, "コンティニュー");
    await page.getByText(/履歴 2\/2 完了/).first().waitFor();
    assert.deepEqual(queries.filter(([,kind])=>kind===1).map(([host])=>host).sort(),
      ["both.example","writer.example"]);
    assert.equal(await page.locator("#relay-status li").count(),3);
    assert.equal(await page.locator('#relay-status li[data-phase="connected"]').count(),3);
    assert.equal(closed.length,0);
    assert.equal(await page.locator("#post-send").textContent(),"Nostrに投稿する");
    assert.equal(await page.getByRole("heading",{name:"Nostr投稿",exact:true}).count(),0);
    assert.match(await page.locator("#relay-status").textContent(),/reader\.example.*読み取り/);
    assert.match(await page.locator("#relay-status").textContent(),/writer\.example.*書き込み/);
    assert.equal(await page.locator("#post-text").getAttribute("placeholder"),"本文を入力...");
    assert.equal(await page.locator("#post-notice").textContent(),"投稿はリレーに送信され、外部に公開されます。");
    await page.locator("#post-text").fill("hello");
    assert.equal(await page.locator("#post-count").textContent(),"5 / 4096");
    await page.locator("#post-send").click();
    await page.getByText(/投稿しました（投稿受理 2\/2）/).waitFor();
    assert.deepEqual(posts.map(p=>p.host).sort(),["both.example","writer.example"]);
    assert.ok([...sockets.values()].every(instances=>instances.length===1));
    assert.equal(closed.length,0);
    await sockets.get("reader.example")[0].close({code:1000,reason:"test disconnect"});
    await page.getByText(/再接続待ち/).waitFor();
    await page.waitForFunction(() => document.querySelectorAll('#relay-status li[data-phase="connected"]').length === 3);
    assert.equal(sockets.get("reader.example").length,2);
    assert.equal(sockets.get("writer.example").length,1);
    const historyCount = queries.filter(([,kind])=>kind===1).length;
    await click(page, "リレー情報を更新");
    await page.getByText(/リレー接続: 3\/3 完了/).nth(1).waitFor();
    assert.equal(queries.filter(([,kind])=>kind===1).length,historyCount);
    assert.equal(sockets.get("reader.example").length,3);
    assert.equal(sockets.get("writer.example").length,2);
    assert.equal(sockets.get("both.example").length,2);
    await page.evaluate(()=>window.dispatchEvent(new PageTransitionEvent("pagehide")));
    for (let i=0;i<40 && closed.filter(host=>host!=="reader.example").length<2;i++) await new Promise(r=>setTimeout(r,25));
    assert.ok(closed.includes("both.example") && closed.includes("writer.example"));
  } finally { await page.close(); }
});

test("no signed NIP-65 list means no fallback history or publication", async () => {
  const page = await browser.newPage();
  const requests = [];
  try {
    await page.exposeFunction("testPublicKey", () => pubkey);
    await page.exposeFunction("testSign", event => finalizeEvent(event, secret));
    await page.addInitScript(() => {
      window.nostr = { getPublicKey: () => window.testPublicKey(), signEvent: event => window.testSign(event) };
    });
    await page.routeWebSocket(/wss:\/\//, ws => ws.onMessage(message => {
      const event = JSON.parse(message);
      if (event[0] === "REQ") {
        requests.push(event[2].kinds);
        ws.send(JSON.stringify(["EOSE", event[1]]));
      } else if (event[0] === "EVENT") requests.push("publication");
    }));
    await page.goto(base);
    assert.equal(await page.locator("#relay-status li").count(), 0);
    await click(page, "Nostrログイン");
    await click(page, "ブラウザー拡張機能");
    await page.locator("#log").getByText(/本人の利用可能なリレーが見つかりません/).waitFor();
    assert.ok(requests.length > 0);
    assert.ok(requests.every(kinds => Array.isArray(kinds) && kinds.length === 1 && kinds[0] === 10002));
    assert.equal(await page.locator("#relay-status li").count(), 0);
    assert.equal(await page.locator("#relay-summary").isVisible(), false);
    assert.equal(await page.getByRole("button", { name: "コンティニュー", exact: true }).isDisabled(), true);
    await page.locator("#post-text").fill("hello");
    assert.equal(await page.locator("#post-send").isDisabled(), true);
    assert.equal(await page.locator("#post-panel").getByText(/リレー情報を取得中|リレーが見つかりません/).count(), 0);
  } finally { await page.close(); }
});

test("same- and cross-origin embedded pages do not initialize game, signer or relays", async () => {
  const parentServer = createServer((req,res) => {
    res.writeHead(200, {"Content-Type":"text/html"}).end(`<iframe src="${base}"></iframe>`);
  });
  await new Promise(resolve=>parentServer.listen(0,"127.0.0.1",resolve));
  const parent = `http://127.0.0.1:${parentServer.address().port}/`;
  const page = await browser.newPage();
  const requests = [];
  try {
    page.on("request", req=>requests.push(req.url()));
    for (const url of [base + "embed-test", parent]) {
      await page.goto(url);
      const embedded = page.frameLocator("iframe");
      await embedded.getByText(/埋め込み画面では遊べません/).waitFor({timeout:5000});
      assert.equal(await embedded.locator("#nostr-connect").count(),0);
      assert.equal(await embedded.locator("#post-send").count(),0);
    }
    assert.ok(!requests.some(url=>url.includes("/scenario.json") || url.includes("/JS/main.js") || url.includes("/vendor/keytten.js")));
  } finally {
    await page.close();
    await new Promise(resolve=>parentServer.close(resolve));
  }
});

test("game relay oversized messages are blocked before parsing without automatic reconnect", async () => {
  const page=await browser.newPage();
  const list=finalizeEvent({kind:10002,created_at:1700000100,content:"",tags:[["r","wss://limited.example"],["r","wss://healthy.example"]]},secret);
  let limitedConnections=0;
  try {
    await page.exposeFunction("testPublicKey",()=>pubkey);
    await page.exposeFunction("testSign",event=>finalizeEvent(event,secret));
    await page.addInitScript(()=>{window.nostr={getPublicKey:()=>window.testPublicKey(),signEvent:event=>window.testSign(event)};});
    await page.routeWebSocket(/wss:\/\//,ws=>{
      const host=new URL(ws.url()).hostname;
      if(host==="limited.example") limitedConnections++;
      ws.onMessage(message=>{
        const event=JSON.parse(message);
        if(event[0]==="REQ"){
          if(event[2].kinds.includes(10002)) ws.send(JSON.stringify(["EVENT",event[1],list]));
          if(host==="limited.example") ws.send("x".repeat(256*1024+1));
          else ws.send(JSON.stringify(["EOSE",event[1]]));
        }
        if(event[0]==="EVENT" && host==="healthy.example") ws.send(JSON.stringify(["OK",event[1].id,true,""]));
      });
    });
    await page.goto(base);
    await click(page,"Nostrログイン");
    await click(page,"ブラウザー拡張機能");
    await page.getByText(/リレー接続: 2\/2 完了/).first().waitFor();
    await click(page, "コンティニュー");
    await page.locator("#log").getByText(/受信制限を超えたため切断/).waitFor();
    await page.locator("#log").getByText(/履歴 1\/2 完了/).waitFor();
    assert.equal(await page.locator('#relay-status li[data-phase="blocked"]').count(),1);
    await page.locator("#post-text").fill("test");
    await page.locator("#post-send").click();
    await page.locator("#log").getByText(/投稿しました（投稿受理 1\/2）/).waitFor();
    await page.waitForTimeout(3200);
    assert.equal(limitedConnections,1);
  } finally { await page.close(); }
});

test("production adventure fits mobile scenes and saves every ending offline", async () => {
  const scenario = JSON.parse(await readFile(resolve(root, "scenario.json"), "utf8"));
  // Collect complete paths, then choose paths that cover the most untested
  // scenes first. This exercises the actual choice buttons and every scene.
  const routes = [];
  function collect(id, ids = [], choices = []) {
    assert.ok(!ids.includes(id), `Cycle at ${id}`);
    const nextIds = [...ids, id];
    if (scenario[id].end) {
      routes.push({ ids: nextIds, choices });
      return;
    }
    for (const choice of scenario[id].choices) {
      collect(choice.next, nextIds, [...choices, choice]);
    }
  }
  collect("start");
  const untested = new Set(Object.keys(scenario));
  const selectedRoutes = [];
  while (untested.size) {
    const coverage = route => route.ids.filter(id => untested.has(id)).length;
    routes.sort((a, b) => coverage(b) - coverage(a) || a.ids.length - b.ids.length);
    const best = routes[0];
    assert.ok(coverage(best) > 0, "Some production scenes are unreachable");
    selectedRoutes.push(best);
    for (const id of best.ids) untested.delete(id);
  }

  const endings = Object.entries(scenario).filter(([, scene]) => scene.end);
  const page = await browser.newPage({ viewport: { width: 360, height: 740 } });
  const errors = [], sockets = [], overflow = new Set();
  async function assertScene(id) {
    assert.equal(await page.locator("#text").textContent(), scenario[id].text);
    const scroll = await page.locator("#game").evaluate(game => game.scrollHeight - game.clientHeight);
    if (scroll > 1) overflow.add(`${id} (+${scroll}px)`);
  }

  try {
    page.on("pageerror", error => errors.push(error.message));
    page.on("websocket", socket => sockets.push(socket.url()));
    await page.route("**/scenario.json", route => route.fulfill({
      contentType: "application/json", body: JSON.stringify(scenario)
    }));
    await page.goto(base);
    for (const route of selectedRoutes) {
      await click(page, "ゲームスタート");
      await assertScene("start");
      for (const choice of route.choices) {
        await click(page, choice.label);
        await assertScene(choice.next);
      }
      assert.equal(await page.getByRole("button", { name: "結果を公開投稿する" }).isDisabled(), true);
      await click(page, "タイトルに戻る");
    }
    assert.deepEqual([...overflow], [], "Production scenes must fit the mobile game panel");
    await page.reload();
    await click(page, "エンディング一覧");
    for (const [, scene] of endings) {
      assert.equal(await page.locator("#choices").getByText(`✅ ${scene.end}`, { exact: true }).count(), 1);
    }
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    assert.deepEqual(errors, []);
    assert.deepEqual(sockets, []);
  } finally { await page.close(); }
});
