import { NextRequest, NextResponse } from "next/server";
import * as cheerio from "cheerio";
import sharp from "sharp";

export const maxDuration = 60;

const MODEL_PRIMARY = process.env.GEMINI_MODEL || "gemini-3.5-flash-lite";
const MAX_CHAPTER_PANELS = 12;

interface AssistantKey {
  id: string;
  apiKey: string;
  model: string;
  cooldownUntil: number;
  inFlight: number;
}

interface BubbleItem {
  xPct: number;
  yPct: number;
  arabic: string;
}

interface TranslatedPanel {
  panelNumber: number;
  image: string;
  captions: string[];
  bubbles: BubbleItem[];
}

interface ChapterCacheEntry {
  title: string;
  nextChapterUrl: string | null;
  panels: TranslatedPanel[];
  updatedAt: number;
}

interface MangaDexChapterSource {
  chapterId: string;
  title: string;
  imageUrls: string[];
}

const globalForWisal = globalThis as typeof globalThis & {
  __wisalChapterCache?: Map<string, ChapterCacheEntry>;
  __wisalAssistants?: AssistantKey[];
  __wisalRoundRobinIdx?: number;
};

const chapterCache =
  globalForWisal.__wisalChapterCache || new Map<string, ChapterCacheEntry>();
globalForWisal.__wisalChapterCache = chapterCache;

function getAssistantPool(): AssistantKey[] {
  const rawList: string[] = [];

  if (process.env.GEMINI_API_KEYS) {
    for (const part of process.env.GEMINI_API_KEYS.split(",")) {
      const k = part.trim();
      if (k) rawList.push(k);
    }
  }

  const singleVars = [
    process.env.GEMINI_API_KEY,
    process.env.GEMINI_API_KEY_2,
    process.env.GEMINI_API_KEY_3,
    process.env.GEMINI_API_KEY_4,
  ];

  for (const v of singleVars) {
    if (v && v.trim()) {
      rawList.push(v.trim());
    }
  }

  const uniqueKeys = Array.from(new Set(rawList));

  if (
    globalForWisal.__wisalAssistants &&
    globalForWisal.__wisalAssistants.length === uniqueKeys.length &&
    globalForWisal.__wisalAssistants.every(
      (a, idx) => a.apiKey === uniqueKeys[idx] && a.model === MODEL_PRIMARY
    )
  ) {
    return globalForWisal.__wisalAssistants;
  }

  const built: AssistantKey[] = uniqueKeys.map((apiKey, idx) => ({
    id: `assistant-${idx + 1}`,
    apiKey,
    model: MODEL_PRIMARY,
    cooldownUntil: 0,
    inFlight: 0,
  }));

  globalForWisal.__wisalAssistants = built;
  return built;
}

function pickBestAssistant(pool: AssistantKey[]): AssistantKey {
  const now = Date.now();
  const available = pool.filter((a) => a.cooldownUntil <= now);
  const candidates = available.length > 0 ? available : pool;

  const sorted = [...candidates].sort((a, b) => {
    if (a.inFlight !== b.inFlight) return a.inFlight - b.inFlight;
    return a.cooldownUntil - b.cooldownUntil;
  });

  const currentIdx = globalForWisal.__wisalRoundRobinIdx ?? 0;
  globalForWisal.__wisalRoundRobinIdx = currentIdx + 1;

  const lowestLoad = sorted[0].inFlight;
  const leastBusy = sorted.filter((item) => item.inFlight === lowestLoad);
  return leastBusy[currentIdx % leastBusy.length];
}

function clampNumber(
  val: unknown,
  min: number,
  max: number,
  fallback: number
): number {
  const num = typeof val === "number" ? val : Number(val);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, Math.round(num)));
}

function isGarbledOrTechnicalText(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return true;
  if (/^(لا توجد نصوص|no text|none|null|\[\]|\{\})$/i.test(trimmed)) {
    return true;
  }
  if (
    /\b(box_?2d|xPct|yPct|boxBg|label|arabic|position|text)\b/i.test(trimmed)
  ) {
    return true;
  }
  const commaCount = (trimmed.match(/,/g) || []).length;
  const digitCount = (trimmed.match(/\d/g) || []).length;
  if (commaCount >= 3 && digitCount >= 4) {
    return true;
  }
  if (/^[\s,.:;[\]{}()\-+*/\\0-9]+$/.test(trimmed)) {
    return true;
  }
  const hasArabic = /[\u0600-\u06FF]/.test(trimmed);
  if (!hasArabic && trimmed.length > 24) {
    return true;
  }
  return false;
}

function sanitizeArabicText(text: string): string {
  const cleaned = text
    .replace(/```json|```/gi, "")
    .replace(/\*\*/g, "")
    .replace(/[{}\[\]"]/g, "")
    .replace(
      /\b(xPct|yPct|box_?2d|boxBg|arabic|position|text|label)\s*[:=]\s*[^,\n]+/gi,
      ""
    )
    .replace(/\s+/g, " ")
    .trim();

  if (isGarbledOrTechnicalText(cleaned)) {
    return "";
  }
  return cleaned;
}

function deOverlapBubbles(items: BubbleItem[]): BubbleItem[] {
  const sorted = [...items].sort((a, b) => a.yPct - b.yPct);
  const placed: BubbleItem[] = [];

  for (const bubble of sorted) {
    const adjustedX = clampNumber(bubble.xPct, 18, 82, 50);
    let finalY = clampNumber(bubble.yPct, 12, 88, 50);

    for (const prev of placed) {
      const dx = Math.abs(adjustedX - prev.xPct);
      const dy = Math.abs(finalY - prev.yPct);

      if (dx < 28 && dy < 12) {
        finalY = clampNumber(prev.yPct + 13, 12, 88, finalY);
      }
    }

    placed.push({
      xPct: adjustedX,
      yPct: finalY,
      arabic: bubble.arabic,
    });
  }

  return placed;
}

function parseBubblesFromBoxOrCoords(raw: string): BubbleItem[] {
  const cleaned = raw.replace(/```json|```/gi, "").trim();

  try {
    const jsonMatch = cleaned.match(/\[[\s\S]*\]/);
    if (jsonMatch) {
      const parsed: unknown = JSON.parse(jsonMatch[0]);
      if (Array.isArray(parsed)) {
        const rawItems: BubbleItem[] = [];

        for (const item of parsed) {
          if (!item || typeof item !== "object") continue;
          const obj = item as Record<string, unknown>;

          const rawArabic =
            typeof obj.arabic === "string"
              ? obj.arabic
              : typeof obj.text === "string"
              ? obj.text
              : typeof obj.label === "string"
              ? obj.label
              : "";

          const arabic = sanitizeArabicText(rawArabic);
          if (!arabic) continue;

          let xPct = 50;
          let yPct = 50;

          if (Array.isArray(obj.box_2d) && obj.box_2d.length >= 4) {
            const ymin = Number(obj.box_2d[0]);
            const xmin = Number(obj.box_2d[1]);
            const ymax = Number(obj.box_2d[2]);
            const xmax = Number(obj.box_2d[3]);

            if (
              Number.isFinite(ymin) &&
              Number.isFinite(xmin) &&
              Number.isFinite(ymax) &&
              Number.isFinite(xmax)
            ) {
              xPct = clampNumber(((xmin + xmax) / 2 / 1000) * 100, 18, 82, 50);
              yPct = clampNumber(((ymin + ymax) / 2 / 1000) * 100, 12, 88, 50);
            }
          } else {
            let defaultY = 50;
            if (obj.position === "top") defaultY = 20;
            else if (obj.position === "bottom") defaultY = 80;

            xPct = clampNumber(obj.xPct ?? obj.x, 18, 82, 50);
            yPct = clampNumber(obj.yPct ?? obj.y, 12, 88, defaultY);
          }

          rawItems.push({ xPct, yPct, arabic });
        }

        if (rawItems.length > 0) {
          return deOverlapBubbles(rawItems);
        }
      }
    }
  } catch {
    // fallback if JSON is truncated
  }

  return [];
}

async function callGeminiOnAssistant(
  assistant: AssistantKey,
  parts: Array<Record<string, unknown>>
): Promise<{ ok: boolean; status: number; text: string; errorMsg?: string }> {
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${assistant.model}:generateContent?key=${assistant.apiKey}`;
  assistant.inFlight += 1;

  try {
    const response = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        contents: [{ role: "user", parts }],
      }),
      signal: AbortSignal.timeout(9500),
    });

    const data = await response.json().catch(() => ({}));

    if (!response.ok) {
      return {
        ok: false,
        status: response.status,
        text: "",
        errorMsg:
          data?.error?.message || `فشل طلب الترجمة (${response.status})`,
      };
    }

    const text =
      data?.candidates?.[0]?.content?.parts
        ?.map((p: { text?: string }) => p?.text || "")
        .join("\n")
        .trim() || "";

    return { ok: true, status: response.status, text };
  } catch {
    return {
      ok: false,
      status: 504,
      text: "",
      errorMsg: "انتهت مهلة الاتصال بالمساعد الذكي",
    };
  } finally {
    assistant.inFlight = Math.max(0, assistant.inFlight - 1);
  }
}

async function callMultiAssistantSmart(
  pool: AssistantKey[],
  parts: Array<Record<string, unknown>>
): Promise<string> {
  if (pool.length === 0) {
    throw new Error("مفتاح GEMINI_API_KEY غير مضبوط في إعدادات الخادم");
  }

  const maxAttempts = Math.min(pool.length * 2, 6);
  let lastError = "فشل طلب الترجمة من المساعد الذكي";

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const assistant = pickBestAssistant(pool);
    const res = await callGeminiOnAssistant(assistant, parts);

    if (res.ok) {
      return res.text;
    }

    lastError = res.errorMsg || lastError;

    if (res.status === 429) {
      assistant.cooldownUntil = Date.now() + 1500;
      if (pool.length === 1 && attempt + 1 < maxAttempts) {
        await new Promise((r) => setTimeout(r, 1200));
      } else {
        await new Promise((r) => setTimeout(r, 20));
      }
      continue;
    }

    if (res.status >= 500) {
      assistant.cooldownUntil = Date.now() + 700;
      await new Promise((r) => setTimeout(r, 80));
      continue;
    }

    throw new Error(lastError);
  }

  throw new Error(lastError);
}

function extractMangaDexChapterId(targetUrl: string): string | null {
  try {
    const parsed = new URL(targetUrl);
    if (!/(^|\.)mangadex\.(org|com)$/i.test(parsed.hostname)) {
      return null;
    }
    const match = parsed.pathname.match(
      /\/chapter\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i
    );
    return match ? match[1] : null;
  } catch {
    return null;
  }
}

async function fetchMangaDexChapter(
  chapterId: string
): Promise<MangaDexChapterSource | null> {
  try {
    const headers = {
      "User-Agent": "WisalReader/1.0 (+https://railway.app)",
      Accept: "application/json",
    };

    const [atHomeRes, metaRes] = await Promise.all([
      fetch(`https://api.mangadex.org/at-home/server/${chapterId}`, {
        headers,
        signal: AbortSignal.timeout(8000),
      }),
      fetch(`https://api.mangadex.org/chapter/${chapterId}`, {
        headers,
        signal: AbortSignal.timeout(6500),
      }).catch(() => null),
    ]);

    if (!atHomeRes.ok) return null;

    const atHomeData = (await atHomeRes.json().catch(() => null)) as {
      baseUrl?: string;
      chapter?: {
        hash?: string;
        data?: string[];
        dataSaver?: string[];
      };
    } | null;

    const baseUrl = atHomeData?.baseUrl;
    const hash = atHomeData?.chapter?.hash;
    const files =
      Array.isArray(atHomeData?.chapter?.dataSaver) &&
      atHomeData!.chapter!.dataSaver!.length > 0
        ? atHomeData!.chapter!.dataSaver!
        : Array.isArray(atHomeData?.chapter?.data)
        ? atHomeData!.chapter!.data!
        : [];

    if (!baseUrl || !hash || files.length === 0) {
      return null;
    }

    const useDataSaver =
      Array.isArray(atHomeData?.chapter?.dataSaver) &&
      atHomeData!.chapter!.dataSaver === files;
    const qualityFolder = useDataSaver ? "data-saver" : "data";

    const imageUrls = files
      .slice(0, MAX_CHAPTER_PANELS)
      .map(
        (fileName) =>
          `${baseUrl.replace(/\/+$/, "")}/${qualityFolder}/${hash}/${fileName}`
      );

    let title = `فصل MangaDex`;
    if (metaRes && metaRes.ok) {
      const metaJson = (await metaRes.json().catch(() => null)) as {
        data?: {
          attributes?: {
            chapter?: string | null;
            title?: string | null;
          };
        };
      } | null;
      const chapNum = metaJson?.data?.attributes?.chapter;
      const chapTitle = metaJson?.data?.attributes?.title;
      if (chapNum && chapTitle) {
        title = `الفصل ${chapNum} — ${chapTitle}`;
      } else if (chapNum) {
        title = `الفصل ${chapNum}`;
      } else if (chapTitle) {
        title = chapTitle;
      }
    }

    return { chapterId, title, imageUrls };
  } catch {
    return null;
  }
}

async function fetchViaFlareSolverr(
  targetUrl: string
): Promise<{ ok: boolean; html: string }> {
  const baseSolverUrl = (process.env.FLARESOLVERR_URL || "").trim();
  if (!baseSolverUrl) {
    return { ok: false, html: "" };
  }

  const endpoint = baseSolverUrl.endsWith("/v1")
    ? baseSolverUrl
    : `${baseSolverUrl.replace(/\/+$/, "")}/v1`;

  try {
    const res = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        cmd: "request.get",
        url: targetUrl,
        maxTimeout: 45000,
      }),
      signal: AbortSignal.timeout(50000),
    });

    if (!res.ok) return { ok: false, html: "" };

    const data = (await res.json().catch(() => null)) as {
      solution?: { response?: string };
    } | null;

    const html = data?.solution?.response || "";
    if (!html || html.length < 500) {
      return { ok: false, html: "" };
    }

    return { ok: true, html };
  } catch {
    return { ok: false, html: "" };
  }
}

async function fetchChapterSmart(
  targetUrl: string
): Promise<{ ok: boolean; status: number; html: string }> {
  const parsed = new URL(targetUrl);
  const origin = parsed.origin;
  const parentPath = parsed.pathname.split("/").slice(0, -1).join("/") || "/";
  const parentUrl = `${origin}${parentPath}${
    parentPath.endsWith("/") ? "" : "/"
  }`;

  const profiles: Array<Record<string, string>> = [
    {
      "User-Agent":
        "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1",
      Accept:
        "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      "Accept-Language": "en-US,en;q=0.9,ar-SA;q=0.8,ar;q=0.7",
      Referer: parentUrl,
      "Sec-Fetch-Dest": "document",
      "Sec-Fetch-Mode": "navigate",
      "Sec-Fetch-Site": "same-origin",
    },
    {
      "User-Agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36",
      Accept:
        "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8",
      "Accept-Language": "en-US,en;q=0.9",
      Referer: `${origin}/`,
      "Upgrade-Insecure-Requests": "1",
      "Sec-Fetch-Dest": "document",
      "Sec-Fetch-Mode": "navigate",
      "Sec-Fetch-Site": "cross-site",
      "Sec-Fetch-User": "?1",
    },
    {
      "User-Agent":
        "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Mobile Safari/537.36",
      Accept:
        "text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8",
      "Accept-Language": "en-US,en;q=0.9",
      Referer: "https://www.google.com/",
    },
  ];

  let lastStatus = 502;

  for (const headers of profiles) {
    try {
      const res = await fetch(targetUrl, {
        headers,
        redirect: "follow",
        signal: AbortSignal.timeout(6500),
      });
      lastStatus = res.status;

      if (res.ok) {
        const html = await res.text();
        const isChallengePage =
          /just a moment|checking your browser|cf-browser-verification|attention required! \| cloudflare|enable javascript and cookies/i.test(
            html
          ) && html.length < 30000;

        if (!isChallengePage) {
          return { ok: true, status: res.status, html };
        }
        lastStatus = 403;
      }
    } catch {
      // try next profile
    }
  }

  return { ok: false, status: lastStatus, html: "" };
}

function extractNextChapterLink(html: string, baseUrl: string): string | null {
  const $ = cheerio.load(html);

  const relNext = $("a[rel='next'], link[rel='next']").attr("href");
  if (relNext) {
    try {
      return new URL(relNext, baseUrl).toString();
    } catch {
      // ignore
    }
  }

  let foundNext: string | null = null;
  $("a").each((_, el) => {
    if (foundNext) return;
    const href = $(el).attr("href") || "";
    const text = $(el).text().trim();
    const cls = `${$(el).attr("class") || ""} ${$(el).attr("id") || ""} ${
      $(el).attr("aria-label") || ""
    }`;

    if (
      href &&
      !href.startsWith("#") &&
      !href.startsWith("javascript:") &&
      (/\b(next|next_episode|next-chapter|btn-next|chap-next)\b/i.test(cls) ||
        /^(next|next chapter|next episode|التالى|التالي)\b/i.test(text))
    ) {
      try {
        const resolved = new URL(href, baseUrl).toString();
        if (resolved !== baseUrl) {
          foundNext = resolved;
        }
      } catch {
        // ignore
      }
    }
  });

  return foundNext;
}

function extractAllChapterImages(html: string, baseUrl: string): string[] {
  const $ = cheerio.load(html);
  const found: string[] = [];
  const seen = new Set<string>();
  const rawCandidates: string[] = [];

  $("img").each((_, el) => {
    const attrs = [
      $(el).attr("data-url"),
      $(el).attr("data-src"),
      $(el).attr("data-lazy-src"),
      $(el).attr("data-original"),
      $(el).attr("data-cfsrc"),
      $(el).attr("data-img"),
      $(el).attr("src"),
    ];
    for (const a of attrs) {
      if (a) rawCandidates.push(a);
    }

    const srcset = $(el).attr("srcset") || $(el).attr("data-srcset");
    if (srcset) {
      for (const part of srcset.split(",")) {
        const u = part.trim().split(/\s+/)[0];
        if (u) rawCandidates.push(u);
      }
    }
  });

  $("script").each((_, el) => {
    const scriptText = $(el).html() || "";
    if (!scriptText) return;

    const cleanScript = scriptText
      .replace(/\\u002F/g, "/")
      .replace(/\\\//g, "/")
      .replace(/\\"/g, '"');

    const matchesWithExt =
      cleanScript.match(
        /https?:\/\/[^"'\\\s<>()]+?\.(?:jpg|jpeg|png|webp)(?:\?[^"'\\\s<>()]*)?/gi
      ) || [];
    rawCandidates.push(...matchesWithExt);

    const fieldMatches =
      cleanScript.match(
        /"(?:url|src|image|img|path)"\s*:\s*"(https?:\/\/[^"]+)"/gi
      ) || [];
    for (const m of fieldMatches) {
      const urlPart = m.match(/https?:\/\/[^"]+/i)?.[0];
      if (urlPart) rawCandidates.push(urlPart);
    }
  });

  const normalizedHtml = html
    .replace(/\\u002F/g, "/")
    .replace(/\\\//g, "/")
    .replace(/&amp;/g, "&");

  const regexMatches =
    normalizedHtml.match(
      /https?:\/\/[^"'\\\s<>()]+?\.(?:jpg|jpeg|png|webp)(?:\?[^"'\\\s<>()]*)?/gi
    ) || [];

  rawCandidates.push(...regexMatches);

  const isExcluded = (u: string) =>
    /logo|icon|avatar|badge|banner|pixel|tracker|sprite|profile|promo|advert|ads|thumb|cover|creator|author|emoji|reaction|button|loading|spinner|favicon/i.test(
      u
    );

  const isHighPriorityPanel = (u: string) =>
    /webtoon-phinf|chapter|episode|comic|manga|manhwa|page|panel|viewer|uploads|cdn|storage|img/i.test(
      u
    );

  const priorityList: string[] = [];
  const regularList: string[] = [];

  for (const raw of rawCandidates) {
    const cleaned = raw.trim();
    if (!cleaned || cleaned.startsWith("data:")) continue;

    try {
      const resolved = new URL(cleaned, baseUrl).toString();
      if (seen.has(resolved)) continue;
      if (isExcluded(resolved)) continue;
      seen.add(resolved);

      if (isHighPriorityPanel(resolved)) {
        priorityList.push(resolved);
      } else {
        regularList.push(resolved);
      }
    } catch {
      // ignore invalid url
    }
  }

  for (const u of [...priorityList, ...regularList]) {
    found.push(u);
  }

  return found;
}

async function tryFetchImageBuffer(
  imgUrl: string,
  targetUrl: string
): Promise<{ buffer: Buffer; mimeType: string } | null> {
  const parsedTarget = new URL(targetUrl);
  const isMangaDexImg = /mangadex/i.test(imgUrl);

  const referers = isMangaDexImg
    ? ["https://mangadex.org/", targetUrl]
    : [
        targetUrl,
        `${parsedTarget.origin}/`,
        "https://m.webtoons.com/",
        "https://www.webtoons.com/",
      ];

  for (const ref of referers) {
    try {
      const res = await fetch(imgUrl, {
        headers: {
          "User-Agent":
            "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1",
          Accept: "image/avif,image/webp,image/apng,image/*,*/*;q=0.8",
          "Accept-Language": "en-US,en;q=0.9",
          Referer: ref,
          "Sec-Fetch-Dest": "image",
          "Sec-Fetch-Mode": "no-cors",
          "Sec-Fetch-Site": "cross-site",
        },
        redirect: "follow",
        signal: AbortSignal.timeout(5500),
      });

      if (!res.ok) continue;

      const contentType = res.headers.get("content-type") || "image/jpeg";
      if (contentType.includes("text/html") || contentType.includes("svg")) {
        continue;
      }

      const arr = await res.arrayBuffer();
      const buf = Buffer.from(arr);
      if (buf.length < 1500) continue;

      return { buffer: buf, mimeType: contentType };
    } catch {
      // try next referer
    }
  }

  return null;
}

async function prepareCleanPanelImage(
  rawBuffer: Buffer
): Promise<{ displayImage: string; geminiBuffer: Buffer } | null> {
  let meta;
  try {
    meta = await sharp(rawBuffer).metadata();
  } catch {
    return null;
  }

  if (!meta.width || !meta.height || meta.width < 180 || meta.height < 180) {
    return null;
  }

  const [displayBuffer, geminiBuffer] = await Promise.all([
    sharp(rawBuffer)
      .resize({
        width: meta.width > 920 ? 920 : meta.width,
        withoutEnlargement: true,
      })
      .jpeg({ quality: 82 })
      .toBuffer(),
    sharp(rawBuffer)
      .resize({
        width: meta.width > 480 ? 480 : meta.width,
        withoutEnlargement: true,
      })
      .jpeg({ quality: 58 })
      .toBuffer(),
  ]);

  return {
    displayImage: `data:image/jpeg;base64,${displayBuffer.toString("base64")}`,
    geminiBuffer,
  };
}

async function translatePreparedPanelAccurate(
  pool: AssistantKey[],
  displayImage: string,
  geminiBuffer: Buffer,
  panelNumber: number
): Promise<TranslatedPanel> {
  const promptText = `أنت مترجم مانهوا محترف وذكي. اقرأ كل نص أو فقاعة حوار أو عبارة إنجليزية في هذه اللوحة (بما فيها النصوص المقسومة أو المكتوبة على الخلفية أو في أسفل اللوحة) وترجمها بأسلوب مانهوا عربي طبيعي ومفهوم وليس ترجمة حرفية جافة أو آلية:
1. حدد مركز كل فقاعة أو عبارة عبر "box_2d": [ymin, xmin, ymax, xmax] (0-1000) حول النص أو الفقاعة نفسها.
2. اكتب "arabic" بعربية سلسة وواضحة ومناسبة للسياق الدرامي/الكوميدي للمانهوا بدون أي رموز أو أرقام أو إنجليزي خام.

أعد JSON فقط:
[{"box_2d":[120,250,240,750],"arabic":"ترجمة طبيعية للمانهوا"}]
إذا لا يوجد نص إنجليزي ظاهر أعد [].`;

  let bubbles: BubbleItem[] = [];

  try {
    const geminiRaw = await callMultiAssistantSmart(pool, [
      {
        inlineData: {
          mimeType: "image/jpeg",
          data: geminiBuffer.toString("base64"),
        },
      },
      { text: promptText },
    ]);

    bubbles = parseBubblesFromBoxOrCoords(geminiRaw);
  } catch {
    bubbles = [];
  }

  return {
    panelNumber,
    image: displayImage,
    captions: bubbles.map((b) => b.arabic),
    bubbles,
  };
}

async function prefetchChapterInBackground(targetUrl: string) {
  try {
    if (chapterCache.has(targetUrl)) return;

    const mdChapterId = extractMangaDexChapterId(targetUrl);
    let pageTitle = "الفصل المترجم";
    let nextChapterUrl: string | null = null;
    let allImageUrls: string[] = [];

    if (mdChapterId) {
      const md = await fetchMangaDexChapter(mdChapterId);
      if (!md) return;
      pageTitle = md.title;
      allImageUrls = md.imageUrls;
    } else {
      const pageRes = await fetchChapterSmart(targetUrl);
      if (!pageRes.ok) return;

      const $ = cheerio.load(pageRes.html);
      pageTitle =
        $("meta[property='og:title']").attr("content")?.trim() ||
        $("h1").first().text().trim() ||
        $("title").text().trim() ||
        "الفصل المترجم";
      nextChapterUrl = extractNextChapterLink(pageRes.html, targetUrl);
      allImageUrls = extractAllChapterImages(pageRes.html, targetUrl).slice(
        0,
        MAX_CHAPTER_PANELS
      );
    }

    const fetched = await Promise.all(
      allImageUrls.map((u) => tryFetchImageBuffer(u, targetUrl))
    );

    const panels: TranslatedPanel[] = [];
    for (const item of fetched) {
      if (!item) continue;
      const prepared = await prepareCleanPanelImage(item.buffer);
      if (!prepared) continue;
      panels.push({
        panelNumber: panels.length + 1,
        image: prepared.displayImage,
        captions: [],
        bubbles: [],
      });
    }

    if (panels.length > 0 && !chapterCache.has(targetUrl)) {
      chapterCache.set(targetUrl, {
        title: pageTitle,
        nextChapterUrl,
        panels,
        updatedAt: Date.now(),
      });
    }
  } catch {
    // ignore background prefetch error
  }
}

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const targetUrl = typeof body?.url === "string" ? body.url.trim() : "";
    const mode = body?.mode === "fetch" ? "fetch" : "broadcast";
    const streamMode = body?.stream === true && mode === "broadcast";

    if (!targetUrl) {
      return NextResponse.json(
        { error: "يرجى إدخال رابط الفصل أولاً" },
        { status: 400 }
      );
    }

    const pool = getAssistantPool();
    if (mode === "broadcast" && pool.length === 0) {
      return NextResponse.json(
        { error: "مفتاح GEMINI_API_KEY غير مضبوط في إعدادات الخادم" },
        { status: 500 }
      );
    }

    const cached = chapterCache.get(targetUrl);
    if (
      cached &&
      mode === "broadcast" &&
      cached.panels.length > 0 &&
      cached.panels.some((p) => p.bubbles.length > 0 || p.captions.length > 0)
    ) {
      if (cached.nextChapterUrl) {
        void prefetchChapterInBackground(cached.nextChapterUrl);
      }

      const translationSummary = cached.panels
        .map((p) =>
          p.captions.length > 0
            ? `اللوحة ${p.panelNumber}:\n${p.captions.join("\n")}`
            : `اللوحة ${p.panelNumber}:\n(بدون حوار)`
        )
        .join("\n\n");

      if (streamMode) {
        const encoder = new TextEncoder();
        const readable = new ReadableStream({
          start(controller) {
            controller.enqueue(
              encoder.encode(
                JSON.stringify({
                  type: "meta",
                  title: cached.title,
                  nextChapterUrl: cached.nextChapterUrl,
                  totalPanels: cached.panels.length,
                }) + "\n"
              )
            );

            for (const panel of cached.panels) {
              controller.enqueue(
                encoder.encode(
                  JSON.stringify({ type: "panel", panel }) + "\n"
                )
              );
            }

            controller.enqueue(
              encoder.encode(
                JSON.stringify({
                  type: "done",
                  translation: translationSummary,
                }) + "\n"
              )
            );
            controller.close();
          },
        });

        return new Response(readable, {
          status: 200,
          headers: {
            "Content-Type": "application/x-ndjson; charset=utf-8",
            "Cache-Control": "no-cache",
          },
        });
      }

      return NextResponse.json(
        {
          title: cached.title,
          nextChapterUrl: cached.nextChapterUrl,
          translation: translationSummary,
          images: cached.panels.map((p) => p.image),
          panels: cached.panels,
        },
        { status: 200 }
      );
    }

    let pageTitle = "الفصل المترجم";
    let nextChapterUrl: string | null = null;
    let allImageUrls: string[] = [];

    const mdChapterId = extractMangaDexChapterId(targetUrl);

    if (mdChapterId) {
      const mdData = await fetchMangaDexChapter(mdChapterId);
      if (!mdData || mdData.imageUrls.length === 0) {
        return NextResponse.json(
          {
            error:
              "تعذر جلب صفحات هذا الفصل من MangaDex؛ تأكدي أن الفصل متاح للعامة وأن الرابط صحيح.",
          },
          { status: 502 }
        );
      }
      pageTitle = mdData.title;
      allImageUrls = mdData.imageUrls;
    } else {
      let html = "";
      const pageRes = await fetchChapterSmart(targetUrl);
      if (pageRes.ok) {
        html = pageRes.html;
      } else if (pageRes.status === 403 && process.env.FLARESOLVERR_URL) {
        const solved = await fetchViaFlareSolverr(targetUrl);
        if (solved.ok) {
          html = solved.html;
        }
      }

      if (!html) {
        return NextResponse.json(
          {
            error:
              pageRes.status === 403
                ? "هذا الموقع محمي بجدار حماية يمنع الوصول الآلي من السيرفر (403)؛ جرّبي رابط فصل من موقع آخر لا يستخدم حماية Cloudflare أو اربطي FLARESOLVERR_URL."
                : `تعذر فتح صفحة الفصل (${pageRes.status})`,
          },
          { status: pageRes.status === 403 ? 403 : 502 }
        );
      }

      const $ = cheerio.load(html);
      pageTitle =
        $("meta[property='og:title']").attr("content")?.trim() ||
        $("h1").first().text().trim() ||
        $("title").text().trim() ||
        "الفصل المترجم";

      nextChapterUrl = extractNextChapterLink(html, targetUrl);
      if (nextChapterUrl) {
        void prefetchChapterInBackground(nextChapterUrl);
      }

      allImageUrls = extractAllChapterImages(html, targetUrl);
    }

    if (allImageUrls.length === 0) {
      return NextResponse.json(
        {
          error:
            "تم فتح الصفحة ولكن لم تظهر روابط لوحات الفصل في الكود؛ تأكدي أن الرابط هو رابط الفصل نفسه وليس صفحة المعلومات.",
        },
        { status: 404 }
      );
    }

    const candidateUrls = allImageUrls.slice(0, MAX_CHAPTER_PANELS);
    const fetchedBuffers = await Promise.all(
      candidateUrls.map((u) => tryFetchImageBuffer(u, targetUrl))
    );

    const preparedPanels: Array<{
      panelNumber: number;
      displayImage: string;
      geminiBuffer: Buffer;
    }> = [];

    for (const fetched of fetchedBuffers) {
      if (!fetched) continue;
      const prepared = await prepareCleanPanelImage(fetched.buffer);
      if (!prepared) continue;
      preparedPanels.push({
        panelNumber: preparedPanels.length + 1,
        displayImage: prepared.displayImage,
        geminiBuffer: prepared.geminiBuffer,
      });
    }

    if (preparedPanels.length === 0) {
      return NextResponse.json(
        {
          error:
            "المصدر يحجب تحميل صور اللوحات مباشرة من الخادم؛ جرّبي رابط فصل من موقع مانهوا يتيح عرض الصور مباشرة.",
        },
        { status: 502 }
      );
    }

    if (mode === "fetch") {
      const fetchPanels: TranslatedPanel[] = preparedPanels.map((p) => ({
        panelNumber: p.panelNumber,
        image: p.displayImage,
        captions: [],
        bubbles: [],
      }));

      chapterCache.set(targetUrl, {
        title: pageTitle,
        nextChapterUrl,
        panels: fetchPanels,
        updatedAt: Date.now(),
      });

      return NextResponse.json(
        {
          title: pageTitle,
          nextChapterUrl,
          translation: "",
          images: fetchPanels.map((p) => p.image),
          panels: fetchPanels,
        },
        { status: 200 }
      );
    }

    const CONCURRENCY = Math.min(Math.max(pool.length, 1), 4);

    if (streamMode) {
      const encoder = new TextEncoder();
      const readable = new ReadableStream({
        async start(controller) {
          const resultsByIndex: Array<TranslatedPanel> = preparedPanels.map(
            (p) => ({
              panelNumber: p.panelNumber,
              image: p.displayImage,
              captions: [],
              bubbles: [],
            })
          );
          let nextFlushIndex = 0;

          const flushReadyPanels = () => {
            while (nextFlushIndex < resultsByIndex.length) {
              const ready = resultsByIndex[nextFlushIndex];
              controller.enqueue(
                encoder.encode(
                  JSON.stringify({
                    type: "panel",
                    panel: ready,
                    progress: nextFlushIndex + 1,
                    total: preparedPanels.length,
                  }) + "\n"
                )
              );
              nextFlushIndex++;
            }
          };

          try {
            controller.enqueue(
              encoder.encode(
                JSON.stringify({
                  type: "meta",
                  title: pageTitle,
                  nextChapterUrl,
                  totalPanels: preparedPanels.length,
                }) + "\n"
              )
            );

            for (let i = 0; i < preparedPanels.length; i += CONCURRENCY) {
              const chunk = preparedPanels.slice(i, i + CONCURRENCY);
              await Promise.all(
                chunk.map(async (p, offset) => {
                  const idx = i + offset;
                  try {
                    const translated = await translatePreparedPanelAccurate(
                      pool,
                      p.displayImage,
                      p.geminiBuffer,
                      p.panelNumber
                    );
                    resultsByIndex[idx] = translated;
                  } catch {
                    resultsByIndex[idx] = {
                      panelNumber: p.panelNumber,
                      image: p.displayImage,
                      captions: [],
                      bubbles: [],
                    };
                  }
                })
              );
              flushReadyPanels();
            }

            const translationSummary = buildPanelsSummarySafe(resultsByIndex);

            chapterCache.set(targetUrl, {
              title: pageTitle,
              nextChapterUrl,
              panels: resultsByIndex,
              updatedAt: Date.now(),
            });

            controller.enqueue(
              encoder.encode(
                JSON.stringify({
                  type: "done",
                  translation: translationSummary,
                }) + "\n"
              )
            );
            controller.close();
          } catch {
            const fallbackSummary = buildPanelsSummarySafe(resultsByIndex);
            controller.enqueue(
              encoder.encode(
                JSON.stringify({
                  type: "done",
                  translation: fallbackSummary,
                }) + "\n"
              )
            );
            controller.close();
          }
        },
      });

      return new Response(readable, {
        status: 200,
        headers: {
          "Content-Type": "application/x-ndjson; charset=utf-8",
          "Cache-Control": "no-cache",
        },
      });
    }

    const translatedPanels: TranslatedPanel[] = [];
    for (let i = 0; i < preparedPanels.length; i += CONCURRENCY) {
      const chunk = preparedPanels.slice(i, i + CONCURRENCY);
      const chunkResults = await Promise.all(
        chunk.map(async (p) => {
          try {
            return await translatePreparedPanelAccurate(
              pool,
              p.displayImage,
              p.geminiBuffer,
              p.panelNumber
            );
          } catch {
            return {
              panelNumber: p.panelNumber,
              image: p.displayImage,
              captions: [],
              bubbles: [],
            };
          }
        })
      );
      translatedPanels.push(...chunkResults);
    }

    const translationSummary = buildPanelsSummarySafe(translatedPanels);

    chapterCache.set(targetUrl, {
      title: pageTitle,
      nextChapterUrl,
      panels: translatedPanels,
      updatedAt: Date.now(),
    });

    return NextResponse.json(
      {
        title: pageTitle,
        nextChapterUrl,
        translation: translationSummary,
        images: translatedPanels.map((p) => p.image),
        panels: translatedPanels,
      },
      { status: 200 }
    );
  } catch (err) {
    return NextResponse.json(
      {
        error:
          err instanceof Error ? err.message : "حدث خطأ غير متوقع أثناء الترجمة",
      },
      { status: 500 }
    );
  }
}

function buildPanelsSummarySafe(panels: TranslatedPanel[]): string {
  return panels
    .map((p) =>
      p.captions.length > 0
        ? `اللوحة ${p.panelNumber}:\n${p.captions.join("\n")}`
        : `اللوحة ${p.panelNumber}:\n(بدون حوار)`
    )
    .join("\n\n");
}
