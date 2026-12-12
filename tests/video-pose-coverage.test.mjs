import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";

const compiled = ts.transpileModule(readFileSync(new URL("../app/videoPoseCoverage.ts", import.meta.url), "utf8"), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 },
}).outputText;
const { loadVideoPoseBatch, planVideoPoseBatches, verifyVideoPoseCoverage } = await import(`data:text/javascript;base64,${Buffer.from(compiled).toString("base64")}`);

test("accepts natural signs and verifies each letter of a fallback in order", () => {
  assert.deepEqual(verifyVideoPoseCoverage(["EU", "AÇÃO (SOLETRAR)", "APRENDER (EXTERNO)"],
    ["eu.pose", "a.pose", "c.pose", "a.pose", "o.pose", "aprender (externo).pose"]), { complete: true, spelled: 1 });
  assert.deepEqual(verifyVideoPoseCoverage(["ACRÉSCIMO (SOLETRAR)"],
    ["acrescimo (externo).pose"]), { complete: false, spelled: 0 });
});

test("keeps catalog labels and complete spelled words intact in ordered bounded batches", () => {
  const glosses = ["EU", "BOM DIA (EXTERNO)", "NATAL (SOLETRAR)", "SIM", "HOJE", "EU", "NÃO"];
  const batches = planVideoPoseBatches(glosses);
  assert.deepEqual(batches, [["EU", "BOM DIA (EXTERNO)"], ["NATAL (SOLETRAR)", "SIM"], ["HOJE", "EU", "NÃO"]]);
  assert.deepEqual(batches.flat(), glosses);
});

test("fails rather than treating missing or unrelated letters as coverage", () => {
  assert.equal(verifyVideoPoseCoverage(["AÇÃO (SOLETRAR)"], ["a", "c", "o"]).complete, false);
  assert.equal(verifyVideoPoseCoverage(["EU", "NÃO"], ["a", "b", "c"]).complete, false);
  assert.equal(verifyVideoPoseCoverage(["EU"], ["eu", "sim"]).complete, false);
  assert.equal(verifyVideoPoseCoverage([], []).complete, false);
});

test("recovers a timed-out block in order and retries a single intact spelled word once", async () => {
  const labels = ["EU", "AÇÃO (SOLETRAR)"];
  const requests = [];
  const loaded = await loadVideoPoseBatch(labels, async (batch) => {
    requests.push(batch);
    if (batch.length > 1 || (batch[0] === labels[1] && requests.length === 3)) {
      throw new Error("signal timed out");
    }
    return batch.join(" ");
  }, new AbortController().signal);
  assert.deepEqual(loaded, labels);
  assert.deepEqual(requests, [labels, [labels[0]], [labels[1]], [labels[1]]]);
});

test("does not retry an unverified pose or an aborted request", async () => {
  const controller = new AbortController();
  let attempts = 0;
  await assert.rejects(loadVideoPoseBatch(["EU", "NÃO"], async () => {
    attempts++;
    throw Error("A API não confirmou todas as letras.");
  }, controller.signal), /não confirmou/);
  await assert.rejects(loadVideoPoseBatch(["EU", "NÃO"], async () => {
    attempts++;
    controller.abort();
    throw Error("signal timed out");
  }, controller.signal), { name: "AbortError" });
  assert.equal(attempts, 2);
});
