import { randomUUID } from "node:crypto";
import type { Clock, IdFactory } from "./types.ts";

export const systemClock: Clock = {
  now: () => new Date().toISOString(),
};

export const randomIds: IdFactory = {
  next(prefix: string) {
    return `${prefix}_${randomUUID()}`;
  },
};

export function fixedIds(values: string[]): IdFactory {
  let index = 0;
  return {
    next(prefix: string) {
      const value = values[index++];
      if (!value) throw new Error(`No fixed id remaining for ${prefix}`);
      return value;
    },
  };
}
