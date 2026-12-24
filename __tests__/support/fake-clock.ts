// Injectable clock, so tests never depend on Date.now.

import { Clock } from '@/lib/memory/types';

export class FakeClock implements Clock {
  private t: number;
  constructor(start = 1_000) {
    this.t = start;
  }
  now(): number {
    return this.t;
  }
  advance(ms: number): void {
    this.t += ms;
  }
  set(ms: number): void {
    this.t = ms;
  }
}
