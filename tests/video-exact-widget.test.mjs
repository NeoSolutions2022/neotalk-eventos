import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";

const filename = new URL("../app/videoExactWidget.ts", import.meta.url);
const { outputText } = ts.transpileModule(readFileSync(filename, "utf8"), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
});

async function openFirstBlock(load) {
  const origin = "https://widget.example";
  const signal = new AbortController().signal;
  const listeners = new Set();
  let removed = false;
  const frame = { contentWindow: {}, style: {}, remove() { removed = true; } };
  const exports = {};
  vm.runInNewContext(outputText, {
    exports,
    require(name) {
      if (name === "./videoComposition") return { ExportWidget: class {
        request(command, payload, transfer, timeout) {
          if (command === "load") return load(payload, transfer, timeout);
          assert.equal(command, "enable-exact");
        }
      } };
      assert.equal(name, "./videoExactAvatar");
      return { exactAvatarTimeline: (_blocks, open) => open({
        firstFrame: 0, fps: 24, frameCount: 1200, pose: new Blob(["pose"]),
      }) };
    },
    window: {
      setTimeout, clearTimeout,
      addEventListener: (_, fn) => listeners.add(fn),
      removeEventListener: (_, fn) => listeners.delete(fn),
    },
    document: { createElement: () => frame },
    Error,
  });
  const result = exports.createExactWidgetTimeline({
    blocks: [], count: 1200, widgetUrl: new URL(origin), signal,
    container: { append() {
      for (const listener of listeners) listener({
        origin, source: frame.contentWindow,
        data: { type: "neotalk:ready", capabilities: ["video-export-exact-v1"] },
      });
    } },
  });
  return { result, removed: () => removed };
}

test("the platform allows the full widget load window before giving up on the first block", async () => {
  const { result } = await openFirstBlock((payload, transfer, timeout) => {
    assert.ok(timeout > 360_000);
    assert.equal(payload.frameCount, 1200);
    assert.equal(transfer[0], payload.buffer);
    return { fps: 24, frameCount: 1200 };
  });
  (await result).close();
});

test("a rejected pose reports the real widget error and releases Unity", async () => {
  const { result, removed } = await openFirstBlock(() => {
    throw new Error("A duração ou quantidade de quadros da pose não confere.");
  });
  await assert.rejects(result, /quadro 1\. A duração ou quantidade de quadros da pose não confere/);
  assert.ok(removed());
});
