type ExportReply = {
  requestId: string; type: string; error?: string; buffer?: ArrayBuffer; bitmap?: ImageBitmap;
  fps?: number; frameCount?: number; frame?: number; words?: string[]; finished?: boolean;
};
type Position = "top-left" | "bottom-left" | "bottom-right" | "top-right";
type CompositionOptions = {
  video: HTMLVideoElement; canvas: HTMLCanvasElement; audio: AudioContext; widget: ExportWidget;
  signal: AbortSignal; position: Position; fps: number; onProgress: (seconds: number) => void;
};
type Pull = { bitmap: ImageBitmap; frame: number; finished: boolean };

export class ExportWidget {
  constructor(private iframe: HTMLIFrameElement, private origin: string, private signal: AbortSignal) {}

  request(command: string, payload: Record<string, unknown> = {}, transfer: Transferable[] = [], timeout = 60_000) {
    this.signal.throwIfAborted();
    const target = this.iframe.contentWindow;
    if (!target) throw new Error("O renderizador da Lia não está conectado.");
    const requestId = crypto.randomUUID();
    return new Promise<ExportReply>((resolve, reject) => {
      const finish = (error?: unknown, result?: ExportReply) => {
        window.clearTimeout(timer);
        window.removeEventListener("message", receive);
        this.signal.removeEventListener("abort", abort);
        if (error) reject(error);
        else resolve(result!);
      };
      const receive = (event: MessageEvent<ExportReply>) => {
        if (event.origin !== this.origin || event.source !== target ||
            event.data?.type !== "neotalk:export-result" || event.data.requestId !== requestId) return;
        const { error } = event.data;
        finish(error ? new Error(error) : undefined, event.data);
      };
      const abort = () => finish(this.signal.reason);
      const timer = window.setTimeout(() => finish(new Error("A Lia não respondeu a tempo. Tente de novo com um vídeo menor.")), timeout);
      window.addEventListener("message", receive);
      this.signal.addEventListener("abort", abort, { once: true });
      try { target.postMessage({ ...payload, type: `neotalk:export-${command}`, requestId }, this.origin, transfer); }
      catch (error) { finish(error); }
    });
  }
}

export function exportMimeType() {
  if (typeof MediaRecorder === "undefined" || typeof HTMLCanvasElement === "undefined" ||
      !HTMLCanvasElement.prototype.captureStream || typeof AudioContext === "undefined") return "";
  return ["video/mp4;codecs=avc1.420034,mp4a.40.2", "video/mp4", "video/webm;codecs=vp8,opus", "video/webm"]
    .find((mime) => MediaRecorder.isTypeSupported(mime)) || "";
}

function outputSize(width: number, height: number) {
  const scale = Math.min(1, 1920 / Math.max(width, height), 1080 / Math.min(width, height));
  return [Math.max(2, Math.floor(width * scale / 2) * 2), Math.max(2, Math.floor(height * scale / 2) * 2)] as const;
}

export async function composeVideo({ video, canvas, audio, widget, signal, position, fps, onProgress }: CompositionOptions) {
  const mime = exportMimeType();
  if (!mime) throw new Error("Este navegador não consegue exportar o vídeo. Use Chrome, Edge ou Brave atualizado no computador.");
  if (audio.state !== "running") throw new Error("O navegador bloqueou o áudio. Clique em Traduzir vídeo para tentar novamente.");
  signal.throwIfAborted();
  const [width, height] = outputSize(video.videoWidth, video.videoHeight);
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d", { alpha: false });
  if (!ctx) throw new Error("Não foi possível montar o vídeo neste navegador.");
  const pull = async (): Promise<Pull> => {
    const result = await widget.request("frame", {}, [], 2500);
    if (!(result.bitmap instanceof ImageBitmap) || !Number.isFinite(result.frame)) {
      result.bitmap?.close();
      throw new Error("O renderizador não confirmou o quadro da Lia.");
    }
    return { bitmap: result.bitmap, frame: result.frame!, finished: Boolean(result.finished) };
  };

  const size = Math.max(48, Math.round(Math.min(width, height) * .34));
  const margin = Math.round(Math.min(width, height) * .027);
  const x = position.endsWith("left") ? margin : width - size - margin;
  const y = position.startsWith("top") ? margin : height - size - margin;
  const paint = (bitmap: ImageBitmap) => {
    ctx.drawImage(video, 0, 0, width, height);
    ctx.fillStyle = "#10233f";
    ctx.fillRect(x, y, size, size);
    const scale = Math.min(size / bitmap.width, size / bitmap.height);
    const w = bitmap.width * scale, h = bitmap.height * scale;
    ctx.drawImage(bitmap, x + (size - w) / 2, y + (size - h) / 2, w, h);
  };
  const stream = canvas.captureStream(24);
  let source: MediaElementAudioSourceNode | undefined;
  let destination: MediaStreamAudioDestinationNode | undefined;
  let recorder: MediaRecorder | undefined;
  let raf = 0;
  let current: Pull | undefined;
  let closed = false;
  try {
    current = await pull();
    paint(current.bitmap);
    signal.throwIfAborted();
    source = audio.createMediaElementSource(video);
    destination = audio.createMediaStreamDestination();
    source.connect(destination);
    for (const track of destination.stream.getAudioTracks()) stream.addTrack(track);
    if (!stream.getVideoTracks().length || !stream.getAudioTracks().length) throw new Error("A captura não conseguiu incluir imagem e áudio.");
    recorder = new MediaRecorder(stream, {
      mimeType: mime, videoBitsPerSecond: Math.min(width * height > 1_000_000 ? 6_000_000 : 3_200_000,
        Math.floor((260 * 1024 * 1024 * 8) / video.duration) - 128_000), audioBitsPerSecond: 128_000,
    });
    const active = recorder;
    const parts: Blob[] = [];
    let bytes = 0;
    let settled = false;
    let sawFinished = false;
    const blob = await new Promise<Blob>((resolve, reject) => {
      let lastPullAt = 0, lastProgressAt = -1, driftSince = 0;
      let pending = false;
      let finalTimer: number | undefined;
      let startTimer: number | undefined;
      const cleanup = () => {
        signal.removeEventListener("abort", abort);
        video.removeEventListener("ended", ended);
        video.removeEventListener("error", failed);
        document.removeEventListener("visibilitychange", visibility);
        if (startTimer !== undefined) window.clearTimeout(startTimer);
        if (finalTimer !== undefined) window.clearTimeout(finalTimer);
        window.cancelAnimationFrame(raf);
      };
      const fail = (reason: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(reason);
      };
      const abort = () => fail(signal.reason);
      const failed = () => fail(new Error("A leitura do vídeo original foi interrompida."));
      const visibility = () => {
        if (document.hidden) fail(new Error("A aba ficou em segundo plano. Mantenha esta aba visível durante a exportação."));
      };
      const ended = () => {
        window.cancelAnimationFrame(raf);
        if (finalTimer !== undefined) window.clearTimeout(finalTimer);
        finalTimer = window.setTimeout(() => fail(new Error("O navegador não finalizou o arquivo.")), 8_000);
        if (!current || current.frame / fps < video.duration - 0.85) {
          fail(new Error("A Lia não acompanhou o fim do vídeo. Tente com um vídeo menor ou em um computador mais rápido."));
          return;
        }
        if (current) paint(current.bitmap);
        active.stop();
      };
      const draw = (now: number) => {
        if (settled || !current) return;
        try {
          paint(current.bitmap);
          if (Math.floor(video.currentTime) !== lastProgressAt) {
            lastProgressAt = Math.floor(video.currentTime);
            onProgress(video.currentTime);
          }
          const drift = Math.abs(current.frame / fps - video.currentTime);
          if (video.currentTime > 1 && !sawFinished && drift > .8) {
            if (!driftSince) driftSince = now;
            if (now - driftSince > 1200) throw new Error("O dispositivo não manteve a Lia sincronizada. Tente um vídeo menor ou use um computador mais rápido.");
          } else driftSince = 0;
          if (!pending && !sawFinished && now - lastPullAt >= 39) {
            pending = true;
            lastPullAt = now;
            void pull().then((next) => {
              if (settled || closed) { next.bitmap.close(); return; }
              current?.bitmap.close();
              current = next;
              sawFinished = next.finished;
            }, fail).finally(() => { pending = false; });
          }
          raf = window.requestAnimationFrame(draw);
        } catch (error) { fail(error); }
      };
      signal.addEventListener("abort", abort, { once: true });
      video.addEventListener("ended", ended, { once: true });
      video.addEventListener("error", failed, { once: true });
      document.addEventListener("visibilitychange", visibility);
      active.ondataavailable = (event) => {
        if (settled || !event.data.size) return;
        bytes += event.data.size;
        if (bytes > 300 * 1024 * 1024) fail(new Error("O vídeo exportado excedeu o limite de 300 MB desta versão."));
        else parts.push(event.data);
      };
      active.onerror = () => fail(new Error("O navegador interrompeu a codificação do vídeo."));
      active.onstop = () => {
        if (settled) return;
        if (!bytes) { fail(new Error("O navegador não gerou um arquivo de vídeo.")); return; }
        settled = true;
        cleanup();
        resolve(new Blob(parts, { type: active.mimeType || mime }));
      };
      try {
        visibility();
        if (settled) return;
        startTimer = window.setTimeout(() => fail(new Error("O vídeo e a Lia não conseguiram iniciar juntos.")), 5_000);
        void widget.request("play", {}, [], 4000).then(async () => {
          if (settled) return;
          active.start(1000);
          await video.play();
          if (settled) return;
          if (startTimer !== undefined) window.clearTimeout(startTimer);
          finalTimer = window.setTimeout(() => fail(new Error("A leitura do vídeo parou antes do fim.")), video.duration * 1000 + 10_000);
          raf = window.requestAnimationFrame(draw);
        }).catch(fail);
      } catch (error) { fail(error); }
    });
    return blob;
  } finally {
    closed = true;
    window.cancelAnimationFrame(raf);
    if (recorder && recorder.state !== "inactive") {
      recorder.onstop = null;
      recorder.ondataavailable = null;
      recorder.stop();
    }
    video.pause();
    current?.bitmap.close();
    source?.disconnect();
    destination?.disconnect();
    stream.getTracks().forEach((track) => track.stop());
  }
}

export type { Position };
