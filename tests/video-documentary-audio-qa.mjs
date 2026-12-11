// Manual QA: node tests/video-documentary-audio-qa.mjs INPUT.mp4 [EXPORTED.mp4]
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import ts from "typescript";

const [input, output] = process.argv.slice(2);
if (!input) throw new Error("Informe o MP4 original e, se disponível, o MP4 da exportação.");
const budget = 48 * 1024 * 1024;
const audioPackets = (file) => JSON.parse(execFileSync("ffprobe", ["-v", "error", "-select_streams", "a:0",
  "-show_packets", "-show_streams", "-show_data_hash", "sha256", "-show_entries",
  "stream=codec_name,duration:packet=pts_time,duration_time,data_hash", "-of", "json", file],
{ maxBuffer: budget })).packets;

const source = readFileSync(new URL("../app/videoPreparation.ts", import.meta.url), "utf8")
  .replace(/^import .*from "\.\/apiClient";\r?\n/m, "");
const { outputText } = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022 } });
const { audioWindows, VIDEO_AUDIO_RATE } = await import(`data:text/javascript;base64,${Buffer.from(outputText).toString("base64")}`);
const pcm = execFileSync("ffmpeg", ["-nostdin", "-v", "error", "-i", input, "-map", "0:a:0",
  "-ac", "1", "-ar", String(VIDEO_AUDIO_RATE), "-f", "f32le", "pipe:1"], { maxBuffer: budget });
const samples = new Float32Array(pcm.buffer, pcm.byteOffset, pcm.byteLength / 4);
const windows = audioWindows(samples);
let cursor = 0;
const joined = createHash("sha256");
for (const { from, to } of windows) {
  assert.equal(from, cursor, "Trecho omitido ou repetido");
  assert.ok(to > from && to - from <= 10 * VIDEO_AUDIO_RATE, "Trecho fora do limite de transcrição");
  joined.update(pcm.subarray(from * 4, to * 4));
  cursor = to;
}
assert.equal(cursor, samples.length, "Faltou o final da faixa");
assert.equal(joined.digest("hex"), createHash("sha256").update(pcm).digest("hex"));
const sourcePackets = audioPackets(input);
assert.ok(sourcePackets.length > 0);
assert.ok(sourcePackets.every(({ data_hash }) => data_hash?.startsWith("SHA256:")));
if (output) {
  const finalPackets = audioPackets(output);
  assert.deepEqual(finalPackets, sourcePackets, "O MP4 mudou os dados, a ordem ou os tempos dos pacotes de áudio");
}
console.log(JSON.stringify({ inputSeconds: samples.length / VIDEO_AUDIO_RATE, samples: samples.length,
  windows: windows.length, silentWindows: windows.filter((w) => w.silent).length, inputAacPackets: sourcePackets.length,
  rawSegmentationIdentical: true, exportedAacIdentical: output ? true : null }, null, 2));
