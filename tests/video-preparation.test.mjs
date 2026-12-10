import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import ts from "typescript";

const compile = async (path, transform = (s) => s) => {
  const source = transform(await readFile(new URL(path, import.meta.url), "utf8"));
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2017 },
  });
  return `data:text/javascript;base64,${Buffer.from(outputText).toString("base64")}`;
};
const client = await compile("../app/apiClient.ts");
const { audioWindows, encodeVideoWav, prepareVideoTranslation, VIDEO_AUDIO_RATE } = await import(
  await compile("../app/videoPreparation.ts", (s) => s.replace('"./apiClient"', JSON.stringify(client))),
);
const { POST } = await import(await compile("../app/api/v1/[...path]/route.ts"));

test("partitions at a speech pause without deleting or duplicating samples", () => {
  const hz = VIDEO_AUDIO_RATE;
  const audio = new Float32Array(19 * hz + 957).fill(0.06);
  audio.fill(0, Math.floor(7.3 * hz), Math.floor(7.9 * hz));
  const windows = audioWindows(audio);
  assert.ok(windows[0].to / hz >= 7.3 && windows[0].to / hz <= 7.9);
  assert.equal(windows[0].from, 0);
  assert.equal(windows.at(-1).to, audio.length);
  assert.ok(windows.every((window, i) => window.to - window.from <= 10 * hz && (i === 0 || window.from === windows[i - 1].to)));
  assert.ok(audioWindows(new Float32Array(12 * hz)).every((window) => window.silent));
});

test("WAV contains mono PCM at 16 kHz and does not clip outside the signed range", () => {
  const wav = Buffer.from(encodeVideoWav(Float32Array.of(-99, -0.5, 0, 0.5, 99)));
  assert.equal(wav.toString("ascii", 0, 4), "RIFF");
  assert.equal(wav.readUInt32LE(4), wav.length - 8);
  assert.equal(wav.readUInt16LE(22), 1);
  assert.equal(wav.readUInt32LE(24), 16000);
  assert.equal(wav.readUInt16LE(34), 16);
  assert.equal(wav.readUInt32LE(40), 10);
  assert.deepEqual([44, 46, 48, 50, 52].map((offset) => wav.readInt16LE(offset)), [-32768, -16384, 0, 16384, 32767]);
});

function injectDecodedAudio(t, duration) {
  const before = globalThis.OfflineAudioContext;
  globalThis.OfflineAudioContext = class {
    async decodeAudioData() {
      const samples = new Float32Array(duration * VIDEO_AUDIO_RATE).fill(0.04);
      return { length: samples.length, duration, sampleRate: VIDEO_AUDIO_RATE, numberOfChannels: 1, getChannelData: () => samples };
    }
  };
  t.after(() => { globalThis.OfflineAudioContext = before; });
  return new File([Uint8Array.of(1, 2, 3)], "local.mp4", { type: "video/mp4" });
}

test("prepares ordered cues, sends only WAV/text, and reports explicit fingerspelling fallbacks", async (t) => {
  const file = injectDecodedAudio(t, 12);
  const original = globalThis.fetch;
  const calls = [];
  const replies = [
    { text: " Primeira fala " }, { gloss_text: "PRIMEIRO DIA", glosses: ["PRIMEIRO DIA"], missing_concepts: [] },
    { text: "Termo" }, { gloss_text: "TERMO (SOLETRAR)", glosses: ["TERMO (SOLETRAR)"], missing_concepts: ["TERMO"], fallback_glosses: ["TERMO (SOLETRAR)"] },
  ];
  globalThis.fetch = async (url, options) => {
    calls.push({ url, body: options.body });
    return Response.json(replies.shift());
  };
  t.after(() => { globalThis.fetch = original; });
  const progress = [];
  const cues = await prepareVideoTranslation(file, new AbortController().signal, (state) => progress.push(state));
  assert.deepEqual(cues, [
    { start: 0, end: 8, text: "Primeira fala", gloss: "PRIMEIRO DIA", glosses: ["PRIMEIRO DIA"], missingConcepts: [], fallbackGlosses: [] },
    { start: 8, end: 12, text: "Termo", gloss: "TERMO (SOLETRAR)", glosses: ["TERMO (SOLETRAR)"], missingConcepts: ["TERMO"], fallbackGlosses: ["TERMO (SOLETRAR)"] },
  ]);
  assert.deepEqual(calls.map(({ url }) => url.split("/").at(-1)), ["transcribe", "translate", "transcribe", "translate"]);
  assert.equal(Buffer.from(calls[0].body).toString("ascii", 0, 4), "RIFF");
  assert.deepEqual(JSON.parse(calls[1].body), { text: "Primeira fala" });
  assert.equal(progress.at(-1).completed, 2);
});

test("HTTP failure aborts the job instead of generating an apparently successful partial translation", async (t) => {
  const file = injectDecodedAudio(t, 12);
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    return Response.json({ detail: "Falha a montante." }, { status: 502, headers: { "Retry-After": "0" } });
  };
  t.after(() => { globalThis.fetch = original; });
  await assert.rejects(prepareVideoTranslation(file, new AbortController().signal, () => {}), /transcrever o trecho em 0:00/);
  assert.equal(calls, 3);
});

test("retries both phases in place, preserving cue order and allowing bounded recovery", async (t) => {
  const file = injectDecodedAudio(t, 4);
  const original = globalThis.fetch;
  const calls = [];
  const replies = [
    Response.json({}, { status: 503, headers: { "Retry-After": "0" } }),
    Response.json({ text: "Olá" }),
    Response.json({}, { status: 429, headers: { "Retry-After": "0" } }),
    Response.json({}, { status: 504, headers: { "Retry-After": "0" } }),
    Response.json({ gloss_text: "OI", glosses: ["OI"] }),
  ];
  globalThis.fetch = async (url) => {
    calls.push(url.split("/").at(-1));
    return replies.shift();
  };
  t.after(() => { globalThis.fetch = original; });
  const cues = await prepareVideoTranslation(file, new AbortController().signal, () => {});
  assert.equal(cues.length, 1);
  assert.equal(cues[0].gloss, "OI");
  assert.deepEqual(calls, ["transcribe", "transcribe", "translate", "translate", "translate"]);
});

test("does not retry before a larger server Retry-After", async (t) => {
  const file = injectDecodedAudio(t, 4);
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    return Response.json({}, { status: 429, headers: { "Retry-After": "3600" } });
  };
  t.after(() => { globalThis.fetch = original; });
  await assert.rejects(prepareVideoTranslation(file, new AbortController().signal, () => {}), /429/);
  assert.equal(calls, 1);
});

test("the browser cannot export a speech cue with no playable glosses", async (t) => {
  const file = injectDecodedAudio(t, 4);
  const original = globalThis.fetch;
  globalThis.fetch = async (url) => Response.json(url.endsWith("/transcribe")
    ? { text: "Olá" } : { gloss_text: "", skipped: true, glosses: [] });
  t.after(() => { globalThis.fetch = original; });
  await assert.rejects(prepareVideoTranslation(file, new AbortController().signal, () => {}), /fala ficou sem uma sequência/);
});

test("cancelled preparation does not send more requests", async (t) => {
  const file = injectDecodedAudio(t, 12);
  const original = globalThis.fetch;
  const controller = new AbortController();
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    controller.abort();
    return Response.json({ text: "late" });
  };
  t.after(() => { globalThis.fetch = original; });
  await assert.rejects(prepareVideoTranslation(file, controller.signal, () => {}), { name: "AbortError" });
  assert.equal(calls, 1);
});

test("proxy caps an oversized video audio request before forwarding it", async (t) => {
  const original = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error("should not invoke upstream"); };
  t.after(() => { globalThis.fetch = original; });
  const req = new Request("https://plataforma.neotalk.app/api/v1/video-export/transcribe", {
    method: "POST", headers: { "content-type": "audio/wav" }, body: new Uint8Array(320045),
  });
  const result = await POST(req, { params: Promise.resolve({ path: ["video-export", "transcribe"] }) });
  assert.equal(result.status, 413);
});
