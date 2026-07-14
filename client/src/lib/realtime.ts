export type EntryKind = 'original' | 'translation'
export type SessionStatus = 'idle' | 'connecting' | 'live' | 'error'

export interface StartOptions {
  targetLanguage: string
  sourceLanguage?: string
  speak: boolean
  deviceId?: string
  /** Input gain multiplier for quiet speakers (1 = unchanged). Adjustable live via setBoost(). */
  boost?: number
  onDelta: (id: string, kind: EntryKind, delta: string) => void
  onFinal: (id: string, kind: EntryKind, text?: string) => void
  onStatus: (status: SessionStatus, detail?: string) => void
}

export interface TimingConfig {
  /** When to start preparing a standby session (from connection creation). */
  rotatePrepareMs: number
  /** Hard deadline to switch even mid-speech (OpenAI cuts sessions at 60 min). */
  rotateForceMs: number
  /** How long the old connection stays open after a switch to drain trailing events. */
  drainMs: number
  /** How often to check for a safe sentence boundary once standby is ready. */
  safePollMs: number
  /** Grace period before treating a 'disconnected' peer connection as dead. */
  disconnectGraceMs: number
  /** Max time to wait for a new connection to become fully operational. */
  connectTimeoutMs: number
  /** Cap for reconnect backoff. */
  maxReconnectDelayMs: number
  /** Retry interval when standby creation fails while the old session is healthy. */
  standbyRetryMs: number
}

export const DEFAULT_TIMING: TimingConfig = {
  rotatePrepareMs: 50 * 60_000,
  rotateForceMs: 57 * 60_000,
  drainMs: 5_000,
  safePollMs: 250,
  disconnectGraceMs: 3_000,
  connectTimeoutMs: 15_000,
  maxReconnectDelayMs: 10_000,
  standbyRetryMs: 30_000,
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

/** One WebRTC connection to OpenAI, tracked with everything needed to manage it. */
interface Managed {
  id: number
  pc: RTCPeerConnection
  dc: RTCDataChannel
  track: MediaStreamTrack
  abort: AbortController
  createdAt: number
  closed: boolean
  speechActive: boolean
  pendingResponses: number
  /** A translation is currently generating — OpenAI allows only one at a time. */
  responseActive: boolean
  /** Utterances captured but not yet translated. */
  queued: number
  graceTimer: ReturnType<typeof setTimeout> | null
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/**
 * Keeps VoiceSense continuously connected from Start to Stop.
 *
 * OpenAI Realtime sessions have a maximum duration, so a long meeting can
 * never be a single session. This class hides that: it opens a muted standby
 * connection before the limit, waits for a real sentence boundary (speech
 * stopped AND no translation still streaming), then swaps the microphone from
 * the old connection to the new one — make-before-break. The old connection
 * drains its trailing events and closes. The UI stays "Live" throughout.
 *
 * Unexpected drops reconnect with backoff, forever, until stop() — which is
 * authoritative: it aborts in-flight work and late callbacks are ignored.
 *
 * The real API key never reaches the browser — the backend mints short-lived
 * client secrets and the browser talks to OpenAI directly over WebRTC.
 */
export class RealtimeTranslator {
  private audioEl: { srcObject: MediaProvider | null }
  private timing: TimingConfig

  private opts: StartOptions | null = null
  private mic: MediaStream | null = null
  private processed: MediaStream | null = null
  private audioCtx: AudioContext | null = null
  private analyser: AnalyserNode | null = null
  private gainNode: GainNode | null = null
  private boost = 1.5

  private active: Managed | null = null
  private standby: Managed | null = null
  private connCounter = 0
  private stopping = false
  private reconnecting = false

  private rotateTimer: ReturnType<typeof setTimeout> | null = null
  private forceTimer: ReturnType<typeof setTimeout> | null = null
  private safePoll: ReturnType<typeof setInterval> | null = null
  private standbyRetryTimer: ReturnType<typeof setTimeout> | null = null
  private drainTimers = new Set<ReturnType<typeof setTimeout>>()
  private pendingAborts = new Set<AbortController>()

  // Continuity handed to each replacement session
  private recentFinals: string[] = []
  private speakersSeen = new Set<number>()

  constructor(audioEl: { srcObject: MediaProvider | null }, timing?: Partial<TimingConfig>) {
    this.audioEl = audioEl
    this.timing = { ...DEFAULT_TIMING, ...timing }
  }

  async start(opts: StartOptions): Promise<void> {
    this.opts = opts
    this.stopping = false
    this.boost = opts.boost ?? this.boost
    opts.onStatus('connecting')
    try {
      await this.setupMic()
      this.active = await this.openConnection(true)
      opts.onStatus('live')
      this.scheduleRotation()
    } catch (err) {
      this.stop()
      opts.onStatus('error', err instanceof Error ? err.message : String(err))
      throw err
    }
  }

  /**
   * Acquire the microphone and build the processing chain that helps quiet
   * speakers get heard:
   *
   *   mic (AGC + noise suppression) → compressor → gain boost → WebRTC
   *
   * The compressor narrows the gap between loud and quiet voices; the gain
   * node amplifies the result and is adjustable live via setBoost(). The
   * level-meter analyser taps the boosted signal, so what the meter shows is
   * what OpenAI actually receives.
   */
  private async setupMic(): Promise<void> {
    const opts = this.opts
    if (!opts) throw new Error('Not started')

    this.audioCtx?.close().catch(() => {})

    this.mic = await navigator.mediaDevices.getUserMedia({
      audio: {
        ...(opts.deviceId ? { deviceId: { exact: opts.deviceId } } : {}),
        autoGainControl: true,
        noiseSuppression: true,
        echoCancellation: true,
      },
    })
    const rawTrack = this.mic.getAudioTracks()[0]
    if (rawTrack) rawTrack.onended = () => this.handleMicEnded()

    this.audioCtx = new AudioContext()
    const source = this.audioCtx.createMediaStreamSource(this.mic)

    const compressor = this.audioCtx.createDynamicsCompressor()
    compressor.threshold.value = -35
    compressor.knee.value = 20
    compressor.ratio.value = 6
    compressor.attack.value = 0.003
    compressor.release.value = 0.25

    this.gainNode = this.audioCtx.createGain()
    this.gainNode.gain.value = this.boost

    this.analyser = this.audioCtx.createAnalyser()
    this.analyser.fftSize = 256

    const destination = this.audioCtx.createMediaStreamDestination()
    source.connect(compressor)
    compressor.connect(this.gainNode)
    this.gainNode.connect(destination)
    this.gainNode.connect(this.analyser)

    this.processed = destination.stream
  }

  /** Adjust the quiet-speaker boost live, mid-session. */
  setBoost(multiplier: number): void {
    this.boost = multiplier
    if (this.gainNode) this.gainNode.gain.value = multiplier
  }

  /**
   * Open one fully-operational connection: token minted, WebRTC negotiated,
   * data channel open. Does not resolve before the connection is usable.
   */
  private async openConnection(inputEnabled: boolean): Promise<Managed> {
    const opts = this.opts
    const baseTrack = this.processed?.getAudioTracks()[0]
    if (!opts || !baseTrack) throw new Error('Not started')

    const abort = new AbortController()
    this.pendingAborts.add(abort)
    const id = ++this.connCounter
    let conn: Managed | null = null

    try {
      const body: Record<string, unknown> = {
        targetLanguage: opts.targetLanguage,
        sourceLanguage: opts.sourceLanguage || '',
        speak: opts.speak,
      }
      if (this.recentFinals.length || this.speakersSeen.size) {
        body.context = {
          speakers: [...this.speakersSeen].sort((a, b) => a - b),
          recent: this.recentFinals.slice(-6),
        }
      }

      const tokenRes = await fetch('/api/session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: abort.signal,
      })
      if (!tokenRes.ok) {
        const err = await tokenRes.json().catch(() => ({ error: undefined }))
        throw new Error(err.error || `Session request failed (${tokenRes.status})`)
      }
      const { clientSecret } = await tokenRes.json()
      if (this.stopping) throw new Error('Stopped')

      // Each connection gets its own clone of the mic track so input can be
      // enabled/disabled per connection during handoff.
      const track = baseTrack.clone()
      track.enabled = inputEnabled

      const pc = new RTCPeerConnection()
      pc.addTrack(track, new MediaStream([track]))
      pc.ontrack = (e) => {
        if (!this.stopping) this.audioEl.srcObject = e.streams[0]
      }

      const dc = pc.createDataChannel('oai-events')
      const c: Managed = {
        id, pc, dc, track, abort,
        createdAt: Date.now(),
        closed: false,
        speechActive: false,
        pendingResponses: 0,
        responseActive: false,
        queued: 0,
        graceTimer: null,
      }
      conn = c

      pc.onconnectionstatechange = () => this.onPcState(c)
      dc.onclose = () => this.onConnLost(c)
      dc.onerror = () => this.onConnLost(c)
      dc.onmessage = (e) => {
        try {
          this.handleEvent(c, JSON.parse(e.data) as RealtimeEvent)
        } catch {
          // ignore malformed events
        }
      }

      const dcOpen = new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(
          () => reject(new Error('Connection timed out')),
          this.timing.connectTimeoutMs,
        )
        dc.onopen = () => {
          clearTimeout(timeout)
          resolve()
        }
        abort.signal.addEventListener('abort', () => {
          clearTimeout(timeout)
          reject(new Error('Aborted'))
        })
      })
      // If an earlier step throws, dcOpen may reject unobserved — keep it handled.
      dcOpen.catch(() => {})

      const offer = await pc.createOffer()
      await pc.setLocalDescription(offer)

      const sdpRes = await fetch('https://api.openai.com/v1/realtime/calls', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${clientSecret}`,
          'Content-Type': 'application/sdp',
        },
        body: offer.sdp,
        signal: abort.signal,
      })
      if (!sdpRes.ok) throw new Error(`WebRTC handshake failed (${sdpRes.status})`)
      await pc.setRemoteDescription({ type: 'answer', sdp: await sdpRes.text() })

      await dcOpen
      if (this.stopping) throw new Error('Stopped')
      return c
    } catch (err) {
      if (conn) this.closeConn(conn)
      throw err
    } finally {
      this.pendingAborts.delete(abort)
    }
  }

  private closeConn(conn: Managed): void {
    if (conn.closed) return
    conn.closed = true
    if (conn.graceTimer) clearTimeout(conn.graceTimer)
    conn.abort.abort()
    try { conn.dc.close() } catch { /* already closed */ }
    try { conn.pc.close() } catch { /* already closed */ }
    conn.track.stop()
  }

  private onPcState(conn: Managed): void {
    if (conn.closed || this.stopping) return
    const state = conn.pc.connectionState
    if (state === 'failed') {
      this.onConnLost(conn)
    } else if (state === 'disconnected') {
      // Transient network wobble gets a grace period; reconnect only if it persists.
      if (conn.graceTimer) clearTimeout(conn.graceTimer)
      conn.graceTimer = setTimeout(() => {
        if (!conn.closed && !this.stopping && conn.pc.connectionState === 'disconnected') {
          this.onConnLost(conn)
        }
      }, this.timing.disconnectGraceMs)
    } else if (state === 'connected' && conn.graceTimer) {
      clearTimeout(conn.graceTimer)
      conn.graceTimer = null
    }
  }

  /** A connection died unexpectedly. Recover based on its role. */
  private onConnLost(conn: Managed): void {
    if (conn.closed || this.stopping) return
    if (conn === this.active) {
      this.reconnect()
    } else if (conn === this.standby) {
      // Standby died while old session is still healthy — retry standby later.
      this.closeConn(conn)
      this.standby = null
      this.clearRotationChecks()
      if (!this.standbyRetryTimer) {
        this.standbyRetryTimer = setTimeout(() => {
          this.standbyRetryTimer = null
          this.prepareRotation()
        }, this.timing.standbyRetryMs)
      }
    } else {
      this.closeConn(conn) // already-replaced connection; just make sure it's dead
    }
  }

  /** Reconnect after an unexpected drop, retrying with backoff until stopped. */
  private async reconnect(): Promise<void> {
    if (this.reconnecting || this.stopping || !this.opts) return
    this.reconnecting = true
    this.clearRotationState()
    if (this.active) { this.closeConn(this.active); this.active = null }
    if (this.standby) { this.closeConn(this.standby); this.standby = null }
    this.opts.onStatus('live', 'Reconnecting…')

    let attempt = 0
    while (!this.stopping) {
      try {
        const conn = await this.openConnection(true)
        this.active = conn
        this.reconnecting = false
        this.opts.onStatus('live')
        this.scheduleRotation()
        return
      } catch (err) {
        if (this.stopping) break
        attempt += 1
        const delay = Math.min(this.timing.maxReconnectDelayMs, 500 * 2 ** attempt)
        console.warn(`[VoiceSense] reconnect attempt ${attempt} failed, retrying in ${delay}ms`, err)
        this.opts.onStatus('live', `Reconnecting… (attempt ${attempt + 1})`)
        await sleep(delay)
      }
    }
    this.reconnecting = false
  }

  // ---------- planned rotation (make-before-break) ----------

  private scheduleRotation(): void {
    this.clearRotationState()
    this.rotateTimer = setTimeout(() => this.prepareRotation(), this.timing.rotatePrepareMs)
  }

  /** Build the standby session, then wait for a safe boundary to switch. */
  private async prepareRotation(): Promise<void> {
    if (this.stopping || this.reconnecting || !this.active || this.standby) return
    try {
      this.standby = await this.openConnection(false)
    } catch (err) {
      if (this.stopping) return
      console.warn('[VoiceSense] standby session failed, will retry', err)
      if (!this.standbyRetryTimer) {
        this.standbyRetryTimer = setTimeout(() => {
          this.standbyRetryTimer = null
          this.prepareRotation()
        }, this.timing.standbyRetryMs)
      }
      return
    }
    if (this.stopping || !this.active) return

    // Switch at a real sentence boundary; force before OpenAI's hard cutoff.
    const deadline = this.active.createdAt + this.timing.rotateForceMs
    this.forceTimer = setTimeout(() => this.switchover(), Math.max(0, deadline - Date.now()))
    this.safePoll = setInterval(() => {
      if (this.isSafeBoundary()) this.switchover()
    }, this.timing.safePollMs)
    if (this.isSafeBoundary()) this.switchover()
  }

  /** Safe = nobody mid-sentence, nothing waiting to translate, nothing streaming. */
  private isSafeBoundary(): boolean {
    const c = this.active
    return !!c && !c.speechActive && c.pendingResponses === 0 && c.queued === 0
      && !!this.standby && !this.standby.closed
  }

  /** Swap mic input from the old connection to the ready standby. */
  private switchover(): void {
    if (this.stopping) return
    const next = this.standby
    if (!next || next.closed) {
      this.clearRotationChecks()
      return
    }
    this.clearRotationState()
    const old = this.active
    this.standby = null
    this.active = next
    next.track.enabled = true
    if (old) {
      old.track.enabled = false
      // Old session drains trailing transcript/translation events, then closes.
      const t = setTimeout(() => {
        this.drainTimers.delete(t)
        this.closeConn(old)
      }, this.timing.drainMs)
      this.drainTimers.add(t)
    }
    console.debug(`[VoiceSense] session renewed (connection ${next.id})`)
    this.scheduleRotation()
  }

  private clearRotationChecks(): void {
    if (this.forceTimer) clearTimeout(this.forceTimer)
    if (this.safePoll) clearInterval(this.safePoll)
    this.forceTimer = null
    this.safePoll = null
  }

  private clearRotationState(): void {
    this.clearRotationChecks()
    if (this.rotateTimer) clearTimeout(this.rotateTimer)
    if (this.standbyRetryTimer) clearTimeout(this.standbyRetryTimer)
    this.rotateTimer = null
    this.standbyRetryTimer = null
  }

  // ---------- mic ----------

  /** The mic track ended (device unplugged, OS revoked) — reacquire and rebuild. */
  private async handleMicEnded(): Promise<void> {
    if (this.stopping || !this.opts) return
    this.opts.onStatus('live', 'Microphone lost — recovering…')
    try {
      await this.setupMic()
      this.reconnect()
    } catch {
      this.opts.onStatus('error', 'Microphone unavailable — check the device and restart')
    }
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

  // ---------- events ----------

  /**
   * Ask for the next translation, one at a time.
   *
   * OpenAI allows only one response in flight per conversation: a second
   * request while one is generating is refused ("active response in progress")
   * and that utterance is lost forever. In a meeting, people talk while the
   * previous sentence is still being translated, so we queue instead of
   * letting the server auto-respond.
   */
  private pump(conn: Managed): void {
    if (conn.closed || conn.responseActive || conn.queued === 0) return
    if (conn.dc.readyState !== 'open') return
    conn.queued -= 1
    conn.responseActive = true
    conn.dc.send(JSON.stringify({ type: 'response.create' }))
  }

  private handleEvent(conn: Managed, event: RealtimeEvent): void {
    if (this.stopping) return
    const opts = this.opts
    if (!opts) return
    const isActive = conn === this.active
    // Scope IDs by connection so captions from an old (draining) session and
    // the new one can never collide.
    const scope = (id: string) => `g${conn.id}_${id}`

    switch (event.type) {
      // Real speech state — drives safe-boundary detection for rotation
      case 'input_audio_buffer.speech_started':
        conn.speechActive = true
        if (isActive) opts.onStatus('live', 'Hearing speech…')
        break
      case 'input_audio_buffer.speech_stopped':
        conn.speechActive = false
        if (isActive) opts.onStatus('live', 'Translating…')
        break

      // An utterance was captured — queue a translation for it.
      case 'input_audio_buffer.committed':
        conn.queued += 1
        this.pump(conn)
        break

      case 'response.created':
        conn.pendingResponses += 1
        conn.responseActive = true
        break

      // What the speaker actually said, transcribed as they speak
      case 'conversation.item.input_audio_transcription.delta':
        if (event.item_id) opts.onDelta(scope(`in_${event.item_id}`), 'original', event.delta ?? '')
        break
      case 'conversation.item.input_audio_transcription.completed':
        if (event.item_id) opts.onFinal(scope(`in_${event.item_id}`), 'original', event.transcript)
        break

      // The translation, streamed token by token (text mode or audio transcript)
      case 'response.output_text.delta':
      case 'response.text.delta':
      case 'response.output_audio_transcript.delta':
      case 'response.audio_transcript.delta':
        if (event.response_id) opts.onDelta(scope(`out_${event.response_id}`), 'translation', event.delta ?? '')
        break
      case 'response.output_text.done':
      case 'response.text.done':
        if (event.response_id) {
          opts.onFinal(scope(`out_${event.response_id}`), 'translation', event.text)
          this.recordFinal(event.text)
        }
        break
      case 'response.output_audio_transcript.done':
      case 'response.audio_transcript.done':
        if (event.response_id) {
          opts.onFinal(scope(`out_${event.response_id}`), 'translation', event.transcript)
          this.recordFinal(event.transcript)
        }
        break

      case 'response.done':
      case 'response.cancelled': {
        conn.pendingResponses = Math.max(0, conn.pendingResponses - 1)
        conn.responseActive = false
        if (event.response?.status === 'failed') {
          console.error('[VoiceSense] response failed:', event)
          if (isActive) {
            const msg = event.response?.status_details?.error?.message || 'Response failed'
            opts.onStatus('live', `⚠ ${msg}`)
          }
        } else if (isActive) {
          opts.onStatus('live')
        }
        this.pump(conn) // translate the next queued utterance
        break
      }

      // OpenAI error events are often non-fatal — surface them but stay live.
      // If the session actually dies, the data channel close triggers recovery.
      case 'error':
        console.error('[VoiceSense] error event:', event)
        // Unblock the queue: whatever we thought was in flight isn't anymore.
        conn.responseActive = false
        this.pump(conn)
        if (isActive) opts.onStatus('live', `⚠ ${event.error?.message || 'Error'}`)
        break

      default:
        console.debug('[VoiceSense]', event.type, event)
    }
  }

  /** Remember finalized translations + speaker tags for session continuity. */
  private recordFinal(text?: string): void {
    if (!text) return
    const m = text.match(/^\s*\[S(\d+)\]/)
    if (m) this.speakersSeen.add(Number(m[1]))
    this.recentFinals.push(text.slice(0, 200))
    if (this.recentFinals.length > 6) this.recentFinals.shift()
  }

  // ---------- stop ----------

  /** Authoritative shutdown: after this, nothing can reconnect. */
  stop(): void {
    this.stopping = true
    this.clearRotationState()
    for (const t of this.drainTimers) clearTimeout(t)
    this.drainTimers.clear()
    for (const a of this.pendingAborts) a.abort()
    this.pendingAborts.clear()
    if (this.active) { this.closeConn(this.active); this.active = null }
    if (this.standby) { this.closeConn(this.standby); this.standby = null }
    this.mic?.getTracks().forEach((t) => { t.onended = null; t.stop() })
    this.mic = null
    this.processed = null
    this.audioCtx?.close().catch(() => {})
    this.audioCtx = null
    this.analyser = null
    this.gainNode = null
    this.audioEl.srcObject = null
  }
}
