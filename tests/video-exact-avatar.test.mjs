import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";

const compiled = ts.transpileModule(readFileSync(new URL("../app/videoExactAvatar.ts", import.meta.url), "utf8"), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 },
}).outputText;
const { exactAvatarTimeline } = await import(`data:text/javascript;base64,${Buffer.from(compiled).toString("base64")}`);
const block = (firstFrame, frameCount) => ({ firstFrame, frameCount, fps: 24, pose: new Blob(["pose"]) });
const stream = async function* (...items) { yield* items; };
const bitmap = () => ({ width: 128, height: 128, closed: false, close() { this.closed = true; } });

test("all global frames are taken once with at most one Unity block open", async () => {
  const history = [];
  let open = 0;
  const timeline = exactAvatarTimeline(stream(block(0, 3), block(3, 2)), async ({ firstFrame }) => {
    assert.equal(open++, 0);
    return {
      take: async (frame) => { history.push(firstFrame + frame); return { frame, bitmap: bitmap() }; },
      close: () => { open--; },
    };
  }, 5, new AbortController().signal);
  for (let i = 0; i < 5; i++) (await timeline.frame(i)).close();
  assert.equal(open, 0);
  assert.deepEqual(history, [0, 1, 2, 3, 4]);
});
test("rejects a gap in blocks or a mismatched frame acknowledgment", async () => {
  let closed = 0;
  const wrong = bitmap();
  const timeline = exactAvatarTimeline(stream(block(0, 2)), async () => ({
    take: async () => ({ frame: 1, bitmap: wrong }), close: () => { closed++; },
  }), 2, new AbortController().signal);
  await assert.rejects(timeline.frame(0), /não confirmou/);
  assert.equal(wrong.closed, true);
  assert.equal(closed, 1);
  const gap = exactAvatarTimeline(stream(block(1, 2)), () => assert.fail("should not open"), 2, new AbortController().signal);
  await assert.rejects(gap.frame(0), /lacuna/);
});
