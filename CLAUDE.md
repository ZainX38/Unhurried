## Project

Unhurried is a phone line that doesn't cut off callers who stammer. Built for the Hiya Voice AI Challenge (Accessibility track).
Current work: adding Jev (TypeSafe AI's turn-end model) to cut reason-slot cut-offs, on a feature branch.

## Who writes what (important)

- **You write all the code**, including the core logic (`endpointer/`, `completeness.py`, `eval/metrics.py`, `dialogue.py`, `cleanup.py`) and the plumbing.
- **I decide what the tests check.** Write the tests first, show them to me, and wait. I commit them before you implement.
- **Committed tests are append-only.** Never change, delete or skip an existing test to make code pass. If a test looks wrong, stop and tell me why.
- Plan first: explain files, functions, inputs and outputs before any code. After writing code, give a short walkthrough.
- Keep answers short: bullet points, no long preambles.
- Never edit `NOTES.md` or `ai.md`. I write those myself.

## Stack

- Python 3.12, uv, FastAPI + WebSockets, pytest
- VAD: energy VAD (Silero optional). STT: Vosk `vosk-model-small-en-us-0.15` (offline, in `models/`, git-ignored)
- Frontend: React + TypeScript + Vite, browser mic at 16 kHz mono PCM16, browser speechSynthesis
- Jev (TypeSafe AI) is the only external model. It may only add patience: it never ends a turn or shortens a wait, and the system must work fully without it (no key or no network = today's behaviour).
- The Jev key is in the `JEV_API_KEY` environment variable. Read it with `os.environ`. Never open `.env` or print the key.
- No other API keys or LLMs in the decision path.

## Jev API

- `POST https://api.typesafe.ai/v1/systemone`, header `Authorization: Bearer <JEV_API_KEY>`, model `jev-latest`.
- Request: `state` (the transcript) and `questions`. Use one question, `finished`, of type `noul` (TypeSafe's yes/no type; the Vercel SDK calls it `boolean`), asking "Has the caller finished their answer?".
- The reply gives a probability for each question. Exact response field names are not confirmed yet: check them with one real call (show the response shape only, never the key) before writing the parser.
- Tests never call the real API: fake the network layer.

## Commands

- Tests: `uv run pytest`
- Download the Vosk model: `uv run python -m eval.download_model`
- Build test clips: `uv run python -m eval.make_data`
- Full evaluation: `uv run python -m eval.sweep --stt vosk`
- One run: `uv run python -m eval.run --endpointer patient --stt vosk`
- Live demo, terminal 1 (backend): `uv run uvicorn unhurried.server:app --port 8000`
- Live demo, terminal 2 (frontend): `cd frontend && npm install && npm run dev`, then open http://localhost:5173 in Chrome (Vite proxies `/ws` to :8000)
- Frontend typecheck/build: `cd frontend && npm run build`

## Rules of the domain

- Audio frames are 32 ms (512 samples at 16 kHz, mono, int16).
- Endpointers are pure: no audio, network, file or clock code. Interface: `step(is_speech, frame_ms, transcript) -> Decision` and `reset(expected_slot)`.
- Jev is called only from `session.py`. Its verdict reaches the endpointer as plain data (an optional argument), never as a network call.
- `transcript=None` means "no STT available" (timing only); `""` means "STT running, nothing heard yet". Don't mix them up.
- Vosk transcript = finished segments + current partial. A Vosk segment end never ends a turn.
- The endpointer never hangs up on silence: INCOMPLETE answers get a PROMPT at 6 s and keep listening. Patience ceiling 5 s.
- Completeness counts digits but never deletes them. Cleanup never collapses repeated digits; the read-back resolves them.
- Disfluency must never feed any fraud, risk or scoring logic. Send Jev only the transcript.
- Don't add word rules just to fix a specific clip. A rule must hold as a general principle.

## Git

- Work on the feature branch only. Never commit to, merge into or check out `main`. Never push.

## Checks before saying a task is done

- `uv run pytest` is green, and pytest makes no network calls (use the fake Jev client).
- Any change to the harness or data: the Baseline outputs (`eval/results/sweep.md`, `sweep_clips.csv`) must stay byte-identical (`git diff --exit-code`).
- Fluent callers must not get slower: fluent median ≤ 900 ms.
- Report results honestly. Never hide misses, no-END clips or Jev fallbacks.

## Tests (interview time limit)

- Per ticket, write the smallest set that proves it: about 6–8 tests, not every variation.
- Always include these four:
  1. Core behaviour: the main thing the ticket adds works.
  2. Safety: the turn never ends sooner than without the change, checked on every slot (one parametrised test).
  3. Scope: no effect where it shouldn't apply (other slots, None/empty transcript).
  4. Fallback: on failure or no key, behaviour is exactly today's.
- Use parametrize to cover several cases in one test instead of near-duplicate tests.
- List further tests as "would add" in one line each; don't write them unless I ask.

## Out of scope (don't build unless I ask)

Barge-in, SEP-28k evaluation (ticket 10), business dashboard, other LLM features, Piper TTS.

## Tickets (after a grill)

- Vertical slices only: each ticket works end to end and can be demoed on its own.
- Ticket 1 is the thinnest happy path. Then failures, then edge cases/races, then eval. Docs go in the ticket that needs them.
- Each ticket: title, blocked by, delivers (2–4 bullets), tests (what proves it), done when.
- Include the decisions from the grill and nothing that wasn't decided.
- Ticket 1 includes the safety test ("never ends sooner", every slot) and a basic timeout, so the live demo can't hang.
- No new dependencies unless I approve them.