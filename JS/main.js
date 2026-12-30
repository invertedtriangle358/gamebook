import { loadScenario } from "./scenario.js";
import { createEndingStore, ENDING_KEY_PREFIX } from "./storage.js";
import { createNostrClient } from "./relay.js";
import { createLogin, safeAuthError } from "./auth.js";
import { log } from "./logger.js";

const textEl = document.getElementById("text");
const choicesEl = document.getElementById("choices");
const logEl = document.getElementById("log");
const nostrButton = document.getElementById("nostr-connect");
const nostrStatus = document.getElementById("nostr-status");
const refreshButton = document.getElementById("nostr-refresh");
const relayStatus = document.getElementById("relay-status");
const writeLog = msg => log(msg, logEl);
const nostr = createNostrClient();

let scenes, store, login, account, method;
let canSign = false;
let remoteEndings = new Set();
let loginBusy = false;
let refreshing = false;
let sending = false;
let generation = 0;
let communication = "未取得";
let relayResults = [];
let screen = { type: "loading" };

function addButton(label, action, disabled = false) {
  const button = document.createElement("button");
  button.type = "button";
  button.textContent = label;
  button.className = "choice";
  button.disabled = disabled;
  button.addEventListener("click", action);
  choicesEl.append(button);
  return button;
}

function render() {
  choicesEl.replaceChildren();
  if (screen.type === "loading") {
    textEl.textContent = "読み込み中…";
  } else if (screen.type === "error") {
    textEl.textContent = "シナリオを読み込めませんでした。";
    addButton("再試行", initialize);
  } else if (screen.type === "title") {
    textEl.textContent = "Nostrゲームブック";
    addButton("ゲームスタート", () => showScene("start"));
    addButton("エンディング一覧", () => navigate({ type: "endings" }));
  } else if (screen.type === "endings") {
    textEl.textContent = "エンディング一覧";
    for (const scene of scenes.values()) {
      if (!scene.end) continue;
      const row = document.createElement("div");
      const local = store.has(scene.id);
      const remote = remoteEndings.has(scene.id);
      row.textContent = local || remote ? `✅ ${scene.end}（${local && remote ? "端末・Nostr" : local ? "端末" : "Nostr"}）` : "❌ ???";
      choicesEl.append(row);
    }
    addButton("タイトルに戻る", showTitle);
  } else {
    const scene = scenes.get(screen.id);
    textEl.textContent = scene.text;
    if (scene.end) {
      const published = remoteEndings.has(scene.id);
      addButton(published ? "送信済み" : sending ? "送信中…" : "結果を公開投稿する",
        () => publishResult(scene), !account || !canSign || loginBusy || refreshing || sending || published);
      if (!account || !canSign) {
        const note = document.createElement("p");
        note.textContent = account ? "見るだけのログインでは投稿できません。" : "Nostrにログインすると結果を共有できます。クリア記録はこの端末に保存されます。";
        choicesEl.append(note);
      }
      addButton("タイトルに戻る", showTitle);
    } else {
      for (const choice of scene.choices) addButton(choice.label, () => showScene(choice.next));
    }
  }
  updateNostrControls();
}

function updateNostrControls() {
  nostrButton.disabled = !scenes || loginBusy || sending;
  nostrButton.textContent = loginBusy ? "ログイン画面…" : account ? "Nostrアカウント管理" : "Nostrにログイン";
  nostrStatus.textContent = account ? `ログイン済み（${canSign ? method : "閲覧のみ"}） / リレー: ${communication}` : "未ログイン（ゲームはそのまま遊べます）";
  refreshButton.hidden = !account;
  refreshButton.disabled = refreshing || sending || loginBusy;
  relayStatus.hidden = !account || !relayResults.length;
  relayStatus.replaceChildren();
  for (const result of relayResults) {
    const item = document.createElement("li");
    const label = result.status === "success" ? "成功" : result.status === "partial" ? "部分取得" : "失敗";
    item.textContent = `${new URL(result.url).host}: ${label}${result.reason ? "（" + result.reason + "）" : ""}`;
    relayStatus.append(item);
  }
}

function navigate(next) {
  screen = next;
  render();
}

function showTitle() { navigate({ type: "title" }); }

function showScene(id) {
  const scene = scenes.get(id);
  if (!scene) {
    writeLog("存在しないシーンです。");
    showTitle();
    return;
  }
  if (scene.end && store.unlock(id)) writeLog(`新しいエンディングを発見: ${scene.end}`);
  navigate({ type: "scene", id });
}

async function refreshHistory() {
  if (!account || refreshing) return;
  const identity = account, token = generation;
  refreshing = true;
  communication = "履歴取得中";
  relayResults = [];
  render();
  try {
    const result = await nostr.history(identity, scenes);
    if (token !== generation) return;
    // Retain valid records already read, including partial responses.
    for (const ending of result.endings) remoteEndings.add(ending);
    relayResults = result.results;
    communication = `履歴 ${result.success}/${result.total} 完了・${result.partial} 部分取得`;
    writeLog(`履歴読込: ${communication}、${result.endings.size} 件`);
    if (!result.success && !result.partial) writeLog("リレーから履歴を取得できませんでした。ゲームは続けられます。");
  } catch {
    if (token === generation) {
      communication = "取得失敗";
      writeLog("履歴取得に失敗しました。再取得できます。");
    }
  } finally {
    if (token === generation) { refreshing = false; render(); }
  }
}

function sessionChanged(session) {
  const identity = session.isAuthenticated ? session.pubkey : undefined;
  const changed = account !== identity || method !== session.method || canSign !== session.canSign;
  if (!changed) return;
  generation++;
  account = identity;
  method = session.method;
  canSign = !!identity && session.canSign;
  remoteEndings = new Set();
  refreshing = false;
  relayResults = [];
  communication = "未取得";
  render();
  if (account) void refreshHistory();
}

async function openLogin() {
  if (!scenes || loginBusy || sending) return;
  if (!window.isSecureContext) { writeLog("NostrログインにはHTTPSまたはlocalhostが必要です。"); return; }
  loginBusy = true;
  render();
  try {
    if (!login) {
      login = await createLogin();
      login.session.subscribe(sessionChanged);
    }
    if (account) await login.openAccount();
    else await login.open();
  } catch (error) {
    writeLog("Nostrログイン失敗: " + safeAuthError(error));
  } finally {
    loginBusy = false;
    render();
  }
}

async function publishResult(scene) {
  if (!account || !canSign || sending || refreshing || loginBusy || remoteEndings.has(scene.id)) return;
  if (!window.confirm(`「${scene.end}」をNostrの公開投稿として送信しますか？`)) return;
  const identity = account, token = generation;
  sending = true;
  render();
  try {
    const result = await nostr.publish(login, identity, scene, {
      isCurrent: () => token === generation && account === identity && canSign,
      signerTimeout: method === "nip46" ? 300000 : 90000
    });
    if (token !== generation) return;
    if (result.success > 0) remoteEndings.add(scene.id);
    relayResults = result.results;
    communication = `投稿受理 ${result.success}/${result.total}`;
    writeLog(`結果送信: ${communication}`);
    if (!result.success) writeLog("受理を確認できませんでした。同じイベントで再試行できます。端末の記録は保持されています。");
  } catch (error) {
    if (token === generation) writeLog("署名・送信失敗: " + safeAuthError(error));
  } finally {
    sending = false;
    render();
  }
}

async function initialize() {
  navigate({ type: "loading" });
  try {
    scenes = await loadScenario();
    let storage;
    try { storage = window.localStorage; } catch { /* use in-memory fallback */ }
    store = createEndingStore(scenes, storage, writeLog);
    writeLog("シナリオ読み込み完了");
    showTitle();
  } catch (error) {
    scenes = undefined;
    writeLog(error?.message ?? String(error));
    navigate({ type: "error" });
  }
}

window.addEventListener("storage", event => {
  if (event.key?.startsWith(ENDING_KEY_PREFIX) && screen.type === "endings") render();
});
nostrButton.addEventListener("click", openLogin);
refreshButton.addEventListener("click", refreshHistory);
initialize();
