/**
 * Partition a timed pose at whole-frame boundaries. The source may live in
 * browser storage; never materialize the entire documentary just to split it.
 */
export type VideoPoseBlock = { pose: Blob; firstFrame: number; frameCount: number; fps: number };
type Options = { fps: number; blockFrames?: number; maxBlockBytes?: number; expectedFrames?: number; signal?: AbortSignal };

const readBytes = 256 * 1024;
const maxFrameBytes = 64 * 1024;
const bodyHeader = /^# Frame: ([^\r\n]+?) - Body Keypoints[ \t]*\r?$/gm;
const prefix = new TextEncoder().encode("# Frame: ");

export async function* splitVideoPoseBlocks(source: Blob, {
  fps, blockFrames = 720, maxBlockBytes = 16 * 1024 * 1024, expectedFrames, signal,
}: Options): AsyncGenerator<VideoPoseBlock> {
  if (!source.size || !Number.isInteger(fps) || fps < 15 || fps > 60
    || !Number.isInteger(blockFrames) || blockFrames < 2 || blockFrames > 3600
    || !Number.isInteger(maxBlockBytes) || maxBlockBytes < maxFrameBytes || maxBlockBytes > 16 * 1024 * 1024
    || (expectedFrames !== undefined && (!Number.isInteger(expectedFrames) || expectedFrames < 2))) {
    throw new Error("Configuração inválida para dividir a pose do vídeo.");
  }
  let sourceFrame = 0, firstFrame = 0, count = 0;
  let blockStart = 0, frameStart = -1;
  let carry = new Uint8Array(0);
  const decoder = new TextDecoder("utf-8");
  let previousSequence: number | undefined;
  const frameCap = expectedFrames && expectedFrames % blockFrames === 1 && blockFrames > 2 ? blockFrames - 1 : blockFrames;
  const block = (end: number): VideoPoseBlock => {
    if (count < 2 || end <= blockStart || end - blockStart > maxBlockBytes) {
      throw new Error("Não foi possível formar um bloco de pose com pelo menos dois quadros.");
    }
    return { pose: source.slice(blockStart, end, "text/plain"), firstFrame, frameCount: count, fps };
  };
  for (let offset = 0; offset < source.size; offset += readBytes) {
    signal?.throwIfAborted();
    const bytes = new Uint8Array(await source.slice(offset, offset + readBytes).arrayBuffer());
    signal?.throwIfAborted();
    const input = new Uint8Array(carry.length + bytes.length);
    input.set(carry);
    input.set(bytes, carry.length);
    const base = offset - carry.length;
    const final = offset + bytes.length === source.size;
    const boundary = final ? input.length : input.lastIndexOf(10) + 1;
    carry = input.slice(boundary);
    if (carry.length > maxFrameBytes) throw new Error("A pose contém uma linha longa demais.");
    const complete = input.subarray(0, boundary);
    // Only ASCII header lines are decoded. Offset stays byte-exact even if
    // comments or line endings contain multibyte characters.
    for (let i = 0; i < complete.length;) {
      const next = complete.indexOf(10, i);
      const end = next < 0 ? complete.length : next;
      if (prefix.every((byte, index) => complete[i + index] === byte)) {
        const line = decoder.decode(complete.subarray(i, end));
        const match = [...line.matchAll(bodyHeader)][0];
        if (match) {
          const at = base + i;
          const seq = /^frame_(\d+)_keypoints\.json$/i.exec(match[1]);
          if (!seq) throw new Error("A pose temporizada contém um identificador de quadro inválido.");
          const value = Number(seq[1]);
          if (!Number.isSafeInteger(value) || (previousSequence !== undefined && value !== previousSequence + 1)) {
            throw new Error("A sequência da pose contém um quadro faltando ou duplicado.");
          }
          previousSequence = value;
          if (frameStart < 0) {
            if (sourceFrame === 0 && at !== 0) throw new Error("A pose não começa com um quadro corporal.");
            frameStart = at;
          } else {
            if (at - frameStart > maxFrameBytes) throw new Error("Quadro da pose excede o tamanho permitido.");
            if (count && (count >= frameCap || at - blockStart > maxBlockBytes)) {
              signal?.throwIfAborted();
              yield block(frameStart);
              blockStart = frameStart; firstFrame = sourceFrame - 1; count = 0;
            }
            count++;
            frameStart = at;
          }
          sourceFrame++;
        }
      }
      i = end + 1;
    }
  }
  if (frameStart < 0 || sourceFrame < 2 || (expectedFrames !== undefined && expectedFrames !== sourceFrame)) {
    throw new Error("A pose não contém a quantidade esperada de quadros.");
  }
  if (source.size - frameStart > maxFrameBytes) throw new Error("O último quadro excede o tamanho permitido.");
  if (count && (count >= frameCap || source.size - blockStart > maxBlockBytes)) {
    yield block(frameStart);
    blockStart = frameStart; firstFrame = sourceFrame - 1; count = 0;
  }
  count++;
  signal?.throwIfAborted();
  yield block(source.size);
}
