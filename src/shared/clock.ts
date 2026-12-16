export interface Clock {
  now(): Date;
  /** Whole seconds since the epoch, the unit the payment provider uses for event times. */
  seconds(): number;
}

export class SystemClock implements Clock {
  now(): Date {
    return new Date();
  }
  seconds(): number {
    return Math.floor(Date.now() / 1000);
  }
}

/** A clock that only moves when told to. Tests and the dev scenarios use it. */
export class FakeClock implements Clock {
  private ms: number;
  constructor(start: Date | string = '2026-03-02T03:00:00.000Z') {
    this.ms = new Date(start).getTime();
  }
  now(): Date {
    return new Date(this.ms);
  }
  seconds(): number {
    return Math.floor(this.ms / 1000);
  }
  tick(ms: number): void {
    this.ms += ms;
  }
}
