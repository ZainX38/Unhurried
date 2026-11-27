// Pause for the whole Call. While paused no audio frames are sent, and the endpointer has no
// clock of its own, so no time passes on the line. Anything that paces itself with timers
// (the sample caller) waits on the gate and shifts its schedule by the time spent paused.

export class PauseGate {
  private isPaused = false;
  private waiters: Array<() => void> = [];

  get paused(): boolean {
    return this.isPaused;
  }

  pause(): void {
    this.isPaused = true;
  }

  resume(): void {
    this.isPaused = false;
    const waiters = this.waiters;
    this.waiters = [];
    waiters.forEach((w) => w());
  }

  /** Resolves at once when not paused, otherwise on resume or abort. Returns the ms spent waiting. */
  async held(signal: AbortSignal): Promise<number> {
    if (!this.isPaused || signal.aborted) return 0;
    const t0 = performance.now();
    await new Promise<void>((resolve) => {
      this.waiters.push(resolve);
      signal.addEventListener("abort", () => resolve(), { once: true });
    });
    return performance.now() - t0;
  }
}
