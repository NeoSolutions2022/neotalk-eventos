import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";

const compiled = ts.transpileModule(readFileSync(new URL("../app/videoPoseBlocks.ts", import.meta.url), "utf8"), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 },
}).outputText;
const { splitVideoPoseBlocks } = await import(`data:text/javascript;base64,${Buffer.from(compiled).toString("base64")}`);
const frame = (i, chunk = "0 0 0 .99", eol = "\r\n") =>
  ["Body", "Left Hand", "Right Hand", "Face"].map((name) =>
    `# Frame: frame_${String(i).padStart(8, "0")}_keypoints.json - ${name} Keypoints${eol}Pescoço: ${chunk}${eol}${eol}`).join("");
const collect = async (input, options) => {
  const out = [];
  for await (const block of splitVideoPoseBlocks(input, options)) out.push(block);
  return out;
};
test("preserves each byte and each global frame across read boundaries", async () => {
  const source = new Blob(Array.from({ length: 97 }, (_, i) => frame(i, "0 ".repeat(490))));
  const out = await collect(source, { fps: 24, expectedFrames: 97, blockFrames: 20 });
  assert.deepEqual(out.map(({ firstFrame, frameCount }) => [firstFrame, frameCount]), [[0, 20], [20, 20], [40, 20], [60, 20], [80, 17]]);
  assert.deepEqual(await new Blob(out.map(({ pose }) => pose)).arrayBuffer(), await source.arrayBuffer());
});
test("moves a block boundary to avoid a one-frame tail", async () => {
  const out = await collect(new Blob(Array.from({ length: 11 }, (_, i) => frame(i))),
    { fps: 24, expectedFrames: 11, blockFrames: 5 });
  assert.deepEqual(out.map(({ frameCount }) => frameCount), [4, 4, 3]);
});
test("rejects a missing frame, a duplicate frame, an invalid byte cap and mismatched totals", async () => {
  await assert.rejects(collect(new Blob([frame(0), frame(2)]), { fps: 24 }), /faltando/);
  await assert.rejects(collect(new Blob([frame(0), frame(0)]), { fps: 24 }), /duplicado/);
  await assert.rejects(collect(new Blob([frame(0), frame(1)]), { fps: 24, maxBlockBytes: 1 }), /inválida/);
  await assert.rejects(collect(new Blob([frame(0), frame(1)]), { fps: 24, expectedFrames: 3 }), /quantidade/);
});
test("stops between blocks on cancel without continuing to read", async () => {
  const controller = new AbortController();
  const source = new Blob(Array.from({ length: 12 }, (_, i) => frame(i)));
  const stream = splitVideoPoseBlocks(source, { fps: 24, blockFrames: 4, signal: controller.signal });
  assert.equal((await stream.next()).value.frameCount, 4);
  controller.abort();
  await assert.rejects(stream.next(), { name: "AbortError" });
});
