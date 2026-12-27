import { build } from "esbuild";
import { copyFile, mkdir } from "node:fs/promises";

await build({
  entryPoints: ["JS/nostr-vendor.js"],
  bundle: true,
  minify: true,
  format: "esm",
  platform: "browser",
  outfile: "JS/vendor/nostr.js"
});

await mkdir("JS/vendor/licenses", { recursive: true });
for (const [name, path] of [
  ["nostr-tools", "nostr-tools"],
  ["noble-curves", "@noble/curves"],
  ["noble-hashes", "@noble/hashes"]
]) {
  await copyFile(`node_modules/${path}/LICENSE`, `JS/vendor/licenses/${name}.txt`);
}
