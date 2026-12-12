import { createExactWidgetTimeline } from "./videoExactWidget";
import { muxOfflineVideo } from "./videoOfflineMux";
import { splitVideoPoseBlocks } from "./videoPoseBlocks";
import type { AvatarPlacement } from "./videoAvatarPlacement";

export const LONG_VIDEO_MAX_BYTES = 1024 * 1024 * 1024;
export const LONG_VIDEO_MAX_SECONDS = 720;

export async function renderLongVideo({
  source, pose, fps, count, timelineDuration, canvas, container, widgetUrl, onProgress,
  signal, placement,
}: {
  source: File; pose: Blob; fps: number; count: number; timelineDuration: number; canvas: HTMLCanvasElement;
  container: HTMLElement; widgetUrl: URL; signal: AbortSignal;
  onProgress: (seconds: number) => void; placement: AvatarPlacement;
}) {
  if (!navigator.storage?.getDirectory) throw new Error("Use um navegador com armazenamento local de arquivos.");
  const root = await navigator.storage.getDirectory();
  const filename = `neotalk-${crypto.randomUUID()}.mp4`;
  const output = await root.getFileHandle(filename, { create: true });
  const remove = () => root.removeEntry(filename).catch(() => undefined);
  const blocks = splitVideoPoseBlocks(pose, { fps, expectedFrames: count, blockFrames: 1200, signal });
  const avatar = createExactWidgetTimeline({ blocks, count, container, widgetUrl, signal });
  try {
    const writable = await output.createWritable();
    try {
      await muxOfflineVideo({
        input: source, writable, canvas, signal, fps, frameCount: count, placement, timelineDuration,
        maxWidth: 1280, renderAvatarFrame: (index) => avatar.frame(index), onProgress: (frames) => onProgress(frames / fps),
      });
    } catch (error) {
      await writable.abort().catch(() => undefined);
      throw error;
    }
    signal.throwIfAborted();
    const file = await output.getFile();
    if (!file.size) throw new Error("Não foi possível concluir o MP4.");
    return { file, remove };
  } catch (error) {
    await remove();
    throw error;
  } finally { await avatar.close(); }
}
