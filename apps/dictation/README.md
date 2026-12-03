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
  Engine specialisation, later loads a quarter of a second, a clip about 50 ms.
- **Typing** (`Paster.swift`): into another app by pasteboard + Cmd+V (+ Return), the old pasteboard
  put back after 0.5 s unless something new was copied. In Relay itself the main process types
  instead (webContents.insertText), leaving the clipboard alone.

Timing (tap, hold, double tap) is not here: Relay's machine (`docs/state-machines/desktop-dictation.md`) owns it.

## Protocol (JSON lines)

Commands on stdin: `{"cmd":"monitor","on":true}`, `{"cmd":"start"}`, `{"cmd":"stop"}` (answers
`transcript`), `{"cmd":"cancel"}`, `{"cmd":"paste","text":"...","submit":false}` (answers `pasted`),
`{"cmd":"permissions","prompt":true}` (system prompts where not granted; answers `permissions`).

Events on stdout: `fn {down}`, `chord`, `level {value 0..1}`, `transcript {text}`, `pasted`,
`error {stage: record|transcribe|paste, message}`, `permissions {accessibility, microphone}`,
`model {state: downloading|ready|failed}`. stdin closing ends the helper.

## Build and try

```sh
sh build.sh                       # build/Relay Dictation.app
RELAY_DICTATION_HELPER="$PWD/build/Relay Dictation.app/Contents/MacOS/RelayDictation" pnpm -C ../desktop dev
```
