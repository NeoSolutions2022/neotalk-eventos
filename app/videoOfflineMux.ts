import {
  BlobSource, CanvasSource, EncodedAudioPacketSource, EncodedPacketSink, Input,
  MP4, Mp4OutputFormat, Output, StreamTarget, VideoSampleSink, canEncodeVideo,
  type StreamTargetChunk,
} from "mediabunny";

type Options = {
  input: Blob;
  writable: WritableStream<StreamTargetChunk>;
  canvas: HTMLCanvasElement | OffscreenCanvas;
  fps: number;
  frameCount: number;
  /** Must return the exact frame at this index or throw. Caller transfers ownership. */
  renderAvatarFrame: (index: number) => Promise<ImageBitmap>;
  signal: AbortSignal;
  maxWidth?: number;
  position?: "top-left" | "bottom-left" | "top-right" | "bottom-right";
  onProgress?: (frames: number) => void;
};

/** One timeline and one original encoded audio stream, independent of Unity block lifetimes. */
export async function muxOfflineVideo(options: Options) {
  const { input, writable, canvas, fps, frameCount, renderAvatarFrame, signal, maxWidth = 1920, onProgress,
    position = "top-left" } = options;
  if (![15, 20, 24, 25, 30].includes(fps) || !Number.isSafeInteger(frameCount) || frameCount < 2 || frameCount > 21600) {
    throw new Error("Linha do tempo inválida para exportar.");
  }
  const media = new Input({ source: new BlobSource(input), formats: [MP4] });
  let out: Output | undefined;
  try {
    const [sourceVideo, sourceAudio] = await Promise.all([media.getPrimaryVideoTrack(), media.getPrimaryAudioTrack()]);
    if (!sourceVideo || !sourceAudio || await sourceAudio.getCodec() !== "aac" || !(await sourceVideo.canDecode())) {
      throw new Error("O processamento em blocos precisa de MP4 com vídeo decodificável e áudio AAC.");
    }
    const [duration, videoStart, audioConfig, sourceWidth, sourceHeight] = await Promise.all([
      media.computeDuration(), sourceVideo.getFirstTimestamp(), sourceAudio.getDecoderConfig(),
      sourceVideo.getDisplayWidth(), sourceVideo.getDisplayHeight(),
    ]);
    if (!audioConfig || !Number.isFinite(duration) || duration <= 0 || duration > 720
      || Math.abs(videoStart) > 1 / fps
      || Math.abs(frameCount / fps - duration) > 1 / fps + .001) {
      throw new Error("A duração ou o início das faixas não corresponde à pose do vídeo.");
    }
    const scale = Math.min(1, maxWidth / Math.max(sourceWidth, sourceHeight), 1080 / Math.min(sourceWidth, sourceHeight));
    const width = Math.max(2, Math.floor(sourceWidth * scale / 2) * 2);
    const height = Math.max(2, Math.floor(sourceHeight * scale / 2) * 2);
    const bitrate = width * height > 1_000_000 ? 5_000_000 : 2_500_000;
    if (!await canEncodeVideo("avc", { width, height, bitrate })) throw new Error("Este navegador não consegue codificar MP4.");
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d", { alpha: false }) as CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null;
    if (!context) throw new Error("Não foi possível montar a imagem.");
    const video = new CanvasSource(canvas, { codec: "avc", bitrate, hardwareAcceleration: "prefer-hardware" });
    const audio = new EncodedAudioPacketSource("aac");
    out = new Output({ format: new Mp4OutputFormat({ fastStart: false }),
      target: new StreamTarget(writable, { chunked: true, chunkSize: 1024 * 1024 }) });
    out.addVideoTrack(video, { frameRate: fps });
    out.addAudioTrack(audio);
    signal.throwIfAborted();
    const active = out;
    await active.start();
    const abort = () => { void active.cancel().catch(() => undefined); };
    signal.addEventListener("abort", abort, { once: true });
    const frameInput = new VideoSampleSink(sourceVideo);
    const audioInput = new EncodedPacketSink(sourceAudio);
    const durationTicks = Math.ceil(duration * fps);
    const total = Math.min(frameCount, durationTicks);
    if (total !== frameCount) throw new Error("A pose contém quadros além do final da mídia.");
    const size = Math.round(Math.min(width, height) * .34);
    const pad = Math.round(Math.min(width, height) * .027);
    const left = position.endsWith("left") ? pad : width - size - pad;
    const top = position.startsWith("top") ? pad : height - size - pad;
    let audioPackets = 0, framesWritten = 0;
    const copyAudio = async () => {
      for await (const packet of audioInput.packets()) {
        signal.throwIfAborted();
        await audio.add(packet, audioPackets === 0 ? { decoderConfig: audioConfig } : undefined);
        audioPackets++;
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
