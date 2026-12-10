const { createHash } = require("node:crypto");
const { openAsBlob, createReadStream, createWriteStream, mkdirSync } = require("node:fs");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const { pipeline } = require("node:stream/promises");
const { Readable } = require("node:stream");
const { resolve, join } = require("node:path");
const assert = require("node:assert/strict");

async function run() {
  const [sourcePath, widgetHarness, workPath] = process.argv.slice(2);
  const { splitVideoPoseBlocks } = await import("../app/videoPoseBlocks.ts");
  const expectedFrames = Number(process.env.VIDEO_DOCUMENTARY_FRAMES || 16748);
  const workDir = resolve(workPath);
  mkdirSync(workDir);
  const input = await openAsBlob(resolve(sourcePath));
  const seen = createHash("sha256");
  let frames = 0, blocks = 0;
  for await (const entry of splitVideoPoseBlocks(input, { fps: 24, blockFrames: 1200, expectedFrames })) {
    assert.equal(entry.firstFrame, frames, "No missing or duplicate block boundary");
    frames += entry.frameCount;
    blocks++;
    const staged = join(workDir, `block-${String(blocks).padStart(2, "0")}.pose`);
    await pipeline(Readable.fromWeb(entry.pose.stream()), createWriteStream(staged, { flags: "wx" }));
    for await (const bytes of createReadStream(staged)) seen.update(bytes);
    console.log(JSON.stringify({ block: blocks, first: entry.firstFrame, frames: entry.frameCount, bytes: entry.pose.size }));
    if (widgetHarness !== "-") {
      const child = spawn(process.execPath, [resolve(widgetHarness)], { stdio: "inherit", env: { ...process.env,
        VIDEO_EXPORT_PLATFORM_APP: "", VIDEO_EXPORT_TEST_FILE: "", VIDEO_EXPORT_LONG_POSE: staged,
        VIDEO_EXPORT_LONG_FRAMES: String(entry.frameCount), VIDEO_EXPORT_ASSERT_LAST: process.env.VIDEO_DOCUMENTARY_ASSERT_LAST || "0",
      } });
      const [code] = await once(child, "exit");
      assert.equal(code, 0, `WebGL block ${blocks} did not pass`);
    }
  }
  const reference = createHash("sha256");
  for await (const bytes of createReadStream(sourcePath)) reference.update(bytes);
  assert.equal(frames, expectedFrames);
  const digest = seen.digest("hex");
  assert.equal(digest, reference.digest("hex"), "Rejoined blocks differ from the full source pose");
  console.log(JSON.stringify({ success: true, blocks, frames, digest }));
}
run().catch((error) => { console.error(error); process.exitCode = 1; });
