import { NextRequest, NextResponse } from "next/server";
import sharp from "sharp";
import { createHash } from "node:crypto";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

export const runtime = "nodejs";
export const maxDuration = 60;

const OPENAI_MODEL = process.env.OPENAI_MODEL || "gpt-4o-mini";
const ALLOW_OPENAI_FALLBACK =
  process.env.ALLOW_OPENAI_FALLBACK === "true";

const OPENAI_TIMEOUT_MS = Number(process.env.OPENAI_TIMEOUT_MS || 15000);
const GEMINI_TIMEOUT_MS = Number(process.env.GEMINI_TIMEOUT_MS || 22000);
const IMAGE_TIMEOUT_MS = Number(process.env.IMAGE_TIMEOUT_MS || 10000);

const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_REDIRECTS = 4;
const MAX_CONTEXT_LENGTH = 2000;
const CACHE_TTL_MS = 1000 * 60 * 30; // 30 دقيقة
const MAX_CACHE_ENTRIES = 200;

const GEMINI_MODELS = [
  process.env.GEMINI_MODEL,
  "gemini-3.5-flash-lite",
  "gemini-2.5-flash",
  "gemini-2.5-flash-lite",
].filter((v, i, arr): v is string => Boolean(v) && arr.indexOf(v) === i);

type BgTheme = "light" | "dark";

interface AssistantKey {
  apiKey: string;
  cooldownUntil: number;
  inFlight: number;
}

interface BubbleItem {
  xPct: number;
  yPct: number;
  widthPct: number;
  heightPct: number;
  bgTheme: BgTheme;
  arabic: string;
  sourceText?: string;
}

interface CacheEntry {
  expiresAt: number;
  bubbles: BubbleItem[];
  captions: string[];
  provider: string;
}

const globalForWisal = globalThis as typeof globalThis & {
  __wisalAssistants?: AssistantKey[];
  __wisalTranslationCache?: Map<string, CacheEntry>;
};

function getTranslationCache(): Map<string, CacheEntry> {
  if (!globalForWisal.__wisalTranslationCache) {
    globalForWisal.__wisalTranslationCache = new Map<string, CacheEntry>();
  }
  return globalForWisal.__wisalTranslationCache;
}

function getCachedTranslation(key: string): CacheEntry | null {
  const cache = getTranslationCache();
  const entry = cache.get(key);
  if (!entry) return null;

  if (Date.now() > entry.expiresAt) {
    cache.delete(key);
    return null;
  }

  // تحديث الترتيب (LRU بسيط)
  cache.delete(key);
  cache.set(key, entry);
  return entry;
}

function setCachedTranslation(key: string, value: Omit<CacheEntry, "expiresAt">): void {
  const cache = getTranslationCache();

  if (cache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey) {
      cache.delete(oldestKey);
    }
  }

  cache.set(key, {
    ...value,
    expiresAt: Date.now() + CACHE_TTL_MS,
  });
}

function getOpenAIKeys(): string[] {
  return Object.entries(process.env)
    .filter(
      ([name, value]) =>
        /^OPENAI_API_KEY(_\d+)?$/i.test(name) &&
        typeof value === "string" &&
        value.trim().length > 0
    )
    .sort(([a], [b]) => a.localeCompare(b, undefined, { numeric: true }))
    .map(([, value]) => value!.trim());
}

function getGeminiPool(): AssistantKey[] {
  const keys: string[] = [];

  if (process.env.GEMINI_API_KEYS) {
    keys.push(
      ...process.env.GEMINI_API_KEYS.split(",")
        .map((key) => key.trim())
        .filter(Boolean)
    );
  }

  for (const [name, value] of Object.entries(process.env)) {
    if (
      /^GEMINI(_API)?_KEY(_\d+)?$/i.test(name) &&
      typeof value === "string" &&
      value.trim()
    ) {
      keys.push(value.trim());
    }
  }

  const unique = [...new Set(keys)];

  if (
    globalForWisal.__wisalAssistants?.map((a) => a.apiKey).join(",") ===
    unique.join(",")
  ) {
    return globalForWisal.__wisalAssistants;
  }

  globalForWisal.__wisalAssistants = unique.map((apiKey) => ({
    apiKey,
    cooldownUntil: 0,
    inFlight: 0,
  }));

  return globalForWisal.__wisalAssistants;
}

function clampNum(
  val: unknown,
  min: number,
  max: number,
  fallback: number
): number {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function sanitizeArabic(raw: string): string {
  const cleaned = raw
    .replace(/```json|```/gi, "")
    .replace(/\*\*/g, "")
    .replace(/[\u200B-\u200D\uFEFF]/g, "")
    .replace(/\s+/g, " ")
    .trim();

  if (!cleaned) return "";

  if (
    /^(لا توجد نصوص|لا يوجد نص|no text|none|null|n\/a|empty)$/i.test(
      cleaned
    )
  ) {
    return "";
  }

  return cleaned;
}

function sanitizeSourceText(raw: unknown): string {
  if (typeof raw !== "string") return "";
  return raw.replace(/\s+/g, " ").trim().slice(0, 400);
}

function normalizeBgTheme(raw: unknown): BgTheme {
  if (typeof raw === "string") {
    const lower = raw.toLowerCase();
    if (
      lower.includes("dark") ||
      lower.includes("black") ||
      lower.includes("night") ||
      lower.includes("داكن") ||
      lower.includes("أسود")
    ) {
      return "dark";
    }
  }
  return "light";
}

function isPrivateIPv4(ip: string): boolean {
  const parts = ip.split(".").map(Number);
  if (
    parts.length !== 4 ||
    parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)
  ) {
    return true;
  }

  const [a, b] = parts;
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0) ||
    (a === 198 && (b === 18 || b === 19))
  );
}

function isPrivateIP(ip: string): boolean {
  const version = isIP(ip);
  if (version === 4) {
    return isPrivateIPv4(ip);
  }

  if (version === 6) {
    const normalized = ip.toLowerCase();
    if (
      normalized === "::" ||
      normalized === "::1" ||
      normalized.startsWith("fc") ||
      normalized.startsWith("fd") ||
      /^fe[89ab]/.test(normalized)
    ) {
      return true;
    }

    if (normalized.startsWith("::ffff:")) {
      const mapped = normalized.slice(7);
      if (isIP(mapped) === 4) {
        return isPrivateIPv4(mapped);
      }
    }

    return false;
  }

  return true;
}

async function validateImageUrl(value: string): Promise<URL> {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("رابط صورة اللوحة غير صالح");
  }

  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("نوع رابط الصورة غير مسموح");
  }

  if (url.username || url.password) {
    throw new Error("رابط الصورة غير صالح");
  }

  const hostname = url.hostname.toLowerCase();
  if (
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname.endsWith(".local") ||
    hostname === "metadata.google.internal"
  ) {
    throw new Error("لا يمكن تحميل الصور من هذا العنوان");
  }

  const directIP = isIP(hostname);
  if (directIP) {
    if (isPrivateIP(hostname)) {
      throw new Error("عنوان الصورة غير مسموح");
    }
  } else {
    let addresses: { address: string; family: number }[];
    try {
      addresses = await lookup(hostname, { all: true });
    } catch {
      throw new Error("تعذر التحقق من عنوان صورة اللوحة");
    }

    if (
      addresses.length === 0 ||
      addresses.some((entry) => isPrivateIP(entry.address))
    ) {
      throw new Error("عنوان الصورة غير مسموح");
    }
  }

  return url;
}

async function readImageWithLimit(response: Response): Promise<Buffer> {
  const contentLength = Number(response.headers.get("content-length") || 0);
  if (contentLength > MAX_IMAGE_BYTES) {
    throw new Error("حجم صورة اللوحة كبير جدًا");
  }

  if (!response.body) {
    throw new Error("تعذر قراءة صورة اللوحة");
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;

      total += value.byteLength;
      if (total > MAX_IMAGE_BYTES) {
        await reader.cancel();
        throw new Error("حجم صورة اللوحة كبير جدًا");
      }

      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  return Buffer.concat(chunks);
}

async function fetchImageSafely(
  initialUrl: string,
  sourceUrl?: string
): Promise<Buffer> {
  let currentUrl = initialUrl;

  for (let attempt = 0; attempt <= MAX_REDIRECTS; attempt++) {
    const safeUrl = await validateImageUrl(currentUrl);

    const response = await fetch(safeUrl.toString(), {
      method: "GET",
      headers: {
        "User-Agent":
          "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 Mobile Safari/604.1",
        Accept: "image/avif,image/webp,image/apng,image/*,*/*;q=0.8",
        ...(sourceUrl ? { Referer: sourceUrl } : {}),
      },
      redirect: "manual",
      signal: AbortSignal.timeout(IMAGE_TIMEOUT_MS),
    });

    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get("location");
      await response.body?.cancel();

      if (!location || attempt === MAX_REDIRECTS) {
        throw new Error("تعذر الوصول إلى صورة اللوحة");
      }

      currentUrl = new URL(location, safeUrl).toString();
      continue;
    }

    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`تعذر تحميل صورة اللوحة (${response.status})`);
    }

    const contentType = response.headers.get("content-type") || "";
    if (!contentType.toLowerCase().startsWith("image/")) {
      await response.body?.cancel();
      throw new Error("الرابط لا يحتوي على صورة صالحة");
    }

    return readImageWithLimit(response);
  }

  throw new Error("تعذر تحميل صورة اللوحة");
}

async function loadOptimizedPanelImage(
  req: NextRequest,
  imageUrl: string,
  sourceUrl?: string
): Promise<{ base64: string; imageHash: string }> {
  let resolvedUrl = imageUrl;
  let imageReferer = sourceUrl;

  try {
    const parsed = new URL(imageUrl, req.nextUrl.origin);

    if (
      parsed.origin === req.nextUrl.origin &&
      parsed.pathname === "/api/image"
    ) {
      const originalUrl = parsed.searchParams.get("url");
      const originalReferer = parsed.searchParams.get("ref");

      if (!originalUrl) {
        throw new Error("رابط صورة اللوحة غير صالح");
      }

      resolvedUrl = originalUrl;
      imageReferer = originalReferer || sourceUrl;
    } else {
      resolvedUrl = parsed.toString();
    }
  } catch (error) {
    if (
      error instanceof Error &&
      error.message === "رابط صورة اللوحة غير صالح"
    ) {
      throw error;
    }
    throw new Error("رابط صورة اللوحة غير صالح");
  }

  const raw = await fetchImageSafely(resolvedUrl, imageReferer);
  if (raw.length < 1000) {
    throw new Error("صورة اللوحة فارغة أو غير صالحة");
  }

  let optimized: Buffer;
  try {
    const meta = await sharp(raw, { limitInputPixels: 40000000 })
      .rotate()
      .metadata();

    // ضبط أبعاد متوازنة للوحات المانهوا الطويلة دون فقدان وضوح النصوص الصغيرة
    const targetWidth =
      meta.width && meta.width > 960 ? 960 : meta.width || 960;

    optimized = await sharp(raw, { limitInputPixels: 40000000 })
      .rotate()
      .resize({
        width: targetWidth,
        withoutEnlargement: true,
        kernel: sharp.kernel.lanczos3,
      })
      .sharpen({ sigma: 0.6 })
      .jpeg({ quality: 80, mozjpeg: true })
      .toBuffer();
  } catch {
    throw new Error("تعذر معالجة صورة اللوحة");
  }

  const imageHash = createHash("sha256").update(optimized).digest("hex");
  return {
    base64: optimized.toString("base64"),
    imageHash,
  };
}

// ======================================================
// WISAL CONTEXTUAL TRANSLATION PROMPT
// ======================================================

function createPrompt(context: string): string {
  const safeContext = context.trim().slice(0, MAX_CONTEXT_LENGTH);

  const contextSection = safeContext
    ? `السياق السابق من الفصل والحوارات:
"""
${safeContext}
"""
استخدم هذا السياق بدقة لتحديد:
- المتحدثين المحتملين وجنسهم (مذكر/مؤنث) والضمائر المناسبة.
- أسماء الشخصيات والأماكن والمصطلحات الثابتة دون تغييرها عشوائياً.
- تسلسل المشهد والانفعالات (غضب، سخرية، جدية، دهشة، حزن).`
    : `لا يوجد سياق سابق مرسل.
اعتمد على اللوحة الحالية فقط دون افتراض أسماء أو علاقات أو أحداث غير ظاهرة.`;

  return `أنت مترجم ومحرر حوارات مانهوا محترف من الإنجليزية إلى العربية.
مهمتك قراءة اللوحة كاملة واستخراج النصوص المقروءة وترجمتها إلى عربية فصحى حديثة وسلسة وطبيعية كحوار أصلي.

قواعد العمل:
1. الفهم والسياق:
   - اقرأ جميع النصوص في اللوحة قبل ترجمتها لفهم سياق الحوار وترابط الجمل.
   - حافظ على الضمائر وتذكير/تأنيث المخاطب أو المتحدث بحسب السياق واللوحة.
   - ثبّت أسماء الشخصيات والأماكن والمصطلحات ولا تخترع أي معلومات غير موجودة.
   - اجعل العبارات موجزة ومناسبة لحجم الفقاعة دون الإخلال بالمعنى أو نبرة الشخصية.

2. الاستخراج والمواقع:
   - استخرج فقاعات الحوار، التفكير الداخلي، صناديق السرد، والعناوين الواضحة بترتيب ظهورها.
   - لا تدمج فقاعات منفصلة ولا تكرر نفس الفقاعة.
   - إذا كانت اللوحة خالية من نص واضح، أعد [] فقط.
   - حدد box_2d بالترتيب [ymin, xmin, ymax, xmax] بقيم من 0 إلى 1000 تلتف حول منطقة النص داخل الفقاعة بدقة دون تجاوزها.
   - حدد bgTheme كـ "light" للخلفيات الفاتحة أو "dark" للخلفيات الداكنة.

3. السياق:
${contextSection}

4. صيغة الإخراج (JSON فقط بدون أي شرح أو Markdown):
[
  {
    "source": "النص الإنجليزي كما ظهر في اللوحة",
    "box_2d": [120, 150, 260, 420],
    "bgTheme": "light",
    "arabic": "الترجمة العربية السلسة"
  }
]`;
}

async function callGemini(
  pool: AssistantKey[],
  base64: string,
  prompt: string
): Promise<string> {
  if (pool.length === 0) {
    throw new Error("لم يتم إعداد أي مفتاح GEMINI_API_KEY في Railway");
  }

  const now = Date.now();
  const sorted = [...pool].sort((a, b) => {
    const aAvail = a.cooldownUntil <= now;
    const bAvail = b.cooldownUntil <= now;
    if (aAvail !== bAvail) return aAvail ? -1 : 1;
    if (a.inFlight !== b.inFlight) return a.inFlight - b.inFlight;
    return a.cooldownUntil - b.cooldownUntil;
  });

  let lastError = "فشلت ترجمة Gemini";

  for (const assistant of sorted) {
    if (assistant.cooldownUntil > Date.now()) {
      continue;
    }

    assistant.inFlight++;

    try {
      for (const model of GEMINI_MODELS) {
        try {
          const response = await fetch(
            `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${assistant.apiKey}`,
            {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
              },
              body: JSON.stringify({
                contents: [
                  {
                    role: "user",
                    parts: [
                      {
                        inlineData: {
                          mimeType: "image/jpeg",
                          data: base64,
                        },
                      },
                      {
                        text: prompt,
                      },
                    ],
                  },
                ],
                generationConfig: {
                  temperature: 0.15,
                  maxOutputTokens: 2048,
                  responseMimeType: "application/json",
                },
              }),
              signal: AbortSignal.timeout(GEMINI_TIMEOUT_MS),
            }
          );

          const data = await response.json().catch(() => ({}));

          if (response.ok) {
            const result = data?.candidates?.[0]?.content?.parts
              ?.map((part: { text?: string }) => part?.text || "")
              .join("\n")
              .trim();

            if (typeof result === "string" && result.length > 0) {
              return result;
            }

            lastError = "لم يرجع Gemini نتيجة صالحة";
            continue;
          }

          lastError = data?.error?.message || `Gemini ${response.status}`;

          if (response.status === 429) {
            assistant.cooldownUntil = Date.now() + 20000;
            break;
          }

          const lowerErr = lastError.toLowerCase();
          if (
            response.status === 404 ||
            response.status === 400 ||
            lowerErr.includes("no longer available") ||
            lowerErr.includes("not found")
          ) {
            continue;
          }

          if (response.status >= 500) {
            continue;
          }

          if (response.status === 403) {
            break;
          }

          throw new Error(lastError);
        } catch (error) {
          lastError =
            error instanceof Error ? error.message : "فشل اتصال Gemini";
          continue;
        }
      }
    } finally {
      assistant.inFlight = Math.max(0, assistant.inFlight - 1);
    }
  }

  throw new Error(lastError);
}

async function callOpenAI(
  apiKey: string,
  base64: string,
  prompt: string
): Promise<string> {
  const response = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: OPENAI_MODEL,
      temperature: 0.15,
      max_tokens: 1800,
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: prompt },
            {
              type: "image_url",
              image_url: {
                url: `data:image/jpeg;base64,${base64}`,
                detail: "auto",
              },
            },
          ],
        },
      ],
    }),
    signal: AbortSignal.timeout(OPENAI_TIMEOUT_MS),
  });

  const data = await response.json().catch(() => ({}));

  if (!response.ok) {
    throw new Error(data?.error?.message || `فشل OpenAI (${response.status})`);
  }

  const result = data?.choices?.[0]?.message?.content;
  if (typeof result !== "string" || !result.trim()) {
    throw new Error("لم يرجع OpenAI نتيجة ترجمة صالحة");
  }

  return result;
}

async function callOpenAIPool(
  keys: string[],
  base64: string,
  prompt: string
): Promise<string> {
  let lastError = "فشلت ترجمة OpenAI";

  for (const key of keys) {
    try {
      return await callOpenAI(key, base64, prompt);
    } catch (error) {
      lastError =
        error instanceof Error ? error.message : "فشل اتصال OpenAI";
      console.error("[Wisal OpenAI]", lastError);
    }
  }

  throw new Error(lastError);
}

function parseBubblesFromResponse(raw: string): BubbleItem[] {
  const cleaned = raw.replace(/```json|```/gi, "").trim();

  if (!cleaned || cleaned === "[]") {
    return [];
  }

  try {
    const match = cleaned.match(/\[[\s\S]*\]/);
    if (!match) {
      return [];
    }

    const parsed: unknown = JSON.parse(match[0]);
    if (!Array.isArray(parsed)) {
      return [];
    }

    const items: BubbleItem[] = [];

    parsed.forEach((entry: unknown, idx: number) => {
      if (!entry || typeof entry !== "object") {
        return;
      }

      const obj = entry as Record<string, unknown>;
      const rawText =
        typeof obj.arabic === "string"
          ? obj.arabic
          : typeof obj.translation === "string"
            ? obj.translation
            : typeof obj.text === "string"
              ? obj.text
              : "";

      const arabic = sanitizeArabic(rawText);
      if (!arabic) {
        return;
      }

      let xPct = 50;
      let yPct = Math.min(90, 15 + idx * 17);
      let widthPct = 36;
      let heightPct = 11;

      if (Array.isArray(obj.box_2d) && obj.box_2d.length >= 4) {
        const ymin = Number(obj.box_2d[0]);
        const xmin = Number(obj.box_2d[1]);
        const ymax = Number(obj.box_2d[2]);
        const xmax = Number(obj.box_2d[3]);

        if (
          [ymin, xmin, ymax, xmax].every(Number.isFinite) &&
          ymin >= 0 &&
          xmin >= 0 &&
          ymax <= 1000 &&
          xmax <= 1000 &&
          ymax > ymin &&
          xmax > xmin
        ) {
          const rawWidth = (xmax - xmin) / 10;
          const rawHeight = (ymax - ymin) / 10;
          const rawCenterX = (xmin + xmax) / 20;
          const rawCenterY = (ymin + ymax) / 20;

          widthPct = clampNum(rawWidth, 8, 92, 36);
          heightPct = clampNum(rawHeight, 4, 40, 11);

          // منع خروج الصندوق عن حدود الصورة
          const halfW = widthPct / 2;
          const halfH = heightPct / 2;
          xPct = clampNum(rawCenterX, halfW, 100 - halfW, 50);
          yPct = clampNum(rawCenterY, halfH, 100 - halfH, yPct);
        }
      } else {
        widthPct = clampNum(obj.widthPct ?? obj.w, 8, 92, 36);
        heightPct = clampNum(obj.heightPct ?? obj.h, 4, 40, 11);
        const halfW = widthPct / 2;
        const halfH = heightPct / 2;
        xPct = clampNum(obj.xPct ?? obj.x, halfW, 100 - halfW, 50);
        yPct = clampNum(obj.yPct ?? obj.y, halfH, 100 - halfH, yPct);
      }

      const sourceText = sanitizeSourceText(obj.source ?? obj.english);

      items.push({
        xPct: Number(xPct.toFixed(1)),
        yPct: Number(yPct.toFixed(1)),
        widthPct: Number(widthPct.toFixed(1)),
        heightPct: Number(heightPct.toFixed(1)),
        bgTheme: normalizeBgTheme(
          obj.bgTheme ?? obj.theme ?? obj.background ?? obj.bg
        ),
        arabic,
        ...(sourceText ? { sourceText } : {}),
      });
    });

    return items;
  } catch (error) {
    console.error("[Wisal JSON Parse Error]", error);
    return [];
  }
}

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();

    const imageUrl =
      typeof body?.imageUrl === "string" ? body.imageUrl.trim() : "";

    const sourceUrl =
      typeof body?.sourceUrl === "string" ? body.sourceUrl.trim() : "";

    const context =
      typeof body?.context === "string"
        ? body.context.trim().slice(0, MAX_CONTEXT_LENGTH)
        : "";

    if (!imageUrl) {
      return NextResponse.json(
        { error: "رابط صورة اللوحة مطلوب" },
        { status: 400 }
      );
    }

    const geminiPool = getGeminiPool();
    const openAIKeys = ALLOW_OPENAI_FALLBACK ? getOpenAIKeys() : [];

    if (geminiPool.length === 0 && openAIKeys.length === 0) {
      return NextResponse.json(
        {
          error:
            "لم يتم إعداد GEMINI_API_KEY في إعدادات Railway.",
        },
        { status: 500 }
      );
    }

    const { base64, imageHash } = await loadOptimizedPanelImage(
      req,
      imageUrl,
      sourceUrl || undefined
    );

    const cacheKey = createHash("sha256")
      .update(`${imageHash}:${context}`)
      .digest("hex");

    const cached = getCachedTranslation(cacheKey);
    if (cached) {
      return NextResponse.json(
        {
          bubbles: cached.bubbles,
          captions: cached.captions,
          provider: cached.provider,
          cached: true,
        },
        { status: 200 }
      );
    }

    const prompt = createPrompt(context);

    let rawResult = "";
    let provider = "gemini";

    if (geminiPool.length > 0) {
      try {
        rawResult = await callGemini(geminiPool, base64, prompt);
        provider = "gemini";
      } catch (geminiError) {
        console.error(
          "[Wisal Gemini Error]",
          geminiError instanceof Error ? geminiError.message : geminiError
        );

        if (!ALLOW_OPENAI_FALLBACK || openAIKeys.length === 0) {
          throw geminiError;
        }

        rawResult = await callOpenAIPool(openAIKeys, base64, prompt);
        provider = "openai";
      }
    } else {
      rawResult = await callOpenAIPool(openAIKeys, base64, prompt);
      provider = "openai";
    }

    const bubbles = parseBubblesFromResponse(rawResult);
    const captions = bubbles.map((bubble) => bubble.arabic);

    setCachedTranslation(cacheKey, {
      bubbles,
      captions,
      provider,
    });

    return NextResponse.json(
      {
        bubbles,
        captions,
        provider,
        cached: false,
      },
      { status: 200 }
    );
  } catch (error) {
    console.error(
      "[Wisal Translation Error]",
      error instanceof Error ? error.message : error
    );

    return NextResponse.json(
      {
        error:
          error instanceof Error ? error.message : "حدث خطأ أثناء ترجمة اللوحة",
      },
      { status: 500 }
    );
  }
}
