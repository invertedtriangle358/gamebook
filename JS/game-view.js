// Game rendering receives state and callbacks rather than owning sessions.
function addButton(choicesEl, label, action, disabled = false) {
  const button = document.createElement("button");
  button.type = "button";
  button.textContent = label;
  button.className = "choice";
  button.disabled = disabled;
  button.addEventListener("click", action);
  choicesEl.append(button);
  return button;
}

export function renderGame({ textEl, choicesEl, screen, scenes, store, remoteEndings, account, canSign, hasWriteRelay, loginBusy, refreshing, sending, sendingNote, initialize, showScene, navigate, resetEndings, showTitle, publishResult, loadHistory }) {
  const add = (label, action, disabled) => addButton(choicesEl, label, action, disabled);
  choicesEl.replaceChildren();
  choicesEl.dataset.screen = screen.type;
  textEl.hidden = screen.type === "title";
  if (screen.type === "loading") {
    textEl.textContent = "読み込み中…";
  } else if (screen.type === "error") {
    textEl.textContent = "シナリオを読み込めませんでした。";
    add("再試行", initialize);
  } else if (screen.type === "title") {
    textEl.textContent = "";
    add("ゲームスタート", () => showScene("start"));
    add("コンティニュー", loadHistory, !account || !hasWriteRelay || loginBusy || refreshing || sending);
    add("エンディング一覧", () => navigate({ type: "endings" }));
    add("リセット", resetEndings, loginBusy || sending || refreshing);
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
    add("タイトルに戻る", showTitle);
  } else {
    const scene = scenes.get(screen.id);
    textEl.textContent = scene.text;
    if (scene.end) {
      const published = remoteEndings.has(scene.id);
      add(published ? "送信済み" : sending && !sendingNote ? "送信中…" : "結果を公開投稿する",
        () => publishResult(scene), !account || !canSign || !hasWriteRelay || loginBusy || refreshing || sending || published);
      if (!account || !canSign || !hasWriteRelay) {
        const note = document.createElement("p");
        note.textContent = account ? (canSign ? "投稿先のリレーがありません。" : "見るだけのログインでは投稿できません。") : "Nostrにログインすると結果を共有できます。クリア記録はこの端末に保存されます。";
        choicesEl.append(note);
      }
      if (account && canSign && hasWriteRelay && !published) {
        const notice = document.createElement("p");
        notice.className = "nostr-note";
        notice.textContent = "投稿はリレーに送信され、外部に公開されます。";
        choicesEl.append(notice);
      }
      add("タイトルに戻る", showTitle);
    } else {
      for (const choice of scene.choices) add(choice.label, () => showScene(choice.next));
    }
  }
}
