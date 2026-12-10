export interface Clock { now(): string }

export const systemClock: Clock = {
  now: () => new Date().toISOString(),
};

/** One day in milliseconds. */
export const DAY_MS = 86_400_000;
