// The original velocities are in pixels per 60 Hz frame. Limit catch-up
// after a background tab resumes to avoid teleporting through projectiles.
export function altarFrameScale(elapsedMs: number): number {
  return Math.min(3, Math.max(0, elapsedMs * 60 / 1000));
}

export function retreatCost(maxHp: number): number {
  return Math.max(10, Math.floor(maxHp * 0.3));
}

export const NO_PHASE_TWO_TURNS =
  'Your answer was correct, but you used your last turn. The foe still has a second phase.';
