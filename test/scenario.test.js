import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { validateScenario, endingIds } from "../JS/scenario.js";

const raw = JSON.parse(await readFile(new URL("../scenario.json", import.meta.url), "utf8"));
const scenes = validateScenario(raw);
const expected = new Map([
  ["badRiver", "バッドエンド：ヨード川の彼方"],
  ["badAlpaca", "バッドエンド：暴れアルパカに敗北"],
  ["badLostMedicine", "バッドエンド：なくした特効薬"],
  ["normalTreasure", "ノーマルエンド：森の宝物"],
  ["normalRabbit", "ノーマルエンド：青うさぎの救出"],
  ["normalAlpaca", "ノーマルエンド：暴れアルパカを撃退"],
  ["goodCure", "グッドエンド：猫村長の奇病、完治！"]
]);

test("Nostril's adventure has exactly three bad, three normal and one good ending", () => {
  assert.deepEqual(endingIds(scenes), new Set(expected.keys()));
  for (const [id, name] of expected) assert.equal(scenes.get(id).end, name);
});

test("every production route terminates and every scene and ending is reachable", () => {
  const visited = new Set();
  const endings = new Set();
  const prerequisites = new Map([
    ["badRiver", ["riverCurrent", "riverSlip"]],
    ["badAlpaca", ["alpacaDuel", "alpacaDefeat"]],
    ["badLostMedicine", ["apothecary", "lostMedicine"]],
    ["normalTreasure", ["treasureOpen", "treasureReturn"]],
    ["normalRabbit", ["rabbitRescue", "rabbitEscort"]],
    ["normalAlpaca", ["alpacaDuel", "alpacaVictory"]],
    ["goodCure", ["apothecary", "villageArrival"]]
  ]);

  function visit(id, ancestors = new Set()) {
    assert.ok(!ancestors.has(id), `Cycle on route to ${id}`);
    visited.add(id);
    const scene = scenes.get(id);
    if (scene.end) {
      endings.add(id);
      assert.ok(ancestors.size >= 6 && ancestors.size <= 10,
        `Unexpected route length to ${id}: ${ancestors.size} transitions`);
      for (const required of prerequisites.get(id)) {
        assert.ok(ancestors.has(required), `${id} reached without ${required}`);
      }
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
