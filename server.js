
// Serwer pośredniczący BRON AI: klucze API żyją tylko tutaj, nigdy w aplikacji.
import express from "express";
import path from "node:path";

const {
  ANTHROPIC_API_KEY,
  GEMINI_API_KEY,
  GEMINI_MODEL = "gemini-3.8-flash",
  GEMINI_FALLBACK_MODEL = "gemini-flash-latest",
  APP_TOKEN,
  ELEVENLABS_API_KEY,
  ELEVENLABS_VOICE_ID,
  MODEL = "claude-sonnet-5-5",
  PORT = 3000
} = process.env;

if (!ANTHROPIC_API_KEY && !GEMINI_API_KEY) {
  console.error("Ustaw GEMINI_API_KEY (darmowy) albo ANTHROPIC_API_KEY");
  process.exit(1);
}

const SYS = "Jesteś BRON AI – osobistym asystentem w języku polskim. Rozmawiasz naturalnie, rzeczowo i z klasą. Odpowiadaj po polsku, zwięźle (na telefonie). Pamiętasz kontekst rozmowy. Gdy używasz wyszukiwania w internecie, podawaj krótko źródła.";
const app = express();
app.use(express.json({ limit: "1mb" }));
app.use(express.static("web"));
app.get("/", (req, res) => res.sendFile(path.resolve("index.html")));

const hits = new Map();
app.use("/api", (req, res, next) => {
  if (APP_TOKEN && req.get("x-app-token") !== APP_TOKEN) return res.status(401).json({ error: "unauthorized" });
  const k = req.ip, now = Date.now(), h = (hits.get(k) || []).filter(t => now - t < 60000);
  if (h.length >= 20) return res.status(429).json({ error: "rate_limited" });
  h.push(now); hits.set(k, h); next();
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchGeminiWithFallback(action, body) {
  const models = [...new Set([GEMINI_MODEL, GEMINI_FALLBACK_MODEL].filter(Boolean))];
  const headers = { "x-goog-api-key": GEMINI_API_KEY, "content-type": "application/json" };

