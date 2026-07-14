import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { RealtimeTranslator, DEFAULT_TIMING } from './realtime'
import type { SessionStatus, StartOptions } from './realtime'

// ---------- WebRTC / media mocks ----------

class MockDataChannel {
  readyState = 'connecting'
  onopen: (() => void) | null = null
  onclose: (() => void) | null = null
  onerror: (() => void) | null = null
  onmessage: ((e: { data: string }) => void) | null = null
  sent: Array<Record<string, unknown>> = []

  send(raw: string) {
    this.sent.push(JSON.parse(raw))
  }
  /** Number of response.create requests this channel has issued. */
  get responseCreates() {
    return this.sent.filter((m) => m.type === 'response.create').length
  }

  open() {
    this.readyState = 'open'
    this.onopen?.()
  }
  close() {
    if (this.readyState === 'closed') return
    this.readyState = 'closed'
  }
  /** Simulate the server closing the channel unexpectedly. */
  serverClose() {
    this.readyState = 'closed'
    this.onclose?.()
  }
  emit(event: object) {
    this.onmessage?.({ data: JSON.stringify(event) })
  }
}

class MockPeerConnection {
  static instances: MockPeerConnection[] = []
  static autoOpen = true

  connectionState = 'new'
  onconnectionstatechange: (() => void) | null = null
  ontrack: ((e: unknown) => void) | null = null
  dc = new MockDataChannel()
  tracks: FakeTrack[] = []
  closed = false

  constructor() {
    MockPeerConnection.instances.push(this)
  }
  addTrack(track: FakeTrack) {
    this.tracks.push(track)
  }
  createDataChannel() {
    return this.dc
  }
  async createOffer() {
    return { type: 'offer', sdp: 'offer-sdp' }
  }
  async setLocalDescription() {}
  async setRemoteDescription() {
    this.connectionState = 'connected'
    this.onconnectionstatechange?.()
    if (MockPeerConnection.autoOpen) this.dc.open()
  }
  close() {
    this.closed = true
    this.connectionState = 'closed'
    this.dc.close()
  }
  setState(state: string) {
    this.connectionState = state
    this.onconnectionstatechange?.()
  }
}

class FakeTrack {
  kind = 'audio'
  label = 'Fake Mic'
  enabled = true
  onended: (() => void) | null = null
  stopped = false
  stop() {
    this.stopped = true
  }
  clone(): FakeTrack {
    return new FakeTrack()
  }
}

class FakeStream {
  constructor(public tracks: FakeTrack[] = [new FakeTrack()]) {}
  getTracks() {
    return this.tracks
  }
  getAudioTracks() {
    return this.tracks
  }
}

class FakeAudioContext {
  createMediaStreamSource() {
    return { connect() {} }
  }
  createDynamicsCompressor() {
    return {
      threshold: { value: 0 },
      knee: { value: 0 },
      ratio: { value: 0 },
      attack: { value: 0 },
      release: { value: 0 },
      connect() {},
    }
  }
  createGain() {
    return { gain: { value: 1 }, connect() {} }
  }
  createMediaStreamDestination() {
    return { stream: new FakeStream() }
  }
  createAnalyser() {
    return {
      fftSize: 0,
      frequencyBinCount: 16,
      getByteTimeDomainData(a: Uint8Array) {
        a.fill(128) // silence
      },
    }
  }
  close() {
    return Promise.resolve()
  }
}

// ---------- fetch mock ----------

type FetchImpl = (url: string, init?: RequestInit & { signal?: AbortSignal }) => Promise<unknown>

let sessionRequests: Array<Record<string, unknown>> = []
let fetchImpl: FetchImpl

const okFetch: FetchImpl = async (url, init) => {
  if (String(url).includes('/api/session')) {
    sessionRequests.push(JSON.parse(String(init?.body ?? '{}')))
    return { ok: true, json: async () => ({ clientSecret: 'ek_test', model: 'test' }) }
  }
  return { ok: true, text: async () => 'answer-sdp' }
}

// ---------- harness ----------

interface Harness {
  translator: RealtimeTranslator
  statuses: Array<{ status: SessionStatus; detail?: string }>
  finals: Array<{ id: string; text?: string }>
  start: () => Promise<void>
}

function makeHarness(overrides?: Partial<StartOptions>): Harness {
  const statuses: Harness['statuses'] = []
  const finals: Harness['finals'] = []
  const translator = new RealtimeTranslator({ srcObject: null })
  const start = () =>
    translator.start({
      targetLanguage: 'English',
      sourceLanguage: 'Japanese',
      speak: false,
      onDelta: () => {},
      onFinal: (id, _kind, text) => finals.push({ id, text }),
      onStatus: (status, detail) => statuses.push({ status, detail }),
      ...overrides,
    })
  return { translator, statuses, finals, start }
}

const activePc = () =>
  MockPeerConnection.instances.filter((p) => !p.closed).at(-1) as MockPeerConnection

const sessionFetchCount = () => sessionRequests.length

async function flush(ms = 10) {
  await vi.advanceTimersByTimeAsync(ms)
}

beforeEach(() => {
  vi.useFakeTimers()
  MockPeerConnection.instances = []
  MockPeerConnection.autoOpen = true
  sessionRequests = []
  fetchImpl = okFetch
  vi.stubGlobal('RTCPeerConnection', MockPeerConnection)
  vi.stubGlobal('MediaStream', FakeStream)
  vi.stubGlobal('AudioContext', FakeAudioContext)
  vi.stubGlobal('fetch', vi.fn((u: string, i?: RequestInit) => fetchImpl(u, i)))
  vi.stubGlobal('navigator', {
    mediaDevices: {
      getUserMedia: vi.fn(async () => new FakeStream()),
    },
  })
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

// ---------- tests ----------

describe('RealtimeTranslator lifecycle', () => {
  it('connects and reports live; mic requested exactly once', async () => {
    const h = makeHarness()
    await h.start()
    expect(h.statuses.at(-1)?.status).toBe('live')
    expect(navigator.mediaDevices.getUserMedia).toHaveBeenCalledTimes(1)
    expect(sessionFetchCount()).toBe(1)
    h.translator.stop()
  })

  it('planned renewal: UI stays live, old connection closes only after drain', async () => {
    const h = makeHarness()
    await h.start()
    const first = activePc()

    await vi.advanceTimersByTimeAsync(DEFAULT_TIMING.rotatePrepareMs + 1_000)

    // Standby was created and switchover happened at the (immediately) safe boundary
    expect(sessionFetchCount()).toBe(2)
    const second = activePc()
    expect(second).not.toBe(first)
    // Old connection drains before closing
    expect(first.closed).toBe(false)
    await vi.advanceTimersByTimeAsync(DEFAULT_TIMING.drainMs + 500)
    expect(first.closed).toBe(true)

    // Never dropped to error/connecting after the initial connect
    expect(h.statuses.slice(1).every((s) => s.status === 'live')).toBe(true)
    // Mic permission still requested exactly once
    expect(navigator.mediaDevices.getUserMedia).toHaveBeenCalledTimes(1)
    h.translator.stop()
  })

  it('rotation waits while someone is speaking, then switches at the boundary', async () => {
    const h = makeHarness()
    await h.start()
    const first = activePc()
    first.dc.emit({ type: 'input_audio_buffer.speech_started' })

    await vi.advanceTimersByTimeAsync(DEFAULT_TIMING.rotatePrepareMs + 5_000)
    // Standby exists but no switch yet — speech is active
    expect(sessionFetchCount()).toBe(2)
    expect(activePc().dc).not.toBe(first.dc) // standby is newest instance…
    expect(first.closed).toBe(false)
    const before = MockPeerConnection.instances.filter((p) => !p.closed)
    expect(before).toContain(first) // …but old is still open and active

    first.dc.emit({ type: 'input_audio_buffer.speech_stopped' })
    await vi.advanceTimersByTimeAsync(DEFAULT_TIMING.safePollMs * 3)
    await vi.advanceTimersByTimeAsync(DEFAULT_TIMING.drainMs + 500)
    expect(first.closed).toBe(true)
    h.translator.stop()
  })

  it('rotation waits for a streaming translation to finish', async () => {
    const h = makeHarness()
    await h.start()
    const first = activePc()
    first.dc.emit({ type: 'response.created' })

    await vi.advanceTimersByTimeAsync(DEFAULT_TIMING.rotatePrepareMs + 5_000)
    expect(first.closed).toBe(false) // pending response blocks the switch

    first.dc.emit({ type: 'response.done', response: { status: 'completed' } })
    await vi.advanceTimersByTimeAsync(DEFAULT_TIMING.safePollMs * 3 + DEFAULT_TIMING.drainMs + 500)
    expect(first.closed).toBe(true)
    h.translator.stop()
  })

  it('forces the switch before the hard deadline even if speech never pauses', async () => {
    const h = makeHarness()
    await h.start()
    const first = activePc()
    first.dc.emit({ type: 'input_audio_buffer.speech_started' }) // talks forever

    await vi.advanceTimersByTimeAsync(DEFAULT_TIMING.rotateForceMs + DEFAULT_TIMING.drainMs + 5_000)
    expect(first.closed).toBe(true)
    expect(h.statuses.slice(1).every((s) => s.status === 'live')).toBe(true)
    h.translator.stop()
  })

  it('standby failure leaves the old session running and retries', async () => {
    const h = makeHarness()
    await h.start()
    const first = activePc()

    let failNext = true
    fetchImpl = async (url, init) => {
      if (String(url).includes('/api/session') && failNext) {
        failNext = false
        throw new Error('network down')
      }
      return okFetch(url, init)
    }

    await vi.advanceTimersByTimeAsync(DEFAULT_TIMING.rotatePrepareMs + 1_000)
    expect(first.closed).toBe(false) // old session untouched by standby failure
    expect(h.statuses.slice(1).every((s) => s.status === 'live')).toBe(true)

    // Retry succeeds and rotation completes
    await vi.advanceTimersByTimeAsync(DEFAULT_TIMING.standbyRetryMs + DEFAULT_TIMING.drainMs + 2_000)
    expect(first.closed).toBe(true)
    h.translator.stop()
  })

  it('unexpected drop reconnects automatically and stays live', async () => {
    const h = makeHarness()
    await h.start()
    const first = activePc()

    first.dc.serverClose()
    await vi.advanceTimersByTimeAsync(5_000)

    expect(sessionFetchCount()).toBe(2)
    expect(activePc()).not.toBe(first)
    expect(h.statuses.some((s) => s.detail?.startsWith('Reconnecting'))).toBe(true)
    expect(h.statuses.at(-1)?.status).toBe('live')
    h.translator.stop()
  })

  it('two simultaneous failure signals trigger only one reconnect', async () => {
    const h = makeHarness()
    await h.start()
    const first = activePc()

    first.setState('failed')
    first.dc.serverClose()
    await vi.advanceTimersByTimeAsync(10_000)

    expect(sessionFetchCount()).toBe(2) // exactly one new session, not two
    h.translator.stop()
  })

  it('brief disconnected state recovers without reconnecting', async () => {
    const h = makeHarness()
    await h.start()
    const first = activePc()

    first.setState('disconnected')
    await vi.advanceTimersByTimeAsync(DEFAULT_TIMING.disconnectGraceMs / 2)
    first.setState('connected')
    await vi.advanceTimersByTimeAsync(DEFAULT_TIMING.disconnectGraceMs * 2)

    expect(sessionFetchCount()).toBe(1) // never reconnected
    expect(activePc()).toBe(first)
    h.translator.stop()
  })

  it('stop during token creation aborts and prevents connection', async () => {
    let aborted = false
    fetchImpl = (url, init) => {
      if (String(url).includes('/api/session')) {
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            aborted = true
            reject(new DOMException('Aborted', 'AbortError'))
          })
        })
      }
      return okFetch(url, init)
    }
    const h = makeHarness()
    const startPromise = h.start().catch(() => {})
    await flush()
    h.translator.stop()
    await startPromise
    await vi.advanceTimersByTimeAsync(60_000)

    expect(aborted).toBe(true)
    expect(MockPeerConnection.instances.length).toBe(0)
  })

  it('stop during reconnect backoff prevents any further attempts', async () => {
    const h = makeHarness()
    await h.start()

    fetchImpl = async () => {
      throw new Error('network down')
    }
    activePc().dc.serverClose() // triggers reconnect loop, which now fails
    await vi.advanceTimersByTimeAsync(3_000)
    const attemptsBeforeStop = (fetch as ReturnType<typeof vi.fn>).mock.calls.length

    h.translator.stop()
    await vi.advanceTimersByTimeAsync(10 * 60_000)

    expect((fetch as ReturnType<typeof vi.fn>).mock.calls.length).toBe(attemptsBeforeStop)
  })

  it('captions from old and new sessions cannot collide (generation-scoped ids)', async () => {
    const h = makeHarness()
    await h.start()
    const first = activePc()

    first.dc.emit({ type: 'response.output_text.done', response_id: 'r1', text: '[S1] Hello' })
    await vi.advanceTimersByTimeAsync(DEFAULT_TIMING.rotatePrepareMs + 1_000)
    const second = activePc()
    second.dc.emit({ type: 'response.output_text.done', response_id: 'r1', text: '[S1] World' })

    expect(h.finals).toHaveLength(2)
    expect(h.finals[0].id).not.toBe(h.finals[1].id)
    h.translator.stop()
  })

  it('renewal sessions carry continuity context (speakers + recent lines)', async () => {
    const h = makeHarness()
    await h.start()
    activePc().dc.emit({ type: 'response.output_text.done', response_id: 'r1', text: '[S2] こんにちは' })

    await vi.advanceTimersByTimeAsync(DEFAULT_TIMING.rotatePrepareMs + 1_000)

    expect(sessionRequests).toHaveLength(2)
    expect(sessionRequests[0].context).toBeUndefined()
    const ctx = sessionRequests[1].context as { speakers: number[]; recent: string[] }
    expect(ctx.speakers).toContain(2)
    expect(ctx.recent.some((r) => r.includes('こんにちは'))).toBe(true)
    h.translator.stop()
  })

  it('survives a simulated multi-hour meeting with periodic renewals', async () => {
    const h = makeHarness()
    await h.start()

    const THREE_HOURS = 3 * 60 * 60_000
    await vi.advanceTimersByTimeAsync(THREE_HOURS)

    // Renewals roughly every rotatePrepareMs: 3h / 50min => 3 renewals => 4 sessions
    expect(sessionFetchCount()).toBe(4)
    // Exactly one connection is open at the end (all old ones drained + closed)
    expect(MockPeerConnection.instances.filter((p) => !p.closed)).toHaveLength(1)
    // The UI never left live after the initial connect
    expect(h.statuses.slice(1).every((s) => s.status === 'live')).toBe(true)
    expect(navigator.mediaDevices.getUserMedia).toHaveBeenCalledTimes(1)
    h.translator.stop()
  })

  it('requests one translation per utterance, never more than one at a time', async () => {
    const h = makeHarness()
    await h.start()
    const dc = activePc().dc

    // Three people talk in quick succession while the first translation is
    // still generating — the case that silently dropped utterances before.
    dc.emit({ type: 'input_audio_buffer.committed' })
    expect(dc.responseCreates).toBe(1) // first one goes out immediately
    dc.emit({ type: 'response.created' })

    dc.emit({ type: 'input_audio_buffer.committed' })
    dc.emit({ type: 'input_audio_buffer.committed' })
    expect(dc.responseCreates).toBe(1) // queued, not fired — one at a time

    dc.emit({ type: 'response.done', response: { status: 'completed' } })
    expect(dc.responseCreates).toBe(2)
    dc.emit({ type: 'response.created' })
    dc.emit({ type: 'response.done', response: { status: 'completed' } })
    expect(dc.responseCreates).toBe(3) // every utterance eventually translated

    h.translator.stop()
  })

  it('an error unblocks the queue instead of stalling the session', async () => {
    const h = makeHarness()
    await h.start()
    const dc = activePc().dc

    dc.emit({ type: 'input_audio_buffer.committed' })
    dc.emit({ type: 'response.created' })
    dc.emit({ type: 'input_audio_buffer.committed' })
    expect(dc.responseCreates).toBe(1)

    // The in-flight response errors out — the queued utterance must still go.
    dc.emit({ type: 'error', error: { message: 'transient' } })
    expect(dc.responseCreates).toBe(2)
    expect(h.statuses.at(-1)?.status).toBe('live') // and we stay live
    h.translator.stop()
  })

  it('rotation waits for queued utterances to be translated', async () => {
    const h = makeHarness()
    await h.start()
    const first = activePc()
    first.dc.emit({ type: 'input_audio_buffer.committed' }) // queued work outstanding
    first.dc.emit({ type: 'response.created' })

    await vi.advanceTimersByTimeAsync(DEFAULT_TIMING.rotatePrepareMs + 5_000)
    expect(first.closed).toBe(false) // must not rotate mid-translation

    first.dc.emit({ type: 'response.done', response: { status: 'completed' } })
    await vi.advanceTimersByTimeAsync(DEFAULT_TIMING.safePollMs * 3 + DEFAULT_TIMING.drainMs + 500)
    expect(first.closed).toBe(true)
    h.translator.stop()
  })

  it('after stop, nothing can reconnect', async () => {
    const h = makeHarness()
    await h.start()
    const first = activePc()

    h.translator.stop()
    first.dc.onclose?.() // late callback from the closed connection
    await vi.advanceTimersByTimeAsync(10 * 60_000)

    expect(sessionFetchCount()).toBe(1)
    expect(MockPeerConnection.instances.every((p) => p.closed)).toBe(true)
  })
})
