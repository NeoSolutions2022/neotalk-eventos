// Some browsers play legacy WebM/Vorbis through Web Audio but expose no
// equivalent WebCodecs decoder. Keep that fallback bounded.
export async function decodeBrowserAudio(input: Blob, sampleRate: number, signal: AbortSignal) {
  if (input.size > 100 * 1024 * 1024 || typeof OfflineAudioContext !== "function") {
    throw new Error("Este navegador não consegue converter a faixa de áudio deste arquivo. Tente outro navegador ou converta para MP4.");
  }
  signal.throwIfAborted();
  const data = await input.arrayBuffer();
  signal.throwIfAborted();
  try {
    const audio = await new OfflineAudioContext(1, 1, sampleRate).decodeAudioData(data);
    signal.throwIfAborted();
    if (!audio.length || audio.duration > 721 || audio.numberOfChannels > 8) throw new Error("Faixa de áudio fora dos limites.");
    return audio;
  } catch (error) {
    signal.throwIfAborted();
    throw new Error("O navegador não conseguiu ler a faixa de áudio deste vídeo.", { cause: error });
  }
}
