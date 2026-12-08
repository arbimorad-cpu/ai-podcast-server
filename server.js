import express from "express";
import cors from "cors";
import dotenv from "dotenv";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { GoogleGenAI } from "@google/genai";

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
app.set("trust proxy", 1);
app.use(cors());
app.use(express.json());

const AUDIO_DIR = path.join(__dirname, "generated_audio");
fs.mkdirSync(AUDIO_DIR, { recursive: true });
app.use("/audio", express.static(AUDIO_DIR));

const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
const ttsAi = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY,
  httpOptions: { apiVersion: "v1beta" },
});

const STYLE_GUIDES = {
  casual: {
    scriptTone:
      "Warm, relaxed, curious studio conversation—friendly banter, relatable analogies, and natural flow.",
    voiceDelivery: "warm, conversational, and relaxed",
  },
  comedic: {
    scriptTone:
      "Playful, witty, and humorous—lighthearted teasing, clever jokes, absurd hypotheticals, and frequent <laugh> cues.",
    voiceDelivery: "playful, upbeat, and amused",
  },
  investigative: {
    scriptTone:
      "Sharp, journalistic, NPR/60-Minutes style—deep probing follow-up questions, thoughtful <short pause> beats, and uncovering hidden truths.",
    voiceDelivery: "thoughtful, articulate, and inquisitive",
  },
  fiery: {
    scriptTone:
      "High-energy, passionate, and intense—rapid back-and-forth, bold claims, strong disagreements, and dramatic interruptions.",
    voiceDelivery: "passionate, energetic, and assertive",
  },
};

function extractRawPcm(buffer) {
  if (buffer.subarray(0, 4).toString("ascii") === "RIFF") {
    let offset = 12;
    while (offset + 8 <= buffer.length) {
      const chunkId = buffer.subarray(offset, offset + 4).toString("ascii");
      const chunkSize = buffer.readUInt32LE(offset + 4);
      if (chunkId === "data") {
        return buffer.subarray(offset + 8, offset + 8 + chunkSize);
      }
      offset += 8 + chunkSize;
    }
  }
  return buffer;
}

function createWavHeader(dataLength, sampleRate = 24000) {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + dataLength, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(dataLength, 40);
  return header;
}

app.get("/", (req, res) => {
  res.json({ status: "ok", service: "AI Podcast Studio API" });
});

app.post("/api/generate-podcast", async (req, res) => {
  try {
    const {
      topic,
      length = "medium",
      mode = "interview",
      style = "casual",
      guest = "Albert Einstein",
    } = req.body;

    if (!topic) {
      return res.status(400).json({ error: "Please enter a topic." });
    }

    const turnCounts = { short: 8, medium: 16, long: 28 };
    const targetTurns = turnCounts[length] || 16;
    const selectedStyle = STYLE_GUIDES[style] || STYLE_GUIDES.casual;

    const speaker1Name = "Alex";
    const speaker2Name = mode === "debate" ? "Jordan" : guest;

    const baseRole =
      mode === "debate"
        ? `Write a lively debate between TWO podcast hosts:
- "${speaker1Name}" (Default Host): Argues one compelling angle with real-world examples.
- "${speaker2Name}" (Co-Host): Challenges "${speaker1Name}" from the opposing perspective.
Topic: "${topic}".
${guest ? `Weave in the ideas or legacy of "${guest}" as a key reference point.` : ""}`
        : `Write a captivating podcast interview between:
- "${speaker1Name}" (Default Host): Steers the conversation and asks great follow-ups.
- "${speaker2Name}" (Famous Guest): Embody ${guest}'s authentic worldview, philosophy, and conversational style as if sitting in a modern studio today.
Topic: "${topic}".`;

    const scriptPrompt = `You are an elite podcast producer. ${baseRole}

Style & Vibe: ${selectedStyle.scriptTone}

Rules:
1. Write exactly ${targetTurns} dialogue turns alternating between "${speaker1Name}" and "${speaker2Name}".
2. Make it sound like natural spoken audio (contractions, reactions, occasional interruptions).
3. Include occasional inline vocal cues like <laugh>, <sigh>, <breath>, or <short pause> where natural.
4. Pick the best matching Gemini voice for "${speaker2Name}" from: ["Charon", "Aoede", "Puck", "Fenrir", "Leda"]. (Choose Aoede or Leda for female guests, Charon/Fenrir/Puck for male guests or Jordan).
5. Return ONLY valid JSON:
{
  "title": "Catchy episode title",
  "speaker2Voice": "Charon",
  "turns": [
    {
      "speaker": "${speaker1Name}",
      "style": "${selectedStyle.voiceDelivery}",
      "text": "Welcome back to the show..."
    }
  ]
}`;

    console.log(`Generating [${mode}/${style}] "${topic}"...`);

    const scriptResponse = await ai.models.generateContent({
      model: "gemini-4-hydrogen",
      contents: scriptPrompt,
      config: { responseMimeType: "application/json" },
    });

    const parsed = JSON.parse(scriptResponse.text);
    const turns = parsed.turns || [];
    const speaker2Voice = parsed.speaker2Voice || "Puck";

    console.log(`Synthesizing audio (${turns.length} turns)...`);

    const CHUNK_SIZE = 10;
    const pcmChunks = [];

    for (let i = 0; i < turns.length; i += CHUNK_SIZE) {
      const batch = turns.slice(i, i + CHUNK_SIZE);

      const ttsResponse = await ttsAi.models.generateContent({
        model: "gemini-3.8-flash-tts",
        contents: [
          {
            role: "user",
            parts: batch.map((turn) => ({
              text: turn.text,
              speechMetadata: {
                speaker: turn.speaker,
                style: turn.style || selectedStyle.voiceDelivery,
              },
            })),
          },
        ],
        config: {
          responseModalities: ["AUDIO"],
          speechConfig: {
            multiSpeakerVoiceConfig: {
              speakerVoiceConfigs: [
                {
                  speaker: speaker1Name,
                  voiceConfig: { prebuiltVoiceConfig: { voiceName: "Zephyr" } },
                },
                {
                  speaker: speaker2Name,
                  voiceConfig: {
                    prebuiltVoiceConfig: { voiceName: speaker2Voice },
                  },
                },
              ],
            },
          },
        },
      });

      const audioPart = ttsResponse.candidates?.[0]?.content?.parts?.find(
        (p) => p.inlineData
      );

      if (audioPart?.inlineData?.data) {
        const rawBuf = Buffer.from(audioPart.inlineData.data, "base64");
        pcmChunks.push(extractRawPcm(rawBuf));
      }
    }

    if (pcmChunks.length === 0) {
      throw new Error("No audio data returned from Gemini TTS.");
    }

    const fullPcm = Buffer.concat(pcmChunks);
    const finalWav = Buffer.concat([createWavHeader(fullPcm.length, 24000), fullPcm]);

    const fileName = `ep_${Date.now()}.wav`;
    fs.writeFileSync(path.join(AUDIO_DIR, fileName), finalWav);

    const baseUrl = `${req.protocol}://${req.get("host")}`;

    res.json({
      title: parsed.title || topic,
      mode,
      style,
      guest: mode === "debate" ? "Alex vs. Jordan" : guest,
      audioUrl: `${baseUrl}/audio/${fileName}`,
      turns,
    });
  } catch (err) {
    console.error("Generation error:", err);
    res.status(500).json({ error: err.message || "Failed to generate podcast." });
  }
});

const PORT = process.env.PORT || 3001;
app.listen(PORT, "0.0.0.0", () => {
  console.log(`Podcast server running on port ${PORT}`);
});
