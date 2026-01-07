import express from "express";
import cors from "cors";
import fetch from "node-fetch";
import * as cheerio from "cheerio";

const app = express();

/**
 * 🔐 CORS autorisé
 * - Cloudflare Pages (prod)
 * - Localhost (dev)
 */
const ALLOWED_ORIGINS = [
  "https://recettes-planner-frontend.pages.dev",
  "http://localhost:5500",
  "http://127.0.0.1:5500",
];

app.use(
  cors({
    origin(origin, cb) {
      // Autorise requêtes sans origin (curl, serveur à serveur)
      if (!origin) return cb(null, true);
      if (ALLOWED_ORIGINS.includes(origin)) return cb(null, true);
      return cb(new Error("CORS bloqué pour : " + origin));
    },
    methods: ["GET", "POST", "OPTIONS"],
    allowedHeaders: ["Content-Type"],
  })
);

app.use(express.json({ limit: "1mb" }));

// 🔎 Routes de test
app.get("/", (_req, res) => res.send("OK"));
app.get("/health", (_req, res) => res.json({ ok: true }));

function safeStr(v) {
  return (v ?? "").toString().trim();
}

function uniq(arr) {
  const out = [];
  const seen = new Set();
  for (const x of arr) {
    const k = safeStr(x);
    if (!k) continue;
    const key = k.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(k);
  }
  return out;
}

// ISO8601 duration: PT45M, PT1H20M...
function isoDurationToText(d) {
  const s = safeStr(d);
  if (!s || !s.startsWith("P")) return "";
  const m = s.match(/PT(?:(\d+)H)?(?:(\d+)M)?/i);
  if (!m) return s;
  const h = parseInt(m[1] || "0", 10);
  const min = parseInt(m[2] || "0", 10);
  if (!h && !min) return "";
  if (h && min) return `${h} h ${min} min`;
  if (h) return `${h} h`;
  return `${min} min`;
}

function pickImage(img) {
  if (!img) return "";
  if (typeof img === "string") return img;
  if (Array.isArray(img)) return pickImage(img[0]);
  if (typeof img === "object") {
    return img.url || img.contentUrl || "";
  }
  return "";
}

function normalizeInstructions(instr) {
  if (!instr) return [];
  if (typeof instr === "string") {
    return uniq(instr.split("\n").map(s => s.trim()).filter(Boolean));
  }
  if (Array.isArray(instr)) {
    const steps = [];
    for (const it of instr) {
      if (typeof it === "string") steps.push(it);
      else if (it?.text) steps.push(it.text);
      else if (it?.name) steps.push(it.name);

      if (Array.isArray(it?.itemListElement)) {
        for (const sub of it.itemListElement) {
          if (typeof sub === "string") steps.push(sub);
          else if (sub?.text) steps.push(sub.text);
        }
      }
    }
    return uniq(steps.map(safeStr).filter(Boolean));
  }
  return [];
}

// Heuristique inversion ingrédients / étapes
function looksLikeIngredient(line) {
  const s = (line || "").toLowerCase();
  return /\b(g|kg|ml|cl|l|cuillère|tasse|pincée|oeuf|œuf)\b/.test(s) || /^\d/.test(s);
}

function looksLikeStep(line) {
  const s = (line || "").toLowerCase();
  return /\b(mélanger|ajouter|cuire|préchauffer|verser|laisser|remuer|servir)\b/.test(s);
}

function maybeSwapIngredientsSteps(obj) {
  const ing = obj.ingredients || [];
  const st = obj.steps || [];
  if (!ing.length || !st.length) return obj;

  const ingStepScore = ing.filter(looksLikeStep).length;
  const stIngScore = st.filter(looksLikeIngredient).length;

  if (ingStepScore > stIngScore) {
    return { ...obj, ingredients: st, steps: ing };
  }
  return obj;
}

function extractRecipeFromJsonLd($) {
  const scripts = $('script[type="application/ld+json"]').toArray();
  for (const sc of scripts) {
    try {
      const json = JSON.parse($(sc).text());
      const graph = json["@graph"] || [json];
      for (const item of graph) {
        if (item["@type"]?.toLowerCase?.() === "recipe") {
          return {
            title: safeStr(item.name),
            imageUrl: pickImage(item.image),
            category: safeStr(item.recipeCategory) || "Plat",
            time: isoDurationToText(item.totalTime),
            ingredients: uniq((item.recipeIngredient || []).map(safeStr)),
            steps: normalizeInstructions(item.recipeInstructions),
          };
        }
      }
    } catch {}
  }
  return null;
}

function extractRecipeFallback($, url) {
  return {
    title: safeStr($("h1").first().text()),
    imageUrl: safeStr($('meta[property="og:image"]').attr("content")),
    category: "Plat",
    time: "",
    ingredients: uniq(
      $("li")
        .map((_, el) => safeStr($(el).text()))
        .get()
        .filter(t => t.length < 200)
    ).slice(0, 80),
    steps: uniq(
      $("ol li")
        .map((_, el) => safeStr($(el).text()))
        .get()
        .filter(t => t.length > 10)
    ).slice(0, 60),
    sourceUrl: url,
  };
}

app.post("/api/import", async (req, res) => {
  try {
    const url = safeStr(req.body?.url);
    if (!url) return res.status(400).json({ error: "URL manquante" });

    const resp = await fetch(url, {
      headers: { "User-Agent": "Mozilla/5.0" },
    });

    if (!resp.ok) {
      return res.status(400).json({ error: "HTTP " + resp.status });
    }

    const html = await resp.text();
    const $ = cheerio.load(html);

    const data = extractRecipeFromJsonLd($) || extractRecipeFallback($, url);
    const fixed = maybeSwapIngredientsSteps({ ...data, sourceUrl: url });

    res.json(fixed);
  } catch (e) {
    res.status(500).json({ error: e.message || "Erreur serveur" });
  }
});

/**
 * 🚀 PORT dynamique (Render / Railway / autre)
 */
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log("✅ Backend import lancé sur le port", PORT);
});
