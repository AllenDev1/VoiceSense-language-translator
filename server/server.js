import "dotenv/config";
import express from "express";

const app = express();
app.use(express.json());

const PORT = process.env.PORT || 3001;
const OPENAI_API_KEY = process.env.OPENAI_API_KEY;
const REALTIME_MODEL = process.env.REALTIME_MODEL || "gpt-realtime-2.1";

if (!OPENAI_API_KEY) {
  console.error("Missing OPENAI_API_KEY. Copy server/.env.example to server/.env and set it.");
  process.exit(1);
}

const LANGUAGE_CODES = {
  English: "en", Japanese: "ja", Spanish: "es", French: "fr", German: "de",
  Italian: "it", Portuguese: "pt", Hindi: "hi", Nepali: "ne",
  "Chinese (Mandarin)": "zh", Korean: "ko", Arabic: "ar", Russian: "ru",
  Vietnamese: "vi", Thai: "th", Turkish: "tr",
};

// Compact continuity carried across session renewals so a replacement session
// keeps speaker numbering and picks up the conversation naturally.
function continuityInstructions(context) {
  if (!context || typeof context !== "object") return "";
  const parts = [];
  const speakers = Array.isArray(context.speakers)
    ? context.speakers.filter((n) => Number.isInteger(n) && n > 0 && n < 100).slice(0, 12)
    : [];
  if (speakers.length) {
    parts.push(
      `Speaker tags ${speakers.map((n) => `[S${n}]`).join(", ")} were already assigned earlier in this meeting.`,
      `Keep numbering consistent with those voices where possible, and give any new voice the next unused number.`,
    );
  }
  const recent = Array.isArray(context.recent)
    ? context.recent.filter((s) => typeof s === "string").slice(-6).map((s) => s.slice(0, 200))
    : [];
  if (recent.length) {
    parts.push(`For continuity, the most recent translated lines were: ${recent.join(" | ")}`);
  }
  return parts.join(" ");
}

function interpreterInstructions(targetLanguage, sourceLanguage) {
  return [
    `You are a professional simultaneous interpreter.`,
    sourceLanguage
      ? `The speakers will primarily be speaking ${sourceLanguage}.`
      : ``,
    `Translate everything you hear into ${targetLanguage}, regardless of which language it is spoken in.`,
    `If speech is already in ${targetLanguage}, transcribe it as-is instead of translating.`,
    `Output ONLY the translation - never answer questions, never add commentary,`,
    `never respond to the content as if you were a participant in the conversation.`,
    `Preserve the speaker's tone, register, and intent.`,
    `If a segment is unintelligible, translate the parts you can and skip the rest silently.`,
    `The audio may contain multiple speakers. Distinguish them by voice and begin every`,
    `translation with a speaker tag in square brackets: [S1] for the first distinct voice,`,
    `[S2] for the second, and so on. Keep the same tag for the same voice for the whole session.`,
    `When speakers interrupt or talk over each other, translate each voice's speech as its own`,
    `tagged segment in the order you heard it - never merge two people's words into one segment.`,
    `If crosstalk makes some words unintelligible, translate only the parts that are clear.`,
    `Each time you are asked to respond, translate ONLY the speech you have not already translated.`,
    `Never repeat or re-translate anything you have already output.`,
  ].join(" ");
}

// Mint an ephemeral client secret so the browser can talk to the Realtime API
// directly without ever seeing the real API key.
app.post("/api/session", async (req, res) => {
  const { targetLanguage = "English", sourceLanguage = "", speak = false, context } = req.body || {};

  // Pinning the transcription language stops short utterances from being
  // mis-detected as random languages.
  const sourceCode = LANGUAGE_CODES[sourceLanguage];

  const instructions = [
    interpreterInstructions(targetLanguage, sourceCode ? sourceLanguage : ""),
    continuityInstructions(context),
  ].filter(Boolean).join(" ");

  const sessionConfig = {
    session: {
      type: "realtime",
      model: REALTIME_MODEL,
      instructions,
      output_modalities: speak ? ["audio"] : ["text"],
      audio: {
        input: {
          transcription: {
            model: "gpt-4o-transcribe",
            ...(sourceCode ? { language: sourceCode } : {}),
          },
          // Measured against a simulated 4-person meeting: semantic_vad only
          // detected 4 of 10 utterances, server_vad detected all of them.
          // Semantic detection is tuned for one person addressing an assistant,
          // not for a room of people talking to each other.
          turn_detection: {
            type: "server_vad",
            threshold: 0.4,
            prefix_padding_ms: 300,
            silence_duration_ms: 500,
            // The client drives responses itself (one at a time, queued) so an
            // utterance arriving while a translation is still generating is
            // never refused with "active response in progress" and dropped.
            create_response: false,
            interrupt_response: false,
          },
        },
        output: {
          voice: "marin",
        },
      },
    },
  };

  try {
    const response = await fetch("https://api.openai.com/v1/realtime/client_secrets", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${OPENAI_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(sessionConfig),
    });

    const data = await response.json();
    if (!response.ok) {
      console.error("OpenAI client_secrets error:", JSON.stringify(data));
      return res.status(response.status).json({ error: data.error?.message || "Failed to create session" });
    }

    res.json({ clientSecret: data.value, model: REALTIME_MODEL });
  } catch (err) {
    console.error("Session creation failed:", err);
    res.status(500).json({ error: "Failed to reach OpenAI" });
  }
});

app.get("/api/health", (_req, res) => res.json({ ok: true }));

app.listen(PORT, () => {
  console.log(`VoiceSense token server listening on http://localhost:${PORT}`);
});
