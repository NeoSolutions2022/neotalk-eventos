// Unity reads sequential "# Frame: <id> - <section> Keypoints" records.
// We keep its joint data unchanged and give each output frame a unique id.
export const VIDEO_POSE_FPS = 24;
export const VIDEO_POSE_MAX_DURATION_MS = 12 * 60_000;
export const VIDEO_POSE_MAX_CUE_BYTES = 20 * 1024 * 1024;
// The final ArrayBuffer briefly coexists with its encoded chunks. Be conservative
// about exposing this feature on low-memory clients, even below this byte limit.
export const VIDEO_POSE_MAX_BYTES = 128 * 1024 * 1024;
export const VIDEO_POSE_MAX_RATE = 1.8;

export type TimedPoseCue = {
  startMs: number;
  endMs: number;
  pose: ArrayBuffer | readonly ArrayBuffer[];
  /** FPS reported by the pose service. Defaults to 24. */
  fps?: number;
};
export type TimedPose = { pose: ArrayBuffer; fps: number; frameCount: number };

type Part = { name: string; text: string };
type Frame = Part[];
const headers = new Set(["Body", "Left Hand", "Right Hand", "Face"]);
const frameLimit = 10_000;
const frameMaxBytes = 32_768;
const encoder = new TextEncoder();

function checkAbort(signal?: AbortSignal) {
  if (signal?.aborted) throw signal.reason ?? new DOMException("Exportação cancelada.", "AbortError");
}

function parse(pose: ArrayBuffer, signal?: AbortSignal): Frame[] {
  if (!(pose instanceof ArrayBuffer) || pose.byteLength < 1 || pose.byteLength > VIDEO_POSE_MAX_CUE_BYTES) {
    throw new Error("A pose do trecho está vazia ou excede o limite de tamanho.");
  }
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(pose);
  } catch {
    throw new Error("A pose do trecho não contém texto UTF-8 válido.");
  }
  const frames: Frame[] = [];
  const seen = new Set<string>();
  let frame: Frame = [];
  let source = "";
  let section = "";
  let offset = 0;
  const completeSection = (end: number) => {
    if (!section) return;
    if (end - offset > frameMaxBytes) throw new Error("Seção de pose grande demais.");
    const body = text.slice(offset, end).trim();
    if ((section === "Body" && !/^[^\n#:]+:[ \t]+\S/m.test(body)) || /^\s*#\s*Frame:/im.test(body)) {
      throw new Error("A pose contém uma seção inválida ou sem pontos corporais.");
    }
    frame.push({ name: section, text: body });
  };
  const completeFrame = () => {
    if (!source) return;
    if (!frame.some((part) => part.name === "Body") || frames.length >= frameLimit) {
      throw new Error("A pose não contém quadros corporais válidos ou excede o limite de quadros.");
    }
    frames.push(frame);
  };
  for (const match of text.matchAll(/^# Frame: ([^\r\n]{1,256}?) - ([A-Za-z ]{1,20}) Keypoints[ \t]*\r?$/gm)) {
    checkAbort(signal);
    const id = match[1].trim(), name = match[2].trim();
    const index = match.index;
    if (!id || !headers.has(name) || (!section && text.slice(0, index).trim().replace(/^#[^\n]*$/gm, "").trim())) {
      throw new Error("O formato da pose não é compatível com a exportação de vídeo.");
    }
    completeSection(index);
    if (id !== source) {
      completeFrame();
      if (seen.has(id)) throw new Error("A pose contém quadros fora de ordem.");
      seen.add(id);
      source = id;
      frame = [];
    }
    if (frame.some((part) => part.name === name)) throw new Error("A pose contém seções duplicadas.");
    section = name;
    offset = index + match[0].length;
  }
  completeSection(text.length);
  completeFrame();
  if (frames.length < 2) throw new Error("A pose não contém movimento suficiente para um trecho.");
  return frames;
}

function encodeFrame(frame: Frame, index: number) {
  const id = `frame_${String(index).padStart(8, "0")}_keypoints.json`;
  return encoder.encode(frame.map(({ name, text }) => `# Frame: ${id} - ${name} Keypoints\n\n${text}\n\n`).join(""));
}

function isFps(value: number) {
  return Number.isFinite(value) && value >= 1 && value <= 60;
}

export function createTimedPoseBuilder({
  durationMs,
  fps = VIDEO_POSE_FPS,
  maxBytes = VIDEO_POSE_MAX_BYTES,
  roundTailUp = false,
}: { durationMs: number; fps?: number; maxBytes?: number; roundTailUp?: boolean }) {
  if (!Number.isFinite(durationMs) || durationMs <= 0 || durationMs > VIDEO_POSE_MAX_DURATION_MS) {
    throw new Error("A duração do vídeo excede o limite de exportação.");
  }
  if (!Number.isInteger(fps) || !isFps(fps) || !Number.isInteger(maxBytes) || maxBytes < 1 || maxBytes > VIDEO_POSE_MAX_BYTES) {
    throw new Error("Configuração de exportação de pose inválida.");
  }
  const toFrame = (ms: number) => Math.round(ms * fps / 1000);
  const frameCount = roundTailUp ? Math.ceil(durationMs * fps / 1000) : toFrame(durationMs);
  let partials: Uint8Array<ArrayBuffer>[] = [];
  let bytes = 0, cursor = 0, previousEndMs = 0;
  let lastFrame: Frame | undefined;
  let finished = false;
  const assertActive = (signal?: AbortSignal) => {
    checkAbort(signal);
    if (finished) throw new Error("A pose deste vídeo já foi finalizada.");
  };
  const writeFrames = (until: number, frameAt: (index: number) => Frame, signal?: AbortSignal) => {
    const chunks: Uint8Array<ArrayBuffer>[] = [];
    let size = bytes;
    for (let index = cursor; index < until; index++) {
      if (index % 32 === 0) checkAbort(signal);
      const chunk = encodeFrame(frameAt(index), index);
      size += chunk.byteLength;
      if (size > maxBytes) {
        throw new Error("A pose combinada excede a memória reservada para esta exportação. Tente um vídeo mais curto.");
      }
      chunks.push(chunk);
    }
    checkAbort(signal);
    for (const chunk of chunks) partials.push(chunk);
    bytes = size;
    cursor = until;
  };
  function finishParts(signal?: AbortSignal) {
    assertActive(signal);
    if (!lastFrame) throw new Error("Nenhum trecho produziu uma pose para exportação.");
    const tail = lastFrame;
    writeFrames(frameCount, () => tail, signal);
    const result = partials;
    partials = [];
    lastFrame = undefined;
    finished = true;
    return result;
  }
  return {
    append(cue: TimedPoseCue, signal?: AbortSignal) {
      assertActive(signal);
      const { startMs, endMs, pose, fps: sourceFps = VIDEO_POSE_FPS } = cue;
      if (!isFps(sourceFps) || !Number.isFinite(startMs) || !Number.isFinite(endMs)
        || startMs < previousEndMs || endMs <= startMs || endMs > durationMs) {
        throw new Error("Os intervalos das poses precisam estar em ordem e dentro da duração do vídeo.");
      }
      const start = toFrame(startMs), end = toFrame(endMs), slots = end - start;
      if (slots < Math.max(2, Math.ceil(fps / 2))) {
        throw new Error(`O trecho em ${(startMs / 1000).toFixed(1)} s é curto demais para sinalizar com clareza.`);
      }
      const parts = pose instanceof ArrayBuffer ? [pose] : pose;
      if (parts.reduce((sum, part) => sum + part.byteLength, 0) > 64 * 1024 * 1024) {
        throw new Error("Os blocos da pose excedem a memória reservada para um trecho.");
      }
      const frames: Frame[] = [];
      for (const part of parts) {
        for (const frame of parse(part, signal)) {
          frames.push(frame);
          if (frames.length > frameLimit) throw new Error("Os blocos da pose excedem o limite de quadros do trecho.");
        }
      }
      if (frames.length < 2) throw new Error("O trecho está sem quadros de pose.");
      const speed = (frames.length - 1) * fps / ((slots - 1) * sourceFps);
      if (speed > VIDEO_POSE_MAX_RATE) {
        throw new Error(`A sinalização em ${(startMs / 1000).toFixed(1)} s não cabe no tempo da fala sem acelerar demais. Revise o trecho antes de exportar.`);
      }
      writeFrames(end, (i) => i < start ? lastFrame ?? frames[0]
        : frames[Math.round((i - start) * (frames.length - 1) / (slots - 1))], signal);
      previousEndMs = endMs;
      lastFrame = frames.at(-1);
    },
    finish(signal?: AbortSignal): TimedPose {
      const parts = finishParts(signal);
      const pose = new ArrayBuffer(bytes), view = new Uint8Array(pose);
      let offset = 0;
      for (const part of parts) {
        checkAbort(signal);
        view.set(part, offset);
        offset += part.byteLength;
      }
      return { pose, fps, frameCount };
    },
    finishBlob(signal?: AbortSignal) {
      return { pose: new Blob(finishParts(signal), { type: "text/plain" }), fps, frameCount };
    },
  };
}
