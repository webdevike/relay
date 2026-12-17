import AppKit

// Relay Dictation: started by Relay (apps/desktop/src/main/dictation/helper.ts) as a plain child, so
// its Microphone and Accessibility use is charged to Relay. Commands on stdin, events on stdout
// (Channel.swift; the protocol is listed in README.md).

let fn = FnMonitor()
let recorder = Recorder()
let speech = Speech()
let paster = Paster()

Channel.listen { command in
  switch command["cmd"] as? String {
  case "monitor":
    // Never prompts: Relay sends this at every helper start, and each prompt from an untrusted copy
    // (a re-signed build, a test copy) waits in macOS's queue as one more "Relay would like to
    // control this Mac" until someone dismisses it. Only `permissions` with `prompt` asks.
    fn.setOn(command["on"] as? Bool ?? false)
  case "start":
    recorder.start(feed: speech.begin())
  case "stop":
    recorder.stop { clip, rate in DispatchQueue.main.async { speech.finish(clip, rate: rate) } }
  case "cancel":
    recorder.cancel()
    speech.cancel()
  case "paste":
    paster.paste(command["text"] as? String ?? "", submit: command["submit"] as? Bool ?? false)
  case "permissions":
    if command["prompt"] as? Bool == true { Permissions.request() } else { Permissions.report() }
  default:
    Channel.log("unknown command \(command)")
  }
}

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
Permissions.report()
speech.warm()
app.run()
