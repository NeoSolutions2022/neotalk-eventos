import type { VideoPoseBlock } from "./videoPoseBlocks";

export type ExactAvatarBlock = {
  take: (index: number) => Promise<{ frame: number; bitmap: ImageBitmap }>;
  close: () => void | Promise<void>;
};

/** Single-flight adapter for an isolated Unity renderer for each block. */
export function exactAvatarTimeline(
  input: AsyncIterable<VideoPoseBlock>,
  openBlock: (block: VideoPoseBlock) => Promise<ExactAvatarBlock>,
  expectedFrames: number,
  signal: AbortSignal,
) {
  if (!Number.isSafeInteger(expectedFrames) || expectedFrames < 2) throw new Error("Quantidade de quadros inválida.");
  const blocks = input[Symbol.asyncIterator]();
  let active: { block: VideoPoseBlock; renderer: ExactAvatarBlock } | undefined;
  let next = 0, busy = false, closed = false;
  async function release() {
    const renderer = active?.renderer;
    active = undefined;
    await renderer?.close();
  }
  return {
    async frame(index: number) {
      signal.throwIfAborted();
      if (closed || busy || index !== next || index >= expectedFrames) throw new Error("Pedido de quadro fora de ordem.");
      busy = true;
      try {
        if (active && index >= active.block.firstFrame + active.block.frameCount) await release();
        if (!active) {
          const { value: block, done } = await blocks.next();
          if (done || block.firstFrame !== index || block.frameCount < 2 || index + block.frameCount > expectedFrames) {
            throw new Error("Há uma lacuna ou sobreposição na linha do tempo da Lia.");
          }
          signal.throwIfAborted();
          const renderer = await openBlock(block);
          if (closed || signal.aborted) {
            await renderer.close();
            signal.throwIfAborted();
            throw new Error("Sessão de exportação encerrada.");
          }
          active = { block, renderer };
        }
        signal.throwIfAborted();
        const expected = index - active.block.firstFrame;
        const { frame, bitmap } = await active.renderer.take(expected);
        try {
          signal.throwIfAborted();
          if (frame !== expected || !bitmap.width || !bitmap.height) throw new Error("O Unity não confirmou o quadro solicitado.");
          if (index + 1 === expectedFrames) {
            await release();
            const finish = await blocks.next();
            if (!finish.done) throw new Error("Há blocos além da duração prevista.");
          }
          next++;
          return bitmap;
        } catch (error) { bitmap.close(); throw error; }
      } catch (error) {
        closed = true;
        await release();
        await blocks.return?.();
        throw error;
      } finally { busy = false; }
    },
    async close() {
      closed = true;
      await release();
      await blocks.return?.();
    },
  };
}
