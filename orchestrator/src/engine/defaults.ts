/**
 * Default, production runtime implementations of the engine's infrastructure
 * ports. Tests substitute deterministic fakes (frozen clock, no-op sleep,
 * counting id generator).
 */

import type { Clock, IdGenerator } from "../ports/index.js";

export class SystemClock implements Clock {
  now(): string {
    return new Date().toISOString();
  }
  sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}

export class SequentialIds implements IdGenerator {
  private counter = 0;
  next(prefix: string): string {
    return `${prefix}_${Date.now()}_${this.counter++}`;
  }
}
