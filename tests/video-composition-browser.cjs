const assert = require("node:assert/strict");
const { createServer } = require("node:http");
const { readFileSync } = require("node:fs");
const ts = require("typescript");
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || "playwright");

const listen = async (server) => {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${server.address().port}`;
};
async function run() {
  const input = readFileSync(process.argv[2]);
  const compiled = ts.transpileModule(readFileSync("app/videoComposition.ts", "utf8"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 },
  }).outputText;
  const placement = ts.transpileModule(readFileSync("app/videoAvatarPlacement.ts", "utf8"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 },
  }).outputText;
  let platformOrigin;
  const widget = createServer((request, response) => {
    response.setHeader("Content-Type", "text/html");
    response.end(`<!doctype html><canvas width="128" height="128"></canvas><script>
      let started, visible;
      const canvas = document.querySelector("canvas"), ctx = canvas.getContext("2d");
      addEventListener("message",async e=>{
        if(e.source!==parent||e.origin!==${JSON.stringify(platformOrigin)})return;
        const {type,requestId}=e.data;
        const message={type:"neotalk:export-result",requestId};
        if(type==="neotalk:export-play")started=performance.now();
        if(type==="neotalk:export-frame"){
          const seconds=started?(performance.now()-started)/1000:0;
          ctx.fillStyle="#00ff00";ctx.fillRect(0,0,128,128);
          ctx.fillStyle="#0000ff";ctx.fillRect((seconds*64)%112,10,16,108);
          message.frame=Math.floor(seconds*24);
          message.bitmap=await createImageBitmap(canvas);
          parent.postMessage(message,e.origin,[message.bitmap]);return;
        }
        parent.postMessage(message,e.origin);
      });
    </script>`);
  });
  const widgetOrigin = await listen(widget);
  const platform = createServer((request, response) => {
    if (request.url === "/input.mp4") { response.setHeader("Content-Type", "video/mp4"); response.end(input); return; }
    if (request.url === "/composition.js") { response.setHeader("Content-Type", "application/javascript"); response.end(compiled); return; }
    if (request.url === "/videoAvatarPlacement") { response.setHeader("Content-Type", "application/javascript"); response.end(placement); return; }
    response.setHeader("Content-Type", "text/html");
    response.end(`<!doctype html><iframe src="${widgetOrigin}"></iframe><video src="/input.mp4" preload="auto"></video>
      <canvas></canvas><button>Exportar</button><script type=module>
        import {composeVideo,ExportWidget} from "/composition.js";
        document.querySelector("button").onclick=async()=>{
          const audio=new AudioContext();
          await audio.resume();
          const video=document.querySelector("video");
          const controller=new AbortController();
          const widget=new ExportWidget(document.querySelector("iframe"),${JSON.stringify(widgetOrigin)},controller.signal);
          try {
            const blob=await composeVideo({video,canvas:document.querySelector("canvas"),audio,widget,signal:controller.signal,
              placement:{x:.018,y:.027,size:.34},fps:24,onProgress:()=>{}});
            const a=document.createElement("a");a.href=URL.createObjectURL(blob);
            a.download=blob.type.startsWith("video/mp4")?"output.mp4":"output.webm";
            a.textContent="Baixar";document.body.append(a);
          } catch(error) {document.body.dataset.error=error.message;}
          await audio.close();
        };
      </script>`);
  });
  platformOrigin = await listen(platform);
  let browser;
  try {
    browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined, headless: true });
    const page = await browser.newPage({ acceptDownloads: true });
    await page.goto(platformOrigin);
    await page.waitForFunction(() => document.querySelector("video").readyState >= 2);
    await page.getByRole("button", { name: "Exportar" }).click();
    await page.waitForFunction(() => !!document.body.dataset.error || Boolean(document.querySelector("a[download]")));
    assert.equal(await page.evaluate(() => document.body.dataset.error), undefined);
    const download = page.waitForEvent("download");
    await page.getByRole("link", { name: "Baixar" }).click();
    const output = await download;
    await output.saveAs(`${process.argv[3]}/${output.suggestedFilename()}`);
    console.log(output.suggestedFilename());
  } finally {
    await browser?.close();
    platform.close();
    widget.close();
  }
}
run().catch((error) => { console.error(error); process.exitCode = 1; });
