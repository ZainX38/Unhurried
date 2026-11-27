"""Patient endpointer: like Baseline, but how long it waits depends on the words.

- COMPLETE answer (e.g. 8/8 digits): end after complete_ms, all bonuses dropped.
- INCOMPLETE answer (e.g. 4/8 digits): never end on silence; prompt once at 6 s.
- UNSURE (free text, no transcript): base_ms plus bonuses for recent stammering,
  capped at CEILING_MS.

Word rules live only in completeness(); this class only decides how patient to be.
Disfluency here only ever makes the system MORE patient. It is never a risk signal.
"""

from unhurried.endpointer.types import Action, Decision
from unhurried.endpointer.completeness import DIGIT_WORDS, Status, completeness

PROMPT_MS = 6000              # incomplete answer this long in silence -> gentle prompt
CEILING_MS = 5000             # patience never grows beyond this
REPETITION_BONUS_MS = 1000    # extra patience after a repetition ("my my", "m-m-my")
REPETITION_WINDOW_MS = 8000   # how long that bonus lasts after the repetition was heard
CALL_MEMORY_BONUS_MS = 500    # extra patience in later turns if the caller stammered earlier

# Slots with a fixed format: speech with no words yet means the answer hasn't started.
FORMATTED_SLOTS = {"account_number", "date_of_birth"}


def is_restart(word: str) -> bool:
    '''A hyphenated restart if an earlier piece starts the final piece.
    "m-m-my", "i-it's" and "4-4-4521" are restarts; "well-known" and "t-shirt" are not.'''

    pieces = word.split("-")
    last = pieces[-1]
    return bool(last) and any(p and last.startswith(p) for p in pieces[:-1])


def is_digit_word(word: str) -> bool:
    # Double digits dont count as stammer
    return word in DIGIT_WORDS or word.isdigit()


def count_repetitions(transcript: str) -> int:
    '''Counts repetitions and restarts to see how much bonus to award'''

    words = transcript.lower().split()  # Text --> list of words ["my", "my", "account", "m-m-number"]

    # Pairs each word with the next one
    # Pair each word with the word after it:
    # ["my", "my", "account"] -> ("my", "my"), ("my", "account")
    pairs = zip(words, words[1:])

    repeats = 0
    for current_word, next_word in pairs:
        same_word = current_word == next_word
        # Doubled digits ("eight eight") are normal in account numbers, not a stammer
        is_digit = is_digit_word(current_word)

        if same_word and not is_digit:
            repeats += 1

    restarts = sum(1 for w in words if is_restart(w))
    return repeats + restarts


class Patient:
    def __init__(self, base_ms: int = 700, complete_ms: int = 700) -> None:
        if base_ms <= 0 or complete_ms <= 0:
            raise ValueError("base_ms and complete_ms must be positive")
        # Settings: never change during a call.
        self.base_ms = base_ms
        self.complete_ms = complete_ms
        # Call memory: kept across turns. Only set from real evidence (a repetition).
        self.stammered_this_call = False
        # Turn state.
        self.reset("")

    def reset(self, expected_slot: str) -> None:
        """Start a new turn: store the slot, clear turn state, KEEP call memory."""
        # Before wiping the turn, it checks if there was a repetition in the turn that just finished 
        # and counts for the rest of the call
        if getattr(self, "repeated_this_turn", False):
            self.stammered_this_call = True

        # TURN STATES (wiped by reset())
        self.expected_slot = expected_slot
        self.heard_speech = False
        self.silence_ms = 0
        self.turn_ms = 0                     # time since the turn started
        self.repetitions_seen = 0            # highest repetition count seen so far
        self.last_repetition_ms: int | None = None
        self.repeated_this_turn = False      # chechsk if there was any repetition in this turn
        self.prompted = False                # PROMPT only once per turn
        self.end_reason: str | None = None   # END is sticky until reset()

    def step(self, is_speech: bool, frame_ms: int, transcript: str | None) -> Decision:
        self.turn_ms += frame_ms

        # Once the turn has ended, every later call returns END again until reset()
        if self.end_reason is not None:
            return Decision(Action.END, f"already ended: {self.end_reason}")

        # Watch for NEW repetitions on every frame. The transcript is cumulative, so
        # only an increase in the count starts the window again
        if transcript is not None:
            reps = count_repetitions(transcript)
            if reps > self.repetitions_seen:
                self.repetitions_seen = reps
                self.last_repetition_ms = self.turn_ms  # Note when it happened for the 8s bonus
                self.repeated_this_turn = True

        # 1. Speech: the caller is talking, so restart the silence count.
        if is_speech:
            self.heard_speech = True
            self.silence_ms = 0
            return Decision(Action.CONTINUE, "speech")

        # 2. Silence before the caller has said anything: don't time it.
        if not self.heard_speech:
            return Decision(Action.CONTINUE, "no speech yet")

        # Time only moves forward through the frame length passed in. So I can replay 
        # thousands of frames faster than real time in my evaluation
        self.silence_ms += frame_ms

        # 3. Silence after speech: what the words mean for the question asked and gets one of
        if transcript is None:
            status, clue = Status.UNSURE, "no transcript (timing only)"

        elif transcript.strip() == "" and self.expected_slot in FORMATTED_SLOTS:
            status, clue = Status.INCOMPLETE, "speech heard, no words yet"

        else:
            status, clue = completeness(transcript, self.expected_slot)

        # d. Incomplete: never end on silence. Prompt once, then keep listening.
        # it prompts the user at 6s of silence
        if status is Status.INCOMPLETE:
            if self.silence_ms >= PROMPT_MS and not self.prompted:
                self.prompted = True
                return Decision(Action.PROMPT, f"still incomplete after {PROMPT_MS // 1000} s: {clue}")
            return Decision(Action.CONTINUE, f"silence {self.silence_ms}ms, incomplete: {clue}")

        # e./f. Decided how patient to be.
        # COMPLETE: 700ms with no bonuses
        if status is Status.COMPLETE:
            patience = self.complete_ms
            clue = f"complete: {clue}"

        # UNSURE starts at 700ms and adds bonuses
        # +1000 if a repetition appeared in last 8s
        # +500 is user stammered in an earlier turn
        # capped at 5000    
        else:
            patience, bonuses = self.base_ms, []
            if self.last_repetition_ms is not None and self.turn_ms - self.last_repetition_ms <= REPETITION_WINDOW_MS:
                patience += REPETITION_BONUS_MS
                bonuses.append(f"+{REPETITION_BONUS_MS} repetition")
            if self.stammered_this_call:
                patience += CALL_MEMORY_BONUS_MS
                bonuses.append(f"+{CALL_MEMORY_BONUS_MS} stammered earlier in call")
            if patience > CEILING_MS:
                patience = CEILING_MS
                bonuses.append(f"capped at {CEILING_MS}")
            clue = f"unsure: {clue}" + (f" ({', '.join(bonuses)})" if bonuses else "")

        # g. Compare silence with patience and if lasted as long as patience, save reason and return END
        if self.silence_ms >= patience:
            self.end_reason = f"silence {self.silence_ms}ms >= patience {patience}ms: {clue}"
            return Decision(Action.END, self.end_reason)
        return Decision(Action.CONTINUE, f"silence {self.silence_ms}ms < patience {patience}ms: {clue}")