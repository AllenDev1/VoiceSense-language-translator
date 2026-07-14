import { useCallback, useEffect, useRef, useState } from 'react'
import { RealtimeTranslator } from './lib/realtime'
import type { EntryKind, SessionStatus } from './lib/realtime'
import './App.css'

const LANGUAGES = [
  'English', 'Japanese', 'Spanish', 'French', 'German', 'Italian', 'Portuguese',
  'Hindi', 'Nepali', 'Chinese (Mandarin)', 'Korean', 'Arabic', 'Russian',
  'Vietnamese', 'Thai', 'Turkish',
]

interface Entry {
  id: string
  kind: EntryKind
  text: string
  final: boolean
}

const AVATAR_COLORS = ['#5b9dff', '#34d399', '#fbbf24', '#e879f9', '#fb7185', '#22d3ee']

// The model prefixes translations with a voice-based speaker tag like "[S2] ..."
function parseSpeaker(raw: string): { speaker: number | null; text: string } {
  const match = raw.match(/^\s*\[S(\d+)\]\s*/)
  if (match) return { speaker: Number(match[1]), text: raw.slice(match[0].length) }
  return { speaker: null, text: raw }
}

function MicIcon({ size = 18 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="9" y="2" width="6" height="12" rx="3" />
      <path d="M5 10v1a7 7 0 0 0 14 0v-1" />
      <line x1="12" y1="18" x2="12" y2="22" />
    </svg>
  )
}

function Equalizer() {
  return (
    <span className="equalizer" aria-hidden="true">
      <i /><i /><i /><i /><i />
    </span>
  )
}

function App() {
  const [targetLanguage, setTargetLanguage] = useState('English')
  const [sourceLanguage, setSourceLanguage] = useState('Japanese')
  const [speak, setSpeak] = useState(false)
  const [status, setStatus] = useState<SessionStatus>('idle')
  const [statusDetail, setStatusDetail] = useState('')
  const [entries, setEntries] = useState<Entry[]>([])
  const [micLevel, setMicLevel] = useState(0)
  const [boost, setBoost] = useState(1.5)
  const [mics, setMics] = useState<MediaDeviceInfo[]>([])
  const [micId, setMicId] = useState('')
  const [micLabel, setMicLabel] = useState('')
  const [noAudio, setNoAudio] = useState(false)
  const [pinned, setPinned] = useState(true)
  const silentPolls = useRef(0)

  const audioRef = useRef<HTMLAudioElement>(null)
  const translatorRef = useRef<RealtimeTranslator | null>(null)
  const transcriptRef = useRef<HTMLDivElement>(null)

  // Stick to the bottom as captions stream in — but only while the user hasn't
  // scrolled up to read something. Instant (not smooth) scrolling: deltas arrive
  // faster than a smooth animation can finish, so smooth never reaches bottom.
  useEffect(() => {
    if (!pinned) return
    const el = transcriptRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [entries, pinned])

  const handleScroll = useCallback(() => {
    const el = transcriptRef.current
    if (!el) return
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight
    setPinned(distanceFromBottom < 60)
  }, [])

  const jumpToLatest = () => {
    const el = transcriptRef.current
    if (el) el.scrollTop = el.scrollHeight
    setPinned(true)
  }

  useEffect(() => () => translatorRef.current?.stop(), [])

  // List available microphones (labels are visible because mic permission is granted)
  useEffect(() => {
    const refresh = () =>
      navigator.mediaDevices.enumerateDevices()
        .then((all) => setMics(all.filter((d) => d.kind === 'audioinput')))
        .catch(() => {})
    refresh()
    navigator.mediaDevices.addEventListener('devicechange', refresh)
    return () => navigator.mediaDevices.removeEventListener('devicechange', refresh)
  }, [])

  // Poll the real mic input level while live so the meter reflects what the
  // microphone is actually picking up — and warn loudly if it's silent.
  useEffect(() => {
    if (status !== 'live') {
      setMicLevel(0)
      setNoAudio(false)
      silentPolls.current = 0
      return
    }
    setMicLabel(translatorRef.current?.getMicLabel() ?? '')
    const timer = setInterval(() => {
      const level = translatorRef.current?.getMicLevel() ?? 0
      setMicLevel(level)
      if (level < 0.02) {
        silentPolls.current += 1
        if (silentPolls.current > 50) setNoAudio(true) // ~4s of silence
      } else {
        silentPolls.current = 0
        setNoAudio(false)
      }
    }, 80)
    return () => clearInterval(timer)
  }, [status])

  const upsertDelta = useCallback((id: string, kind: EntryKind, delta: string) => {
    setEntries((prev) => {
      const i = prev.findIndex((e) => e.id === id)
      if (i === -1) return [...prev, { id, kind, text: delta, final: false }]
      const next = [...prev]
      next[i] = { ...next[i], text: next[i].text + delta }
      return next
    })
  }, [])

  const finalize = useCallback((id: string, kind: EntryKind, text?: string) => {
    setEntries((prev) => {
      const i = prev.findIndex((e) => e.id === id)
      if (i === -1) {
        return text ? [...prev, { id, kind, text, final: true }] : prev
      }
      const next = [...prev]
      next[i] = { ...next[i], text: text ?? next[i].text, final: true }
      return next
    })
  }, [])

  const handleStatus = useCallback((s: SessionStatus, detail?: string) => {
    setStatus(s)
    setStatusDetail(detail ?? '')
  }, [])

  const startSession = async () => {
    if (!audioRef.current) return
    setEntries([])
    const translator = new RealtimeTranslator(audioRef.current)
    translatorRef.current = translator
    try {
      await translator.start({
        targetLanguage,
        sourceLanguage,
        speak,
        deviceId: micId || undefined,
        boost,
        onDelta: upsertDelta,
        onFinal: finalize,
        onStatus: handleStatus,
      })
    } catch {
      translatorRef.current = null
    }
  }

  const stopSession = () => {
    translatorRef.current?.stop()
    translatorRef.current = null
    setStatus('idle')
    setStatusDetail('')
  }

  const live = status === 'live' || status === 'connecting'

  return (
    <div className="app">
      <div className="glow" aria-hidden="true" />

      <header>
        <div className="brand">
          <span className="brand-mark"><MicIcon size={20} /></span>
          <div className="brand-text">
            <h1>VoiceSense</h1>
            <span className="tagline">Real-time meeting translator</span>
          </div>
        </div>
        <span className={`status status-${status}`}>
          <i className="status-dot" />
          {status === 'idle' && 'Ready'}
          {status === 'connecting' && 'Connecting…'}
          {status === 'live' && (statusDetail || 'Live')}
          {status === 'error' && (statusDetail || 'Error')}
        </span>
      </header>

      <div className="controls">
        <label className="field">
          <span className="field-label">From</span>
          <span className="select-wrap">
            <select
              value={sourceLanguage}
              onChange={(e) => setSourceLanguage(e.target.value)}
              disabled={live}
            >
              <option value="">Auto-detect</option>
              {LANGUAGES.map((lang) => (
                <option key={lang} value={lang}>{lang}</option>
              ))}
            </select>
          </span>
        </label>

        <span className="direction-arrow" aria-hidden="true">→</span>

        <label className="field">
          <span className="field-label">Translate to</span>
          <span className="select-wrap">
            <select
              value={targetLanguage}
              onChange={(e) => setTargetLanguage(e.target.value)}
              disabled={live}
            >
              {LANGUAGES.map((lang) => (
                <option key={lang} value={lang}>{lang}</option>
              ))}
            </select>
          </span>
        </label>

        <label className="field">
          <span className="field-label">Microphone</span>
          <span className="select-wrap">
            <select
              value={micId}
              onChange={(e) => setMicId(e.target.value)}
              disabled={live}
            >
              <option value="">Default microphone</option>
              {mics.map((m) => (
                <option key={m.deviceId} value={m.deviceId}>
                  {m.label || `Microphone ${m.deviceId.slice(0, 6)}`}
                </option>
              ))}
            </select>
          </span>
        </label>

        <label className={`switch ${live ? 'disabled' : ''}`}>
          <input
            type="checkbox"
            checked={speak}
            onChange={(e) => setSpeak(e.target.checked)}
            disabled={live}
          />
          <span className="track"><span className="thumb" /></span>
          <span className="switch-label">Speak aloud</span>
        </label>

        <button
          className={`mic-button ${live ? 'stop' : 'start'}`}
          onClick={live ? stopSession : startSession}
        >
          {live ? (
            <>
              <span className="stop-square" /> Stop session
            </>
          ) : (
            <>
              <MicIcon size={16} /> Start translating
            </>
          )}
        </button>
      </div>

      <div className="transcript-wrap">
      <div className="transcript" ref={transcriptRef} onScroll={handleScroll}>
        {entries.length === 0 && status !== 'live' && (
          <div className="empty-state">
            <span className="empty-icon"><MicIcon size={26} /></span>
            <p className="empty-title">Ready when you are</p>
            <p className="empty-hint">
              Hit start and let people talk — Japanese, English, anything.
              Every speaker gets translated into live {targetLanguage} captions here.
            </p>
          </div>
        )}
        {entries.length === 0 && status === 'live' && (
          <div className="empty-state">
            <Equalizer />
            <p className="empty-title">Listening…</p>
            <p className="empty-hint">Start speaking and captions will appear instantly.</p>
          </div>
        )}
        {entries.map((entry) => {
          const { speaker, text } = entry.kind === 'translation'
            ? parseSpeaker(entry.text)
            : { speaker: null, text: entry.text }
          const color = speaker ? AVATAR_COLORS[(speaker - 1) % AVATAR_COLORS.length] : undefined
          return (
            <div key={entry.id} className={`entry ${entry.kind} ${entry.final ? 'final' : 'partial'}`}>
              {speaker && (
                <span className="avatar" style={{ background: color }} title={`Speaker ${speaker}`}>
                  {speaker}
                </span>
              )}
              <div className="entry-body">
                <span className="entry-label">
                  {entry.kind === 'original'
                    ? 'Heard'
                    : speaker
                      ? `Speaker ${speaker} · ${targetLanguage}`
                      : targetLanguage}
                </span>
                <p>{text}</p>
              </div>
            </div>
          )
        })}

        {status === 'live' && (
          <div className="meter-area">
            {noAudio && (
              <div className="warning-banner">
                ⚠ No audio detected{micLabel ? ` from “${micLabel}”` : ''}.
                Your microphone may be muted or the wrong device — pick another
                one above and restart the session.
              </div>
            )}
            <div className="mic-meter" title={micLabel || 'Microphone input level'}>
              <MicIcon size={13} />
              <div className="mic-meter-track">
                <div
                  className={`mic-meter-fill ${micLevel > 0.04 ? 'active' : ''}`}
                  style={{ width: `${Math.min(100, micLevel * 160)}%` }}
                />
              </div>
              {micLabel && <span className="mic-meter-label">{micLabel}</span>}
              <label className="boost" title="Amplify quiet speakers">
                <span>Boost</span>
                <input
                  type="range"
                  min="1"
                  max="3"
                  step="0.1"
                  value={boost}
                  onChange={(e) => {
                    const v = Number(e.target.value)
                    setBoost(v)
                    translatorRef.current?.setBoost(v)
                  }}
                />
                <span className="boost-value">{boost.toFixed(1)}×</span>
              </label>
            </div>
          </div>
        )}
      </div>

      {!pinned && entries.length > 0 && (
        <button className="jump-latest" onClick={jumpToLatest}>
          ↓ Jump to latest
        </button>
      )}
      </div>

      <footer>
        <span>Captions mode · {targetLanguage}</span>
        <span>
          A product of{' '}
          <a href="https://fulesdesign.com/" target="_blank" rel="noreferrer">
            フレスデザイン株式会社
          </a>
          {' '}· Powered by OpenAI Realtime
        </span>
      </footer>

      <audio ref={audioRef} autoPlay />
    </div>
  )
}

export default App
