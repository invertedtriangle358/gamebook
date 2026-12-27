const MAX_LOG_LINES = 100;
const MAX_MESSAGE_LENGTH = 1000;

export function log(msg, logEl) {
  const line = document.createElement("div");
  const timeSpan = document.createElement("span");
  timeSpan.className = "log-time";
  timeSpan.textContent = `[${new Date().toLocaleTimeString()}] `;
  const msgSpan = document.createElement("span");
  msgSpan.textContent = String(msg).slice(0, MAX_MESSAGE_LENGTH);
  line.append(timeSpan, msgSpan);
  logEl.prepend(line);
  while (logEl.children.length > MAX_LOG_LINES) logEl.lastElementChild.remove();
  logEl.scrollTop = 0;
}
