// Keep signing capability private to this module's caller. Do not replace
// window.nostr with a signer that other scripts could invoke.
export const KEYTTEN_OPTIONS = {
  appName: "Nostr Gamebook",
  methods: ["nip07", "nip46", "nosskey", "nsec", "npub"],
  storagePrefix: "nostr-gamebook:vol0:keytten:",
  permissions: ["sign_event:1"],
  windowNostr: false,
  allowPlainStorage: false,
  profileRelays: false,
  publishNewAccount: false,
  accountButton: false,
  theme: "dark",
  locale: "ja",
  // Never log a secret key, bunker URL, passkey data or signer response.
  logger: { debug() {}, info() {}, warn() {}, error() {}, log() {} }
};

export async function createLogin(load = () => import("./vendor/keytten.js")) {
  const { createKeytten } = await load();
  return createKeytten(KEYTTEN_OPTIONS);
}

const SAFE_ERRORS = new Set(["not_logged_in", "session_changed", "read_only",
  "identity_mismatch", "signer_unavailable", "invalid_event", "invalid_result",
  "timeout", "declined", "cancelled"]);
export function safeAuthError(error) {
  const code = typeof error === "string" ? error : error?.code;
  return SAFE_ERRORS.has(code) ? code : "署名サービスのエラー";
}
