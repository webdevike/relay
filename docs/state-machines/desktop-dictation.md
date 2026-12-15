# fn-key dictation on the Mac (desktop)

Wispr-style dictation into any focused field on the Mac, Relay's composer included: hold fn to
talk, or double-tap fn for hands-free and tap fn again to finish. Runtime:
`apps/desktop/src/main/dictation/` (the helper `apps/dictation` watches fn, records and runs Voz).

- **recording**: the mic opens on the first fn press, before it is known what the press is; every
  way out other than `transcribing` throws the audio away.
- **pressed**: fn just went down; nothing shows yet. Held past 250 ms it is push-to-talk (`held`),
  let go sooner it is a tap, and another key with fn (fn+arrow) is a chord that cancels.
- **micless**: the mic failed during a press that may still be a chord; the error only shows if
  the press turns into a hold, so fn as a modifier never flashes an error on a Mac with no mic.
- **tapped**: one short tap; a second press within 350 ms starts hands-free, else nothing happens.
- **handsFree**: listening until fn is tapped again (`closing` waits for that tap's release, so no
  key is held while the words are typed), or for 10 minutes.
- While listening (held or handsFree) the indicator shows the words live as Voz hears them, and
  the cleanup socket is opened so the cleanup call at the end does not wait on a connection.
- **transcribing**: Voz turns the clip into words; silence goes back to `idle`. While the model is
  still downloading or loading (first use on a Mac, a few minutes) the clip is dropped and `error`
  says so with the download percent; no answer in 30 s is `error` too, never a stuck spinner.
- **cleaning**: the format-only cleanup pass (punctuation, fillers, lists), only when the words
  have something to clean (a filler, a repeat, a self-correction, a spoken list, or past 40
  words); a plain sentence goes straight on as Voz punctuated it. A failure types the words as
  heard.
- **inserting**: the words go into the focused field (Relay directly, other apps by paste), with
  Return after them when auto-submit is on.
- **error**: the indicator shows why for 3 s; fn starts again at once.

<!-- diagram:start (generated from the machine by `pnpm machines:docs`; do not edit) -->
```mermaid
stateDiagram-v2
  [*] --> idle
  state recording {
    [*] --> recording_pressed
    state "pressed" as recording_pressed
    state "micless" as recording_micless
    state "tapped" as recording_tapped
    state "held" as recording_held
    state "handsFree" as recording_handsFree
    state recording_handsFree {
      [*] --> recording_handsFree_arming
      state "arming" as recording_handsFree_arming
      state "live" as recording_handsFree_live
      state "closing" as recording_handsFree_closing
    }
  }
  idle --> recording : fn.down
  recording --> error : mic.failed
  recording_pressed --> recording_tapped : fn.up
  recording_pressed --> idle : fn.chord
  recording_pressed --> recording_micless : mic.failed
  recording_pressed --> recording_held : after holdThreshold
  recording_micless --> idle : fn.up
  recording_micless --> idle : fn.chord
  recording_micless --> error : after holdThreshold
  recording_tapped --> recording_handsFree : fn.down
  recording_tapped --> idle : mic.failed
  recording_tapped --> idle : after doubleTapWindow
  recording_held --> transcribing : fn.up
  recording_held --> idle : fn.chord
  recording_handsFree --> transcribing : after handsFreeLimit
  recording_handsFree_arming --> recording_handsFree_live : fn.up
  recording_handsFree_live --> recording_handsFree_closing : fn.down
  recording_handsFree_closing --> transcribing : fn.up
  transcribing --> idle : done transcribe [heardNothing]
  transcribing --> cleaning : done transcribe
  transcribing --> error : error transcribe
  transcribing --> error : after transcribeTimeout
  cleaning --> inserting : done cleanUp
  cleaning --> inserting : error cleanUp
  inserting --> idle : done insert
  inserting --> error : error insert
  inserting --> error : after insertTimeout
  error --> recording : fn.down
  error --> idle : after errorShown
```
<!-- diagram:end -->
