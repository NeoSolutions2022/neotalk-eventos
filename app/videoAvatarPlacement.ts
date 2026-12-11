export type AvatarPlacement = { x: number; y: number; size: number };

export const DEFAULT_AVATAR_PLACEMENT: AvatarPlacement = { x: .018, y: .027, size: .34 };

export function avatarPlacementBox(placement: AvatarPlacement, width: number, height: number) {
  const size = Math.min(1, Math.max(.12, placement.size)) * Math.min(width, height);
  return {
    size,
    x: Math.min(width - size, Math.max(0, placement.x * width)),
    y: Math.min(height - size, Math.max(0, placement.y * height)),
  };
}
