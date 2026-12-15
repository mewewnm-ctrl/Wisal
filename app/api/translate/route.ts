
import { NextRequest, NextResponse } from "next/server";
import sharp from "sharp";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

export const runtime = "nodejs";
export const maxDuration = 60;

const OPENAI_MODEL = process.env.OPENAI_MODEL || "gpt-4o-mini";
const OPENAI_TIMEOUT_MS = 12000;
const GEMINI_TIMEOUT_MS = 12000;
const IMAGE_TIMEOUT_MS = 8000;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_REDIRECTS = 4;
const MAX_CONTEXT_LENGTH = 1200;

const GEMINI_MODELS = [
  process.env.GEMINI_MODEL || "gemini-2.5-flash",
  "gemini-2.5-flash",
  "gemini-2.5-flash-lite",
].filter((v, i, arr) => Boolean(v) && arr.indexOf(v) === i);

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
}

const globalForWisal = globalThis as typeof globalThis & {
  __wisalAssistants?: AssistantKey[];
};

function getOpenAIKeys(): string[] {
  return Object.entries(process.env)
    .filter(
      ([name, value]) =>
        /^OPENAI_API_KEY(_\d+)?$/i.test(name) &&
        typeof value === "string" &&
        value.trim().length > 0
    )
    .sort(([a], [b]) =>
      a.localeCompare(b, undefined, { numeric: true })
    )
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
    .replace(/\s+/g, " ")
    .trim();

  if (!cleaned) return "";

  if (/^(لا توجد نصوص|no text|none|null)$/i.test(cleaned)) {
    return "";
  }

  return cleaned;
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
    parts.some(
      (part) =>
        !Number.isInteger(part) ||
        part < 0 ||
        part > 255
    )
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

async function readImageWithLimit(
  response: Response
): Promise<Buffer> {
  const contentLength = Number(
    response.headers.get("content-length") || 0
  );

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

      throw new Error(
        `تعذر تحميل صورة اللوحة (${response.status})`
      );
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

async function loadPanelImageBase64(
  req: NextRequest,
  imageUrl: string,
  sourceUrl?: string
): Promise<string> {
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

  const raw = await fetchImageSafely(
    resolvedUrl,
    imageReferer
  );

  if (raw.length < 1000) {
    throw new Error("صورة اللوحة فارغة أو غير صالحة");
  }

  let resized: Buffer;

  try {
    resized = await sharp(raw, {
      limitInputPixels: 40000000,
    })
      .rotate()
      .resize({
        width: 720,
        withoutEnlargement: true,
      })
      .jpeg({ quality: 72 })
      .toBuffer();
  } catch {
    throw new Error("تعذر معالجة صورة اللوحة");
  }

  return resized.toString("base64");
}

// ======================================================
// WISAL SMART CONTEXTUAL TRANSLATION PROMPT
// ======================================================

function createPrompt(context: string): string {
  const safeContext = context.trim().slice(
    0,
    MAX_CONTEXT_LENGTH
  );

  const contextSection = safeContext
    ? `
السياق السابق من الفصل:
"${safeContext}"

استفد من السياق السابق في:
- فهم الشخصيات المتحدثة.
- ربط الحوار الحالي بالحوار السابق.
- المحافظة على الأسماء والضمائر.
- فهم العلاقات والانفعالات.
- تجنب تغيير ترجمة المصطلحات المتكررة دون سبب.
`
    : `
لا يتوفر سياق سابق.
اعتمد على الصورة الحالية فقط، ولا تخترع أسماء أو علاقات أو أحداثًا.
`;

  return `أنت مترجم مانهوا محترف ومحرر حوارات عربي، تعمل على ترجمة المانهوا من الإنجليزية إلى العربية بجودة تحريرية عالية.

مهمتك:
قراءة الصورة كاملة، وفهم المشهد والحوار، واستخراج كل النصوص الظاهرة وترجمتها إلى عربية طبيعية.

━━━━━━━━━━━━━━━━━━
1. فهم المشهد والشخصيات
━━━━━━━━━━━━━━━━━━
- اقرأ جميع النصوص والفقاعات قبل البدء بالترجمة.
- افهم تسلسل الحوار وعلاقة الجمل ببعضها.
- ميّز بين المتحدثين عندما تسمح الصورة والسياقات بذلك.
- انتبه إلى جنس الشخصية عند استخدام الضمائر.
- لا تفترض جنس الشخصية أو اسمها دون دليل.
- حافظ على اتساق الأسماء والمصطلحات داخل السياق المتاح.
- لا تخلط بين الحوار والتفكير الداخلي والسرد.

━━━━━━━━━━━━━━━━━━
2. جودة الترجمة العربية
━━━━━━━━━━━━━━━━━━
- استخدم عربية فصحى حديثة وسلسة.
- اجعل الحوار طبيعيًا وكأنه كُتب بالعربية أصلًا.
- تجنب الترجمة الحرفية وترتيب الجمل الإنجليزي.
- انقل المعنى المقصود وليس الكلمات منفردة.
- حافظ على نبرة كل شخصية وطريقة حديثها.
- انقل الغضب والخوف والحزن والسخرية والارتباك والدهشة بدقة.
- استخدم ضمائر صحيحة ومتناسقة.
- لا تضف تفسيرات أو معلومات غير موجودة.
- لا تحذف أي جزء واضح من الحوار.
- لا تجعل كل الشخصيات تتحدث بالأسلوب نفسه.
- اجعل العبارات قصيرة بما يناسب مساحة الفقاعة دون الإخلال بالمعنى.

━━━━━━━━━━━━━━━━━━
3. استخراج النصوص
━━━━━━━━━━━━━━━━━━
استخرج جميع النصوص المقروءة بوضوح، ومنها:
- فقاعات الحوار.
- فقاعات التفكير الداخلي.
- مربعات السرد والتعليق.
- العناوين والنصوص الجانبية.
- المؤثرات الصوتية الواضحة.

قواعد الاستخراج:
- لا تخترع نصًا غير موجود.
- لا تكرر الفقاعة نفسها.
- لا تدمج فقاعات مستقلة.
- لا تتجاهل النصوص الصغيرة إذا كانت مقروءة.
- حافظ على ترتيب ظهور النصوص في الصورة.
- إذا لم يوجد نص واضح، أعد مصفوفة فارغة [].

━━━━━━━━━━━━━━━━━━
4. تحديد مواقع الفقاعات
━━━━━━━━━━━━━━━━━━
لكل نص مستخرج:
- حدد حدود الفقاعة أو مساحة النص الفعلية.
- استخدم box_2d بالترتيب:
  [ymin, xmin, ymax, xmax]
- جميع القيم يجب أن تكون بين 0 و1000.
- لا تستخدم إحداثيات عشوائية أو متكررة.
- لا تجعل صندوق النص أكبر بكثير من مساحة الفقاعة.
- حدد لون الخلفية:
  "light" للخلفيات الفاتحة.
  "dark" للخلفيات الداكنة.

━━━━━━━━━━━━━━━━━━
5. اتساق السياق
━━━━━━━━━━━━━━━━━━
${contextSection}

لا تتعامل مع كل فقاعة باعتبارها جملة مستقلة.
افهم الحوار كاملًا أولًا، ثم ترجم الفقاعات مع مراعاة ارتباطها ببعضها.

━━━━━━━━━━━━━━━━━━
6. التحقق قبل الإخراج
━━━━━━━━━━━━━━━━━━
قبل إخراج النتيجة:
- تأكد أن كل نص عربي يقابل نصًا موجودًا بالصورة.
- راجع سلامة اللغة والضمائر.
- تأكد من عدم تكرار الفقاعات.
- تأكد من صحة ترتيب الإحداثيات.
- تأكد من أن الترجمة تنقل المعنى الأصلي.
- لا تضع أي نص غير واضح أو متخيل.

━━━━━━━━━━━━━━━━━━
7. صيغة الإخراج الإلزامية
━━━━━━━━━━━━━━━━━━
أعد JSON صالحًا فقط، دون Markdown أو شرح أو مقدمة.

استخدم هذا الشكل:
[
  {
    "box_2d": [100, 100, 300, 400],
    "bgTheme": "light",
    "arabic": "الترجمة العربية الطبيعية"
  }
]

إذا لم يوجد نص واضح:
[]

لا تضف أي مفاتيح أخرى إلى JSON.`;
}

async function callOpenAI(
  apiKey: string,
  base64: string,
  prompt: string
): Promise<string> {
  const response = await fetch(
    "https://api.openai.com/v1/chat/completions",
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: OPENAI_MODEL,
        temperature: 0.15,
        max_tokens: 1400,
        messages: [
          {
            role: "user",
            content: [
              {
                type: "text",
                text: prompt,
              },
              {
                type: "image_url",
                image_url: {
                  url: `data:image/jpeg;base64,${base64}`,
                  detail: "low",
                },
              },
            ],
          },
        ],
      }),
      signal: AbortSignal.timeout(OPENAI_TIMEOUT_MS),
    }
  );

  const data = await response.json().catch(() => ({}));

  if (!response.ok) {
    throw new Error(
      data?.error?.message || `فشل OpenAI (${response.status})`
    );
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
        error instanceof Error
          ? error.message
          : "فشل اتصال OpenAI";

      console.error("[Wisal OpenAI]", lastError);

      if (
        lastError.toLowerCase().includes("invalid api key") ||
        lastError.includes("Incorrect API key") ||
        lastError.includes("401") ||
        lastError.includes("429") ||
        lastError.toLowerCase().includes("quota") ||
        lastError.toLowerCase().includes("billing") ||
        lastError.toLowerCase().includes("no credits remaining")
      ) {
        continue;
      }
    }
  }

  throw new Error(lastError);
}

async function callGemini(
  pool: AssistantKey[],
  base64: string,
  prompt: string
): Promise<string> {
  if (pool.length === 0) {
    throw new Error("لم يتم إعداد أي مفتاح ترجمة صالح");
  }

  const sorted = [...pool].sort((a, b) => {
    const now = Date.now();

    const aAvailable = a.cooldownUntil <= now;
    const bAvailable = b.cooldownUntil <= now;

    if (aAvailable !== bAvailable) {
      return aAvailable ? -1 : 1;
    }

    if (a.inFlight !== b.inFlight) {
      return a.inFlight - b.inFlight;
    }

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
                  maxOutputTokens: 1400,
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

          lastError =
            data?.error?.message || `Gemini ${response.status}`;

          if (response.status === 429) {
            assistant.cooldownUntil = Date.now() + 30000;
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
            error instanceof Error
              ? error.message
              : "فشل اتصال Gemini";

          continue;
        }
      }
    } finally {
      assistant.inFlight = Math.max(
        0,
        assistant.inFlight - 1
      );
    }
  }

  throw new Error(lastError);
}

function parseBubblesFromResponse(raw: string): BubbleItem[] {
  const cleaned = raw
    .replace(/```json|```/gi, "")
    .trim();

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
          xPct = clampNum(
            (xmin + xmax) / 20,
            5,
            95,
            50
          );

          yPct = clampNum(
            (ymin + ymax) / 20,
            5,
            95,
            yPct
          );

          widthPct = clampNum(
            (xmax - xmin) / 10,
            12,
            90,
            36
          );

          heightPct = clampNum(
            (ymax - ymin) / 10,
            5,
            35,
            11
          );
        }
      } else {
        xPct = clampNum(
          obj.xPct ?? obj.x,
          5,
          95,
          50
        );

        yPct = clampNum(
          obj.yPct ?? obj.y,
          5,
          95,
          yPct
        );

        widthPct = clampNum(
          obj.widthPct ?? obj.w,
          12,
          90,
          36
        );

        heightPct = clampNum(
          obj.heightPct ?? obj.h,
          5,
          35,
          11
        );
      }

      items.push({
        xPct: Number(xPct.toFixed(1)),
        yPct: Number(yPct.toFixed(1)),
        widthPct: Number(widthPct.toFixed(1)),
        heightPct: Number(heightPct.toFixed(1)),
        bgTheme: normalizeBgTheme(
          obj.bgTheme ??
          obj.theme ??
          obj.background ??
          obj.bg
        ),
        arabic,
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
      typeof body?.imageUrl === "string"
        ? body.imageUrl.trim()
        : "";

    const sourceUrl =
      typeof body?.sourceUrl === "string"
        ? body.sourceUrl.trim()
        : "";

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

    const openAIKeys = getOpenAIKeys();
    const geminiPool = getGeminiPool();

    if (openAIKeys.length === 0 && geminiPool.length === 0) {
      return NextResponse.json(
        {
          error:
            "لم يتم إعداد مفاتيح الترجمة. أضيفي OPENAI_API_KEY أو OPENAI_API_KEY_1 أو GEMINI_API_KEY في إعدادات Railway.",
        },
        { status: 500 }
      );
    }

    const base64 = await loadPanelImageBase64(
      req,
      imageUrl,
      sourceUrl || undefined
    );

    const prompt = createPrompt(context);

    let rawResult = "";
    let provider = "";

    // Gemini أولاً، ثم OpenAI عند فشل Gemini
    if (geminiPool.length > 0) {
      try {
        rawResult = await callGemini(
          geminiPool,
          base64,
          prompt
        );

        provider = "gemini";
      } catch (geminiError) {
        console.error(
          "[Wisal Gemini Fallback]",
          geminiError instanceof Error
            ? geminiError.message
            : geminiError
        );

        if (openAIKeys.length === 0) {
          throw geminiError;
        }

        rawResult = await callOpenAIPool(
          openAIKeys,
          base64,
          prompt
        );

        provider = "openai";
      }
    } else {
      rawResult = await callOpenAIPool(
        openAIKeys,
        base64,
        prompt
      );

      provider = "openai";
    }

    const bubbles = parseBubblesFromResponse(rawResult);

    return NextResponse.json(
      {
        bubbles,
        captions: bubbles.map((bubble) => bubble.arabic),
        provider,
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
          error instanceof Error
            ? error.message
            : "حدث خطأ أثناء ترجمة اللوحة",
      },
      { status: 500 }
    );
  }
}
