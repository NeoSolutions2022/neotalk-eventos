import {
  ALL_FORMATS, AudioBufferSource, AudioSampleSink, AudioSampleSource, BlobSource, CanvasSource,
  EncodedAudioPacketSource, EncodedPacketSink, Input, Mp4OutputFormat, Output, StreamTarget,
  VideoSampleSink, canEncodeAudio, canEncodeVideo,
  type StreamTargetChunk,
} from "mediabunny";
import { avatarPlacementBox, DEFAULT_AVATAR_PLACEMENT, fitVideoFrame, type AvatarPlacement } from "./videoAvatarPlacement";
import { decodeBrowserAudio } from "./videoBrowserAudio";

type Options = {
  input: Blob;
  writable: WritableStream<StreamTargetChunk>;
  canvas: HTMLCanvasElement | OffscreenCanvas;
  fps: number;
  frameCount: number;
  /** Source duration used to build the timed pose, including any declared container tail. */
  timelineDuration?: number;
  /** Must return the exact frame at this index or throw. Caller transfers ownership. */
  renderAvatarFrame: (index: number) => Promise<ImageBitmap>;
  signal: AbortSignal;
  maxWidth?: number;
  placement?: AvatarPlacement;
  onProgress?: (frames: number) => void;
};

/** One timeline, independent of Unity block lifetimes. Copy AAC; convert other audio when necessary. */
export async function muxOfflineVideo(options: Options) {
  const { input, writable, canvas, fps, frameCount, renderAvatarFrame, signal, maxWidth = 1920, onProgress,
    placement = DEFAULT_AVATAR_PLACEMENT } = options;
  if (![15, 20, 24, 25, 30].includes(fps) || !Number.isSafeInteger(frameCount) || frameCount < 2 || frameCount > 21600) {
    throw new Error("Linha do tempo inválida para exportar.");
  }
  const media = new Input({ source: new BlobSource(input), formats: ALL_FORMATS });
  let out: Output | undefined;
  try {
    const [sourceVideo, sourceAudio] = await Promise.all([media.getPrimaryVideoTrack(), media.getPrimaryAudioTrack()]);
    if (!sourceVideo || !sourceAudio || !(await sourceVideo.canDecode())) {
      throw new Error("O navegador não consegue ler a imagem ou localizar a faixa de áudio deste arquivo.");
    }
    const directAudio = await sourceAudio.getCodec() === "aac";
    const [trackEnd, videoStart, audioConfig, sourceWidth, sourceHeight] = await Promise.all([
      media.computeDuration(), sourceVideo.getFirstTimestamp(), directAudio ? sourceAudio.getDecoderConfig() : null,
      sourceVideo.getDisplayWidth(), sourceVideo.getDisplayHeight(),
    ]);
    const duration = options.timelineDuration ?? trackEnd;
    // WebM can declare an end after its final packet. The video sink holds
    // the last picture, and the audio pipeline still drains independently.
    if ((directAudio && !audioConfig) || !Number.isFinite(duration) || duration <= 0 || duration > 720
      || !Number.isFinite(trackEnd) || trackEnd <= 0 || trackEnd > duration + .001
      || Math.abs(videoStart) > 1 / fps
      || Math.ceil(duration * 1000 * fps / 1000) !== frameCount) {
      throw new Error("A duração ou o início das faixas não corresponde à pose do vídeo.");
    }
    // The track exposes upright dimensions and VideoSample.draw applies the rotation.
    const [width, height] = fitVideoFrame(sourceWidth, sourceHeight, maxWidth);
    const bitrate = width * height > 1_000_000 ? 5_000_000 : 2_500_000;
    if (!await canEncodeVideo("avc", { width, height, bitrate })) throw new Error("Este navegador não consegue codificar MP4.");
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d", { alpha: false }) as CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null;
    if (!context) throw new Error("Não foi possível montar a imagem.");
    const video = new CanvasSource(canvas, { codec: "avc", bitrate, hardwareAcceleration: "prefer-hardware" });
    const webAudio = !directAudio && !await sourceAudio.canDecode();
    const [numberOfChannels, sampleRate] = await Promise.all([sourceAudio.getNumberOfChannels(), sourceAudio.getSampleRate()]);
    const bitrateAudio = 128_000;
    const format = new Mp4OutputFormat({ fastStart: false });
    const audioConfigForEncode = { numberOfChannels, sampleRate: webAudio ? 48_000 : sampleRate, bitrate: bitrateAudio };
    const audioCodec = directAudio || await canEncodeAudio("aac", audioConfigForEncode) ? "aac"
      : format.getSupportedAudioCodecs().includes("opus") && await canEncodeAudio("opus", audioConfigForEncode) ? "opus" : null;
    if (!audioCodec) throw new Error("Este navegador não conseguiu preparar o áudio para exportar. Tente Chrome, Edge ou Brave atualizado.");
    const packets = directAudio ? new EncodedAudioPacketSource("aac") : undefined;
    const native = webAudio ? new AudioBufferSource({ codec: audioCodec, bitrate: bitrateAudio },
      { startTimestamp: Math.max(0, await sourceAudio.getFirstTimestamp()) }) : undefined;
    const samples = !directAudio && !webAudio ? new AudioSampleSource({ codec: audioCodec, bitrate: bitrateAudio }) : undefined;
    const audio = packets ?? native ?? samples!;
    out = new Output({ format,
      target: new StreamTarget(writable, { chunked: true, chunkSize: 1024 * 1024 }) });
    out.addVideoTrack(video, { frameRate: fps });
    out.addAudioTrack(audio);
    signal.throwIfAborted();
    const active = out;
    await active.start();
    const abort = () => { void active.cancel().catch(() => undefined); };
    signal.addEventListener("abort", abort, { once: true });
    const frameInput = new VideoSampleSink(sourceVideo);
    const total = frameCount;
    const { x: left, y: top, size } = avatarPlacementBox(placement, width, height);
    let audioPackets = 0, framesWritten = 0;
    const copyAudio = async () => {
      if (packets) {
        for await (const packet of new EncodedPacketSink(sourceAudio).packets()) {
          signal.throwIfAborted();
          await packets.add(packet, audioPackets === 0 && audioConfig ? { decoderConfig: audioConfig } : undefined);
          audioPackets++;
        }
      } else if (native) {
        const decoded = await decodeBrowserAudio(input, audioConfigForEncode.sampleRate, signal);
        for (let offset = 0; offset < decoded.length; offset += decoded.sampleRate) {
          signal.throwIfAborted();
          const length = Math.min(decoded.sampleRate, decoded.length - offset);
          const chunk = new AudioBuffer({ length, numberOfChannels: decoded.numberOfChannels, sampleRate: decoded.sampleRate });
          for (let c = 0; c < decoded.numberOfChannels; c++) chunk.getChannelData(c).set(decoded.getChannelData(c).subarray(offset, offset + length));
          await native.add(chunk);
          audioPackets++;
        }
      } else if (samples) {
        for await (const sample of new AudioSampleSink(sourceAudio).samples()) {
          try { signal.throwIfAborted(); await samples.add(sample); audioPackets++; }
          finally { sample.close(); }
        }
      }
      audio.close();
    };
    const encodeFrames = async () => {
      const times = Array.from({ length: total }, (_, index) => Math.max(videoStart, index / fps));
      for await (const sample of frameInput.samplesAtTimestamps(times)) {
        if (!sample) throw new Error(`Quadro fonte ausente em ${framesWritten / fps} s.`);
        let avatar: ImageBitmap | undefined;
        try {
          signal.throwIfAborted();
          avatar = await renderAvatarFrame(framesWritten);
          signal.throwIfAborted();
          sample.draw(context, 0, 0, width, height);
          context.fillStyle = "#10233f";
          context.fillRect(left, top, size, size);
          const scale = size / Math.max(avatar.width, avatar.height);
          const w = avatar.width * scale, h = avatar.height * scale;
          context.drawImage(avatar, left + (size - w) / 2, top + (size - h) / 2, w, h);
          const time = framesWritten / fps;
          await video.add(time, Math.min(1 / fps, duration - time), { keyFrame: framesWritten % (fps * 2) === 0 });
          if (++framesWritten % fps === 0) onProgress?.(framesWritten);
        } finally {
          avatar?.close();
          sample.close();
        }
      }
      if (framesWritten !== total) throw new Error("O encoder não confirmou todos os quadros.");
      video.close();
    };
    try {
      await Promise.all([copyAudio(), encodeFrames()]);
      signal.throwIfAborted();
      if (!audioPackets) throw new Error("A faixa original não contém áudio.");
      await active.finalize();
      return { audioPackets, framesWritten, duration };
    } finally {
      signal.removeEventListener("abort", abort);
    }
  } catch (error) {
    if (out && out.state !== "finalized" && out.state !== "canceled") await out.cancel().catch(() => undefined);
    throw error;
  } finally {
    media.dispose();
  }
}
