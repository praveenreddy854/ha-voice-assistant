# Voice and TV reliability

## TV typing and short searches

Known Apple TV and Samsung directional commands go directly to Home Assistant,
without translating each press through a language model. Typing sends one ordered
batch per character and verifies the completed field with a screenshot. It no
longer waits for a screenshot and vision-model suggestion check after each word.
Pause and cancellation checkpoints remain between character batches. If a batch
fails, inspect the field and cursor before retrying; some keys may have executed.

`TV_REMOTE_KEY_DELAY_MS` in the service defaults to `0`. This explicitly overrides
Home Assistant's default 400 ms delay, which the Apple TV integration applies
after every key, including repeated navigation keys. If a particular device misses
rapid key presses, set a small positive value and restart the service.
See the [HA remote defaults](https://github.com/home-assistant/core/blob/dev/homeassistant/components/remote/__init__.py)
and [Apple TV command implementation](https://github.com/home-assistant/core/blob/dev/homeassistant/components/apple_tv/remote.py).

The TV agent is instructed to use the fewest words preserving the request:
"Play latest telugu songs" → `latest telugu songs`. It must not add "music video",
"official", or "HD" unless requested. Exact titles, artists, languages, dates,
and requested qualifiers remain meaningful. Query choice is still model-driven.

## Microphone lifecycle

Wake-word listening uses the native browser speech-recognition lifecycle. Clearing
the displayed transcript does not abort or restart recognition. A `start` event
confirms listening; unexpected `end`, network, and capture errors trigger a fresh
recognizer with backoff capped at 30 seconds. Permission denial is shown in the UI
and requires explicitly starting again after access is restored.

A five-second health check recovers missing start/end events and renews
recognizers after 60 seconds without recognized text, or five minutes in any case.
Speech in progress defers renewal by at most 15 and 60 seconds respectively.
`no-speech` errors restart after 500 ms without growing the backoff. Returning from
sleep, restoring the page, or regaining network connectivity also checks recovery.
Stopping a recognizer waits at most one second for the browser's `end` event.
Generation checks prevent late callbacks, socket events, and microphone streams
from restarting a stopped or replaced interaction.

The command microphone retains its 30-second cap. Expiry stops audio input but
keeps the connection open while delegated reasoning, Specialist jobs, and the
spoken reply finish. The browser waits for queued playback before returning to
wake-word detection; the explicit Stop button still silences playback immediately.
A failed socket or a 15-second
session-setup timeout resolves the current turn so wake-word detection can resume.
Only wake-word recognition is renewed during idle time; the command audio service
is not kept streaming.

While the assistant is enabled, visible pages request a screen wake lock where
supported and release it on Stop. Browsers can still suspend hidden/discarded tabs
or deny wake locks, and the app cannot listen while the OS is asleep. Recovery
runs when execution resumes. See [speech-recognition end events](https://developer.mozilla.org/en-US/docs/Web/API/SpeechRecognition/end_event)
and [screen wake locks](https://developer.mozilla.org/en-US/docs/Web/API/Screen_Wake_Lock_API).

Automated coverage simulates eight hours of idle recognition, permission/network
failures, missing browser events, Stop races, late media streams, and dropped
sockets. Playwright covers the real React UI with mocked speech and backend APIs.
These checks do not substitute for a physical microphone/TV soak test.

## Speech playback and interruption

A command captured alongside the wake phrase opens the command microphone before
submitting the captured text. The microphone remains available during speech
playback within the original 30-second window. Expiry stops input while accepted
work and the spoken reply continue.

The GPT Live proxy sends the browser `response_done` after 2.5 seconds without
new audible output or transcript fragments. GPT Live keeps streaming near-silent
audio between replies and while muted, so silent packets never start or extend a
reply; pauses inside one are still forwarded, along with about 0.3 seconds of
quiet audio immediately before its first sound. After the microphone deadline, an
idle turn waits one more second for such a reply before closing. Finished work
keeps the turn open until a reply ends and no other starts within two seconds,
because replies do not say which result they contain. A resumed job reports to the
session that resumed it, except that a job started by a Shortcut always reports to
that Shortcut. A voice job cancelled or replaced from elsewhere stops holding the
turn and session open. After 90 quiet seconds the browser resumes wake detection;
if the backend is still signalling a running job, it keeps the connection so the
result can still be spoken, and drops it after 15 seconds without a signal.
A wake phrase pauses the newest job still running for that connection, by its exact
ID, and the follow-up applies to that job. If another job replaces it before the
follow-up is carried out, the replacement is left alone. Runs are shared: the backend does not authenticate callers,
so any browser that can reach it can resume a voice job and hear its result. This
is a grouping heuristic, not an authoritative model or speech-completion event. The browser waits for buffered
audio to drain before completing that response and ignores completion callbacks
invalidated by a newer response, interruption, or Stop action.

Each request also receives how that conversation's recent voice jobs ended: the
request, whether it completed, failed or was cancelled, and its result, even if it
was never spoken. The backend keeps up to five outcomes per conversation for five
minutes, in memory only. A random ID stored by the browser matches outcomes to its
conversation after a reconnect. A resumed job's outcome belongs to the conversation
that resumed it.

The explicit Stop action stops buffered audio immediately, including after the
microphone deadline. Browser handling of `assistant_interrupted` and
`speech_started` notifications also clears buffered playback, but the current GPT
Live proxy does not forward those legacy notifications. Client unit tests of
those handlers do not establish end-to-end provider interruption behavior.

Automated tests use synthetic audio and mocked recognition/proxy events. Physical
microphone recognition, echo cancellation, and GPT Live interruption behavior
still need verification with the actual microphone and speakers.
