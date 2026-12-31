import { loadScenario } from "./scenario.js";
import { createEndingStore, ENDING_KEY_PREFIX } from "./storage.js?v=10";
import { createNostrClient, createRelaySession, MAX_NOTE_LENGTH } from "./relay.js?v=13";
import { createLogin, safeAuthError } from "./auth.js?v=10";
import { log } from "./logger.js";
import { renderGame } from "./game-view.js?v=14";

const textEl = document.getElementById("text");
const choicesEl = document.getElementById("choices");
const logEl = document.getElementById("log");
const nostrButton = document.getElementById("nostr-connect");
const nostrStatus = document.getElementById("nostr-status");
const refreshButton = document.getElementById("nostr-refresh");
const relayStatus = document.getElementById("relay-status");
const relayHint = document.getElementById("relay-hint");
const relaySummary = document.getElementById("relay-summary");
const postText = document.getElementById("post-text");
const postSend = document.getElementById("post-send");
const postCount = document.getElementById("post-count");
const writeLog = msg => log(msg, logEl);
const nostr = createNostrClient();

let scenes, store, login, account;
let method = null;
let canSign = false;
let remoteEndings = new Set();
let loginBusy = false;
let refreshing = false;
let sending = false;
let sendingNote = false;
let generation = 0;
let relayList = { source: "none", entries: [] };
const writeUrls = () => relayList.entries.filter(entry => entry.write).map(entry => entry.url);
const hasWriteRelay = () => relayList.entries.some(entry => entry.write);
const connectionPhases = new Map();
let relaySession, sessionUrls = "";
let pageSuspended = false;
let discoveryController;
function cancelDiscovery() {
  discoveryController?.abort();
  discoveryController = undefined;
}
function closeRelaySession() {
  relaySession?.close();
  relaySession = undefined;
  sessionUrls = "";
  connectionPhases.clear();
}
function useRelaySession(token, reconnect) {
  const urls = relayList.entries.map(entry => entry.url);
  const key = JSON.stringify([...urls].sort());
  if (!reconnect && relaySession && key === sessionUrls && ![...connectionPhases.values()].includes("blocked")) return;
  closeRelaySession();
  sessionUrls = key;
  relaySession = createRelaySession(urls, {
    onProgress: (url, phase) => {
      if (generation !== token) return;
      connectionPhases.set(url, phase);
      if (phase === "blocked") writeLog(new URL(url).host + ": 受信制限を超えたため切断しました。");
      updateRelayPanel();
    }
  });
}
let screen = { type: "loading" };

function render() {
  renderGame({ textEl, choicesEl, screen, scenes, store, remoteEndings, account, canSign,
    hasWriteRelay: hasWriteRelay(), loginBusy, refreshing, sending, sendingNote,
    initialize, showScene, navigate, resetEndings, showTitle, publishResult, loadHistory });
  updateNostrControls();
}

function updateNostrControls() {
  nostrButton.disabled = !scenes || loginBusy || sending;
  nostrButton.textContent = loginBusy ? "ログイン処理中…" : account ? "Nostrアカウント管理" : "Nostrログイン";
  nostrStatus.textContent = account ? `ログイン済み（${canSign ? method : "閲覧のみ"}）` : "未ログイン（ゲームはそのまま遊べます）";
  refreshButton.hidden = !account;
  refreshButton.disabled = refreshing || sending || loginBusy;
  updateRelayPanel();
  updatePostControls();
}

function updateRelayPanel() {
  relayHint.hidden = Boolean(account);
  relayStatus.replaceChildren();
  const entries = account ? relayList.entries : [];
  relaySummary.hidden = !entries.length;
  relaySummary.textContent = entries.length
    ? `接続 ${entries.filter(entry => connectionPhases.get(entry.url) === "connected").length}/${entries.length}` : "";
  for (const { url, read, write } of entries) {
    const phase = connectionPhases.get(url);
    const item = document.createElement("li");
    item.textContent = url.replace(/^wss:\/\//, "");
    const marker = document.createElement("small");
    marker.textContent = read && write ? " 読み書き" : write ? " 書き込み" : " 読み取り";
    item.append(marker);
    const status = document.createElement("span");
    status.textContent = { connecting: "接続中…", connected: "接続済み", reconnecting: "再接続待ち", blocked: "受信制限・切断", closed: "切断済み" }[phase] ?? "未接続";
    if (phase) item.dataset.phase = phase;
    item.append(status);
    relayStatus.append(item);
  }
}

function logRelayResults(results) {
  for (const result of results) {
    const label = result.status === "success" ? "成功" : result.status === "partial" ? "部分取得" : "失敗";
    writeLog(`${new URL(result.url).host}: ${label}${result.reason ? "（" + result.reason + "）" : ""}`);
  }
}

function updatePostControls() {
  const eligible = Boolean(account && canSign);
  postText.disabled = !eligible || loginBusy || sending;
  postSend.disabled = !eligible || !hasWriteRelay() || loginBusy || sending || refreshing ||
    !postText.value.trim() || postText.value.length > MAX_NOTE_LENGTH;
  postSend.textContent = sendingNote ? "投稿中…" : "Nostrに投稿する";
  postCount.textContent = `${postText.value.length} / ${MAX_NOTE_LENGTH}`;
}

function navigate(next) {
  screen = next;
  render();
}

function showTitle() { navigate({ type: "title" }); }

function resetEndings() {
  if (loginBusy || sending || refreshing) return;
  if (!window.confirm("すべてのクリアデータを削除し初期状態にしますか？\n（Nostrに公開済みの記録は削除されません）")) return;
  remoteEndings.clear();
  writeLog(store.reset() ? "端末のクリアデータをリセットしました。" : "クリアデータの削除に失敗しました。");
  showTitle();
}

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

async function refreshRelays(reconnect = false) {
  if (!account || refreshing || sending || pageSuspended) return;
  const identity = account, token = generation;
  refreshing = true;
  const controller = new AbortController();
  discoveryController = controller;
  writeLog("リレー情報を取得中…");
  render();
  try {
    const discovered = await nostr.fetchRelayList(identity, { signal: controller.signal });
    if (token !== generation) return;
    if (discovered.source === "nip65" || relayList.source !== "nip65") {
      // Retain a previously verified newer list on a temporary discovery failure.
      if (relayList.source !== "nip65" || discovered.source !== "nip65" ||
          discovered.createdAt > relayList.createdAt ||
          (discovered.createdAt === relayList.createdAt && discovered.id <= relayList.id)) {
        relayList = discovered;
      }
    }
    if (!relayList.entries.length) {
      closeRelaySession();
      writeLog("本人の利用可能なリレーが見つかりません。履歴・投稿は利用できません。");
      return;
    }
    if (discovered.source === "none") writeLog("取得済みのリレーリストを使用します。");
    writeLog(`本人のリレーリスト: ${relayList.entries.length} 件${relayList.truncated ? "（取得上限あり）" : ""}`);
    if (canSign && !hasWriteRelay()) writeLog("投稿先の書き込み可能なリレーがありません。");
    useRelaySession(token, reconnect);
    render();
    const result = await nostr.connectRelays(relayList.entries.map(entry => entry.url), relaySession);
    if (token !== generation) return;
    writeLog(`リレー接続: ${result.success}/${result.total} 完了`);
    if (!result.success) writeLog("リレーに接続できませんでした。リレー情報を更新して再試行できます。");
  } catch {
    if (token === generation) writeLog("リレー情報の取得・接続に失敗しました。再試行できます。");
  } finally {
    if (discoveryController === controller) discoveryController = undefined;
    if (token === generation) { refreshing = false; render(); }
  }
}

async function loadHistory() {
  if (!account || !relaySession || !hasWriteRelay() || loginBusy || refreshing || sending || pageSuspended) return;
  const identity = account, token = generation;
  refreshing = true;
  writeLog("クリア履歴を取得中…");
  render();
  try {
    const result = await nostr.history(identity, scenes, { targetUrls: writeUrls(), session: relaySession });
    if (token !== generation) return;
    // Retain valid records already read, including partial responses.
    for (const ending of result.endings) remoteEndings.add(ending);
    logRelayResults(result.results);
    if (result.total) writeLog(`履歴読込: 履歴 ${result.success}/${result.total} 完了・${result.partial} 部分取得、${result.endings.size} 件`);
    if (result.total && !result.success && !result.partial) writeLog("リレーから履歴を取得できませんでした。ゲームは続けられます。");
  } catch {
    if (token === generation) {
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
  cancelDiscovery();
  closeRelaySession();
  // Drafts belong to this login session, not to the next account.
  postText.value = "";
  nostr.clearNoteRetry();
  nostr.clearResultRetries();
  account = identity;
  if (account) writeLog("Nostrにログインしました。");
  else writeLog("Nostrからログアウトしました。");
  method = session.method;
  canSign = !!identity && session.canSign;
  if (identity && !canSign) writeLog("閲覧専用ログインでは投稿できません。");
  remoteEndings = new Set();
  refreshing = false;
  relayList = { source: "none", entries: [] };
  render();
  if (account) void refreshRelays();
}

async function ensureLogin() {
  if (!login) {
    login = await createLogin(undefined, writeLog);
    login.session.subscribe(sessionChanged);
  }
  return login;
}

async function restoreLogin() {
  if (!window.isSecureContext || loginBusy || login) return;
  loginBusy = true;
  render();
  try {
    const client = await ensureLogin();
    const result = await client.restore();
    if (result.status === "locked") writeLog("保存済みの鍵はNostrログインからロック解除できます。");
    else if (result.status === "failed") writeLog("Nostrログインを復元できませんでした。再ログインしてください。");
  } catch {
    writeLog("Nostrログインを復元できませんでした。再ログインしてください。");
  } finally {
    loginBusy = false;
    render();
  }
}

async function openLogin() {
  if (!scenes || loginBusy || sending) return;
  if (!window.isSecureContext) { writeLog("NostrログインにはHTTPSまたはlocalhostが必要です。"); return; }
  loginBusy = true;
  render();
  try {
    const client = await ensureLogin();
    if (account) await client.openAccount();
    else await client.open();
  } catch (error) {
    writeLog("Nostrログイン失敗: " + safeAuthError(error));
  } finally {
    loginBusy = false;
    render();
  }
}

function publicationOptions(identity, token) {
  return {
    isCurrent: () => token === generation && account === identity && canSign,
    signerTimeout: method === "nip46" ? 300000 : 90000,
    targetUrls: writeUrls(), session: relaySession
  };
}

async function publishResult(scene) {
  if (!account || !canSign || !hasWriteRelay() || sending || refreshing || loginBusy || remoteEndings.has(scene.id)) return;
  const identity = account, token = generation;
  sending = true;
  writeLog("結果投稿中…");
  render();
  try {
    const result = await nostr.publish(login, identity, scene, publicationOptions(identity, token));
    if (token !== generation) return;
    if (result.success > 0) remoteEndings.add(scene.id);
    logRelayResults(result.results);
    const communication = `投稿受理 ${result.success}/${result.total}`;
    writeLog(`結果送信: ${communication}`);
    if (!result.success) writeLog("受理を確認できませんでした。同じイベントで再試行できます。端末の記録は保持されています。");
  } catch (error) {
    if (token === generation) writeLog("署名・送信失敗: " + safeAuthError(error));
  } finally {
    sending = false;
    render();
    if (token !== generation && account) void refreshRelays();
  }
}

async function publishNote() {
  if (!account || !canSign || !hasWriteRelay() || sending || refreshing || loginBusy) return;
  const content = postText.value;
  if (!content.trim() || content.length > MAX_NOTE_LENGTH) return;
  const identity = account, token = generation;
  sending = true;
  sendingNote = true;
  writeLog("通常投稿中…");
  render();
  try {
    const result = await nostr.publishNote(login, identity, content, publicationOptions(identity, token));
    if (token !== generation) return;
    logRelayResults(result.results);
    const communication = `投稿受理 ${result.success}/${result.total}`;
    if (result.success) {
      postText.value = "";
      writeLog(`投稿しました（${communication}）。`);
    } else {
      writeLog(`投稿失敗（${communication}）：受理を確認できませんでした。本文は保持しました。同じ本文で再試行できます。`);
    }
  } catch (error) {
    if (token === generation) {
      writeLog("署名・投稿に失敗しました。本文は保持しました。 " + safeAuthError(error));
    }
  } finally {
    sending = false;
    sendingNote = false;
    render();
    if (token !== generation && account) void refreshRelays();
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
    void restoreLogin();
  } catch (error) {
    scenes = undefined;
    writeLog(error?.message ?? String(error));
    navigate({ type: "error" });
  }
}

window.addEventListener("pagehide", () => {
  pageSuspended = true;
  generation++;
  cancelDiscovery();
  closeRelaySession();
  refreshing = false;
});
window.addEventListener("pageshow", event => {
  pageSuspended = false;
  if (event.persisted && account && !relaySession) void refreshRelays();
});
window.addEventListener("storage", event => {
  if (event.key === null || event.key.startsWith(ENDING_KEY_PREFIX)) {
    store?.sync(event.key, event.newValue);
    if (screen.type === "endings") render();
  }
});
nostrButton.addEventListener("click", openLogin);
refreshButton.addEventListener("click", () => refreshRelays(true));
postText.addEventListener("input", updatePostControls);
postSend.addEventListener("click", publishNote);
const mobileLayout = window.matchMedia("(max-width: 680px)");
function arrangeUtilityPanels() {
  for (const id of ["log-panel", "relay-panel"]) {
    document.getElementById(id).open = !mobileLayout.matches;
  }
}
mobileLayout.addEventListener("change", arrangeUtilityPanels);
arrangeUtilityPanels();
initialize();
