export type EntryKind = 'original' | 'translation'
export type SessionStatus = 'idle' | 'connecting' | 'live' | 'error'

export interface StartOptions {
  targetLanguage: string
  sourceLanguage?: string
  speak: boolean
  deviceId?: string
  onDelta: (id: string, kind: EntryKind, delta: string) => void
  onFinal: (id: string, kind: EntryKind, text?: string) => void
  onStatus: (status: SessionStatus, detail?: string) => void
}

interface RealtimeEvent {
  type: string
  item_id?: string
  response_id?: string
  delta?: string
  transcript?: string
  text?: string
  response?: { status?: string; status_details?: { error?: { message?: string } } }
  error?: { message?: string }
}

// Proactively swap to a fresh session before OpenAI's max-session-length cuts
// us off mid-meeting. Rotation waits for a pause in speech so no words are lost.
const ROTATE_AFTER_MS = 20 * 60 * 1000
const ROTATE_QUIET_LEVEL = 0.03
const ROTATE_FORCE_AFTER_MS = 90 * 1000 // rotate even mid-speech if no pause shows up
const MAX_RECONNECT_DELAY_MS = 10 * 1000

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/**
 * Manages a long-lived translation session: mic capture, WebRTC connection to
 * the OpenAI Realtime API, and dispatching transcript events to the UI.
 *
 * Built to survive a 2-hour meeting: if the connection drops it reconnects
 * automatically with backoff, and it rotates to a fresh session every
 * ~20 minutes (during a pause in speech) so OpenAI's session length limit is
 * never hit and conversation context never snowballs cost.
 *
 * The real API key never reaches the browser — we ask our backend for a
 * short-lived client secret, then talk to OpenAI directly over WebRTC.
 */
export class RealtimeTranslator {
  private pc: RTCPeerConnection | null = null
  private mic: MediaStream | null = null
  private audioEl: HTMLAudioElement
  private audioCtx: AudioContext | null = null
  private analyser: AnalyserNode | null = null
  private opts: StartOptions | null = null
  private stopping = false
  private swappingConnection = false
  private reconnectAttempts = 0
  private rotateTimer: ReturnType<typeof setTimeout> | null = null
  private quietWatch: ReturnType<typeof setInterval> | null = null
  private forceRotateTimer: ReturnType<typeof setTimeout> | null = null

  constructor(audioEl: HTMLAudioElement) {
    this.audioEl = audioEl
  }

  async start(opts: StartOptions): Promise<void> {
    this.opts = opts
    this.stopping = false
    opts.onStatus('connecting')
    try {
      this.mic = await navigator.mediaDevices.getUserMedia({
        audio: opts.deviceId ? { deviceId: { exact: opts.deviceId } } : true,
      })

      // Tap the mic stream with an analyser so the UI can show a real level
      // meter — the fastest way to spot "wrong input device" problems.
      this.audioCtx = new AudioContext()
      const source = this.audioCtx.createMediaStreamSource(this.mic)
      this.analyser = this.audioCtx.createAnalyser()
      this.analyser.fftSize = 256
      source.connect(this.analyser)

      await this.connect()
    } catch (err) {
      this.stop()
      opts.onStatus('error', err instanceof Error ? err.message : String(err))
      throw err
    }
  }

  /** Open a WebRTC connection using the already-acquired mic stream. */
  private async connect(): Promise<void> {
    const opts = this.opts
    if (!opts || !this.mic) throw new Error('Not started')

    const tokenRes = await fetch('/api/session', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        targetLanguage: opts.targetLanguage,
        sourceLanguage: opts.sourceLanguage || '',
        speak: opts.speak,
      }),
    })
    if (!tokenRes.ok) {
      const err = await tokenRes.json().catch(() => ({ error: undefined }))
      throw new Error(err.error || `Session request failed (${tokenRes.status})`)
    }
    const { clientSecret } = await tokenRes.json()

    const pc = new RTCPeerConnection()
    for (const track of this.mic.getTracks()) pc.addTrack(track, this.mic)
    pc.ontrack = (e) => {
      this.audioEl.srcObject = e.streams[0]
    }
    pc.onconnectionstatechange = () => {
      if (pc !== this.pc || this.stopping || this.swappingConnection) return
      if (pc.connectionState === 'failed' || pc.connectionState === 'disconnected') {
        this.reconnect()
      }
    }

    const dc = pc.createDataChannel('oai-events')
    dc.onopen = () => {
      this.reconnectAttempts = 0
      opts.onStatus('live')
      this.scheduleRotation()
    }
    dc.onclose = () => {
      if (pc !== this.pc || this.stopping || this.swappingConnection) return
      this.reconnect()
    }
    dc.onmessage = (e) => {
      try {
        this.handleEvent(JSON.parse(e.data) as RealtimeEvent, opts)
      } catch {
        // ignore malformed events
      }
    }

    const offer = await pc.createOffer()
    await pc.setLocalDescription(offer)

    const sdpRes = await fetch('https://api.openai.com/v1/realtime/calls', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${clientSecret}`,
        'Content-Type': 'application/sdp',
      },
      body: offer.sdp,
    })
    if (!sdpRes.ok) throw new Error(`WebRTC handshake failed (${sdpRes.status})`)
    await pc.setRemoteDescription({ type: 'answer', sdp: await sdpRes.text() })

    const old = this.pc
    this.pc = pc
    old?.close()
  }

  /** Reconnect after an unexpected drop, retrying with backoff until stopped. */
  private async reconnect(): Promise<void> {
    if (this.stopping || !this.opts) return
    this.swappingConnection = true
    this.clearRotationTimers()
    this.opts.onStatus('live', 'Reconnecting…')
    this.pc?.close()
    this.pc = null

    // Keep trying — during a meeting, giving up is the worst outcome.
    for (;;) {
      if (this.stopping) return
      try {
        await this.connect()
        this.swappingConnection = false
        return
      } catch (err) {
        this.reconnectAttempts += 1
        const delay = Math.min(MAX_RECONNECT_DELAY_MS, 500 * 2 ** this.reconnectAttempts)
        console.warn(`[VoiceSense] reconnect failed (attempt ${this.reconnectAttempts}), retrying in ${delay}ms`, err)
        this.opts.onStatus('live', `Reconnecting… (attempt ${this.reconnectAttempts + 1})`)
        await sleep(delay)
      }
    }
  }

  /** After ROTATE_AFTER_MS, swap to a fresh session at the next pause in speech. */
  private scheduleRotation(): void {
    this.clearRotationTimers()
    this.rotateTimer = setTimeout(() => {
      this.quietWatch = setInterval(() => {
        if (this.getMicLevel() < ROTATE_QUIET_LEVEL) this.rotate()
      }, 500)
      this.forceRotateTimer = setTimeout(() => this.rotate(), ROTATE_FORCE_AFTER_MS)
    }, ROTATE_AFTER_MS)
  }

  private clearRotationTimers(): void {
    if (this.rotateTimer) clearTimeout(this.rotateTimer)
    if (this.quietWatch) clearInterval(this.quietWatch)
    if (this.forceRotateTimer) clearTimeout(this.forceRotateTimer)
    this.rotateTimer = this.quietWatch = this.forceRotateTimer = null
  }

  /** Seamlessly swap to a fresh session (new pc replaces the old one). */
  private async rotate(): Promise<void> {
    if (this.stopping || this.swappingConnection) return
    this.swappingConnection = true
    this.clearRotationTimers()
    console.debug('[VoiceSense] rotating to a fresh session')
    try {
      await this.connect() // connect() swaps this.pc and closes the old one
    } catch (err) {
      console.warn('[VoiceSense] rotation failed, falling back to reconnect', err)
      this.swappingConnection = false
      this.reconnect()
      return
    }
    this.swappingConnection = false
  }

  /** Human-readable name of the microphone actually in use. */
  getMicLabel(): string {
    return this.mic?.getAudioTracks()[0]?.label ?? ''
  }

  /** Current mic input level, 0..1. Drives the UI level meter. */
  getMicLevel(): number {
    if (!this.analyser) return 0
    const data = new Uint8Array(this.analyser.frequencyBinCount)
    this.analyser.getByteTimeDomainData(data)
    let max = 0
    for (const v of data) {
      const amp = Math.abs(v - 128)
      if (amp > max) max = amp
    }
    return max / 128
  }

  private handleEvent(event: RealtimeEvent, opts: StartOptions) {
    console.debug('[VoiceSense]', event.type, event)

    switch (event.type) {
      // Voice activity detection — surfaced so the UI can show the pipeline working
      case 'input_audio_buffer.speech_started':
        opts.onStatus('live', 'Hearing speech…')
        break
      case 'input_audio_buffer.speech_stopped':
        opts.onStatus('live', 'Translating…')
        break

      // What the speaker actually said, transcribed as they speak
      case 'conversation.item.input_audio_transcription.delta':
        if (event.item_id) opts.onDelta(`in_${event.item_id}`, 'original', event.delta ?? '')
        break
      case 'conversation.item.input_audio_transcription.completed':
        if (event.item_id) opts.onFinal(`in_${event.item_id}`, 'original', event.transcript)
        break

      // The translation, streamed token by token (text mode or audio transcript)
      case 'response.output_text.delta':
      case 'response.text.delta':
      case 'response.output_audio_transcript.delta':
      case 'response.audio_transcript.delta':
        if (event.response_id) opts.onDelta(`out_${event.response_id}`, 'translation', event.delta ?? '')
        break
      case 'response.output_text.done':
      case 'response.text.done':
        if (event.response_id) opts.onFinal(`out_${event.response_id}`, 'translation', event.text)
        break
      case 'response.output_audio_transcript.done':
      case 'response.audio_transcript.done':
        if (event.response_id) opts.onFinal(`out_${event.response_id}`, 'translation', event.transcript)
        break

      case 'response.done': {
        const status = event.response?.status
        if (status === 'failed') {
          const msg = event.response?.status_details?.error?.message || 'Response failed'
          console.error('[VoiceSense] response failed:', event)
          opts.onStatus('live', `⚠ ${msg}`)
        } else {
          opts.onStatus('live')
        }
        break
      }

      case 'error':
        console.error('[VoiceSense] error event:', event)
        opts.onStatus('error', event.error?.message)
        break
    }
  }

  stop(): void {
    this.stopping = true
    this.clearRotationTimers()
    this.pc?.close()
    this.pc = null
    this.mic?.getTracks().forEach((t) => t.stop())
    this.mic = null
    this.audioCtx?.close().catch(() => {})
    this.audioCtx = null
    this.analyser = null
    this.audioEl.srcObject = null
  }
}
