import { ExportWidget } from "./videoComposition";
import { exactAvatarTimeline } from "./videoExactAvatar";
import type { VideoPoseBlock } from "./videoPoseBlocks";

// The widget allows up to 360 s for the first rendered frame of a block.
// Leave time for the explicit result to cross the iframe boundary.
const POSE_LOAD_TIMEOUT_MS = 370_000;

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
      if (event.origin !== url.origin || event.source !== iframe.contentWindow) return;
      if (event.data?.type === "neotalk:error" && typeof event.data.message === "string") {
        finish(new Error(event.data.message));
        return;
      }
      if (event.data?.type !== "neotalk:ready") return;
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
    let phase = "abrir o WebGL";
    try {
      await ready;
      const channel = new ExportWidget(frame, widgetUrl.origin, signal);
      const buffer = await block.pose.arrayBuffer();
      phase = "carregar a pose no Unity";
      const info = await channel.request("load", { buffer, fps: block.fps, frameCount: block.frameCount }, [buffer], POSE_LOAD_TIMEOUT_MS);
      if (info.frameCount !== block.frameCount || info.fps !== block.fps) throw new Error("O Unity abriu um bloco de duração diferente.");
      phase = "ativar a captura quadro a quadro";
      await channel.request("enable-exact", {}, [], 8000);
      return {
        take: async (index) => {
          const result = await channel.request("exact-frame", { frame: index }, [], 8000).catch((error) => {
            signal.throwIfAborted();
            throw new Error(`A Lia não confirmou a captura do quadro ${block.firstFrame + index + 1}.`, { cause: error });
          });
          if (!(result.bitmap instanceof ImageBitmap)) throw new Error("O Unity não retornou a imagem do quadro.");
          return { bitmap: result.bitmap, frame: result.frame ?? -1 };
        },
        close: () => frame.remove(),
      };
    } catch (error) {
      frame.remove();
      signal.throwIfAborted();
      const detail = error instanceof Error ? ` ${error.message}` : "";
      throw new Error(`Não foi possível ${phase} no bloco que começa no quadro ${block.firstFrame + 1}.${detail}`, { cause: error });
    }
  }, count, signal);
}
