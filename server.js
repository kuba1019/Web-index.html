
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
  ELEVENLABS_MODEL_ID = "eleven_multilingual_v2",
  AUTOPARTS_API_KEY,
  MODEL = "claude-sonnet-5-5",
  PORT = 3000
} = process.env;

if (!ANTHROPIC_API_KEY && !GEMINI_API_KEY) {
  console.error("Ustaw GEMINI_API_KEY albo ANTHROPIC_API_KEY");
  process.exit(1);
}

const SYS = "Jesteś BRON AI – osobistym asystentem w języku polskim. Rozmawiasz naturalnie, rzeczowo i z klasą. Odpowiadaj po polsku, zwięźle (na telefonie). Pamiętasz kontekst rozmowy. Gdy używasz wyszukiwania w internecie, podawaj krótko źródła.";

const app = express();

app.set("trust proxy", 1);

app.use(express.json({ limit: "1mb" }));
app.use(express.static("web"));

app.get("/", (req, res) => {
  res.sendFile(path.resolve("index.html"));
});

// CORS – dostęp z GitHub Pages
const allowedOrigins = (
  process.env.CORS_ORIGINS || "https://kuba1019.github.io"
)
  .split(",")
  .map(x => x.trim())
  .filter(Boolean);

app.use((req, res, next) => {
  const origin = req.headers.origin;

  if (origin && allowedOrigins.includes(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
    res.setHeader(
      "Access-Control-Allow-Headers",
      "Content-Type, x-app-token"
    );
    res.setHeader(
      "Access-Control-Allow-Methods",
      "GET, POST, OPTIONS"
    );
  }

  if (req.method === "OPTIONS") {
    return res.sendStatus(204);
  }

  next();
});

// Wspólny limit zapytań API
const hits = new Map();

app.use("/api", (req, res, next) => {
  const key = req.ip;
  const now = Date.now();

  const requests = (hits.get(key) || [])
    .filter(time => now - time < 60000);

  if (requests.length >= 20) {
    return res.status(429).json({
      error: "rate_limited",
      message: "Za dużo zapytań. Spróbuj ponownie za minutę."
    });
  }

  requests.push(now);
  hits.set(key, requests);

  next();
});

// Autoryzacja BRON AI i ElevenLabs
function requireAppToken(req, res, next) {
  if (APP_TOKEN && req.get("x-app-token") !== APP_TOKEN) {
    return res.status(401).json({
      error: "unauthorized"
    });
  }

  next();
}

const sleep = ms =>
  new Promise(resolve => setTimeout(resolve, ms));

// --------------------------------------------------
// BRON PARTS FINDER – wyszukiwanie numerów OEM
// --------------------------------------------------

app.post("/api/parts/search", async (req, res) => {
  const query = String(
    req.body?.query || req.body?.q || ""
  ).trim();

  if (!query || query.length < 2 || query.length > 80) {
    return res.status(400).json({
      error: "invalid_query",
      message: "Wpisz prawidłowy numer części."
    });
  }

  if (!AUTOPARTS_API_KEY) {
    return res.status(503).json({
      error: "parts_api_not_configured",
      message: "Wyszukiwanie katalogowe nie jest skonfigurowane."
    });
  }

  const url = new URL(
    "https://auto-parts-catalog.apiprofile.com/api/v2/articles-oem/search-by-article-oem-no"
  );

  url.searchParams.set("langId", "4");
  url.searchParams.set("articleOemNo", query);
  url.searchParams.set("page", "1");
  url.searchParams.set("perPage", "30");

  try {
    const upstream = await fetch(url, {
      method: "GET",
      headers: {
        Accept: "application/json",
        "x-apiprofile-key": AUTOPARTS_API_KEY
      },
      signal: AbortSignal.timeout(15000)
    });

    const responseText = await upstream.text();

    let data;

    try {
      data = JSON.parse(responseText);
    } catch {
      data = {
        raw: responseText.slice(0, 1000)
      };
    }

    if (!upstream.ok) {
      console.error(
        "AutoPartsAPI error:",
        upstream.status
      );

      return res.status(
        upstream.status === 429 ? 429 : 502
      ).json({
        error: "parts_provider_error",
        providerStatus: upstream.status,
        message: "Dostawca katalogu nie zwrócił poprawnej odpowiedzi."
      });
    }

    return res.json({
      ok: true,
      source: "AutoPartsAPI",
      query,
      data
    });

  } catch (error) {
    console.error(
      "AutoPartsAPI connection error:",
      error.message
    );

    return res.status(502).json({
      error: "parts_connection_error",
      message: "Nie udało się połączyć z katalogiem części."
    });
  }
});

// --------------------------------------------------
// BRON AI – Gemini
// --------------------------------------------------

async function fetchGeminiWithFallback(action, body) {
  const models = [
    ...new Set([
      GEMINI_MODEL,
      GEMINI_FALLBACK_MODEL
    ].filter(Boolean))
  ];

  const headers = {
    "x-goog-api-key": GEMINI_API_KEY,
    "content-type": "application/json"
  };

  let lastRes = null;

  for (const model of models) {
    const url =
      `https://generativelanguage.googleapis.com/v1beta/models/${model}:${action}`;

    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await fetch(url, {
        method: "POST",
        headers,
        body: JSON.stringify(body)
      });

      if (response.ok) {
        return {
          res: response,
          model
        };
      }

      lastRes = response;

      if (
        response.status !== 503 &&
        response.status !== 429
      ) {
        return {
          res: response,
          model
        };
      }

      if (attempt === 0) {
        await sleep(1200);
      }
    }
  }

  return {
    res: lastRes,
    model: models[models.length - 1]
  };
}

// --------------------------------------------------
// NORMALIZACJA WIADOMOŚCI
// Obsługuje nowy i starszy format aplikacji.
// --------------------------------------------------

function normalizeMessages(body) {
  let source = [];

  if (Array.isArray(body?.messages)) {
    source = body.messages;

  } else if (Array.isArray(body?.message)) {
    source = body.message;

  } else if (typeof body?.message === "string") {
    source = [{
      role: "user",
      content: body.message
    }];

  } else if (
    body?.message &&
    typeof body.message === "object"
  ) {
    source = [body.message];

  } else if (typeof body?.text === "string") {
    source = [{
      role: "user",
      content: body.text
    }];
  }

  return source
    .map(m => {
      if (!m || typeof m !== "object") return null;

      let role = m.role || m.r;
      let content = m.content ?? m.t;

      if (role === "u" || role === "user") {
        role = "user";
      } else if (
        role === "a" ||
        role === "assistant" ||
        role === "model"
      ) {
        role = "assistant";
      } else {
        return null;
      }

      if (typeof content !== "string") return null;

      content = content.trim();

      if (!content) return null;

      return { role, content };
    })
    .filter(Boolean)
    .slice(-24);
}

// --------------------------------------------------
// BRON AI – rozmowa
// --------------------------------------------------

app.post("/api/chat", requireAppToken, async (req, res) => {
  const msgs = normalizeMessages(req.body);

  if (!msgs.length) {
    console.warn("BRON AI: nieprawidłowe wiadomości", {
      receivedKeys: Object.keys(req.body || {}),
      messagesType: Array.isArray(req.body?.messages)
        ? "array"
        : typeof req.body?.messages,
      messageType: Array.isArray(req.body?.message)
        ? "array"
        : typeof req.body?.message
    });

    return res.status(400).json({
      error: "bad_request",
      message: "Nie otrzymano prawidłowej wiadomości. Spróbuj ponownie."
    });
  }

  while (msgs.length && msgs[0].role !== "user") {
    msgs.shift();
  }

  if (!msgs.length) {
    return res.status(400).json({
      error: "bad_request",
      message: "Rozmowa musi zaczynać się od wiadomości użytkownika."
    });
  }

  const useGemini = Boolean(GEMINI_API_KEY);
  const searchEnabled = Boolean(req.body?.search);

  try {
    let up;

    if (useGemini) {
      const body = {
        systemInstruction: {
          parts: [{ text: SYS }]
        },
        contents: msgs.map(m => ({
          role: m.role === "user" ? "user" : "model",
          parts: [{ text: m.content }]
        }))
      };

      if (searchEnabled) {
        body.tools = [{
          google_search: {}
        }];
      }

      ({ res: up } = await fetchGeminiWithFallback(
        "streamGenerateContent?alt=sse",
        body
      ));

    } else {
      const headers = {
        "x-api-key": ANTHROPIC_API_KEY,
        "anthropic-version": "2023-06-01",
        "content-type": "application/json"
      };

      const body = {
        model: MODEL,
        max_tokens: 1024,
        system: SYS,
        messages: msgs,
        stream: true
      };

      if (searchEnabled) {
        body.tools = [{
          type: "web_search_20250305",
          name: "web_search",
          max_uses: 3
        }];
      }

      up = await fetch(
        "https://api.anthropic.com/v1/messages",
        {
          method: "POST",
          headers,
          body: JSON.stringify(body)
        }
      );
    }

    if (!up || !up.ok) {
      const errText = up
        ? await up.text()
        : "Brak odpowiedzi dostawcy AI";

      console.error(
        "Błąd dostawcy AI:",
        up?.status,
        "search:",
        searchEnabled,
        errText
      );

      return res.status(502).json({
        error: "upstream"
      });
    }

    res.set({
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      "connection": "keep-alive",
      "x-accel-buffering": "no"
    });

    const dec = new TextDecoder();
    let buf = "";

    for await (const chunk of up.body) {
      buf += dec
        .decode(chunk, { stream: true })
        .replace(/\r\n/g, "\n");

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
              .filter(x =>
                typeof x.text === "string" && !x.thought
              )
              .map(x => x.text)
              .join("");

          } else if (
            j.type === "content_block_delta" &&
            j.delta?.type === "text_delta"
          ) {
            t = j.delta.text || "";
          }

          if (t) {
            res.write(
              `data: ${JSON.stringify({ t })}\n\n`
            );
          }

        } catch {
          // Pomijamy niekompletne lub nieczytelne fragmenty SSE.
        }
      }
    }

    res.write("data: [DONE]\n\n");
    res.end();

  } catch (error) {
    console.error("Błąd w /api/chat:", error);

    if (!res.headersSent) {
      res.status(500).json({
        error: "server"
      });
    } else {
      res.end();
    }
  }
});

// --------------------------------------------------
// BRON AI – głos ElevenLabs
// --------------------------------------------------

app.post("/api/tts", requireAppToken, async (req, res) => {
  if (!ELEVENLABS_API_KEY || !ELEVENLABS_VOICE_ID) {
    return res.status(501).json({
      error: "tts_off"
    });
  }

  const text = String(req.body?.text || "")
    .trim()
    .slice(0, 1500);

  if (!text) {
    return res.status(400).json({
      error: "empty_text"
    });
  }

  try {
    const r = await fetch(
      `https://api.elevenlabs.io/v1/text-to-speech/${ELEVENLABS_VOICE_ID}`,
      {
        method: "POST",
        headers: {
          "xi-api-key": ELEVENLABS_API_KEY,
          "content-type": "application/json"
        },
        body: JSON.stringify({
          text,
          model_id: ELEVENLABS_MODEL_ID
        })
      }
    );

    if (!r.ok) {
      const errBody = await r.text();

      console.error(
        "Błąd TTS ElevenLabs:",
        r.status,
        errBody
      );

      return res.status(502).json({
        error: "tts_upstream"
      });
    }

    res.set("content-type", "audio/mpeg");
    res.send(Buffer.from(await r.arrayBuffer()));

  } catch (error) {
    console.error(
      "Wyjątek połączenia TTS ElevenLabs:",
      error
    );

    return res.status(502).json({
      error: "tts_upstream"
    });
  }
});

// --------------------------------------------------
// Publiczna diagnostyka bez ujawniania kluczy
// --------------------------------------------------

app.get("/health", (req, res) => {
  res.json({
    status: "online",
    partsApiConfigured: Boolean(AUTOPARTS_API_KEY),
    aiConfigured: Boolean(
      GEMINI_API_KEY || ANTHROPIC_API_KEY
    ),
    ttsConfigured: Boolean(
      ELEVENLABS_API_KEY && ELEVENLABS_VOICE_ID
    )
  });
});

// --------------------------------------------------
// Diagnostyka BRON AI – chroniona APP_TOKEN
// --------------------------------------------------

app.get("/diag", async (req, res) => {
  if (APP_TOKEN && req.query.t !== APP_TOKEN) {
    return res.status(401).send("unauthorized");
  }

  const out = {
    provider: GEMINI_API_KEY ? "gemini" : "anthropic",
    model: GEMINI_API_KEY ? GEMINI_MODEL : MODEL,
    partsApiConfigured: Boolean(AUTOPARTS_API_KEY)
  };

  try {
    if (GEMINI_API_KEY) {
      const { res: r, model } =
        await fetchGeminiWithFallback(
          "generateContent",
          {
            contents: [{
              role: "user",
              parts: [{ text: "Cześć" }]
            }]
          }
        );

      out.usedModel = model;
      out.status = r.status;
      out.body = (await r.text()).slice(0, 600);

    } else {
      const r = await fetch(
        "https://api.anthropic.com/v1/messages",
        {
          method: "POST",
          headers: {
            "x-api-key": ANTHROPIC_API_KEY,
            "anthropic-version": "2023-06-01",
            "content-type": "application/json"
          },
          body: JSON.stringify({
            model: MODEL,
            max_tokens: 20,
            messages: [{
              role: "user",
              content: "Cześć"
            }]
          })
        }
      );

      out.status = r.status;
      out.body = (await r.text()).slice(0, 600);
    }

  } catch (error) {
    out.error = String(error);
  }

  res.json(out);
});

// --------------------------------------------------
// START SERWERA
// --------------------------------------------------

app.listen(PORT, () => {
  console.log(
    "BRON AI i BRON PARTS FINDER działają na porcie " + PORT
  );
});
