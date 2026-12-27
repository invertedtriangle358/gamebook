import { loadScenario } from "./scenario.js";
import { createEndingStore } from "./storage.js";
import { createNostrClient } from "./relay.js";
import { log } from "./logger.js";

const textEl = document.getElementById("text");
const choicesEl = document.getElementById("choices");
const logEl = document.getElementById("log");
const nostrButton = document.getElementById("nostr-connect");
const nostrStatus = document.getElementById("nostr-status");
const writeLog = msg => log(msg, logEl);
const nostr = createNostrClient();

let scenes, store, account;
let remoteEndings = new Set();
let connecting = false;
let sending = false;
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
      row.textContent = store.has(scene.id) || remoteEndings.has(scene.id) ? `✅ ${scene.end}` : "❌ ???";
      choicesEl.append(row);
    }
    addButton("タイトルに戻る", showTitle);
  } else {
    const scene = scenes.get(screen.id);
    textEl.textContent = scene.text;
    if (scene.end) {
      const published = remoteEndings.has(scene.id);
      addButton(published ? "送信済み" : sending ? "送信中…" : "結果を公開投稿する",
        () => publishResult(scene), !account || connecting || sending || published);
      if (!account) {
        const note = document.createElement("p");
        note.textContent = "Nostrに接続すると結果を共有できます。クリア記録はこの端末に保存されます。";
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
  nostrButton.disabled = !scenes || connecting || sending;
  nostrButton.textContent = connecting ? "接続中…" : account ? "Nostrから切断" : "Nostrに接続";
  nostrStatus.textContent = account ? "接続済み（結果投稿は公開）" : "未接続（ゲームはそのまま遊べます）";
}

function navigate(next) {
  screen = next;
  render();
}

function showTitle() {
  navigate({ type: "title" });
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

async function toggleNostr() {
  if (!scenes || connecting || sending) return;
  if (account) {
    account = undefined;
    remoteEndings.clear();
    writeLog("Nostrとの連携を解除しました。");
    render();
    return;
  }
  connecting = true;
  render();
  try {
    const result = await nostr.connect(window.nostr, scenes);
    account = result.pubkey;
    remoteEndings = result.endings;
    writeLog(`履歴読込: ${result.success}/${result.total} リレー、${result.endings.size} 件`);
    if (!result.success) writeLog("履歴は取得できませんでした。ゲームは続けられます。");
  } catch (error) {
    writeLog(`Nostr接続失敗: ${error?.message ?? String(error)}`);
  } finally {
    connecting = false;
    render();
  }
}

async function publishResult(scene) {
  if (!account || sending || connecting || remoteEndings.has(scene.id)) return;
  if (!window.confirm(`「${scene.end}」をNostrの公開投稿として送信しますか？`)) return;
  sending = true;
  render();
  try {
    const result = await nostr.publish(window.nostr, account, scene);
    if (result.success > 0) remoteEndings.add(scene.id);
    writeLog(`結果送信: ${result.success}/${result.total} リレー`);
    if (!result.success) writeLog("送信に失敗しました。ローカルのクリア記録は保持されています。");
  } catch (error) {
    writeLog(`署名・送信失敗: ${error?.message ?? String(error)}`);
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

nostrButton.addEventListener("click", toggleNostr);
initialize();
