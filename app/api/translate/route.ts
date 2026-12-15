
import { NextRequest, NextResponse } from "next/server";
import sharp from "sharp";

export const maxDuration = 60;

const OPENAI_MODEL = process.env.OPENAI_MODEL || "gpt-4o-mini";
const OPENAI_TIMEOUT_MS = 30000;
const GEMINI_TIMEOUT_MS = 20000;
const IMAGE_TIMEOUT_MS = 10000;

const GEMINI_MODELS = [
  process.env.GEMINI_MODEL || "gemini-2.5-flash",
  "gemini-2.5-flash-lite",
  "gemini-2.0-flash",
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

function getGeminiPool(): AssistantKey[] {
  const keys: string[] = [];

  if (process.env.GEMINI_API_KEYS) {
    keys.push(
      ...process.env.GEMINI_API_KEYS.split(",")
        .map((k) => k.trim())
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
  if (/^(لا توجد نصوص|no text|none|null)$/i.test(cleaned)) return "";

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

function deOverlapBubbles(items: BubbleItem[]): BubbleItem[] {
  const sorted = [...items].sort((a, b) => a.yPct - b.yPct);
  const placed: BubbleItem[] = [];

  for (const item of sorted) {
    const xPct = clampNum(item.xPct, 5, 95, 50);
    let yPct = clampNum(item.yPct, 5, 95, 50);
    const widthPct = clampNum(item.widthPct, 12, 90, 36);
    const heightPct = clampNum(item.heightPct, 5, 35, 11);

    for (const prev of placed) {
      const dx = Math.abs(xPct - prev.xPct);
      const dy = Math.abs(yPct - prev.yPct);
      const gap = Math.max(9, (heightPct + prev.heightPct) * 0.4);

      if (dx < 25 && dy < gap) {
        yPct = clampNum(prev.yPct + gap + 1, 5, 95, yPct);
      }
    }

    placed.push({
      xPct: Number(xPct.toFixed(1)),
      yPct: Number(yPct.toFixed(1)),
      widthPct: Number(widthPct.toFixed(1)),
      heightPct: Number(heightPct.toFixed(1)),
      bgTheme: item.bgTheme,
      arabic: item.arabic,
    });
  }

  return placed;
}

function parseBubblesFromResponse(raw: string): BubbleItem[] {
  const cleaned = raw.replace(/```json|```/gi, "").trim();

  try {
    const match = cleaned.match(/\[[\s\S]*\]/);

    if (match) {
      const parsed: unknown = JSON.parse(match[0]);

      if (Array.isArray(parsed)) {
        const items: BubbleItem[] = [];

        parsed.forEach((entry: unknown, idx: number) => {
          if (!entry || typeof entry !== "object") return;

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

          if (!arabic) return;

          let xPct = 50;
          let yPct = Math.min(90, 15 + idx * 17);
          let widthPct = 36;
          let heightPct = 11;

          if (Array.isArray(obj.box_2d) && obj.box_2d.length >= 4) {
            const ymin = Number(obj.box_2d[0]);
            const xmin = Number(obj.box_2d[1]);
            const ymax = Number(obj.box_2d[2]);
            const xmax = Number(obj.box_2d[3]);

            if ([ymin, xmin, ymax, xmax].every(Number.isFinite)) {
              xPct = clampNum((xmin + xmax) / 20, 5, 95, 50);
              yPct = clampNum((ymin + ymax) / 20, 5, 95, yPct);
              widthPct = clampNum(Math.abs(xmax - xmin) / 10, 12, 90, 36);
              heightPct = clampNum(Math.abs(ymax - ymin) / 10, 5, 35, 11);
            }
          } else {
            xPct = clampNum(obj.xPct ?? obj.x, 5, 95, 50);
            yPct = clampNum(obj.yPct ?? obj.y, 5, 95, yPct);
            widthPct = clampNum(obj.widthPct ?? obj.w, 12, 90, 36);
            heightPct = clampNum(obj.heightPct ?? obj.h, 5, 35, 11);
          }

          items.push({
            xPct,
            yPct,
            widthPct,
            heightPct,
            bgTheme: normalizeBgTheme(
              obj.bgTheme ?? obj.theme ?? obj.background ?? obj.bg
            ),
            arabic,
          });
        });

        return deOverlapBubbles(items);
      }
    }
  } catch {
    // Continue to fallback.
  }

  return [];
}

async function loadPanelImageBase64(
  req: NextRequest,
  imageUrl: string,
  sourceUrl?: string
): Promise<string> {
  let resolvedUrl = imageUrl;

  if (imageUrl.startsWith("/")) {
    resolvedUrl = `${req.nextUrl.origin}${imageUrl}`;
  }

  const res = await fetch(resolvedUrl, {
    headers: {
      "User-Agent":
        "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 Mobile Safari/604.1",
      Accept: "image/avif,image/webp,image/apng,image/*,*/*;q=0.8",
      ...(sourceUrl ? { Referer: sourceUrl } : {}),
    },
    redirect: "follow",
    signal: AbortSignal.timeout(IMAGE_TIMEOUT_MS),
  });

  if (!res.ok) {
    throw new Error(`تعذر تحميل صورة اللوحة (${res.status})`);
  }

  const raw = Buffer.from(await res.arrayBuffer());

  if (raw.length < 1000) {
    throw new Error("صورة اللوحة فارغة أو غير صالحة");
  }

  const meta = await sharp(raw).metadata();

  const resized = await sharp(raw)
    .resize({
      width: meta.width && meta.width > 768 ? 768 : meta.width || 768,
      withoutEnlargement: true,
    })
    .jpeg({ quality: 75 })
    .toBuffer();

  return resized.toString("base64");
}

function createPrompt(context: string): string {
  const contextSection = context
    ? `\nالسياق السابق من الفصل: "${context.slice(0, 300)}"`
    : "";

  return `أنت مترجم مانهوا محترف ومتخصص في ترجمة القصص المصورة اليابانية والكورية والصينية إلى العربية.

اقرأ الصورة كاملة واستخرج جميع النصوص الظاهرة فيها، بما يشمل:
- الحوارات داخل الفقاعات.
- النصوص خارج الفقاعات.
- المؤثرات الصوتية.
- الأفكار الداخلية للشخصيات.
- العناوين والعبارات المكتوبة.

ترجم كل نص إلى عربية فصحى طبيعية وسلسة، مع الحفاظ على المعنى والمشاعر والسياق، وتجنب الترجمة الحرفية الركيكة.

لكل نص:
1. حدد موقعه الحقيقي في الصورة باستخدام box_2d.
2. حدد خلفية النص: light أو dark.
3. أعد الترجمة العربية في arabic.

box_2d عبارة عن [ymin, xmin, ymax, xmax] بقيم من 0 إلى 1000.
يجب أن تعكس الإحداثيات مكان النص الحقيقي وحجمه، لا أن تكون مواقع عشوائية.

أعد JSON فقط، دون أي شرح أو Markdown، بهذه الصيغة:

[{"box_2d":[100,100,300,400],"bgTheme":"light","arabic":"النص العربي"}]

إذا لم يوجد أي نص واضح، أعد [].
لا تخترع حوارات غير موجودة في الصورة.
${contextSection}`;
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
        temperature: 0.2,
        max_tokens: 3000,
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: prompt },
              {
                type: "image_url",
                image_url: {
                  url: `data:image/jpeg;base64,${base64}`,
                  detail: "high",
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

    if (aAvailable !== bAvailable) return aAvailable ? -1 : 1;
    if (a.inFlight !== b.inFlight) return a.inFlight - b.inFlight;

    return a.cooldownUntil - b.cooldownUntil;
  });

  let lastError = "فشلت ترجمة Gemini";

  for (const assistant of sorted) {
    assistant.inFlight++;

    try {
      for (const model of GEMINI_MODELS) {
        const response = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${assistant.apiKey}`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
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
                    { text: prompt },
                  ],
                },
              ],
            }),
            signal: AbortSignal.timeout(GEMINI_TIMEOUT_MS),
          }
        );

        const data = await response.json().catch(() => ({}));

        if (response.ok) {
          const text = data?.candidates?.[0]?.content?.parts
            ?.map((p: { text?: string }) => p?.text || "")
            .join("\n")
            .trim();

          if (text) return text;
          lastError = "لم يرجع Gemini نتيجة صالحة";
          continue;
        }

        lastError = data?.error?.message || `Gemini ${response.status}`;

        if (response.status === 429) {
          assistant.cooldownUntil = Date.now() + 30000;
          break;
        }

        if (response.status === 404) continue;

        if (response.status >= 500) continue;

        throw new Error(lastError);
      }
    } finally {
      assistant.inFlight = Math.max(0, assistant.inFlight - 1);
    }
  }

  throw new Error(lastError);
}

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();

    const imageUrl =
      typeof body?.imageUrl === "string" ? body.imageUrl.trim() : "";

    const sourceUrl =
      typeof body?.sourceUrl === "string" ? body.sourceUrl.trim() : "";

    const context =
      typeof body?.context === "string" ? body.context.trim() : "";

    if (!imageUrl) {
      return NextResponse.json(
        { error: "رابط صورة اللوحة مطلوب" },
        { status: 400 }
      );
    }

    const openAIKey = process.env.OPENAI_API_KEY?.trim();
    const geminiPool = getGeminiPool();

    if (!openAIKey && geminiPool.length === 0) {
      return NextResponse.json(
        {
          error:
            "لم يتم إعداد مفاتيح الترجمة. أضيفي OPENAI_API_KEY أو GEMINI_API_KEY في إعدادات Railway.",
        },
        { status: 500 }
      );
    }

    const base64 = await loadPanelImageBase64(
      req,
      imageUrl,
      sourceUrl
    );

    const prompt = createPrompt(context);

    let rawResult = "";
    let provider = "";

    if (openAIKey) {
      try {
        rawResult = await callOpenAI(openAIKey, base64, prompt);
        provider = "openai";
      } catch (openAIError) {
        if (geminiPool.length === 0) throw openAIError;

        rawResult = await callGemini(geminiPool, base64, prompt);
        provider = "gemini";
      }
    } else {
      rawResult = await callGemini(geminiPool, base64, prompt);
      provider = "gemini";
    }

    const bubbles = parseBubblesFromResponse(rawResult);

    return NextResponse.json(
      {
        bubbles,
        captions: bubbles.map((b) => b.arabic),
        provider,
      },
      { status: 200 }
    );
  } catch (err) {
    console.error(
      "[Wisal Translation Error]",
      err instanceof Error ? err.message : err
    );

    return NextResponse.json(
      {
        error:
          err instanceof Error
            ? err.message
            : "حدث خطأ أثناء ترجمة اللوحة",
      },
      { status: 500 }
    );
  }
}
