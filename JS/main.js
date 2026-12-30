import { loadScenario } from "./scenario.js";
import { createEndingStore, ENDING_KEY_PREFIX } from "./storage.js";
import { createNostrClient, createRelaySession, DISCOVERY_URLS, defaultRelayList, MAX_NOTE_LENGTH } from "./relay.js?v=6";
import { createLogin, safeAuthError } from "./auth.js";
import { log } from "./logger.js";

const textEl = document.getElementById("text");
const choicesEl = document.getElementById("choices");
const logEl = document.getElementById("log");
const nostrButton = document.getElementById("nostr-connect");
const nostrStatus = document.getElementById("nostr-status");
const nostrNote = document.getElementById("nostr-note");
const refreshButton = document.getElementById("nostr-refresh");
const relayStatus = document.getElementById("relay-status");
const relaySummary = document.getElementById("relay-summary");
const postText = document.getElementById("post-text");
const postSend = document.getElementById("post-send");
const postCount = document.getElementById("post-count");
const postStatus = document.getElementById("post-status");
const writeLog = msg => log(msg, logEl);
const nostr = createNostrClient();

let scenes, store, login, account, method;
let canSign = false;
let remoteEndings = new Set();
let loginBusy = false;
let refreshing = false;
let sending = false;
let sendingNote = false;
let noteFeedback = "";
let generation = 0;
let communication = "未取得";
let relayResults = [];
let relayList = { source: "default", entries: defaultRelayList() };
let discovering = false;
const writeUrls = () => relayList.entries.filter(entry => entry.write).map(entry => entry.url);
const hasWriteRelay = () => relayList.entries.some(entry => entry.write);
const relayPhases = new Map();
const connectionPhases = new Map();
let relaySession, sessionUrls = "";
let pageSuspended = false;
function closeRelaySession() {
  relaySession?.close();
  relaySession = undefined;
  sessionUrls = "";
  connectionPhases.clear();
}
function useRelaySession(token) {
  const urls = relayList.entries.map(entry => entry.url);
  const key = JSON.stringify([...urls].sort());
  if (relaySession && key === sessionUrls) return;
  closeRelaySession();
  sessionUrls = key;
  relaySession = createRelaySession(urls, {
    onProgress: (url, phase) => {
      if (generation !== token) return;
      connectionPhases.set(url, phase);
      updateRelayPanel();
    }
  });
}
let relayOperation = "";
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
  choicesEl.dataset.screen = screen.type;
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
      addButton(published ? "送信済み" : sending && !sendingNote ? "送信中…" : "結果を公開投稿する",
        () => publishResult(scene), !account || !canSign || !hasWriteRelay() || loginBusy || refreshing || sending || published);
      if (!account || !canSign || !hasWriteRelay()) {
        const note = document.createElement("p");
        note.textContent = account ? (canSign ? "投稿先のリレーがありません。" : "見るだけのログインでは投稿できません。") : "Nostrにログインすると結果を共有できます。クリア記録はこの端末に保存されます。";
        choicesEl.append(note);
      }
      if (account && canSign && hasWriteRelay() && !published) {
        const notice = document.createElement("p");
        notice.className = "nostr-note";
        notice.textContent = "投稿はリレーに送信され、外部に公開されます。";
        choicesEl.append(notice);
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
  nostrStatus.textContent = account ? `ログイン済み（${canSign ? method : "閲覧のみ"}）` : "未ログイン（ゲームはそのまま遊べます）";
  nostrNote.hidden = Boolean(account);
  refreshButton.hidden = !account;
  refreshButton.disabled = refreshing || sending || loginBusy;
  updateRelayPanel();
  updatePostControls();
}

function updateRelayPanel() {
  relaySummary.textContent = account
    ? relayOperation ? `${relayOperation}中` : communication
    : "未ログイン（接続していません）";
  relayStatus.replaceChildren();
  const entries = discovering ? DISCOVERY_URLS.map(url => ({ url })) : relayList.entries;
  if (account && !discovering) {
    relaySummary.textContent += relayList.source === "nip65" ? " / 本人のリレーリスト" : " / 既定リレー";
    if (!entries.length) relaySummary.textContent += " / 利用可能なリレーなし";
    else relaySummary.textContent += ` / 接続 ${entries.filter(entry => connectionPhases.get(entry.url) === "connected").length}/${entries.length}`;
  }
  for (const { url, read, write } of entries) {
    const result = relayResults.find(entry => entry.url === url);
    const phase = discovering ? relayPhases.get(url) : connectionPhases.get(url);
    const item = document.createElement("li");
    item.textContent = url.replace(/^wss:\/\//, "");
    if (!discovering) {
      const marker = document.createElement("small");
      marker.textContent = read && write ? " 読み書き" : write ? " 書き込み" : " 読み取り";
      item.append(marker);
    }
    const status = document.createElement("span");
    const phaseLabel = { connecting: "接続中…", connected: "接続済み", reconnecting: "再接続待ち", closed: "切断済み" }[phase] ?? "未接続";
    status.textContent = account ? phaseLabel : "未接続";
    if (account && phase) item.dataset.phase = phase;
    if (account && result && !discovering) {
      const label = result.status === "success" ? "成功" : result.status === "partial" ? "部分取得" : "失敗";
      status.textContent += `・${label}${result.reason ? "（" + result.reason + "）" : ""}`;
      item.dataset.result = result.status;
    }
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

function beginRelayOperation(label) {
  relayOperation = label;
  relayResults = [];
  relayPhases.clear();
}

function finishRelayOperation() {
  relayOperation = "";
  relayPhases.clear();
}

function relayProgress(token) {
  return (url, phase) => {
    if (token !== generation) return;
    relayPhases.set(url, phase);
    updateRelayPanel();
  };
}

function updatePostControls() {
  const eligible = Boolean(account && canSign);
  postText.disabled = !eligible || loginBusy || sending;
  postSend.disabled = !eligible || !hasWriteRelay() || loginBusy || sending || refreshing ||
    !postText.value.trim() || postText.value.length > MAX_NOTE_LENGTH;
  postSend.textContent = sendingNote ? "投稿中…" : "Nostrに投稿する";
  postCount.textContent = `${postText.value.length} / ${MAX_NOTE_LENGTH}`;
  postStatus.textContent = !account ? "署名可能なNostrアカウントでログインすると投稿できます。"
    : !canSign ? "閲覧専用ログインでは投稿できません。"
    : refreshing ? "リレー情報を取得中…" : !hasWriteRelay() ? "投稿先のリレーがありません。"
    : sendingNote ? "" : noteFeedback;
  postStatus.hidden = !postStatus.textContent;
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
  if (!account || refreshing || sending || pageSuspended) return;
  const identity = account, token = generation;
  refreshing = true;
  communication = "リレーリスト取得中";
  discovering = true;
  beginRelayOperation("リレーリスト取得");
  render();
  try {
    const discovered = await nostr.fetchRelayList(identity, { onProgress: relayProgress(token) });
    if (token !== generation) return;
    if (discovered.source === "nip65" || relayList.source !== "nip65") {
      // Retain a previously verified newer list on a temporary discovery failure.
      if (relayList.source !== "nip65" || discovered.source !== "nip65" ||
          discovered.createdAt > relayList.createdAt ||
          (discovered.createdAt === relayList.createdAt && discovered.id <= relayList.id)) {
        relayList = discovered;
      }
    }
    discovering = false;
    writeLog(relayList.source === "nip65" ? `本人のリレーリスト: ${relayList.entries.length} 件${relayList.truncated ? "（取得上限あり）" : ""}`
      : "本人のリレーリストが見つからないため既定リレーを使用します。");
    useRelaySession(token);
    communication = "履歴取得中";
    beginRelayOperation("履歴取得");
    render();
    const result = await nostr.history(identity, scenes, { onProgress: relayProgress(token),
      targetUrls: relayList.entries.map(entry => entry.url), session: relaySession });
    if (token !== generation) return;
    // Retain valid records already read, including partial responses.
    for (const ending of result.endings) remoteEndings.add(ending);
    relayResults = result.results;
    logRelayResults(result.results);
    communication = `履歴 ${result.success}/${result.total} 完了・${result.partial} 部分取得`;
    writeLog(`履歴読込: ${communication}、${result.endings.size} 件`);
    if (result.total && !result.success && !result.partial) writeLog("リレーから履歴を取得できませんでした。ゲームは続けられます。");
  } catch {
    if (token === generation) {
      communication = "取得失敗";
      writeLog("履歴取得に失敗しました。再取得できます。");
    }
  } finally {
    if (token === generation) { refreshing = false; discovering = false; finishRelayOperation(); render(); }
  }
}

function sessionChanged(session) {
  const identity = session.isAuthenticated ? session.pubkey : undefined;
  const changed = account !== identity || method !== session.method || canSign !== session.canSign;
  if (!changed) return;
  generation++;
  closeRelaySession();
  // Drafts belong to this login session, not to the next account.
  postText.value = "";
  noteFeedback = "";
  nostr.clearNoteRetry();
  finishRelayOperation();
  account = identity;
  method = session.method;
  canSign = !!identity && session.canSign;
  remoteEndings = new Set();
  refreshing = false;
  relayResults = [];
  relayList = { source: "default", entries: defaultRelayList() };
  discovering = false;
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
  if (!account || !canSign || !hasWriteRelay() || sending || refreshing || loginBusy || remoteEndings.has(scene.id)) return;
  const identity = account, token = generation;
  sending = true;
  beginRelayOperation("結果投稿");
  render();
  try {
    const result = await nostr.publish(login, identity, scene, {
      isCurrent: () => token === generation && account === identity && canSign,
      signerTimeout: method === "nip46" ? 300000 : 90000,
      targetUrls: writeUrls(), session: relaySession
    });
    if (token !== generation) return;
    if (result.success > 0) remoteEndings.add(scene.id);
    relayResults = result.results;
    logRelayResults(result.results);
    communication = `投稿受理 ${result.success}/${result.total}`;
    writeLog(`結果送信: ${communication}`);
    if (!result.success) writeLog("受理を確認できませんでした。同じイベントで再試行できます。端末の記録は保持されています。");
  } catch (error) {
    if (token === generation) writeLog("署名・送信失敗: " + safeAuthError(error));
  } finally {
    sending = false;
    if (token === generation) finishRelayOperation();
    render();
    if (token !== generation && account) void refreshHistory();
  }
}

async function publishNote() {
  if (!account || !canSign || !hasWriteRelay() || sending || refreshing || loginBusy) return;
  const content = postText.value;
  if (!content.trim() || content.length > MAX_NOTE_LENGTH) return;
  const identity = account, token = generation;
  sending = true;
  sendingNote = true;
  noteFeedback = "";
  beginRelayOperation("通常投稿");
  render();
  try {
    const result = await nostr.publishNote(login, identity, content, {
      isCurrent: () => token === generation && account === identity && canSign,
      signerTimeout: method === "nip46" ? 300000 : 90000,
      targetUrls: writeUrls(), session: relaySession
    });
    if (token !== generation) return;
    relayResults = result.results;
    logRelayResults(result.results);
    communication = `投稿受理 ${result.success}/${result.total}`;
    if (result.success) {
      postText.value = "";
      noteFeedback = `投稿しました（${communication}）。`;
    } else {
      noteFeedback = "受理を確認できませんでした。本文は保持しました。同じ本文で再試行できます。";
    }
    writeLog("通常投稿: " + communication);
  } catch (error) {
    if (token === generation) {
      noteFeedback = "署名・投稿に失敗しました。本文は保持しました。";
      writeLog("通常投稿失敗: " + safeAuthError(error));
    }
  } finally {
    sending = false;
    sendingNote = false;
    if (token === generation) finishRelayOperation();
    render();
    if (token !== generation && account) void refreshHistory();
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

window.addEventListener("pagehide", () => {
  pageSuspended = true;
  generation++;
  closeRelaySession();
  refreshing = false;
  discovering = false;
});
window.addEventListener("pageshow", event => {
  pageSuspended = false;
  if (event.persisted && account && !relaySession) void refreshHistory();
});
window.addEventListener("storage", event => {
  if (event.key?.startsWith(ENDING_KEY_PREFIX) && screen.type === "endings") render();
});
nostrButton.addEventListener("click", openLogin);
refreshButton.addEventListener("click", refreshHistory);
postText.addEventListener("input", () => { noteFeedback = ""; updatePostControls(); });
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
