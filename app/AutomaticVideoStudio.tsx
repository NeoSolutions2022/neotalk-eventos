"use client";

import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { useScreenWakeLock } from "./useScreenWakeLock";
import { composeVideo, exportMimeType, ExportWidget } from "./videoComposition";
import { avatarPlacementBox, DEFAULT_AVATAR_PLACEMENT, type AvatarPlacement } from "./videoAvatarPlacement";
import { prepareVideoPcm, prepareVideoTranslation, VIDEO_MAX_BYTES, VIDEO_MAX_SECONDS } from "./videoPreparation";
import { createTimedPoseBuilder } from "./videoTimedPose";
import { loadVideoPoseBatch, planVideoPoseBatches, PREVALIDATED_POSE_PREFIX, verifyVideoPoseCoverage } from "./videoPoseCoverage";

const widgetBase = process.env.NEXT_PUBLIC_AVATAR_WIDGET_URL || "https://infra-avatar3d-oficial.k3p3ex.easypanel.host/widget";
const widgetOrigin = new URL(widgetBase).origin;
const endpoint = new URL(widgetBase);
endpoint.searchParams.set("avatar", "elia");
endpoint.searchParams.set("loop", "0");
endpoint.searchParams.set("export", "1");
endpoint.searchParams.set("background", "#10233f");
const widgetUrl = endpoint.href;

type Output = { url: string; captionsUrl: string; name: string; issues: { start: number; end: number; text: string; reason: string }[] };

function clock(seconds: number) {
  return `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, "0")}`;
}

function vttTime(seconds: number) {
  return new Date(Math.round(seconds * 1000)).toISOString().slice(11, 23);
}

function loadVideo(video: HTMLVideoElement, url: string, signal: AbortSignal) {
  signal.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const finish = (error?: unknown) => {
      window.clearTimeout(timer);
      video.removeEventListener("loadeddata", loaded);
      video.removeEventListener("error", failed);
      signal.removeEventListener("abort", abort);
      if (error) reject(error);
      else resolve();
    };
    const loaded = () => finish();
    const failed = () => finish(new Error("Este navegador não conseguiu abrir o vídeo. Confira se ele toca neste dispositivo ou tente outro navegador."));
    const abort = () => finish(signal.reason);
    const timer = window.setTimeout(failed, 15_000);
    video.addEventListener("loadeddata", loaded, { once: true });
    video.addEventListener("error", failed, { once: true });
    signal.addEventListener("abort", abort, { once: true });
    video.src = url;
    video.load();
  });
}

export default function AutomaticVideoStudio() {
  const frame = useRef<HTMLIFrameElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const exactContainer = useRef<HTMLDivElement>(null);
  const removeDiskOutput = useRef<(() => Promise<unknown>) | null>(null);
  const active = useRef<AbortController | null>(null);
  const outputUrl = useRef("");
  const captionsUrl = useRef("");
  const [file, setFile] = useState<File | null>(null);
  const [placement, setPlacement] = useState<AvatarPlacement>(DEFAULT_AVATAR_PLACEMENT);
  const [previewUrl, setPreviewUrl] = useState("");
  const [dimensions, setDimensions] = useState<{ width: number; height: number } | null>(null);
  const layoutPreview = useRef<HTMLDivElement>(null);
  const drag = useRef<{ id: number; clientX: number; clientY: number; x: number; y: number; size: number; resize: boolean } | null>(null);
  const [supported, setSupported] = useState(true);
  const [widgetState, setWidgetState] = useState<"loading" | "ready" | "unavailable">("loading");
  const [exactReady, setExactReady] = useState(false);
  const [widgetKey, setWidgetKey] = useState(0);
  const [busy, setBusy] = useState(false);
  const [rendering, setRendering] = useState(false);
  const [exactRendering, setExactRendering] = useState(false);
  const [progress, setProgress] = useState(0);
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");
  const [output, setOutput] = useState<Output | null>(null);
  useScreenWakeLock(busy);

  useEffect(() => () => { if (previewUrl) URL.revokeObjectURL(previewUrl); }, [previewUrl]);

  function selectFile(next: File | null) {
    if (output) {
      URL.revokeObjectURL(output.url);
      URL.revokeObjectURL(output.captionsUrl);
      void removeDiskOutput.current?.();
      removeDiskOutput.current = null;
      outputUrl.current = "";
      captionsUrl.current = "";
      setOutput(null);
      setWidgetState("loading");
      setWidgetKey((value) => value + 1);
    }
    setDimensions(null);
    setPreviewUrl(next ? URL.createObjectURL(next) : "");
    setFile(next);
    setStatus("");
    setError("");
  }

  const setBox = (x: number, y: number, size: number, w: number, h: number) => {
    const box = avatarPlacementBox({ x: x / w, y: y / h, size: size / Math.min(w, h) }, w, h);
    setPlacement({ x: box.x / w, y: box.y / h, size: box.size / Math.min(w, h) });
  };

  function pointerStart(event: ReactPointerEvent<HTMLElement>, resize: boolean) {
    if (event.button !== 0 || busy || !dimensions || drag.current) return;
    const rect = layoutPreview.current?.getBoundingClientRect();
    if (!rect?.width || !rect.height) return;
    const box = avatarPlacementBox(placement, rect.width, rect.height);
    event.stopPropagation();
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = { ...box, id: event.pointerId, clientX: event.clientX, clientY: event.clientY, resize };
  }

  function pointerMove(event: ReactPointerEvent<HTMLElement>) {
    const start = drag.current;
    const rect = layoutPreview.current?.getBoundingClientRect();
    if (start?.id !== event.pointerId || !rect?.width || !rect.height) return;
    event.stopPropagation();
    const dx = event.clientX - start.clientX, dy = event.clientY - start.clientY;
    if (start.resize) {
      const next = start.size + (Math.abs(dx) >= Math.abs(dy) ? dx : dy);
      setBox(start.x, start.y, Math.min(next, rect.width - start.x, rect.height - start.y), rect.width, rect.height);
    } else setBox(start.x + dx, start.y + dy, start.size, rect.width, rect.height);
  }

  const endDrag = (event: ReactPointerEvent<HTMLElement>) => {
    if (drag.current?.id === event.pointerId) drag.current = null;
  };

  const previewBox = dimensions && avatarPlacementBox(placement, dimensions.width, dimensions.height);

  useEffect(() => {
    const timer = window.setTimeout(() => setSupported(Boolean(exportMimeType())), 0);
    return () => window.clearTimeout(timer);
  }, []);
  useEffect(() => {
    const receive = (event: MessageEvent) => {
      if (event.origin !== widgetOrigin || event.source !== frame.current?.contentWindow ||
          event.data?.type !== "neotalk:ready") return;
      const supported = Array.isArray(event.data.capabilities) && event.data.capabilities.includes("video-export-v1");
      setExactReady(supported && event.data.capabilities.includes("video-export-exact-v1") &&
        Boolean(navigator.storage?.getDirectory) && typeof VideoEncoder !== "undefined");
      setWidgetState(supported ? "ready" : "unavailable");
    };
    window.addEventListener("message", receive);
    const timer = window.setTimeout(() => setWidgetState((value) => value === "loading" ? "unavailable" : value), 60_000);
    return () => { window.clearTimeout(timer); window.removeEventListener("message", receive); };
  }, [widgetKey]);
  useEffect(() => () => {
    active.current?.abort();
    if (outputUrl.current) URL.revokeObjectURL(outputUrl.current);
    if (captionsUrl.current) URL.revokeObjectURL(captionsUrl.current);
    void removeDiskOutput.current?.();
  }, []);

  async function start(event: React.FormEvent) {
    event.preventDefault();
    if (active.current || widgetState !== "ready" || !file || !frame.current || !canvas.current || !exportMimeType()) return;
    if (!file.size || file.size > (exactReady ? 1024 * 1024 * 1024 : VIDEO_MAX_BYTES)) {
      setError(exactReady ? "Selecione um vídeo não vazio de até 1 GiB." : "Selecione um vídeo não vazio de até 100 MiB neste navegador.");
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    const widget = new ExportWidget(frame.current, widgetOrigin, signal);
    const renderCanvas = canvas.current;
    const media = document.createElement("video");
    media.playsInline = true;
    media.preload = "auto";
    const inputUrl = URL.createObjectURL(file);
    let audio: AudioContext | undefined;
    active.current = controller;
    setBusy(true);
    setProgress(0);
    setError("");
    setStatus("Abrindo o vídeo…");
    setOutput(null);
    if (outputUrl.current) { URL.revokeObjectURL(outputUrl.current); outputUrl.current = ""; }
    if (captionsUrl.current) { URL.revokeObjectURL(captionsUrl.current); captionsUrl.current = ""; }
    if (removeDiskOutput.current) { void removeDiskOutput.current(); removeDiskOutput.current = null; }
    try {
      // Resume during the user's click; the long translation phase does not retain user activation.
      audio = new AudioContext();
      await Promise.all([audio.resume(), loadVideo(media, inputUrl, signal)]);
      const duration = media.duration;
      const long = duration > VIDEO_MAX_SECONDS || file.size > VIDEO_MAX_BYTES;
      if (long && !exactReady) {
        throw new Error("Este navegador só consegue exportar vídeos de até 60 segundos e 100 MiB. Tente Chrome, Edge ou Brave atualizado para este arquivo.");
      }
      if (!Number.isFinite(duration) || duration <= 0 || duration > (long ? 720 : VIDEO_MAX_SECONDS) ||
          !media.videoWidth || !media.videoHeight || media.videoWidth * media.videoHeight > 3840 * 2160) {
        throw new Error("O vídeo ultrapassa o limite de duração ou resolução desta exportação.");
      }
      const onPreparation: Parameters<typeof prepareVideoTranslation>[2] = ({ phase, completed, total }) => {
        const isTranslation = phase === "translating";
        setStatus(phase === "decoding" ? "Extraindo o áudio neste computador…" :
          `${isTranslation ? "Traduzindo para glosas" : "Transcrevendo em português"} · ${completed}/${total}`);
        setProgress((previous) => Math.max(previous, phase === "decoding" ? 2 :
          4 + 40 * Math.min(total, completed + (isTranslation ? .5 : 0)) / Math.max(1, total)));
      };
      const cues = long
        ? await prepareVideoPcm(await (await import("./videoAudioTrack")).extractVideoSpeech(file, duration, signal), signal, onPreparation)
        : await prepareVideoTranslation(file, signal, onPreparation);
      signal.throwIfAborted();
      const issues: Output["issues"] = [];
      if (!cues.length) throw new Error("Não foi encontrada fala para traduzir neste vídeo.");
      const durationMs = long ? duration * 1000 : Math.round(duration * 1000);
      const builder = createTimedPoseBuilder({ durationMs, fps: 24,
        maxBytes: (long ? 128 : 16) * 1024 * 1024, roundTailUp: long });
      let loaded = 0;
      for (const cue of cues) {
        signal.throwIfAborted();
        if (cue.start * 1000 >= durationMs) {
          throw new Error("A faixa de fala é mais longa que a imagem do vídeo. Converta o arquivo antes de tentar novamente.");
        }
        if (!cue.gloss.trim()) {
          throw new Error(`Trecho ${clock(cue.start)}: não foi possível traduzir nem soletrar a fala. Nenhum vídeo incompleto foi exportado.`);
        }
        const batches = planVideoPoseBatches(cue.glosses);
        const parts: ArrayBuffer[] = [];
        let fps: number | undefined, spelled = 0, bytes = 0;
        for (const [index, batch] of batches.entries()) {
          signal.throwIfAborted();
          const status = `Preparando a sinalização · ${loaded + 1}/${cues.length} · bloco ${index + 1}/${batches.length}`;
          setStatus(status);
          try {
            let attempts = 0;
            const results = await loadVideoPoseBatch(batch, async (labels) => {
              if (attempts++) setStatus(`${status} · recuperando poses`);
              const result = await widget.request("fetch-pose", { phrase: PREVALIDATED_POSE_PREFIX + labels.join(" ") }, [], 120_000);
              if (!(result.buffer instanceof ArrayBuffer) || typeof result.fps !== "number" || !Number.isFinite(result.fps)
                  || !result.words?.length) {
                throw new Error("O catálogo não entregou uma pose completa com quadros compatíveis.");
              }
              const coverage = verifyVideoPoseCoverage(labels, result.words);
              if (!coverage.complete) throw new Error("A API não confirmou todos os sinais ou letras solicitados.");
              bytes += result.buffer.byteLength;
              if (bytes > 64 * 1024 * 1024) throw new Error("O trecho excede a memória reservada para as poses.");
              return { buffer: result.buffer, fps: result.fps, spelled: coverage.spelled };
            }, signal);
            for (const result of results) {
              if (fps !== undefined && fps !== result.fps) throw new Error("O catálogo entregou poses com quadros incompatíveis.");
              parts.push(result.buffer);
              spelled += result.spelled;
              fps = result.fps;
            }
          } catch (error) {
            signal.throwIfAborted();
            throw new Error(`Trecho ${clock(cue.start)}, bloco ${index + 1}/${batches.length}: ${error instanceof Error ? error.message : "pose indisponível"} Nenhum vídeo incompleto foi exportado.`, { cause: error });
          }
        }
        try {
          builder.append({ startMs: Math.round(cue.start * 1000), endMs: Math.min(durationMs, Math.round(cue.end * 1000)),
            pose: parts, fps }, signal);
        } catch (error) {
          if (signal.aborted) throw error;
          throw new Error(`Trecho ${clock(cue.start)}: ${error instanceof Error ? error.message : "não foi possível encaixar a sinalização."}`);
        }
        if (spelled) issues.push({ ...cue, reason: `${spelled} termo(s) executado(s) em datilologia.` });
        setProgress(44 + 23 * ++loaded / cues.length);
      }
      setStatus("Carregando a sinalização completa na Lia…");
      setExactRendering(long);
      setRendering(true);
      const onRenderProgress = (seconds: number) => {
        setProgress(Math.min(99, 68 + 31 * seconds / duration));
        setStatus(`Montando o vídeo neste computador · ${clock(seconds)} de ${clock(duration)}`);
      };
      let blob: Blob;
      if (long) {
        const container = exactContainer.current;
        if (!container) throw new Error("A área de exportação em blocos não está disponível.");
        const { pose, fps, frameCount } = builder.finishBlob(signal);
        const result = await (await import("./videoLongExport")).renderLongVideo({
          source: file, pose, fps, count: frameCount, timelineDuration: duration, canvas: renderCanvas, container,
          widgetUrl: new URL(widgetUrl), signal, placement, onProgress: onRenderProgress,
        });
        removeDiskOutput.current = result.remove;
        blob = result.file;
      } else {
        const { pose, fps, frameCount } = builder.finish(signal);
        const ready = await widget.request("load", { buffer: pose, fps, frameCount }, [pose], 120_000);
        if (ready.frameCount !== frameCount || ready.fps !== fps || (ready.frame ?? Infinity) > 2) {
          throw new Error("A Lia não confirmou o início da sequência completa. Nenhum arquivo foi exportado.");
        }
        blob = await composeVideo({ video: media, canvas: renderCanvas, audio, widget, placement, signal, fps,
          onProgress: onRenderProgress });
      }
      signal.throwIfAborted();
      const name = file.name.replace(/\.[^.]+$/, "") + "-com-libras." + (long || blob.type.startsWith("video/mp4") ? "mp4" : "webm");
      outputUrl.current = URL.createObjectURL(blob);
      const captions = cues.map(({ start, end, text }) =>
        `${vttTime(start)} --> ${vttTime(Math.min(end, duration))}\n${text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/\s+/g, " ")}\n\n`).join("");
      captionsUrl.current = URL.createObjectURL(new Blob(["WEBVTT\n\n", captions], { type: "text/vtt" }));
      setOutput({ url: outputUrl.current, captionsUrl: captionsUrl.current, name, issues });
      setProgress(100);
      setStatus(issues.length ? "Vídeo pronto para revisão · há avisos de cobertura." : "Vídeo pronto para baixar.");
    } catch (reason) {
      if (!signal.aborted) {
        setError(reason instanceof Error ? reason.message : "Não foi possível exportar o vídeo.");
        setStatus("");
      } else setStatus("Processamento cancelado.");
    } finally {
      media.pause();
      media.removeAttribute("src");
      media.load();
      URL.revokeObjectURL(inputUrl);
      if (audio) void audio.close().catch(() => undefined);
      // Releasing the iframe unloads Unity, pending widget requests and its temporary pose.
      if (active.current === controller) {
        active.current = null;
        setBusy(false);
        setRendering(false);
        setExactRendering(false);
        setWidgetState("loading");
        setWidgetKey((value) => value + 1);
      }
    }
  }

  return <div className="video-studio-grid">
    <form className="video-studio-card" onSubmit={(event) => void start(event)}>
      <span className="eyebrow">VÍDEO COM LIBRAS · EXPERIMENTAL</span>
      <h2>Adicionar a Lia ao seu vídeo</h2>
      <label>Vídeo original
        <input type="file" accept="video/*,.mp4,.mov,.webm,.mkv,.m4v,.avi,.ts" disabled={busy}
          onChange={(event) => selectFile(event.target.files?.[0] ?? null)} />
      </label>
      {dimensions && !busy && !output && <>
        <p className="video-studio-note">{dimensions.width === dimensions.height ? "Quadrado" : dimensions.width < dimensions.height ? "Vertical" : "Horizontal"} · {dimensions.width} × {dimensions.height}. A orientação é mantida no vídeo final.</p>
        <p className="video-studio-note">Arraste a Lia na prévia. Para redimensionar, puxe o canto inferior direito da caixa.</p>
        <label>Tamanho da Lia<input type="range" min="12" max="100" value={Math.round(placement.size * 100)}
          onChange={(event) => setPlacement({ ...placement, size: Number(event.target.value) / 100 })} /></label>
        <button className="secondary automatic-video-reset" type="button" onClick={() => setPlacement(DEFAULT_AVATAR_PLACEMENT)}>Restaurar posição e tamanho</button>
      </>}
      <button className="primary" type="submit" disabled={!file || busy || !supported || widgetState !== "ready"}>Traduzir vídeo</button>
      {busy && <button className="secondary" type="button" onClick={() => active.current?.abort()}>Cancelar</button>}
      {error && <p className="quality-error" role="alert">{error}</p>}
      <p className="video-studio-note">{exactReady ? "Vídeos de até 1 GiB e 12 minutos, nos formatos que este navegador consegue ler." : `Até 100 MiB e ${VIDEO_MAX_SECONDS} segundos neste navegador.`} A plataforma recebe apenas trechos de áudio para transcrição. Mantenha esta aba visível durante a montagem neste computador.</p>
      {!supported && <p role="status">Use um Chrome, Edge ou Brave atualizado no computador para exportar.</p>}
      {supported && widgetState === "unavailable" && !busy && <div>
        <p role="status">A exportação com a Lia não está disponível nesta sessão.</p>
        <button type="button" className="secondary" onClick={() => { setWidgetState("loading"); setWidgetKey((value) => value + 1); }}>Reconectar avatar</button>
      </div>}
    </form>
    <section className="video-studio-card automatic-video-result">
      <div className="quality-player-title"><div><span>{output ? "RESULTADO" : "PRÉVIA"}</span><b>Vídeo com a Lia</b></div></div>
      <p role="status">{status || (widgetState === "loading" ? "Carregando a Lia…" : file ? "Ajuste o enquadramento antes de traduzir." : "Selecione um vídeo para começar.")}</p>
      {busy && <progress max={100} value={progress} aria-label="Progresso do vídeo" />}
      {supported && !output && <div className="automatic-video-preview" ref={layoutPreview}
        style={dimensions ? { aspectRatio: `${dimensions.width} / ${dimensions.height}`, maxWidth: `min(100%, ${440 * dimensions.width / dimensions.height}px)`, marginInline: "auto" } : { aspectRatio: "16 / 9" }}>
        {previewUrl && <video className="automatic-video-source" key={previewUrl} src={previewUrl} preload="auto" playsInline muted
          onLoadedMetadata={({ currentTarget: video }) => {
            if (video.videoWidth && video.videoHeight) setDimensions({ width: video.videoWidth, height: video.videoHeight });
          }} />}
        <div className={`automatic-video-avatar${previewBox ? " is-placed" : ""}`}
          style={previewBox && dimensions ? {
            left: `${100 * previewBox.x / dimensions.width}%`, top: `${100 * previewBox.y / dimensions.height}%`,
            width: `${100 * previewBox.size / dimensions.width}%`, height: `${100 * previewBox.size / dimensions.height}%`,
          } : undefined}
          onPointerDown={(event) => pointerStart(event, false)} onPointerMove={pointerMove}
          onPointerUp={endDrag} onPointerCancel={endDrag} onLostPointerCapture={endDrag}>
          {!exactRendering && <iframe className="automatic-video-widget" key={widgetKey} ref={frame} src={widgetUrl} title="Renderizador da Lia" />}
          {previewBox && !busy && <>
            <button type="button" className="automatic-video-move" aria-label="Mover a Lia com as setas"
              onKeyDown={(event) => {
                const keys: Record<string, [number, number]> = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
                const delta = keys[event.key];
                if (!delta || !dimensions) return;
                event.preventDefault();
                const { width, height } = dimensions;
                setBox(previewBox.x + delta[0] * width * .01, previewBox.y + delta[1] * height * .01, previewBox.size, width, height);
              }} />
            <button className="automatic-video-resize" aria-label="Alça de redimensionamento da Lia" type="button" tabIndex={-1}
              onPointerDown={(event) => pointerStart(event, true)} onPointerMove={pointerMove}
              onPointerUp={endDrag} onPointerCancel={endDrag} onLostPointerCapture={endDrag}>↘</button>
          </>}
        </div>
      </div>}
      {/* The canvas must be mounted when capture starts; do not display a stale frame. */}
      <canvas ref={canvas} hidden={!rendering} aria-label="Prévia da montagem" />
      <div ref={exactContainer} className="automatic-video-capture" aria-label="Captura em blocos" />
      {output && <>
        <video src={output.url} controls playsInline preload="metadata"><track kind="captions" src={output.captionsUrl}
          srcLang="pt-BR" label="Português · transcrição automática" /></video>
        <a className="primary" href={output.url} download={output.name}>Baixar vídeo</a>
        {output.issues.length > 0 && <details open><summary>Revisar avisos da tradução ({output.issues.length})</summary>
          <ul>{output.issues.map((issue, index) => <li key={index}><strong>{clock(issue.start)}–{clock(issue.end)}</strong> {issue.reason}<br />{issue.text}</li>)}</ul>
        </details>}
        <p className="video-studio-note">Confira a sinalização antes de usar o vídeo como material de acessibilidade.</p>
        <button type="button" className="secondary" onClick={() => {
          URL.revokeObjectURL(output.url); URL.revokeObjectURL(output.captionsUrl);
          void removeDiskOutput.current?.(); removeDiskOutput.current = null;
          outputUrl.current = ""; captionsUrl.current = ""; setOutput(null); setStatus(""); setProgress(0);
        }}>Traduzir outro vídeo</button>
      </>}
    </section>
  </div>;
}
