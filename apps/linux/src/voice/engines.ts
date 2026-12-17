// The one seam voice engines plug into. An engine is provided to the host as an Effect `Layer` of
// the `VoiceEngines` service; `main.ts` resolves the layer named by the host config once and hands
// the service to `LiveService` and `CallService`. The union is tagged by transport on purpose: GPT-Live
// is phone WebRTC direct to OpenAI plus a host sideband, a PCM engine takes the phone's `call.*`
// frames over the host WebSocket. Callers branch on `transport`, never on a provider id. Adding a
// provider: docs/relay/voice-providers.md.

import { Context, Effect, Layer } from "effect";
import type { AgentProviderChange } from "../seams";
import type { CallDeps } from "../call/call";
import { deepgramLayer } from "../call/deepgramCall";
import { type CodexLogin, type HostConfig, type ProviderId, type VoiceBilling, DEFAULT_PROVIDER, codexLogin, voiceBilling } from "../host-config";
import { CodexLive } from "../live/codex";
import { type LiveApi, OpenAiLive, openAiKey } from "../live/openai";

/** What a call needs from any engine, whatever the transport. */
export interface CallLike {
  readonly id: string;
  audio(pcm: string): void;
  mute(muted: boolean): void;
  end(error?: string): void;
  observe(change: AgentProviderChange): void;
}

/** What a PCM engine gets per call: the local call's deps without the local speech stack. */
export type PcmCallDeps = Omit<CallDeps, "voice">;

/** One call on a PCM engine. */
export interface PcmCall extends CallLike {
  /** Opens the session; false when it never connected and sent the phone nothing, so the service falls back silently. */
  start(): Promise<boolean>;
}

export type PcmOpen = (deps: PcmCallDeps) => PcmCall;

export interface WebrtcSidebandEngine {
  readonly id: string;
  readonly transport: "webrtc-sideband";
  /** Who pays for the call (GPT-Live): the ChatGPT plan or the API key. */
  readonly billing?: VoiceBilling;
  /** null when the lane cannot run here (the API lane without a key). */
  readonly api: LiveApi | null;
}

export interface PcmWebSocketEngine {
  readonly id: string;
  readonly transport: "pcm-websocket";
  /** null when the host has no key. */
  readonly open: PcmOpen | null;
}

export type VoiceEngine = WebrtcSidebandEngine | PcmWebSocketEngine;

export class VoiceEngines extends Context.Service<
  VoiceEngines,
  {
    /** The engine assistant `agent` calls on. */
    select(agent: string): VoiceEngine;
  }
>()("relay/voice/VoiceEngines") {}

export type VoiceEngineSelector = Context.Service.Shape<typeof VoiceEngines>;

export interface EngineEnv {
  readonly agentHome: string | null;
  readonly env: NodeJS.ProcessEnv;
  /** host.json as it is now, read again for every call (so a billing switch needs no restart); absent: none. */
  readonly config?: () => HostConfig | null;
  readonly log?: (line: string) => void;
}

export type EngineLayer = (env: EngineEnv) => Layer.Layer<VoiceEngines>;

/** A layer that gives every agent `engine`. */
export function engineLayer(engine: VoiceEngine): Layer.Layer<VoiceEngines> {
  return Layer.succeed(VoiceEngines, VoiceEngines.of({ select: () => engine }));
}

/**
 * GPT-Live, on the billing lane host.json names when each call starts (`voiceBilling`; an unknown
 * `$RELAY_VOICE_BILLING` stops the host at start): the ChatGPT plan through Codex, or the API key.
 * On the plan, the calling assistant's own Codex login (`voice.codexLogins`) when it has one, else
 * the default login; never the other.
 */
export function gptLiveLayer(env: EngineEnv): Layer.Layer<VoiceEngines> {
  voiceBilling(null, env.env); // throws on an unknown $RELAY_VOICE_BILLING
  const key = openAiKey(env.agentHome, env.env);
  const log = env.log ?? (() => undefined);
  const api: WebrtcSidebandEngine = { id: "gpt-live", transport: "webrtc-sideband", billing: "api", api: key === null ? null : new OpenAiLive(key) };
  /** One plan lane per Codex login ("" = the default), so a call's attach finds the login that created it. */
  const plans = new Map<string, WebrtcSidebandEngine>();
  const plan = (login: CodexLogin | null): WebrtcSidebandEngine => {
    const id = login === null ? "" : `${login.home}\n${login.workDomain ?? ""}`;
    let lane = plans.get(id);
    if (lane === undefined) {
      lane = { id: "gpt-live", transport: "webrtc-sideband", billing: "subscription", api: new CodexLive({ env: env.env, log, ...(login === null ? {} : { login }) }) };
      plans.set(id, lane);
    }
    return lane;
  };
  return Layer.succeed(
    VoiceEngines,
    VoiceEngines.of({
      select: (agent) => {
        const config = env.config?.() ?? null;
        return voiceBilling(config, env.env) === "api" ? api : plan(codexLogin(config, agent));
      },
    }),
  );
}

/** Total over `ProviderId`: a provider without an entry is a type error. */
export const VOICE_ENGINE_LAYERS: Readonly<Record<ProviderId, EngineLayer>> = {
  "gpt-live": gptLiveLayer,
  deepgram: deepgramLayer,
};

/** The service a layer provides. Layers build synchronously; calls open their sessions later, in their own scope. */
export function resolveVoiceEngines(layer: Layer.Layer<VoiceEngines>): VoiceEngineSelector {
  return Effect.runSync(Effect.scoped(Layer.build(layer).pipe(Effect.map((context) => Context.get(context, VoiceEngines)))));
}

/**
 * The host's engines: provider `$RELAY_VOICE_PROVIDER`, else host.json `voice.provider`, else the
 * default, looked up in `registry` and resolved once.
 */
export function composeVoiceEngines(
  config: HostConfig | null,
  env: EngineEnv,
  registry: Readonly<Record<string, EngineLayer>> = VOICE_ENGINE_LAYERS,
): VoiceEngineSelector {
  const fromEnv = env.env["RELAY_VOICE_PROVIDER"]?.trim();
  const id = fromEnv !== undefined && fromEnv !== "" ? fromEnv : (config?.voice?.provider ?? DEFAULT_PROVIDER);
  const layer = Object.hasOwn(registry, id) ? registry[id] : undefined;
  if (layer === undefined) throw new Error(`Unknown voice provider "${id}"; known: ${Object.keys(registry).join(", ")}`);
  return resolveVoiceEngines(layer(env));
}
