// scenario.json is the only file authors need to edit.
// Use a Map so scene IDs cannot resolve inherited object properties.
const isObject = value => value !== null && typeof value === "object" && !Array.isArray(value);
const nonEmpty = value => typeof value === "string" && value.trim().length > 0;

export function validateScenario(raw) {
  if (!isObject(raw) || !Object.hasOwn(raw, "start")) {
    throw new Error("シナリオには start シーンが必要です。");
  }
  const scenes = new Map();
  for (const [id, scene] of Object.entries(raw)) {
    if (!nonEmpty(id) || id.length > 128 || !isObject(scene) || !nonEmpty(scene.text)) {
      throw new Error(`シーンの形式が不正です: ${id}`);
    }
    if (Object.hasOwn(scene, "end")) {
      if (!nonEmpty(scene.end) || Object.hasOwn(scene, "choices")) {
        throw new Error(`終了シーンには end のみを指定してください: ${id}`);
      }
      scenes.set(id, { id, text: scene.text, end: scene.end });
    } else {
      if (!Array.isArray(scene.choices) || scene.choices.length === 0) {
        throw new Error(`選択肢がありません: ${id}`);
      }
      const choices = scene.choices.map(choice => {
        if (!isObject(choice) || !nonEmpty(choice.label) || !nonEmpty(choice.next)) {
          throw new Error(`選択肢の形式が不正です: ${id}`);
        }
        return { label: choice.label, next: choice.next };
      });
      scenes.set(id, { id, text: scene.text, choices });
    }
  }
  for (const scene of scenes.values()) {
    for (const choice of scene.choices ?? []) {
      if (!scenes.has(choice.next)) {
        throw new Error(`存在しない遷移先: ${scene.id} → ${choice.next}`);
      }
    }
  }
  return scenes;
}

export async function loadScenario(fetcher = globalThis.fetch) {
  const response = await fetcher("./scenario.json", { signal: AbortSignal.timeout(10000) });
  if (!response.ok) throw new Error(`シナリオ読み込み失敗 (HTTP ${response.status})`);
  return validateScenario(await response.json());
}

export function endingIds(scenes) {
  return new Set([...scenes.values()].filter(scene => scene.end).map(scene => scene.id));
}

// Old saves stored display names. Migrate only unambiguous matches.
export function legacyEndingId(scenes, name) {
  const matches = [...scenes.values()].filter(scene => scene.end && scene.end === name);
  return matches.length === 1 ? matches[0].id : undefined;
}
