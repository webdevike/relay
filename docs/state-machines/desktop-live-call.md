# A live call with an assistant (desktop)

A GPT-Live voice call with an assistant from Relay desktop, through the host's `live.*` lane the
phone's calls use: the microphone goes to OpenAI over WebRTC, the host creates the session and is
the brain behind it, so replies and widgets land in the thread while the voice says the short
version. Runtime: `apps/desktop/src/renderer/live-call/` (`live-call.ts`, `CallBar.tsx`); main
carries the frames (`apps/desktop/src/main/relay/live-call-ipc.ts`). One call at a time in the app;
leaving the thread or pressing Esc never ends it. The call shows as a bar above the thread's
composer; while the thread is not the focused view, the same card floats in a corner of the panes
(`CallFloat.tsx`, draggable, clear of every composer and live page) and a click goes back. e2e runs
call on a staged lane (`window.__evaosShell.liveCall`: no microphone, WebRTC or host).

- **permitting**: the Mac's microphone permission (asked once); refused, the call fails saying where to allow it.
- **offering**: the microphone opens (echo cancellation on) and the WebRTC offer gathers its candidates.
- **asking**: `live.start` went to the host; it answers with OpenAI's SDP within 12 s or the call fails.
- **joining**: the answer is applied; GPT-Live must start the session within 10 s.
- **live**: three regions at once. `voice` is speaking while the voice's words arrive (1.5 s of quiet ends it), `assistant` is thinking while the host says the assistant works on a delegation, `link` is reconnecting while the host connection or the WebRTC connection is down (20 s of that ends the call; main claims the call again with `live.resume` when the host is back).
- **ending**: Isaac hung up: `session.close` goes to GPT-Live, which has 3 s to confirm; `live.end` goes to the host on the way out of `calling` either way.
- **failed**: the call ended on an error; the bar says why until it is closed or another call starts.

<!-- diagram:start (generated from the machine by `pnpm machines:docs`; do not edit) -->
```mermaid
stateDiagram-v2
  [*] --> idle
  state calling {
    [*] --> calling_permitting
    state "permitting" as calling_permitting
    state "session" as calling_session
    state calling_session {
      [*] --> calling_session_offering
      state "offering" as calling_session_offering
      state "asking" as calling_session_asking
      state "joining" as calling_session_joining
      state "live" as calling_session_live
      state calling_session_live {
        state "voice" as calling_session_live_voice
        state calling_session_live_voice {
          [*] --> calling_session_live_voice_quiet
          state "quiet" as calling_session_live_voice_quiet
          state "speaking" as calling_session_live_voice_speaking
        }
        --
        state "assistant" as calling_session_live_assistant
        state calling_session_live_assistant {
          [*] --> calling_session_live_assistant_listening
          state "listening" as calling_session_live_assistant_listening
          state "thinking" as calling_session_live_assistant_thinking
        }
        --
        state "link" as calling_session_live_link
        state calling_session_live_link {
          [*] --> calling_session_live_link_up
          state "up" as calling_session_live_link_up
          state "reconnecting" as calling_session_live_link_reconnecting
        }
      }
      state "ending" as calling_session_ending
    }
  }
  idle --> calling : call.start
  calling --> idle : call.end
  calling --> failed : host.state [endedWithError]
  calling --> idle : host.state [endedCleanly]
  calling_permitting --> calling_session : done microphone [granted]
  calling_permitting --> failed : done microphone
  calling_permitting --> failed : error microphone
  calling_session --> calling_session_ending : call.end
  calling_session --> failed : peer.failed
  calling_session_offering --> calling_session_asking : peer.offer
  calling_session_asking --> calling_session_joining : host.answer
  calling_session_asking --> failed : host.link [linkDown]
  calling_session_asking --> failed : done askHost [notSent]
  calling_session_asking --> failed : error askHost
  calling_session_asking --> failed : after answerTimeout
  calling_session_joining --> calling_session_live : peer.started
  calling_session_joining --> failed : peer.closed
  calling_session_joining --> failed : host.link [linkDown]
  calling_session_joining --> failed : after startTimeout
  calling_session_live --> idle : peer.closed
  calling_session_live_voice_quiet --> calling_session_live_voice_speaking : voice.said
  calling_session_live_voice_speaking --> calling_session_live_voice_speaking : voice.said
  calling_session_live_voice_speaking --> calling_session_live_voice_quiet : after speakingGap
  calling_session_live_assistant_listening --> calling_session_live_assistant_thinking : host.state [hostThinking]
  calling_session_live_assistant_thinking --> calling_session_live_assistant_listening : host.state [hostListening]
  calling_session_live_link_up --> calling_session_live_link_reconnecting : peer.lost
  calling_session_live_link_up --> calling_session_live_link_reconnecting : host.link [linkDown]
  calling_session_live_link_reconnecting --> calling_session_live_link_up : peer.back
  calling_session_live_link_reconnecting --> calling_session_live_link_up : host.link [linkUp]
  calling_session_live_link_reconnecting --> failed : after reconnectGrace
  calling_session_ending --> idle : peer.closed
  calling_session_ending --> idle : peer.failed
  calling_session_ending --> idle : after closeWait
  failed --> idle : call.close
  failed --> calling : call.start
```
<!-- diagram:end -->
