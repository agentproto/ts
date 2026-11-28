/**
 * Web Audio defaults for the browser client: microphone capture through an
 * AudioWorklet, playback by scheduling buffers back to back at 1x. They need
 * a real browser (getUserMedia, AudioContext); the protocol logic does not,
 * see client.ts.
 */
import { pcm16ToFloat } from "./audio.js"
import type { AudioCapture, AudioPlayer } from "./client.js"

const WORKLET = `
class Tap extends AudioWorkletProcessor {
  process(inputs) {
    const ch = inputs[0] && inputs[0][0]
    if (ch && ch.length) this.port.postMessage(ch.slice(0))
    return true
  }
}
registerProcessor("agentproto-voice-tap", Tap)
`

export interface BrowserCaptureOptions {
  /** Extra `getUserMedia` audio constraints (echoCancellation is on by default). */
  constraints?: MediaTrackConstraints
}

export function createBrowserCapture(opts: BrowserCaptureOptions = {}): AudioCapture {
  let ctx: AudioContext | undefined
  let stream: MediaStream | undefined
  let node: AudioWorkletNode | undefined
  let mute: GainNode | undefined
  return {
    async start(onSamples) {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, channelCount: 1, ...opts.constraints },
      })
      ctx = new AudioContext()
      const url = URL.createObjectURL(new Blob([WORKLET], { type: "text/javascript" }))
      try {
        await ctx.audioWorklet.addModule(url)
      } finally {
        URL.revokeObjectURL(url)
      }
      const rate = ctx.sampleRate
      node = new AudioWorkletNode(ctx, "agentproto-voice-tap")
      node.port.onmessage = ev => onSamples(ev.data as Float32Array, rate)
      // A worklet only runs while its output reaches the destination: route it through a muted gain.
      mute = ctx.createGain()
      mute.gain.value = 0
      ctx.createMediaStreamSource(stream).connect(node)
      node.connect(mute).connect(ctx.destination)
    },
    stop() {
      node?.disconnect()
      mute?.disconnect()
      stream?.getTracks().forEach(t => t.stop())
      void ctx?.close()
      node = mute = stream = ctx = undefined
    },
  }
}

export function createBrowserPlayer(): AudioPlayer {
  let ctx: AudioContext | undefined
  let nextAt = 0
  let sources: AudioBufferSourceNode[] = []
  const context = () => (ctx ??= new AudioContext())
  return {
    enqueue(pcm16, sampleRate) {
      const c = context()
      const samples = pcm16ToFloat(pcm16)
      const buf = c.createBuffer(1, samples.length, sampleRate)
      buf.copyToChannel(samples as Float32Array<ArrayBuffer>, 0)
      const src = c.createBufferSource()
      src.buffer = buf
      src.connect(c.destination)
      const startAt = Math.max(c.currentTime, nextAt)
      src.start(startAt)
      nextAt = startAt + buf.duration
      sources.push(src)
      src.onended = () => {
        sources = sources.filter(s => s !== src)
      }
    },
    flush() {
      for (const s of sources) {
        try {
          s.stop()
        } catch {
          /* already ended */
        }
      }
      sources = []
      nextAt = 0
    },
    queuedMs() {
      return ctx ? Math.max(0, (nextAt - ctx.currentTime) * 1000) : 0
    },
    close() {
      this.flush()
      void ctx?.close()
      ctx = undefined
    },
  }
}

