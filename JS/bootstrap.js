// GitHub Pages cannot set frame-ancestors through HTML. Fail closed in an
// embedded document before importing any game or signer code. For stronger
// protection, serve an HTTP CSP frame-ancestors 'none' on a dedicated origin.
if (window.top === window.self) {
  await import("./main.js?v=15");
} else {
  document.getElementById("app-header").remove();
  document.getElementById("container").replaceChildren();
  const message = document.createElement("p");
  message.textContent = "安全のため、埋め込み画面では遊べません。ゲームを直接開いてください。";
  document.body.append(message);
}
