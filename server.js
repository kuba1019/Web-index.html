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
  let lastRes = null;

  for (const model of models) {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:${action}`;
    for (let attempt = 0; attempt < 2; attempt++) {
      const res = await fetch(url, { method: "POST", headers, body: JSON.stringify(body) });
      if (res.ok) return { res, model };
      lastRes = res;
      if (res.status !== 503 && res.status !== 429) return { res, model };
      if (attempt === 0) await sleep(1200);
    }
  }
  return { res: lastRes, model: models[models.length - 1] };
}

app.post("/api/chat", async (req, res) => {
  let msgs = (Array.isArray(req.body.messages) ? req.body.messages : []).slice(-24)
    .filter(m => (m.role === "user" || m.role === "assistant") && typeof m.content === "string" && m.content.trim());
  while (msgs.length && msgs[0].role !== "user") msgs.shift();
  if (!msgs.length) return res.status(400).json({ error: "bad_request" });

  const useGemini = !!GEMINI_API_KEY;
  try {
    let up;
    if (useGemini) {
      const body = {
        systemInstruction: { parts: [{ text: SYS }] },
        contents: msgs.map(m => ({ role: m.role === "user" ? "user" : "model", parts: [{ text: m.content }] }))
      };
      if (req.body.search) body.tools = [{ google_search: {} }];
      ({ res: up } = await fetchGeminiWithFallback("streamGenerateContent?alt=sse", body));
    } else {
      const url = "https://api.anthropic.com/v1/messages";
      const headers = { "x-api-key": ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01", "content-type": "application/json" };
      const body = { model: MODEL, max_tokens: 1024, system: SYS, messages: msgs, stream: true };
      if (req.body.search) body.tools = [{ type: "web_search_20250305", name: "web_search", max_uses: 3 }];
      up = await fetch(url, { method: "POST", headers, body: JSON.stringify(body) });
    }

    if (!up.ok) {
      console.error("Błąd dostawcy AI:", up.status, await up.text());
      return res.status(502).json({ error: "upstream" });
    }

    res.set({ "content-type": "text/event-stream", "cache-control": "no-cache" });
    const dec = new TextDecoder();
    let buf = "";

    for await (const chunk of up.body) {
      buf += dec.decode(chunk, { stream: true }).replace(/\r\n/g, "\n");
      const parts = buf.split("\n\n");
      buf = parts.pop() || "";

      for (const p of parts) {
        const dataLines = p
          .split("\n")
          .map(l => l.trim())
          .filter(l => l.startsWith("data:"))
          .map(l => l.slice(5).trim())
          .filter(d => d && d !== "[DONE]");

        if (!dataLines.length) continue;
        const payload = dataLines.join("\n");

        try {
          const j = JSON.parse(payload);
          let t = "";
          if (useGemini) {
            t = (j.candidates?.[0]?.content?.parts || [])
              .filter(x => typeof x.text === "string" && !x.thought)
              .map(x => x.text)
              .join("");
          } else if (j.type === "content_block_delta" && j.delta?.type === "text_delta") {
            t = j.delta.text || "";
          }
          if (t) res.write(`data: ${JSON.stringify({ t })}\n\n`);
        } catch {}
      }
    }
    res.write("data: [DONE]\n\n");
    res.end();
  } catch (e) {
    console.error(e);
    if (!res.headersSent) res.status(500).json({ error: "server" }); else res.end();
  }
});

// Opcjonalny męski głos z ElevenLabs
app.post("/api/tts", async (req, res) => {
  if (!ELEVENLABS_API_KEY || !ELEVENLABS_VOICE_ID) return res.status(501).json({ error: "tts_off" });
  const text = String(req.body.text || "").slice(0, 1500);
  const r = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${ELEVENLABS_VOICE_ID}`, {
    method: "POST", headers: { "xi-api-key": ELEVENLABS_API_KEY, "content-type": "application/json" },
    body: JSON.stringify({ text, model_id: "eleven_multilingual_v2" })
  });
  if (!r.ok) return res.status(502).json({ error: "tts_upstream" });
  res.set("content-type", "audio/mpeg"); res.send(Buffer.from(await r.arrayBuffer()));
});

// Diagnostyka: otwórz /diag?t=TWOJE_HASLO w przeglądarce, aby zobaczyć, co odpowiada dostawca AI
app.get("/diag", async (req, res) => {
  if (APP_TOKEN && req.query.t !== APP_TOKEN) return res.status(401).send("unauthorized");
  const out = { provider: GEMINI_API_KEY ? "gemini" : "anthropic", model: GEMINI_API_KEY ? GEMINI_MODEL : MODEL };
  try {
    if (GEMINI_API_KEY) {
      const { res: r, model } = await fetchGeminiWithFallback("generateContent", {
        contents: [{ role: "user", parts: [{ text: "Cześć" }] }]
      });
      out.usedModel = model;
      out.status = r.status;
      out.body = (await r.text()).slice(0, 600);
    } else {
      const r = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST", headers: { "x-api-key": ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01", "content-type": "application/json" },
        body: JSON.stringify({ model: MODEL, max_tokens: 20, messages: [{ role: "user", content: "Cześć" }] })
      });
      out.status = r.status; out.body = (await r.text()).slice(0, 600);
    }
  } catch (e) { out.error = String(e); }
  res.json(out);
});

app.listen(PORT, () => console.log("BRON AI działa na porcie " + PORT));

