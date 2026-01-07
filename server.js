import express from "express";
import cors from "cors";
import fetch from "node-fetch";
import * as cheerio from "cheerio";

const app = express();

/**
 * ✅ CORS : autorise ton site Cloudflare Pages + tes tests en local
 * Remplace l'URL pages.dev si tu changes de domaine plus tard (ou ajoute ton domaine).
 */
const ALLOWED_ORIGINS = [
  "https://recettes-planner-frontend.pages.dev",
  "http://localhost:5500",
  "http://127.0.0.1:5500",
];

app.use(
  cors({
    origin(origin, cb) {
      // Autorise les requêtes sans origin (curl, serveur à serveur)
      if (!origin) return cb(null, true);
      if (ALLOWED_ORIGINS.includes(origin)) return cb(null, true);
      return cb(new Error("CORS: Origin non autorisée: " + origin));
    },
    methods: ["GET", "POST", "OPTIONS"],
    allowedHeaders: ["Content-Type"],
  })
);

app.use(express.json({ limit: "1mb" }));

// ✅ Route santé (pratique pour tester Render)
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
    return uniq(instr.split("\n").map((s) => s.trim()).filter(Boolean));
  }
  if (Array.isArray(instr)) {
    const steps = [];
    for (const it of instr) {
      if (typeof it === "string") {
        steps.push(it);
      } else if (typeof it === "object" && it) {
        if (it.text) steps.push(it.text);
        if (it.name && !it.text) steps.push(it.name);
        if (Array.isArray(it.itemListElement)) {
          for (const sub of it.itemListElement) {
            if (typeof sub === "string") steps.push(sub);
            else if (sub?.text) steps.push(sub.text);
          }
        }
      }
    }
    return uniq(steps.map((s) => safeStr(s)).filter(Boolean));
  }
  return [];
}

// --- Heuristique: certains sites inversent ingredients/steps (ex: HealthyFoodCreation)
function looksLikeIngredient(line) {
  const s = (line || "").toLowerCase();
  return (
    /\b(g|kg|ml|cl|l|càs|cas|cs|càc|cac|cc|cuillère|tasse|pincée|sachet|verre|tranche|oeuf|œuf|poignée)\b/.test(
      s
    ) || /^\d/.test(s)
  );
}

function looksLikeStep(line) {
  const s = (line || "").toLowerCase();
  return (
    /\b(mélanger|ajouter|faire|cuire|préchauffer|verser|incorporer|réserver|laisser|dorer|mijoter|remuer|chauffer|couper|mettre|servir)\b/.test(
      s
    ) || /\b(min|minutes|heure|heures)\b/.test(s)
  );
}

function maybeSwapIngredientsSteps(obj) {
  const ing = Array.isArray(obj.ingredients) ? obj.ingredients : [];
  const st = Array.isArray(obj.steps) ? obj.steps : [];
  if (!ing.length || !st.length) return obj;

  const ingLooksSteps = ing.reduce((a, x) => a + (looksLikeStep(x) ? 1 : 0), 0);
  const ingLooksIng = ing.reduce((a, x) => a + (looksLikeIngredient(x) ? 1 : 0), 0);
  const stLooksIng = st.reduce((a, x) => a + (looksLikeIngredient(x) ? 1 : 0), 0);
  const stLooksSteps = st.reduce((a, x) => a + (looksLikeStep(x) ? 1 : 0), 0);

  // swap si ingrédients ressemblent plus à des étapes ET étapes ressemblent plus à des ingrédients
  if (ingLooksSteps > ingLooksIng && stLooksIng > stLooksSteps) {
    return { ...obj, ingredients: st, steps: ing };
  }
  return obj;
}

function extractRecipeFromJsonLd($) {
  const scripts = $('script[type="application/ld+json"]').toArray();
  const candidates = [];

  for (const sc of scripts) {
    const raw = $(sc).contents().text();
    if (!raw) continue;
    let json;
    try {
      json = JSON.parse(raw);
    } catch {
      continue;
    }

    const pushIfRecipe = (obj) => {
      if (!obj || typeof obj !== "object") return;
      const t = obj["@type"];
      const types = Array.isArray(t) ? t : [t];
      const isRecipe = types.map((x) => safeStr(x).toLowerCase()).includes("recipe");
      if (isRecipe) candidates.push(obj);
    };

    if (Array.isArray(json)) {
      for (const item of json) pushIfRecipe(item);
      continue;
    }

    if (json["@graph"] && Array.isArray(json["@graph"])) {
      for (const item of json["@graph"]) pushIfRecipe(item);
      continue;
    }

    pushIfRecipe(json);
  }

  if (!candidates.length) return null;

  const r = candidates[0];

  const title = safeStr(r.name);
  const imageUrl = pickImage(r.image);
  const category = safeStr(r.recipeCategory) || safeStr(r.category) || "Plat";

  let time = isoDurationToText(r.totalTime);
  if (!time) {
    const prep = isoDurationToText(r.prepTime);
    const cook = isoDurationToText(r.cookTime);
    if (prep && cook) time = `${prep} + ${cook}`;
    else time = prep || cook || "";
  }

  const ingredients = uniq((r.recipeIngredient || r.ingredients || []).map(safeStr));
  const steps = normalizeInstructions(r.recipeInstructions);

  return { title, time, category, imageUrl, ingredients, steps };
}

function extractRecipeFallback($, url) {
  const title =
    safeStr($("h1").first().text()) ||
    safeStr($('meta[property="og:title"]').attr("content")) ||
    "";

  const imageUrl = safeStr($('meta[property="og:image"]').attr("content")) || "";

  let ingredients = [];
  $('[class*="ingredient"], [data-qa*="ingredient"], li').each((_, el) => {
    const t = safeStr($(el).text().replace(/\s+/g, " "));
    if (t && t.length < 200) ingredients.push(t);
  });
  ingredients = uniq(ingredients).slice(0, 80);

  let steps = [];
  $('[class*="step"], [data-qa*="step"], ol li, .instructions li, .preparation li').each((_, el) => {
    const t = safeStr($(el).text().replace(/\s+/g, " "));
    if (t && t.length >= 10 && t.length < 700) steps.push(t);
  });
  steps = uniq(steps).slice(0, 60);

  return { title, time: "", category: "Plat", imageUrl, ingredients, steps, sourceUrl: url };
}

app.post("/api/import", async (req, res) => {
  try {
    const url = safeStr(req.body?.url);
    if (!url) return res.status(400).json({ error: "URL manquante" });

    const resp = await fetch(url, {
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome Safari",
      },
    });

    if (!resp.ok) {
      return res.status(400).json({ error: "Impossible de récupérer la page (HTTP " + resp.status + ")" });
    }

    const html = await resp.text();
    const $ = cheerio.load(html);

    const recipeLd = extractRecipeFromJsonLd($);

    const data = recipeLd ? { ...recipeLd, sourceUrl: url } : extractRecipeFallback($, url);

    if (!data.title && (!data.ingredients?.length && !data.steps?.length)) {
      return res.status(422).json({
        error:
          "Import impossible : ce site ne fournit pas de données recette (JSON-LD) et le fallback n’a rien trouvé.",
      });
    }

    const fixed = maybeSwapIngredientsSteps(data);
    res.json(fixed);
  } catch (e) {
    res.status(500).json({ error: e?.message || "Erreur serveur" });
  }
});

/** ✅ IMPORTANT pour Render/Railway : écouter process.env.PORT */
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log("✅ Import backend prêt sur le port:", PORT);
});
