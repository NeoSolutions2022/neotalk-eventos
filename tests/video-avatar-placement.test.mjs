import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";

const source = readFileSync(new URL("../app/videoAvatarPlacement.ts", import.meta.url), "utf8");
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 },
});
const { avatarPlacementBox, fitVideoFrame } = await import(`data:text/javascript;base64,${Buffer.from(outputText).toString("base64")}`);

test("preserves orientation and 9:16 in both video export paths", () => {
  assert.deepEqual(fitVideoFrame(1080, 1920), [1080, 1920]);
  assert.deepEqual(fitVideoFrame(2160, 3840, 1280), [720, 1280]);
  assert.deepEqual(fitVideoFrame(3840, 2160, 1280), [1280, 720]);
  assert.deepEqual(fitVideoFrame(1080, 1080), [1080, 1080]);
});

test("keeps Lia inside a vertical export after scaling down", () => {
  const placement = { x: .9, y: .9, size: .5 };
  assert.deepEqual(avatarPlacementBox(placement, 1080, 1920), { x: 540, y: 1380, size: 540 });
  assert.deepEqual(avatarPlacementBox(placement, 720, 1280), { x: 360, y: 920, size: 360 });
});
