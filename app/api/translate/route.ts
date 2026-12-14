import { NextRequest, NextResponse } from "next/server";
import * as cheerio from "cheerio";
import sharp from "sharp";

export const maxDuration = 60;

const MODEL_PRIMARY = process.env.GEMINI_MODEL || "gemini-3.5-flash-lite";
const FALLBACK_MODELS = [
  MODEL_PRIMARY,
  "gemini-2.5-flash",
  "gemini-2.0-flash",
].filter((v, i, arr) => Boolean(v) && arr.indexOf(v) === i);

const MAX_CHAPTER_PANELS = 12;
const GEMINI_TIMEOUT_MS = 11000;
const IMAGE_TIMEOUT_MS = 6500;

interface AssistantKey {
  id: string;
  apiKey: string;
  models: string[];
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
  sourceUrl: string;
  sourceDomain: string;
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

function extractDomainName(rawUrl: string): string {
  try {
    return new URL(rawUrl).hostname.replace(/^www\./i, "");
  } catch {
    return "manhwa-source";
  }
}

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
      (a, idx) =>
        a.apiKey === uniqueKeys[idx] &&
        JSON.stringify(a.models) === JSON.stringify(FALLBACK_MODELS)
    )
  ) {
    return globalForWisal.__wisalAssistants;
  }

  const built: AssistantKey[] = uniqueKeys.map((apiKey, idx) => ({
    id: `assistant-${idx + 1}`,
    apiKey,
    models: [...FALLBACK_MODELS],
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
    /\b(box_?2d|xPct|yPct|boxBg|label|arabic|position|text|scan)\b/i.test(
      trimmed
    )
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
    let finalY = clampNumber(bubble.yPct, 10, 90, 50);

    for (const prev of placed) {
      const dx = Math.abs(adjustedX - prev.xPct);
      const dy = Math.abs(finalY - prev.yPct);

      if (dx < 28 && dy < 12) {
        finalY = clampNumber(prev.yPct + 13, 10, 90, finalY);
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

function parseBubblesFromScanJson(raw: string): BubbleItem[] {
  const cleaned = raw.replace(/```json|```/gi, "").trim();

  try {
    const jsonMatch = cleaned.match(/\[[\s\S]*\]/);
    if (jsonMatch) {
      const parsed: unknown = JSON.parse(jsonMatch[0]);
      if (Array.isArray(parsed)) {
        const rawItems: BubbleItem[] = [];

        parsed.forEach((item: unknown, idx: number) => {
          if (!item || typeof item !== "object") return;
          const obj = item as Record<string, unknown>;

          const rawArabic =
            typeof obj.arabic === "string"
              ? obj.arabic
              : typeof obj.translation === "string"
              ? obj.translation
              : typeof obj.text === "string"
              ? obj.text
              : "";

          const arabic = sanitizeArabicText(rawArabic);
          if (!arabic) return;

          let xPct = 50;
          let yPct = Math.min(85, 20 + idx * 20);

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
              yPct = clampNumber(((ymin + ymax) / 2 / 1000) * 100, 10, 90, yPct);
            }
          } else {
            xPct = clampNumber(obj.xPct ?? obj.x, 18, 82, 50);
            yPct = clampNumber(obj.yPct ?? obj.y, 10, 90, yPct);
          }

          rawItems.push({ xPct, yPct, arabic });
        });

        if (rawItems.length > 0) {
          return deOverlapBubbles(rawItems);
        }
      }
    }
  } catch {
    // fallback below
  }

  const lines = cleaned
    .split(/\n+/)
    .map((l) => sanitizeArabicText(l))
    .filter((l) => /[\u0600-\u06FF]/.test(l) && l.length >= 2);

  if (lines.length > 0) {
    return deOverlapBubbles(
      lines.slice(0, 5).map((arabic, idx) => ({
        xPct: 50,
        yPct: Math.min(85, 22 + idx * 18),
        arabic,
      }))
    );
  }

  return [];
}

async function callGeminiOnAssistant(
  assistant: AssistantKey,
  parts: Array<Record<string, unknown>>
): Promise<{ ok: boolean; status: number; text: string; errorMsg?: string }> {
  assistant.inFlight += 1;
  let lastErrorMsg = "فشل طلب الترجمة";
  let lastStatus = 502;

  try {
    for (const modelName of assistant.models) {
      const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${modelName}:generateContent?key=${assistant.apiKey}`;
      try {
        const response = await fetch(endpoint, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            contents: [{ role: "user", parts }],
          }),
          signal: AbortSignal.timeout(GEMINI_TIMEOUT_MS),
        });

        const data = await response.json().catch(() => ({}));
        lastStatus = response.status;

        if (response.ok) {
          const text =
            data?.candidates?.[0]?.content?.parts
              ?.map((p: { text?: string }) => p?.text || "")
              .join("\n")
              .trim() || "";
          return { ok: true, status: response.status, text };
        }

        lastErrorMsg =
          data?.error?.message || `فشل طلب الترجمة (${response.status})`;

        if (response.status === 404) {
          continue;
        }

        return {
          ok: false,
          status: response.status,
          text: "",
          errorMsg: lastErrorMsg,
        };
      } catch {
        lastStatus = 504;
        lastErrorMsg = "انتهت مهلة الاتصال بالمساعد الذكي";
      }
    }

    return {
      ok: false,
      status: lastStatus,
      text: "",
      errorMsg: lastErrorMsg,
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

  const maxAttempts = Math.min(pool.length * 2, 8);
  let lastError = "فشل طلب الترجمة من المساعد الذكي";

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const assistant = pickBestAssistant(pool);
    const res = await callGeminiOnAssistant(assistant, parts);

    if (res.ok) {
      return res.text;
    }

    lastError = res.errorMsg || lastError;

    if (res.status === 429) {
      assistant.cooldownUntil = Date.now() + 1000;
      await new Promise((r) => setTimeout(r, 50));
      continue;
    }

    if (res.status >= 500 || res.status === 504) {
      assistant.cooldownUntil = Date.now() + 500;
      await new Promise((r) => setTimeout(r, 60));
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
        signal: AbortSignal.timeout(7000),
      }),
      fetch(`https://api.mangadex.org/chapter/${chapterId}`, {
        headers,
        signal: AbortSignal.timeout(5500),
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
        maxTimeout: 40000,
      }),
      signal: AbortSignal.timeout(45000),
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
    },
    {
      "User-Agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36",
      Accept:
        "text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8",
      "Accept-Language": "en-US,en;q=0.9",
      Referer: `${origin}/`,
    },
  ];

  let lastStatus = 502;

  for (const headers of profiles) {
    try {
      const res = await fetch(targetUrl, {
        headers,
        redirect: "follow",
        signal: AbortSignal.timeout(6000),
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
        },
        redirect: "follow",
        signal: AbortSignal.timeout(IMAGE_TIMEOUT_MS),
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
): Promise<{ displayImage: string; scanBuffer: Buffer } | null> {
  let meta;
  try {
    meta = await sharp(rawBuffer).metadata();
  } catch {
    return null;
  }

  if (!meta.width || !meta.height || meta.width < 180 || meta.height < 180) {
    return null;
  }

  const [displayBuffer, scanBuffer] = await Promise.all([
    sharp(rawBuffer)
      .resize({
        width: meta.width > 860 ? 860 : meta.width,
        withoutEnlargement: true,
      })
      .jpeg({ quality: 78 })
      .toBuffer(),
    sharp(rawBuffer)
      .resize({
        width: meta.width > 340 ? 340 : meta.width,
        withoutEnlargement: true,
      })
      .jpeg({ quality: 44 })
      .toBuffer(),
  ]);

  return {
    displayImage: `data:image/jpeg;base64,${displayBuffer.toString("base64")}`,
    scanBuffer,
  };
}

async function scanAndTranslatePanel(
  pool: AssistantKey[],
  displayImage: string,
  scanBuffer: Buffer,
  panelNumber: number,
  sourceTitle: string,
  prevContextSnippet: string
): Promise<{ panel: TranslatedPanel; lastError?: string }> {
  const contextLine = prevContextSnippet
    ? `\nالسياق السابق: "${prevContextSnippet}"`
    : "";

  const scanPrompt = `امسح هذه اللوحة (${sourceTitle}) والتقط كل حوار أو عبارة أو صوت إنجليزي وترجمه إلى عربية طبيعية وسلسة وواضحة كأن المانهوا مترجمة من الأساس (تجنب الترجمة الحرفية الركيكة)، وحدد موقع كل نص عبر "box_2d":[ymin,xmin,ymax,xmax] (0-1000):${contextLine}

أعد JSON فقط:
[{"box_2d":[ymin,xmin,ymax,xmax],"arabic":"الترجمة"}]
إذا لا يوجد نص أعد [].`;

  let bubbles: BubbleItem[] = [];
  let lastError: string | undefined;

  for (let pass = 0; pass < 2; pass++) {
    try {
      const geminiRaw = await callMultiAssistantSmart(pool, [
        {
          inlineData: {
            mimeType: "image/jpeg",
            data: scanBuffer.toString("base64"),
          },
        },
        { text: scanPrompt },
      ]);

      bubbles = parseBubblesFromScanJson(geminiRaw);
      if (bubbles.length > 0) {
        lastError = undefined;
        break;
      }
    } catch (err) {
      lastError =
        err instanceof Error ? err.message : "فشل طلب الترجمة من المساعد الذكي";
    }
  }

  return {
    panel: {
      panelNumber,
      image: displayImage,
      captions: bubbles.map((b) => b.arabic),
      bubbles,
    },
    lastError,
  };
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

function hasAnyTranslatedBubble(panels: TranslatedPanel[]): boolean {
  return panels.some(
    (p) =>
      p.bubbles.some((b) => b.arabic.trim().length > 0) ||
      p.captions.some((c) => c.trim().length > 0)
  );
}

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const targetUrl = typeof body?.url === "string" ? body.url.trim() : "";
    const mode = body?.mode === "fetch" ? "fetch" : "broadcast";
    const forceRefresh = body?.forceRefresh === true;

    if (!targetUrl) {
      return NextResponse.json(
        { error: "يرجى إدخال رابط الفصل أولاً" },
        { status: 400 }
      );
    }

    if (forceRefresh) {
      chapterCache.delete(targetUrl);
    }

    const pool = getAssistantPool();
    if (mode === "broadcast" && pool.length === 0) {
      return NextResponse.json(
        { error: "مفتاح GEMINI_API_KEY غير مضبوط في إعدادات الخادم" },
        { status: 500 }
      );
    }

    const sourceDomain = extractDomainName(targetUrl);

    const cached = chapterCache.get(targetUrl);
    if (
      !forceRefresh &&
      cached &&
      mode === "broadcast" &&
      cached.panels.length > 0 &&
      hasAnyTranslatedBubble(cached.panels)
    ) {
      const cachedCount = cached.panels.reduce(
        (acc, p) => acc + p.bubbles.length,
        0
      );
      return NextResponse.json(
        {
          title: cached.title,
          sourceUrl: cached.sourceUrl || targetUrl,
          sourceDomain: cached.sourceDomain || sourceDomain,
          nextChapterUrl: cached.nextChapterUrl,
          translation: buildPanelsSummarySafe(cached.panels),
          translationNote: `تمت ترجمة ${cachedCount} نص`,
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
      scanBuffer: Buffer;
    }> = [];

    for (const fetched of fetchedBuffers) {
      if (!fetched) continue;
      const prepared = await prepareCleanPanelImage(fetched.buffer);
      if (!prepared) continue;
      preparedPanels.push({
        panelNumber: preparedPanels.length + 1,
        displayImage: prepared.displayImage,
        scanBuffer: prepared.scanBuffer,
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
        sourceUrl: targetUrl,
        sourceDomain,
        nextChapterUrl,
        panels: fetchPanels,
        updatedAt: Date.now(),
      });

      return NextResponse.json(
        {
          title: pageTitle,
          sourceUrl: targetUrl,
          sourceDomain,
          nextChapterUrl,
          translation: "",
          images: fetchPanels.map((p) => p.image),
          panels: fetchPanels,
        },
        { status: 200 }
      );
    }

    const CONCURRENCY = Math.min(Math.max(pool.length, 1), 2);
    const translatedPanels: TranslatedPanel[] = [];
    let lastContextSnippet = "";
    let lastProviderError: string | undefined;

    for (let i = 0; i < preparedPanels.length; i += CONCURRENCY) {
      const chunk = preparedPanels.slice(i, i + CONCURRENCY);
      const chunkContext = lastContextSnippet;

      const chunkResults = await Promise.all(
        chunk.map(async (p) => {
          try {
            return await scanAndTranslatePanel(
              pool,
              p.displayImage,
              p.scanBuffer,
              p.panelNumber,
              pageTitle,
              chunkContext
            );
          } catch (err) {
            return {
              panel: {
                panelNumber: p.panelNumber,
                image: p.displayImage,
                captions: [],
                bubbles: [],
              },
              lastError:
                err instanceof Error ? err.message : "حدث خطأ أثناء الترجمة",
            };
          }
        })
      );

      for (const item of chunkResults) {
        translatedPanels.push(item.panel);
        if (item.lastError) {
          lastProviderError = item.lastError;
        }
      }

      const latestCaptions = chunkResults
        .flatMap((r) => r.panel.captions)
        .filter(Boolean);
      if (latestCaptions.length > 0) {
        lastContextSnippet = latestCaptions.slice(-2).join(" / ").slice(0, 140);
      }
    }

    const translatedCount = translatedPanels.reduce(
      (acc, p) => acc + p.bubbles.length,
      0
    );

    if (hasAnyTranslatedBubble(translatedPanels)) {
      chapterCache.set(targetUrl, {
        title: pageTitle,
        sourceUrl: targetUrl,
        sourceDomain,
        nextChapterUrl,
        panels: translatedPanels,
        updatedAt: Date.now(),
      });
    } else {
      chapterCache.delete(targetUrl);
    }

    return NextResponse.json(
      {
        title: pageTitle,
        sourceUrl: targetUrl,
        sourceDomain,
        nextChapterUrl,
        translation: buildPanelsSummarySafe(translatedPanels),
        translationNote:
          translatedCount > 0
            ? `تمت ترجمة ${translatedCount} نص`
            : lastProviderError
            ? `تعذر إتمام الترجمة: ${lastProviderError}`
            : "لم ترجع أي فقاعات مترجمة — تأكدي من صلاحية مفاتيح Gemini في Railway",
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
