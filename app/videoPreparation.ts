import { ApiError, apiRequest } from "./apiClient";

export const VIDEO_MAX_BYTES = 100 * 1024 * 1024;
// Real WebGL load validation: keep each export within one minute until
// multi-part rendering and a continuous output are verified.
export const VIDEO_MAX_SECONDS = 60;
export const VIDEO_AUDIO_RATE = 16000;
const FRAME_SAMPLES = VIDEO_AUDIO_RATE / 50;
const TARGET_FRAMES = 400;
const MIN_FRAMES = 250;
const MAX_FRAMES = 500;
const DIGITAL_SILENCE = 0.0003;
const CUE_REQUEST_TIMEOUT_MS = 90_000;
const CUE_MAX_RETRIES = 2;
const CUE_RETRY_LIMIT_MS = 10_000;
const RETRYABLE = new Set([429, 502, 503, 504]);

export type VideoPreparationProgress = {
  phase: "decoding" | "transcribing" | "translating";
  completed: number;
  total: number;
};
export type VideoTranslationCue = {
  start: number;
  end: number;
  text: string;
  gloss: string;
  glosses: string[];
  missingConcepts: string[];
  fallbackGlosses: string[];
};
type SampleWindow = { from: number; to: number; silent: boolean };
type ScriptResponse = { text: string };
type GlossResponse = { gloss_text: string; glosses?: string[]; missing_concepts?: string[]; fallback_glosses?: string[]; skipped?: boolean };

export function audioWindows(samples: Float32Array): SampleWindow[] {
  if (!samples.length) return [];
  const count = Math.ceil(samples.length / FRAME_SAMPLES);
  const rms = new Float64Array(count);
  for (let i = 0; i < count; i++) {
    const start = i * FRAME_SAMPLES;
    const end = Math.min(samples.length, start + FRAME_SAMPLES);
    let energy = 0;
    for (let j = start; j < end; j++) energy += samples[j] ** 2;
    rms[i] = Math.sqrt(energy / (end - start));
  }
  const windows: SampleWindow[] = [];
  let start = 0;
  while (start < count) {
    const ideal = start + TARGET_FRAMES;
    // Resolve at the quietest 180 ms around the target length when possible,
    // always retaining every sample and never exceeding 10 s per API request.
    let end = Math.min(count, ideal);
    if (count - start <= MAX_FRAMES) {
      end = count;
    } else {
      const first = start + MIN_FRAMES;
      const last = Math.min(start + MAX_FRAMES, count - 125);
      let best = Infinity;
      for (let candidate = first; candidate <= last; candidate++) {
        let energy = 0;
        for (let i = candidate - 4; i < candidate + 5; i++) energy += rms[i] ** 2;
        const penalty = ((candidate - ideal) / TARGET_FRAMES) ** 2 * 0.000002;
        const score = energy / 9 + penalty;
        if (score < best) {
          best = score;
          end = candidate;
        }
      }
    }
    let silent = true;
    for (let i = start; i < end; i++) {
      if (rms[i] > DIGITAL_SILENCE) {
        silent = false;
        break;
      }
    }
    windows.push({ from: start * FRAME_SAMPLES, to: Math.min(end * FRAME_SAMPLES, samples.length), silent });
    start = end;
  }
  return windows;
}

export function encodeVideoWav(samples: Float32Array): ArrayBuffer {
  const wav = new ArrayBuffer(44 + samples.length * 2);
  const header = new DataView(wav);
  function ascii(offset: number, text: string) {
    for (let i = 0; i < text.length; i++) header.setUint8(offset + i, text.charCodeAt(i));
  }
  ascii(0, "RIFF");
  header.setUint32(4, wav.byteLength - 8, true);
  ascii(8, "WAVEfmt ");
  header.setUint32(16, 16, true);
  header.setUint16(20, 1, true);
  header.setUint16(22, 1, true);
  header.setUint32(24, VIDEO_AUDIO_RATE, true);
  header.setUint32(28, VIDEO_AUDIO_RATE * 2, true);
  header.setUint16(32, 2, true);
  header.setUint16(34, 16, true);
  ascii(36, "data");
  header.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i++) {
    const value = Math.max(-1, Math.min(1, samples[i]));
    header.setInt16(44 + i * 2, Math.round(value * (value < 0 ? 32768 : 32767)), true);
  }
  return wav;
}

let decoding = false;

async function decodeMono(file: File, signal: AbortSignal): Promise<Float32Array> {
  if (typeof OfflineAudioContext !== "function") throw new Error("Este navegador não consegue preparar o áudio do vídeo.");
  if (decoding) throw new Error("O navegador ainda está encerrando a leitura anterior. Aguarde e tente novamente.");
  try {
    const context = new OfflineAudioContext(1, 1, VIDEO_AUDIO_RATE);
    decoding = true;
    const request = file.arrayBuffer().then((bytes) => {
      signal.throwIfAborted();
      return context.decodeAudioData(bytes);
    }).finally(() => { decoding = false; });
    const buffer = await new Promise<AudioBuffer>((resolve, reject) => {
      const abort = () => reject(signal.reason);
      if (signal.aborted) abort();
      else signal.addEventListener("abort", abort, { once: true });
      void request.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
    });
    signal.throwIfAborted();
    if (!buffer.length || buffer.sampleRate !== VIDEO_AUDIO_RATE || buffer.numberOfChannels < 1) {
      throw new Error("Não foi encontrado um áudio compatível no vídeo.");
    }
    if (buffer.duration > VIDEO_MAX_SECONDS + .05) throw new Error("O áudio ultrapassa o limite de 60 segundos.");
    if (buffer.numberOfChannels > 8) throw new Error("Use um vídeo com áudio mono ou estéreo.");
    if (buffer.numberOfChannels === 1) return buffer.getChannelData(0);
    const mono = new Float32Array(buffer.length);
    for (let ch = 0; ch < buffer.numberOfChannels; ch++) {
      const channel = buffer.getChannelData(ch);
      for (let i = 0; i < mono.length; i++) mono[i] += channel[i] / buffer.numberOfChannels;
    }
    return mono;
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof DOMException) throw new Error("O áudio não pôde ser lido. Use um MP4 com áudio AAC ou um WebM com áudio Opus.", { cause: error });
    throw error;
  }
}

function cueFailure(error: unknown, step: string, from: number, signal: AbortSignal): never {
  signal.throwIfAborted();
  const time = `${Math.floor(from / 60)}:${String(Math.floor(from % 60)).padStart(2, "0")}`;
  const detail = error instanceof ApiError || error instanceof Error ? error.message : "Resposta indisponível.";
  throw new Error(`Não foi possível ${step} o trecho em ${time}. ${detail}`, { cause: error });
}

function list(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((word): word is string => typeof word === "string" && !!word.trim()) : [];
}

async function videoRequest<T>(path: string, init: RequestInit, signal: AbortSignal): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted();
    try {
      return await apiRequest<T>(path, { ...init, signal, timeoutMs: CUE_REQUEST_TIMEOUT_MS });
    } catch (error) {
      signal.throwIfAborted();
      if (attempt >= CUE_MAX_RETRIES || !(error instanceof ApiError) || !RETRYABLE.has(error.status)) throw error;
      // Enforce the service's minimum suggested delay. A larger wait should
      // surface the upstream capacity issue, not block a browser render indefinitely.
      const wait = error.retryAfterMs ?? 750 * (attempt + 1);
      if (wait > CUE_RETRY_LIMIT_MS) throw error;
      if (wait > 0) await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          signal.removeEventListener("abort", abort);
          resolve();
        }, wait);
        function abort() {
          clearTimeout(timer);
          signal.removeEventListener("abort", abort);
          reject(signal.reason);
        }
        if (signal.aborted) abort();
        else signal.addEventListener("abort", abort, { once: true });
      });
    }
  }
}

export async function prepareVideoTranslation(
  file: File, signal: AbortSignal, onProgress: (progress: VideoPreparationProgress) => void,
): Promise<VideoTranslationCue[]> {
  signal.throwIfAborted();
  if (!file.size || file.size > VIDEO_MAX_BYTES) throw new Error("Escolha um arquivo de vídeo de até 100 MB.");
  onProgress({ phase: "decoding", completed: 0, total: 0 });
  const mono = await decodeMono(file, signal);
  return prepareVideoPcm(mono, signal, onProgress);
}

export async function prepareVideoPcm(
  mono: Float32Array, signal: AbortSignal, onProgress: (progress: VideoPreparationProgress) => void,
): Promise<VideoTranslationCue[]> {
  signal.throwIfAborted();
  if (!mono.length || mono.length > VIDEO_AUDIO_RATE * 720) throw new Error("Áudio inválido ou maior que 12 minutos.");
  const windows = audioWindows(mono).filter((window) => !window.silent);
  const cues: VideoTranslationCue[] = [];
  for (let i = 0; i < windows.length; i++) {
    signal.throwIfAborted();
    const { from, to } = windows[i];
    const start = from / VIDEO_AUDIO_RATE;
    const end = to / VIDEO_AUDIO_RATE;
    onProgress({ phase: "transcribing", completed: i, total: windows.length });
    let text: string;
    try {
      const result = await videoRequest<ScriptResponse>("/video-export/transcribe", {
        method: "POST", headers: { "Content-Type": "audio/wav" },
        body: encodeVideoWav(mono.subarray(from, to)),
      }, signal);
      if (typeof result?.text !== "string") throw new Error("Resposta de transcrição inválida.");
      text = result.text.trim();
      if (text.length > 2000) throw new Error("A transcrição deste trecho é maior que o limite de tradução.");
    } catch (error) {
      cueFailure(error, "transcrever", start, signal);
    }
    if (!text) {
      onProgress({ phase: "transcribing", completed: i + 1, total: windows.length });
      continue;
    }
    onProgress({ phase: "translating", completed: i, total: windows.length });
    try {
      const translated = await videoRequest<GlossResponse>("/video-export/translate", {
        method: "POST", body: JSON.stringify({ text }),
      }, signal);
      const glosses = list(translated?.glosses);
      if (translated?.skipped || typeof translated?.gloss_text !== "string" || !translated.gloss_text.trim() || !glosses.length)
        throw new Error("A fala ficou sem uma sequência de sinais ou datilologia. A exportação foi interrompida.");
      cues.push({
        start, end, text, gloss: translated.gloss_text.trim(), glosses,
        missingConcepts: list(translated.missing_concepts), fallbackGlosses: list(translated.fallback_glosses),
      });
    } catch (error) {
      cueFailure(error, "traduzir", start, signal);
    }
    onProgress({ phase: "translating", completed: i + 1, total: windows.length });
  }
  signal.throwIfAborted();
  if (!cues.length) throw new Error("Nenhuma fala foi encontrada no áudio do vídeo.");
  return cues;
}
