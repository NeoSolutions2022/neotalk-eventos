import { ALL_FORMATS, AudioSampleSink, BlobSource, Input } from "mediabunny";
import { VIDEO_AUDIO_RATE } from "./videoPreparation";
import { decodeBrowserAudio } from "./videoBrowserAudio";

/** Decode only the audio track in bounded packets for transcription. Never touches the mux audio. */
export async function extractVideoSpeech(input: Blob, duration: number, signal: AbortSignal) {
  if (!Number.isFinite(duration) || duration <= 0 || duration > 720) throw new Error("O vídeo precisa ter até 12 minutos.");
  const length = Math.ceil(duration * VIDEO_AUDIO_RATE);
  const mono = new Float32Array(length);
  const media = new Input({ source: new BlobSource(input), formats: ALL_FORMATS });
  try {
    const audio = await media.getPrimaryAudioTrack();
    if (!audio) throw new Error("O vídeo não tem uma faixa de áudio para transcrever.");
    if (!await audio.canDecode()) {
      const decoded = await decodeBrowserAudio(input, VIDEO_AUDIO_RATE, signal);
      const offset = Math.round(await audio.getFirstTimestamp() * VIDEO_AUDIO_RATE);
      const from = Math.max(0, -offset), at = Math.max(0, offset);
      const count = Math.min(decoded.length - from, mono.length - at);
      if (count <= 0) throw new Error("Não foi possível alinhar o áudio à imagem do vídeo.");
      for (let c = 0; c < decoded.numberOfChannels; c++) {
        const channel = decoded.getChannelData(c);
        for (let i = 0; i < count; i++) mono[at + i] += channel[from + i] / decoded.numberOfChannels;
      }
      return mono;
    }
    let covered = 0;
    for await (const sample of new AudioSampleSink(audio).samples()) {
      try {
        signal.throwIfAborted();
        const first = Math.max(0, Math.round(sample.timestamp * VIDEO_AUDIO_RATE));
        const end = Math.min(length, Math.round((sample.timestamp + sample.duration) * VIDEO_AUDIO_RATE));
        if (sample.numberOfChannels < 1 || sample.numberOfChannels > 8 || !Number.isFinite(sample.sampleRate) || !sample.numberOfFrames) {
          throw new Error("A faixa de áudio contém um pacote inválido.");
        }
        if (end <= first) continue;
        const channel = new Float32Array(sample.numberOfFrames);
        const rate = sample.sampleRate / VIDEO_AUDIO_RATE;
        const planeScale = 1 / sample.numberOfChannels;
        for (let c = 0; c < sample.numberOfChannels; c++) {
          sample.copyTo(channel, { planeIndex: c, format: "f32-planar" });
          for (let i = Math.max(first, covered); i < end; i++) {
            const from = Math.round((i / VIDEO_AUDIO_RATE - sample.timestamp) * sample.sampleRate);
            const to = Math.min(channel.length, Math.max(from + 1, Math.round(from + rate)));
            const start = Math.max(0, Math.min(channel.length - 1, from));
            let sum = 0, count = 0;
            for (let j = start; j < Math.max(to, start + 1); j++) { sum += channel[j]; count++; }
            mono[i] += sum / count * planeScale;
          }
        }
        covered = Math.max(covered, end);
      } finally { sample.close(); }
    }
    if (!covered) throw new Error("A faixa não contém áudio decodificável.");
    return mono;
  } finally { media.dispose(); }
}
