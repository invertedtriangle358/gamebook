import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { validateScenario, endingIds, legacyEndingId } from "../JS/scenario.js";

const readJson = async path => JSON.parse(await readFile(new URL(path, import.meta.url), "utf8"));
const scenes = validateScenario(await readJson("../scenario.json"));
const previous = validateScenario(await readJson("./fixtures/sample.json"));

test("the production adventure preserves all original ending IDs and display names", () => {
  for (const id of endingIds(previous)) {
    const name = previous.get(id).end;
    assert.equal(scenes.get(id)?.end, name);
    assert.equal(legacyEndingId(scenes, name), id);
  }
  assert.equal(endingIds(scenes).size, 10);
});

test("every production route terminates and every scene and ending is reachable", () => {
  const visited = new Set();
  const endings = new Set();

  function visit(id, ancestors = new Set()) {
    assert.ok(!ancestors.has(id), `Cycle on route to ${id}`);
    visited.add(id);
    const scene = scenes.get(id);
    if (scene.end) {
      endings.add(id);
      // Count all scene transitions, including deliberate one-choice passages.
      assert.ok(ancestors.size >= 6 && ancestors.size <= 10,
        `Unexpected route length to ${id}: ${ancestors.size} transitions`);
      return;
    }
    const path = new Set([...ancestors, id]);
    assert.equal(new Set(scene.choices.map(choice => choice.label)).size, scene.choices.length,
      `Duplicate choice labels in ${id}`);
    for (const choice of scene.choices) visit(choice.next, path);
  }

  visit("start");
  assert.equal(visited.size, scenes.size);
  assert.deepEqual(endings, endingIds(scenes));
});
