export type EntryKind = 'original' | 'translation'
export type SessionStatus = 'idle' | 'connecting' | 'live' | 'error'

export interface StartOptions {
  targetLanguage: string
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

/**
 * Manages one live translation session: mic capture, WebRTC connection to the
 * OpenAI Realtime API, and dispatching transcript events to the UI.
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

  constructor(audioEl: HTMLAudioElement) {
    this.audioEl = audioEl
  }

  async start(opts: StartOptions): Promise<void> {
    opts.onStatus('connecting')
    try {
      const tokenRes = await fetch('/api/session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ targetLanguage: opts.targetLanguage, speak: opts.speak }),
      })
      if (!tokenRes.ok) {
        const err = await tokenRes.json().catch(() => ({ error: undefined }))
        throw new Error(err.error || `Session request failed (${tokenRes.status})`)
      }
      const { clientSecret } = await tokenRes.json()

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

      const pc = new RTCPeerConnection()
      this.pc = pc

      for (const track of this.mic.getTracks()) pc.addTrack(track, this.mic)
      pc.ontrack = (e) => {
        this.audioEl.srcObject = e.streams[0]
      }
      pc.onconnectionstatechange = () => {
        if (pc.connectionState === 'failed' || pc.connectionState === 'disconnected') {
          opts.onStatus('error', 'Connection lost')
        }
      }

      const dc = pc.createDataChannel('oai-events')
      dc.onopen = () => opts.onStatus('live')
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
    } catch (err) {
      this.stop()
      opts.onStatus('error', err instanceof Error ? err.message : String(err))
      throw err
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
