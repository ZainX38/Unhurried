import { useEffect, useReducer, useRef, useState } from "react";
import { openCall, type Call, type Decision, type Mode, type ServerEvent } from "./call";
import { BotVoice } from "./voice";
import { SAMPLE_SCRIPT, loadScript, runSampleCaller, type LoadedTurn } from "./sampleCaller";
import { Keypad } from "./Keypad";
import { startMic } from "./mic";
import { PauseGate } from "./pause";

// Keep the mic muted this long after the bot stops, for the speaker tail and room echo.
const MUTE_TAIL_MS = 300;

type Source = "sample" | "mic";

interface View {
  inCall: boolean;
  status: string;
  transcript: string; // raw: what the endpointer reads
  clean: string; // cleaned: what the caller meant
  now: Decision | null; // the latest decision (one per 32 ms frame)
  lastStop: Decision | null; // the latest END or PROMPT, which only lasts one frame in `now`
  botLines: string[];
  state: string;
  expectedSlot: string;
  slots: Record<string, string>;
  turnLabel: string | null;
}

const EMPTY: View = {
  inCall: false, status: "", transcript: "", clean: "", now: null, lastStop: null,
  botLines: [], state: "", expectedSlot: "", slots: {}, turnLabel: null,
};

type Msg =
  | { kind: "start"; status: string }
  | { kind: "end"; status: string }
  | { kind: "event"; e: ServerEvent }
  | { kind: "turn"; label: string | null };

function reduce(v: View, m: Msg): View {
  switch (m.kind) {
    case "start":
      return { ...EMPTY, inCall: true, status: m.status };
    case "end":
      return { ...v, inCall: false, status: m.status, turnLabel: null };
    case "turn":
      return { ...v, turnLabel: m.label };
    case "event": {
      const e = m.e;
      if (e.type === "transcript") return { ...v, transcript: e.text, clean: e.clean };
      if (e.type === "bot") return { ...v, botLines: [...v.botLines, e.line] };
      if (e.type === "state")
        return {
          ...v, state: e.state, expectedSlot: e.expected_slot, slots: e.slots, transcript: "", clean: "",
          status: e.state === "DONE" ? "Call finished." : v.status,
        };
      const d: Decision = { action: e.action, reason: e.reason, t_ms: e.t_ms };
      return { ...v, now: d, lastStop: d.action === "CONTINUE" ? v.lastStop : d };
    }
  }
}

const MODE_LABEL: Record<Mode, string> = { baseline: "Baseline", patient: "Unhurried" };
const MODE_HINT: Record<Mode, string> = {
  baseline: "Ends your turn after 0.7 s of silence, like most voice bots.",
  patient: "Waits through pauses until your answer is complete.",
};
const ACTION_LABEL = { CONTINUE: "Listening", END: "Turn ended", PROMPT: "Still listening" } as const;
const secs = (ms: number) => `${(ms / 1000).toFixed(1)} s`;

interface SilenceBar {
  share: number; // silence as a share of the limit, 0..1
  silenceMs: number;
  limitMs: number;
  limitName: "patience" | "cut-off";
}

// Read from the reason the panel already shows ("silence 400ms < patience 1700ms",
// or Baseline's "silence 400ms < 700ms"). null hides the bar.
function silenceBar(reason: string): SilenceBar | null {
  const m = /silence (\d+)ms [<>]=? (patience )?(\d+)ms/.exec(reason);
  if (!m || Number(m[3]) <= 0) return null;
  const silenceMs = Number(m[1]);
  const limitMs = Number(m[3]);
  return {
    share: Math.min(1, silenceMs / limitMs),
    silenceMs,
    limitMs,
    limitName: m[2] ? "patience" : "cut-off",
  };
}

const PauseIcon = () => (
  <svg className="icon" viewBox="0 0 16 16" aria-hidden="true">
    <rect x="3" y="2" width="3.5" height="12" rx="1" />
    <rect x="9.5" y="2" width="3.5" height="12" rx="1" />
  </svg>
);
const PlayIcon = () => (
  <svg className="icon" viewBox="0 0 16 16" aria-hidden="true">
    <path d="M4 2.5v11a.8.8 0 0 0 1.2.7l9-5.5a.8.8 0 0 0 0-1.4l-9-5.5A.8.8 0 0 0 4 2.5z" />
  </svg>
);

export default function App() {
  const [mode, setMode] = useState<Mode>("baseline");
  const [source, setSource] = useState<Source>("sample");
  const [view, dispatch] = useReducer(reduce, EMPTY);
  const [botSpeaking, setBotSpeaking] = useState(false);
  const [script, setScript] = useState<LoadedTurn[] | null>(null);
  const [paused, setPaused] = useState(false);

  // Live objects of the current Call; refs because the sample caller reads them as it runs.
  const call = useRef<Call | null>(null);
  const gate = useRef<PauseGate | null>(null);
  const voice = useRef<BotVoice | null>(null);
  const audio = useRef<AudioContext | null>(null);
  const abort = useRef<AbortController | null>(null);
  const states = useRef(0);
  const done = useRef(false);
  const stopMic = useRef<(() => void) | null>(null);
  const quietSince = useRef(0); // when the bot last stopped speaking

  useEffect(() => {
    loadScript(SAMPLE_SCRIPT).then(setScript, (err: Error) =>
      dispatch({ kind: "end", status: err.message }),
    );
    return () => tearDown();
  }, []);

  function tearDown() {
    stopMic.current?.();
    stopMic.current = null;
    abort.current?.abort();
    voice.current?.cancel();
    call.current?.close();
    void audio.current?.close();
    call.current = voice.current = audio.current = abort.current = gate.current = null;
    setBotSpeaking(false);
    setPaused(false);
  }

  // Pause stops everything the line could hear: frames (gate), the sample's playback and the
  // mic worklet (AudioContext), and the bot's voice. No frames means no time passes on the line.
  function setPause(on: boolean) {
    const g = gate.current;
    if (!g || g.paused === on) return;
    if (on) {
      g.pause();
      voice.current?.pause();
      void audio.current?.suspend();
    } else {
      void audio.current?.resume();
      voice.current?.resume();
      g.resume();
    }
    setPaused(on);
  }
  const togglePause = useRef(() => {});
  togglePause.current = () => setPause(!gate.current?.paused);

  // Space pauses or resumes, unless focus is on a control that already uses Space.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.code !== "Space" || e.repeat || e.ctrlKey || e.metaKey || e.altKey) return;
      const t = e.target as Element | null;
      if (t?.closest("button, input, select, textarea, a[href], [tabindex], [contenteditable]")) return;
      if (!gate.current) return;
      e.preventDefault();
      togglePause.current();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  function hangUp(status = "Call ended.") {
    tearDown();
    dispatch({ kind: "end", status });
  }

  async function startCall(m: Mode, s: Source) {
    tearDown();
    if (s === "sample" && !script) return;
    states.current = 0;
    done.current = false;
    dispatch({ kind: "start", status: `Calling Northwind Energy (${MODE_LABEL[m]})…` });

    // Created here, inside the click, so the browser allows sound.
    const ctx = new AudioContext();
    const v = new BotVoice((speaking) => {
      setBotSpeaking(speaking);
      if (!speaking) quietSince.current = performance.now();
    });
    const ac = new AbortController();
    const g = new PauseGate();
    const c = openCall(
      m,
      (e) => {
        if (e.type === "bot") v.say(e.line);
        if (e.type === "state") {
          states.current++;
          if (e.state === "DONE") done.current = true;
        }
        dispatch({ kind: "event", e });
      },
      (why) => hangUp(why),
    );
    audio.current = ctx;
    voice.current = v;
    abort.current = ac;
    call.current = c;
    gate.current = g;

    try {
      await c.ready;
    } catch (err) {
      hangUp((err as Error).message);
      return;
    }
    if (s === "mic") {
      // Frames are dropped (not sent) while the bot speaks, so its voice can't become a Turn.
      const muted = () => v.speaking || performance.now() - quietSince.current < MUTE_TAIL_MS;
      try {
        const stop = await startMic(ctx, (f) => {
          if (!muted() && !g.paused) c.sendPcm(f);
        });
        if (ac.signal.aborted) stop(); // hung up while the permission prompt was open
        else stopMic.current = stop;
      } catch (err) {
        hangUp(`Microphone unavailable: ${(err as Error).message}`);
      }
      return;
    }
    if (s === "sample" && script) {
      await runSampleCaller(script, {
        sendPcm: (f) => {
          if (!g.paused) c.sendPcm(f);
        },
        gate: g,
        stateCount: () => states.current,
        done: () => done.current,
        botQuiet: () => v.whenQuiet(),
        onTurn: (label) => dispatch({ kind: "turn", label }),
        audio: ctx,
        signal: ac.signal,
      });
      if (!ac.signal.aborted)
        dispatch({
          kind: "turn",
          label: done.current ? null : "Sample caller finished; the call didn't reach the end.",
        });
    }
  }

  function chooseMode(m: Mode) {
    setMode(m);
    if (view.inCall) void startCall(m, source); // the toggle reconnects: same caller, new line
  }

  const now = view.now;
  const stop = view.lastStop;
  const bar = now ? silenceBar(now.reason) : null;

  return (
    <div className="app">
      <header className="topbar">
        <h1 className="brand">
          <svg className="mark" viewBox="0 0 16 16" aria-hidden="true">
            <path d="M2 8h1.5M5.5 5.5v5M9 3v10M12.5 6v4" />
          </svg>
          Unhurried
        </h1>
      </header>

      {/* DOM order = reading and Tab order on one column (Line, Call, Why, Northwind, Keypad).
          Wider screens place the same sections in columns with grid areas. */}
      <main className="layout">
        <fieldset className="panel line-panel">
          <legend className="label">Line</legend>
          <div className="choices">
            {(["baseline", "patient"] as Mode[]).map((m) => (
              <label key={m} className="choice">
                <input
                  type="radio"
                  name="mode"
                  value={m}
                  checked={mode === m}
                  onChange={() => chooseMode(m)}
                />
                <span className="choice-name">{MODE_LABEL[m]}</span>
                <span className="choice-hint">{MODE_HINT[m]}</span>
              </label>
            ))}
          </div>
        </fieldset>

        <section className="panel call-panel" aria-label="Call">
          {view.inCall ? (
            <div className="call-actions">
              <button
                className={paused ? "btn pause resume" : "btn pause"}
                onClick={() => setPause(!paused)}
                aria-keyshortcuts="Space"
              >
                {paused ? <PlayIcon /> : <PauseIcon />}
                {paused ? "Resume" : "Pause"}
                <kbd>Space</kbd>
              </button>
              <button className="btn hangup" onClick={() => hangUp()}>
                Hang up
              </button>
            </div>
          ) : (
            <button
              className="btn call"
              onClick={() => void startCall(mode, source)}
              disabled={source === "sample" && !script}
            >
              Call Northwind Energy
            </button>
          )}
          <fieldset className="source">
            <legend className="sr-only">Caller</legend>
            <label>
              <input
                type="radio"
                name="source"
                checked={source === "sample"}
                onChange={() => setSource("sample")}
                disabled={view.inCall}
              />
              <span>Sample caller, with a stammer</span>
            </label>
            <label>
              <input
                type="radio"
                name="source"
                checked={source === "mic"}
                onChange={() => setSource("mic")}
                disabled={view.inCall}
              />
              <span>My microphone (headphones)</span>
            </label>
          </fieldset>
          <p className="status" role="status">
            {paused ? (
              "Paused. Nothing is sent to the line, so no time passes."
            ) : (
              <>
                {view.status}
                {view.turnLabel && <> · {view.turnLabel}</>}
              </>
            )}
          </p>
        </section>

        <section className="panel why" aria-labelledby="why-h">
          <div className="why-head">
            <h2 id="why-h">Why it's waiting</h2>
            {paused && <span className="paused-chip">Paused</span>}
          </div>
          <div className="live">
            {now ? (
              <>
                <p className={`action tone-${now.action.toLowerCase()}`}>{ACTION_LABEL[now.action]}</p>
                <p className="reason mono">{now.reason}</p>
                {bar && (
                  <div className="meter" aria-hidden="true">
                    <div className="track">
                      <div
                        className={now.action === "END" ? "fill fill-end" : "fill"}
                        style={{ width: `${bar.share * 100}%` }}
                      />
                    </div>
                    <div className="meter-legend mono">
                      <span>{secs(bar.silenceMs)} silence</span>
                      <span>
                        {secs(bar.limitMs)} {bar.limitName}
                      </span>
                    </div>
                  </div>
                )}
                {botSpeaking && <p className="muted-note">Bot speaking, caller audio muted</p>}
              </>
            ) : (
              <p className="empty">Start a call to see each decision and why.</p>
            )}
          </div>
          <div className="last-stop">
            {stop ? (
              <>
                <p className={`stop-head tone-${stop.action.toLowerCase()}`}>
                  Last {stop.action === "END" ? "turn end" : "prompt"} at {secs(stop.t_ms)}
                </p>
                <p className="stop-reason mono">{stop.reason}</p>
              </>
            ) : (
              <p className="stop-head empty">No turn end or prompt yet.</p>
            )}
          </div>

          <dl className="heard" aria-label="Heard">
            <div>
              <dt className="label">Heard, raw</dt>
              <dd className="transcript raw mono">{view.transcript || "…"}</dd>
            </div>
            <div>
              <dt className="label">Heard, clean</dt>
              <dd className="transcript">{view.clean || "…"}</dd>
            </div>
          </dl>
          {Object.keys(view.slots).length > 0 && (
            <dl className="slots">
              {Object.entries(view.slots).map(([k, val]) => (
                <div key={k}>
                  <dt>{k.replace(/_/g, " ")}</dt>
                  <dd className="mono">{val}</dd>
                </div>
              ))}
            </dl>
          )}
        </section>

        <section className="panel bot-panel" aria-labelledby="bot-h">
          <h2 id="bot-h" className="label">Northwind Energy</h2>
          {/* column-reverse keeps the scroll pinned to the newest line, no script needed */}
          <div className="bot-scroll" tabIndex={0} aria-labelledby="bot-h">
            {view.botLines.length === 0 && <p className="empty">The bot's lines appear here.</p>}
            <ol className="bot-lines" aria-live="polite">
              {view.botLines.map((line, i) => (
                <li key={i}>{line}</li>
              ))}
            </ol>
          </div>
        </section>

        <Keypad disabled={!view.inCall} onSend={(d) => call.current?.sendKeypad(d)} />
      </main>
    </div>
  );
}
