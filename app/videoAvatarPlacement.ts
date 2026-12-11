export type AvatarPlacement = { x: number; y: number; size: number };

export const DEFAULT_AVATAR_PLACEMENT: AvatarPlacement = { x: .018, y: .027, size: .34 };

/** Use display dimensions (after rotation), with independent long/short edge limits. */
export function fitVideoFrame(width: number, height: number, maxLongEdge = 1920, maxShortEdge = 1080) {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width < 2 || height < 2) {
    throw new Error("Não foi possível identificar as dimensões do vídeo.");
  }
  const scale = Math.min(1, maxLongEdge / Math.max(width, height), maxShortEdge / Math.min(width, height));
  const even = (edge: number) => Math.max(2, Math.floor(edge * scale / 2) * 2);
  return [even(width), even(height)] as const;
}

export function avatarPlacementBox(placement: AvatarPlacement, width: number, height: number) {
  const size = Math.min(1, Math.max(.12, placement.size)) * Math.min(width, height);
  return {
    size,
    x: Math.min(width - size, Math.max(0, placement.x * width)),
    y: Math.min(height - size, Math.max(0, placement.y * height)),
  };
}
