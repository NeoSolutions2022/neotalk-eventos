import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";

const compiled = ts.transpileModule(readFileSync(new URL("../app/videoPoseCoverage.ts", import.meta.url), "utf8"), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 },
}).outputText;
const { verifyVideoPoseCoverage } = await import(`data:text/javascript;base64,${Buffer.from(compiled).toString("base64")}`);

test("accepts natural signs and verifies each letter of a fallback in order", () => {
  assert.deepEqual(verifyVideoPoseCoverage(["EU", "AÇÃO (SOLETRAR)", "APRENDER (EXTERNO)"],
    ["eu.pose", "a.pose", "c.pose", "a.pose", "o.pose", "aprender (externo).pose"]), { complete: true, spelled: 1 });
  assert.deepEqual(verifyVideoPoseCoverage(["ACRÉSCIMO (SOLETRAR)"],
    ["acrescimo (externo).pose"]), { complete: true, spelled: 0 });
});

test("fails rather than treating missing or unrelated letters as coverage", () => {
  assert.equal(verifyVideoPoseCoverage(["AÇÃO (SOLETRAR)"], ["a", "c", "o"]).complete, false);
  assert.equal(verifyVideoPoseCoverage(["EU", "NÃO"], ["a", "b", "c"]).complete, false);
  assert.equal(verifyVideoPoseCoverage(["EU"], ["eu", "sim"]).complete, false);
  assert.equal(verifyVideoPoseCoverage([], []).complete, false);
});
