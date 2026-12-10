import { ExportWidget } from "./videoComposition";
import { exactAvatarTimeline } from "./videoExactAvatar";
import type { VideoPoseBlock } from "./videoPoseBlocks";

function waitUntilExact(iframe: HTMLIFrameElement, url: URL, signal: AbortSignal) {
  signal.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const finish = (error?: unknown) => {
      window.clearTimeout(timer);
      window.removeEventListener("message", listener);
      signal.removeEventListener("abort", abort);
      if (error) reject(error);
      else resolve();
    };
    const abort = () => finish(signal.reason);
    const timer = window.setTimeout(() => finish(new Error("A Lia não iniciou a captura de quadros.")), 60_000);
    const listener = (event: MessageEvent) => {
      if (event.origin !== url.origin || event.source !== iframe.contentWindow || event.data?.type !== "neotalk:ready") return;
      finish(event.data.capabilities?.includes("video-export-exact-v1") ? undefined :
        new Error("A versão do WebGL ainda não suporta exportação em blocos."));
    };
    window.addEventListener("message", listener);
    signal.addEventListener("abort", abort, { once: true });
  });
}

export function createExactWidgetTimeline({
  blocks, count, container, widgetUrl, signal,
}: { blocks: AsyncIterable<VideoPoseBlock>; count: number; container: HTMLElement; widgetUrl: URL; signal: AbortSignal }) {
  return exactAvatarTimeline(blocks, async (block) => {
    const frame = document.createElement("iframe");
    frame.title = "Renderizador da Lia";
    frame.width = "264";
    frame.height = "264";
    frame.style.border = "0";
    const ready = waitUntilExact(frame, widgetUrl, signal);
    frame.src = widgetUrl.href;
    container.append(frame);
    try {
      await ready;
      const channel = new ExportWidget(frame, widgetUrl.origin, signal);
      const buffer = await block.pose.arrayBuffer();
      const info = await channel.request("load", { buffer, fps: block.fps, frameCount: block.frameCount }, [buffer], 60_000);
      if (info.frameCount !== block.frameCount || info.fps !== block.fps) throw new Error("O Unity abriu um bloco de duração diferente.");
      await channel.request("enable-exact", {}, [], 8000);
      return {
        take: async (index) => {
          const result = await channel.request("exact-frame", { frame: index }, [], 8000);
          if (!(result.bitmap instanceof ImageBitmap)) throw new Error("O Unity não retornou a imagem do quadro.");
          return { bitmap: result.bitmap, frame: result.frame ?? -1 };
        },
        close: () => frame.remove(),
      };
    } catch (error) {
      frame.remove();
      throw error;
    }
  }, count, signal);
}
