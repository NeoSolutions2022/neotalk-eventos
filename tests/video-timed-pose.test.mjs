import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import test from "node:test";

const ts = createRequire(import.meta.url)("typescript");
const source = await readFile(new URL("../app/videoTimedPose.ts", import.meta.url), "utf8");
const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } });
const { createTimedPoseBuilder, VIDEO_POSE_MAX_BYTES, VIDEO_POSE_MAX_DURATION_MS } = await import(
  `data:text/javascript;base64,${Buffer.from(outputText).toString("base64")}`
);
const encode = (value) => new TextEncoder().encode(value).buffer;
const decode = (value) => new TextDecoder().decode(value);
const frame = (id, x) => `# Frame: ${id} - Body Keypoints\r\nNose: ${x} 0 0 1\r\n`
  + `# Frame: ${id} - Left Hand Keypoints\r\nLeft Wrist: ${x} 0 0 1\r\n`;
const pose = (...xs) => encode("# Example metadata\r\n" + xs.map((x, i) => frame(`source-${i}`, x)).join(""));
const positions = (blob) => [...decode(blob).matchAll(/^Nose: (\d+)/gm)].map((m) => Number(m[1]));

test("rounds absolute boundaries, preserves endpoints and holds silence", () => {
  const builder = createTimedPoseBuilder({ durationMs: 1600, fps: 10 });
  builder.append({ startMs: 155, endMs: 662, pose: pose(10, 20, 30), fps: 10 });
  builder.append({ startMs: 777, endMs: 1260, pose: pose(40, 50), fps: 10 });
  const result = builder.finish();
  assert.equal(result.fps, 10);
  assert.equal(result.frameCount, 16);
  assert.deepEqual(positions(result.pose), [10, 10, 10, 20, 20, 30, 30, 30, 40, 40, 50, 50, 50, 50, 50, 50]);
  const value = decode(result.pose);
  const headers = [...value.matchAll(/^# Frame: (\S+) - Body Keypoints$/gm)].map((m) => m[1]);
  assert.equal(headers.length, 16);
  assert.equal(new Set(headers).size, 16);
  assert.equal([...value.matchAll(/ - Left Hand Keypoints$/gm)].length, 16);
  assert.match(value, /Left Wrist: 50 0 0 1/);
});

test("rejects a short or overlapping cue and permits replacing it", () => {
  const builder = createTimedPoseBuilder({ durationMs: 2000, fps: 10 });
  assert.throws(() => builder.append({ startMs: 0, endMs: 200, pose: pose(0, 1) }), /curto demais/);
  builder.append({ startMs: 0, endMs: 1000, fps: 24, pose: pose(...Array.from({ length: 24 }, (_, i) => i)) });
  assert.throws(() => builder.append({ startMs: 999, endMs: 2000, pose: pose(0, 1) }), /em ordem/);
  const result = positions(builder.finish().pose);
  assert.equal(result[0], 0);
  assert.equal(result[9], 23);
  assert.equal(result.at(-1), 23);
});

test("fits a cue requiring more than 1.8× without changing the output timeline", () => {
  const builder = createTimedPoseBuilder({ durationMs: 2000, fps: 24 });
  builder.append({ startMs: 500, endMs: 1500, fps: 24, pose: pose(...Array.from({ length: 96 }, (_, i) => i)) });
  const output = builder.finish();
  const values = positions(output.pose);
  assert.equal(output.frameCount, 48);
  assert.equal(values[12], 0);
  assert.equal(values[35], 95);
  assert.equal(values[47], 95);
  assert.ok(values.slice(13, 36).every((value, i) => value > values[i + 12]));
});

test("joins bounded API blocks in one cue in order, even with repeated source frame IDs", () => {
  const builder = createTimedPoseBuilder({ durationMs: 1000, fps: 10 });
  builder.append({ startMs: 0, endMs: 1000, fps: 10, pose: [pose(10, 20), pose(30, 40)] });
  assert.deepEqual(positions(builder.finish().pose), [10, 10, 20, 20, 20, 30, 30, 30, 40, 40]);
});

test("enforces byte and duration caps and rejects malformed or empty input", () => {
  assert.throws(() => createTimedPoseBuilder({ durationMs: VIDEO_POSE_MAX_DURATION_MS + 1 }), /duração/);
  assert.throws(() => createTimedPoseBuilder({ durationMs: 1000, maxBytes: VIDEO_POSE_MAX_BYTES + 1 }), /Configuração/);
  const builder = createTimedPoseBuilder({ durationMs: 1000, fps: 10, maxBytes: 80 });
  assert.throws(() => builder.finish(), /Nenhum trecho/);
  assert.throws(() => builder.append({ startMs: 0, endMs: 1000, pose: encode("not a pose") }), /movimento/);
  assert.throws(() => builder.append({ startMs: 0, endMs: 1000, pose: encode(frame("a", 1) + frame("a", 2)) }), /duplicadas/);
  assert.throws(() => builder.append({ startMs: 0, endMs: 1000, pose: encode(frame("a", 1) + frame("b", 2) + frame("a", 3)) }), /fora de ordem/);
  assert.throws(() => builder.append({ startMs: 0, endMs: 1000, pose: pose(0, 1) }), /memória/);
  assert.throws(() => builder.finish(), /Nenhum trecho/);
});

test("honors abort and cannot append or finalize after success", () => {
  const builder = createTimedPoseBuilder({ durationMs: 1000 });
  const cue = { startMs: 0, endMs: 1000, pose: pose(0, 1) };
  const { signal } = new AbortController();
  const aborted = AbortSignal.abort();
  assert.throws(() => builder.append(cue, aborted), { name: "AbortError" });
  builder.append(cue, signal);
  assert.throws(() => builder.finish(aborted), { name: "AbortError" });
  assert.equal(builder.finish().frameCount, 24);
  assert.throws(() => builder.append(cue), /finalizada/);
  assert.throws(() => builder.finish(), /finalizada/);
});
