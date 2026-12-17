# Relay Dictation

The macOS helper behind Relay desktop's fn-key dictation (Settings > Dictation). Relay starts it as
a plain child (`apps/desktop/src/main/dictation/helper.ts`), so macOS charges its Microphone and
Accessibility use to Relay. The packaged app carries it as `Contents/Helpers/Relay Dictation.app`
(`~/Eva/.omp/tools/relay-desktop-deploy.ts` builds it with `build.sh` and signs it with Relay).

- **fn key** (`FnMonitor.swift`): an NSEvent global monitor on flagsChanged (key code 63, or 179 for
  the Globe key). Chromium never sees fn. Another key or modifier while fn is down is a `chord`.
  Needs Accessibility; the monitor reinstalls itself once the grant appears.
- **Speech** (`Speech.swift`): Voz, NVIDIA Parakeet TDT 0.6B on the Neural Engine, the phone's
  recognizer (`apps/mobile/modules/voz-dictation`). The model downloads once into
  `~/Library/Caches/desert-ant-models`; the first load after a build pays about 15 to 50 s of Neural
  Engine specialisation, later loads a quarter of a second, a clip about 50 ms. While the mic is
  open Voz's LiveTranscriber re-reads the held audio about once a second and the words so far go
  out as `partial` (Relay's indicator shows them); on `stop` the whole clip is transcribed once
  more for the words that are typed, which is more accurate than the live passes and about 40 ms
  for a short clip, 70 ms for half a minute.
- **Typing** (`Paster.swift`): into another app by pasteboard + Cmd+V (+ Return), the old pasteboard
  put back after 0.5 s unless something new was copied. In Relay itself the main process types
  instead (webContents.insertText), leaving the clipboard alone.

Timing (tap, hold, double tap) is not here: Relay's machine (`docs/state-machines/desktop-dictation.md`) owns it.

## Protocol (JSON lines)

Commands on stdin: `{"cmd":"monitor","on":true}` (never prompts), `{"cmd":"start"}`, `{"cmd":"stop"}` (answers
`transcript`), `{"cmd":"cancel"}`, `{"cmd":"paste","text":"...","submit":false}` (answers `pasted`),
`{"cmd":"permissions","prompt":true}` (system prompts where not granted; answers `permissions`). Relay
sends it only when Isaac turns fn on or clicks Allow in Settings > Dictation: macOS queues every prompt
from an untrusted process and shows them one by one, long after the process is gone.

Events on stdout: `fn {down}`, `chord`, `level {value 0..1}`, `partial {text}` (live words while
recording), `transcript {text}`, `pasted` (as soon as the keys are posted),
`error {stage: record|transcribe|paste, message}`, `permissions {accessibility, microphone}`,
`model {state: downloading|ready|failed}`. stdin closing ends the helper.

## Build and try

```sh
sh build.sh                       # build/Relay Dictation.app
RELAY_DICTATION_HELPER="$PWD/build/Relay Dictation.app/Contents/MacOS/RelayDictation" pnpm -C ../desktop dev
```

## Timing

`RELAY_DICTATION_FIXTURE=<audio file>` makes the helper play that file in real time in place of the
microphone. `bench.ts` uses it to time a dictation from fn release to text without the fn key or
the mic: the helper's `stop` to `transcript`, then Relay's cleanup step (`cleanup.ts`), over real
recordings.

```sh
node bench.ts short.wav long.wav --runs 5
```
