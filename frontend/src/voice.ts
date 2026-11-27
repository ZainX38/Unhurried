// Bot lines spoken with the browser's speechSynthesis, one after another.
// `speaking` is what mutes the caller's outgoing audio.

const WORDS_PER_SECOND = 2.5;
const FALLBACK_SLACK_MS = 2000;
// After resume(), how long to wait before checking that Chrome really carried on.
const RESUME_CHECK_MS = 300;
// After pause(), how long to wait before checking that the voice really stopped.
const PAUSE_CHECK_MS = 150;
// Rough speaking rate, used only to guess the sentence to restart from when no word positions came.
const CHARS_PER_SECOND = 14;

export class BotVoice {
  private pending = 0;
  private queue: Promise<void> = Promise.resolve();
  private generation = 0; // bumped by cancel(); queued lines from before are skipped
  private quietWaiters: Array<() => void> = [];
  private current: Line | null = null;
  private paused = false;

  constructor(private onSpeakingChange: (speaking: boolean) => void) {}

  get speaking(): boolean {
    return this.pending > 0;
  }

  say(line: string): void {
    const gen = this.generation;
    this.pending++;
    this.onSpeakingChange(true);
    this.queue = this.queue
      .then(() => (gen === this.generation ? this.speak(line) : undefined))
      .finally(() => this.finishOne());
  }

  /** Resolves once nothing is queued or being spoken. */
  whenQuiet(): Promise<void> {
    if (!this.speaking) return Promise.resolve();
    return new Promise((resolve) => this.quietWaiters.push(resolve));
  }

  /** Holds the current line where it is; queued lines wait until resume(). */
  pause(): void {
    if (this.paused) return;
    this.paused = true;
    this.current?.pause();
  }

  resume(): void {
    if (!this.paused) return;
    this.paused = false;
    this.current?.resume();
  }

  cancel(): void {
    this.generation++;
    this.paused = false;
    this.current?.drop();
    this.current = null;
    window.speechSynthesis.cancel();
  }

  private speak(text: string): Promise<void> {
    return new Promise((resolve) => {
      const line = new Line(text, () => {
        if (this.current === line) this.current = null;
        resolve();
      });
      this.current = line;
      if (!this.paused) line.start(); // otherwise resume() starts it
    });
  }

  private finishOne(): void {
    this.pending = Math.max(0, this.pending - 1);
    if (this.pending > 0) return;
    this.onSpeakingChange(false);
    const waiters = this.quietWaiters;
    this.quietWaiters = [];
    waiters.forEach((w) => w());
  }
}

/**
 * One bot line. Chrome's speechSynthesis is unreliable in three ways this handles:
 * - it sometimes never fires 'end': a fallback timer finishes the line;
 * - network voices (Chrome's "Google ..." voices) ignore pause(): the line is stopped instead,
 *   and resume() speaks it again from where it had got to;
 * - resume() sometimes leaves it stuck: the same restart.
 * "Where it had got to" is the last word boundary Chrome reported or, for voices that report
 * none, the start of the sentence it was most likely in.
 */
class Line {
  private started = false;
  private finished = false;
  private paused = false;
  private stopped = false; // pause() was ignored, so the line was cancelled; resume() restarts it
  private attempt = 0; // events from an earlier attempt are ignored
  private from = 0; // where the current attempt started in `text`
  private reachedChar = -1; // start of the last word spoken in this attempt, from 'boundary' events
  private spokenMs = 0; // time this attempt has been speaking, not counting pauses
  private speakingSince = 0;
  private timer: PausableTimer | null = null;

  constructor(
    private text: string,
    private onDone: () => void,
  ) {}

  start(): void {
    this.started = true;
    this.speakFrom(0);
  }

  pause(): void {
    if (!this.started || this.finished || this.paused) return;
    this.paused = true;
    this.spokenMs += performance.now() - this.speakingSince;
    this.timer?.pause();
    const s = window.speechSynthesis;
    s.pause();
    setTimeout(() => {
      if (this.finished || !this.paused || this.stopped) return;
      if (s.speaking && !s.paused) {
        // The voice ignored pause(): stop it now, carry on from the same place on resume().
        this.from = this.resumePoint();
        this.attempt++;
        this.stopped = true;
        s.cancel();
      }
    }, PAUSE_CHECK_MS);
  }

  resume(): void {
    if (this.finished) return;
    if (!this.started) return this.start();
    if (!this.paused) return;
    this.paused = false;
    if (this.stopped) {
      this.stopped = false;
      return this.speakFrom(this.from);
    }
    this.speakingSince = performance.now();
    this.timer?.resume();
    window.speechSynthesis.resume();
    setTimeout(() => {
      if (this.finished || this.paused || this.stopped) return;
      const s = window.speechSynthesis;
      if (s.paused || !s.speaking) this.speakFrom(this.resumePoint()); // Chrome didn't carry on
    }, RESUME_CHECK_MS);
  }

  /** Where to start speaking again: the last word reached, else the start of the likely sentence. */
  private resumePoint(): number {
    if (this.reachedChar >= 0) return this.reachedChar;
    const guess = this.from + Math.floor((this.spokenMs / 1000) * CHARS_PER_SECOND);
    return sentenceStart(this.text, Math.min(guess, this.text.length - 1), this.from);
  }

  /** Stops listening to this line's events; the caller cancels speechSynthesis itself. */
  drop(): void {
    this.attempt++;
    this.finished = true;
    this.timer?.clear();
  }

  private speakFrom(from: number): void {
    const id = ++this.attempt;
    this.from = from;
    this.reachedChar = -1;
    this.spokenMs = 0;
    this.speakingSince = performance.now();
    const rest = this.text.slice(from);
    if (id > 1) window.speechSynthesis.cancel(); // clears the stuck attempt; its events are now stale
    // Fallback if 'end' never comes: the rest's estimated length + 2 s. Paused with the line.
    this.timer?.clear();
    this.timer = new PausableTimer(estimateMs(rest), () => this.finish());

    const u = new SpeechSynthesisUtterance(rest);
    u.lang = "en-GB";
    u.onboundary = (e) => {
      if (id === this.attempt) this.reachedChar = from + e.charIndex;
    };
    u.onend = u.onerror = () => {
      if (id === this.attempt) this.finish();
    };
    window.speechSynthesis.resume(); // un-sticks Chrome if it was left paused
    window.speechSynthesis.speak(u);
  }

  private finish(): void {
    if (this.finished) return;
    this.finished = true;
    this.timer?.clear();
    this.onDone();
  }
}

/** Start of the sentence that contains `at`, never before `floor`. */
function sentenceStart(text: string, at: number, floor: number): number {
  for (let i = at - 1; i > floor; i--) {
    if (/[.?!]/.test(text[i - 1]) && /\s/.test(text[i])) return i + 1;
  }
  return floor;
}

function estimateMs(text: string): number {
  const words = text.trim().split(/\s+/).length;
  return (words / WORDS_PER_SECOND) * 1000 + FALLBACK_SLACK_MS;
}

class PausableTimer {
  private left: number;
  private since = 0;
  private id: ReturnType<typeof setTimeout> | null = null;

  constructor(
    ms: number,
    private fn: () => void,
  ) {
    this.left = ms;
    this.run();
  }

  pause(): void {
    if (this.id === null) return;
    clearTimeout(this.id);
    this.id = null;
    this.left -= performance.now() - this.since;
  }

  resume(): void {
    if (this.id === null) this.run();
  }

  clear(): void {
    if (this.id !== null) clearTimeout(this.id);
    this.id = null;
    this.left = Infinity;
  }

  private run(): void {
    if (this.left === Infinity) return;
    this.since = performance.now();
    this.id = setTimeout(this.fn, Math.max(0, this.left));
  }
}
