import { AudioSampleSink, BlobSource, Input, MP4 } from "mediabunny";
import { VIDEO_AUDIO_RATE } from "./videoPreparation";

/** Decode only the audio track in bounded packets for transcription. Never touches the mux audio. */
export async function extractVideoSpeech(input: Blob, duration: number, signal: AbortSignal) {
  if (!Number.isFinite(duration) || duration <= 0 || duration > 720) throw new Error("O vídeo precisa ter até 12 minutos.");
  const length = Math.ceil(duration * VIDEO_AUDIO_RATE);
  const mono = new Float32Array(length);
  const media = new Input({ source: new BlobSource(input), formats: [MP4] });
  try {
    const audio = await media.getPrimaryAudioTrack();
    if (!audio || await audio.getCodec() !== "aac" || !await audio.canDecode()) {
      throw new Error("O processamento longo precisa de um MP4 com áudio AAC.");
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
    if (!covered) throw new Error("A faixa AAC não contém áudio decodificável.");
    return mono;
  } finally { media.dispose(); }
}
