const { readFileSync, createReadStream } = require("node:fs");
const { createServer } = require("node:http");
const { resolve } = require("node:path");
const { once } = require("node:events");
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || "playwright");
const assert = require("node:assert/strict");
const ts = require("typescript");

const [documentary, renderedAvatar, outputPath] = process.argv.slice(2).map((p) => resolve(p));
const mediaBundle = resolve("node_modules/mediabunny/dist/bundles/mediabunny.min.mjs");
const mediaEntry = "/mediabunny.js";
const mux = ts.transpileModule(readFileSync("app/videoOfflineMux.ts", "utf8"), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 },
}).outputText.replaceAll('"mediabunny"', JSON.stringify(mediaEntry));
const modules = new Map(["videoAvatarPlacement", "videoBrowserAudio"].map((name) => ["/" + name,
  ts.transpileModule(readFileSync(`app/${name}.ts`, "utf8"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 },
  }).outputText,
]));
const server = createServer((request, response) => {
  if (request.url === mediaEntry) {
    response.setHeader("Content-Type", "text/javascript");
    createReadStream(mediaBundle).on("error", () => response.end()).pipe(response);
    return;
  }
  if (request.url === "/mux.js") {
    response.writeHead(200, { "Content-Type": "text/javascript" }).end(mux);
    return;
  }
  if (modules.has(request.url)) {
    response.writeHead(200, { "Content-Type": "text/javascript" }).end(modules.get(request.url));
    return;
  }
  response.writeHead(200, { "Content-Type": "text/html" }).end(`<!doctype html>
    <input id="source" type="file"><input id="avatar" type="file"><button>Exportar</button>
    <script type="module">
      import { muxOfflineVideo } from '/mux.js';
      import { BlobSource, Input, MP4, VideoSampleSink } from '${mediaEntry}';
      document.querySelector('button').onclick = async () => {
        let idx = 0;
        let avatarInput;
        let samples;
        try {
          const source = document.querySelector('#source').files[0];
          const avatar = document.querySelector('#avatar').files[0];
          const sourceVideo = document.createElement('video');
          const sourceUrl = URL.createObjectURL(source);
          let timelineDuration;
          try {
            await new Promise((resolve, reject) => {
              sourceVideo.onloadedmetadata = resolve;
              sourceVideo.onerror = () => reject(Error('Metadados do vídeo indisponíveis.'));
              sourceVideo.src = sourceUrl;
            });
            timelineDuration = sourceVideo.duration;
          } finally { URL.revokeObjectURL(sourceUrl); }
          avatarInput = new Input({ source: new BlobSource(avatar), formats: [MP4] });
          const avatarTrack = await avatarInput.getPrimaryVideoTrack();
          samples = new VideoSampleSink(avatarTrack).samples();
          const opfs = await navigator.storage.getDirectory();
          const handle = await opfs.getFileHandle('inova-qa.mp4', { create: true });
          const stream = await handle.createWritable();
          const result = await muxOfflineVideo({
            input: source, writable: stream, maxWidth: ${Number(process.env.VIDEO_OFFLINE_QA_WIDTH) || 1280},
            canvas: document.createElement('canvas'), fps: 24, timelineDuration,
            frameCount: ${Number(process.env.VIDEO_OFFLINE_QA_FRAMES) || 0} || Math.ceil(timelineDuration * 1000 * 24 / 1000),
            signal: new AbortController().signal,
            onProgress: frames => { window.framesWritten = frames; if (frames % 1200 === 0) console.info('mux progress ' + frames); },
            renderAvatarFrame: async index => {
              if (index !== idx++) throw Error('Índice da Lia incorreto: ' + index);
              const sample = (await samples.next()).value;
              if (!sample || Math.round(sample.timestamp * 24) !== index) throw Error('Quadro da Lia ausente: ' + index);
              const vf = sample.toVideoFrame();
              try { return await createImageBitmap(vf); }
              finally { vf.close(); sample.close(); }
            },
          });
          const file = await handle.getFile();
          const link = document.createElement('a');
          link.download = 'inova-qa.mp4'; link.href = URL.createObjectURL(file);
          link.textContent = 'Baixar'; document.body.append(link);
          window.muxResult = { ...result, size: file.size, avatarFrames: idx };
        } catch (error) { window.muxResult = { error: String(error.stack || error) }; }
        finally { await samples?.return(); avatarInput?.dispose(); }
      };
      window.ready = true;
    </script>`);
});

(async () => {
  await once(server.listen(0, "127.0.0.1"), "listening");
  const browser = await chromium.launch({ channel: "msedge", args: ["--enable-gpu", "--use-angle=d3d11"] });
  let timer;
  try {
    const page = await browser.newPage({ acceptDownloads: true });
    page.on("pageerror", (error) => console.error("Browser:", error.message));
    let heapPeak = 0;
    const cdp = await page.context().newCDPSession(page);
    timer = setInterval(() => {
      void cdp.send("Runtime.getHeapUsage").then((heap) => {
        heapPeak = Math.max(heapPeak, heap.usedSize + (heap.embedderHeapUsedSize || 0) + (heap.backingStorageSize || 0));
      }).catch(() => {});
    }, 1500);
    page.on("console", (msg) => {
      if (msg.text().startsWith("mux progress")) console.log(msg.text(), "JS+backing+embedder peak MiB", Math.round(heapPeak / 1048576));
    });
    const started = Date.now();
    await page.goto(`http://127.0.0.1:${server.address().port}`);
    await page.waitForFunction(() => window.ready);
    await page.locator("#source").setInputFiles(documentary);
    await page.locator("#avatar").setInputFiles(renderedAvatar);
    await page.getByText("Exportar").click();
    await page.waitForFunction(() => window.muxResult, undefined, { timeout: 15 * 60_000 });
    const result = await page.evaluate(() => window.muxResult);
    assert.equal(result.error, undefined);
    assert.equal(result.framesWritten, result.avatarFrames);
    const download = page.waitForEvent("download");
    await page.getByText("Baixar").click();
    await (await download).saveAs(outputPath);
    console.log(JSON.stringify({ ...result, heapPeak, elapsedMs: Date.now() - started }));
  } finally {
    clearInterval(timer);
    await browser.close();
  }
})().catch((error) => { console.error(error); process.exitCode = 1; }).finally(() => server.close());
