import { NextRequest, NextResponse } from "next/server";
import sharp from "sharp";

export const maxDuration = 60;

const MODEL_PRIMARY = process.env.GEMINI_MODEL || "gemini-2.5-flash";
const FALLBACK_MODELS = [
  MODEL_PRIMARY,
  "gemini-2.5-flash-lite",
  "gemini-3.5-flash-lite",
  "gemini-2.0-flash",
].filter((v, i, arr) => Boolean(v) && arr.indexOf(v) === i);

const GEMINI_TIMEOUT_MS = 12000;
const IMAGE_TIMEOUT_MS = 8000;

type BgTheme = "light" | "dark";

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
  widthPct: number;
  heightPct: number;
  bgTheme: BgTheme;
  arabic: string;
}

const globalForWisalPanel = globalThis as typeof globalThis & {
  __wisalPanelAssistants?: AssistantKey[];
  __wisalPanelRoundRobinIdx?: number;
};

function getAssistantPool(): AssistantKey[] {
  const rawList: string[] = [];

  if (process.env.GEMINI_API_KEYS) {
    for (const part of process.env.GEMINI_API_KEYS.split(",")) {
      const k = part.trim();
      if (k) rawList.push(k);
    }
  }

  for (const [envKey, envVal] of Object.entries(process.env)) {
    if (
      /^GEMINI(_API)?_KEY(_\d+)?$/i.test(envKey) &&
      typeof envVal === "string" &&
      envVal.trim()
    ) {
      rawList.push(envVal.trim());
    }
  }

  const uniqueKeys = Array.from(new Set(rawList));

  if (
    globalForWisalPanel.__wisalPanelAssistants &&
    globalForWisalPanel.__wisalPanelAssistants.length === uniqueKeys.length &&
    globalForWisalPanel.__wisalPanelAssistants.every(
      (a, idx) =>
        a.apiKey === uniqueKeys[idx] &&
        JSON.stringify(a.models) === JSON.stringify(FALLBACK_MODELS)
    )
  ) {
    return globalForWisalPanel.__wisalPanelAssistants;
  }

  const built: AssistantKey[] = uniqueKeys.map((apiKey, idx) => ({
    id: `panel-assistant-${idx + 1}`,
    apiKey,
    models: [...FALLBACK_MODELS],
    cooldownUntil: 0,
    inFlight: 0,
  }));

  globalForWisalPanel.__wisalPanelAssistants = built;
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

  const currentIdx = globalForWisalPanel.__wisalPanelRoundRobinIdx ?? 0;
  globalForWisalPanel.__wisalPanelRoundRobinIdx = currentIdx + 1;

  const lowestLoad = sorted[0].inFlight;
  const leastBusy = sorted.filter((item) => item.inFlight === lowestLoad);
  return leastBusy[currentIdx % leastBusy.length];
}

function clampNum(
  val: unknown,
  min: number,
  max: number,
  fallback: number
): number {
  const n = typeof val === "number" ? val : Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function sanitizeArabic(raw: string): string {
  const cleaned = raw
    .replace(/```json|```/gi, "")
    .replace(/\*\*/g, "")
    .replace(/[{}\[\]"]/g, "")
    .replace(
      /\b(xPct|yPct|widthPct|heightPct|box_?2d|bgTheme|theme|arabic|text)\s*[:=]\s*[^,\n]+/gi,
      ""
    )
    .replace(/\s+/g, " ")
    .trim();

  if (!cleaned) return "";
  if (/^(لا توجد نصوص|no text|none|null|\[\]|\{\})$/i.test(cleaned)) {
    return "";
  }
  if (/^[\s,.:;[\]{}()\-+*/\\0-9]+$/.test(cleaned)) {
    return "";
  }
  const hasArabic = /[\u0600-\u06FF]/.test(cleaned);
  if (!hasArabic && cleaned.length > 26) {
    return "";
  }
  return cleaned;
}

function normalizeBgTheme(raw: unknown): BgTheme {
  if (typeof raw === "string") {
    const lower = raw.trim().toLowerCase();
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
    const xPct = clampNum(item.xPct, 16, 84, 50);
    let yPct = clampNum(item.yPct, 8, 92, 50);
    const widthPct = clampNum(item.widthPct, 16, 78, 36);
    const heightPct = clampNum(item.heightPct, 6, 32, 11);

    for (const prev of placed) {
      const dx = Math.abs(xPct - prev.xPct);
      const dy = Math.abs(yPct - prev.yPct);
      const minGapY = Math.max(9.5, (heightPct + prev.heightPct) * 0.42);
      if (dx < 32 && dy < minGapY) {
        yPct = clampNum(prev.yPct + minGapY + 1, 8, 92, yPct);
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
          let yPct = Math.min(86, 18 + idx * 20);
          let widthPct = 36;
          let heightPct = 11;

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
              const cx = ((xmin + xmax) / 2 / 1000) * 100;
              const cy = ((ymin + ymax) / 2 / 1000) * 100;
              const w = (Math.abs(xmax - xmin) / 1000) * 100;
              const h = (Math.abs(ymax - ymin) / 1000) * 100;

              xPct = clampNum(cx, 16, 84, 50);
              yPct = clampNum(cy, 8, 92, yPct);
              widthPct = clampNum(w > 8 ? w : 36, 16, 78, 36);
              heightPct = clampNum(h > 3 ? h : 11, 6, 32, 11);
            }
          } else {
            xPct = clampNum(obj.xPct ?? obj.x, 16, 84, 50);
            yPct = clampNum(obj.yPct ?? obj.y, 8, 92, yPct);
            widthPct = clampNum(obj.widthPct ?? obj.w, 16, 78, 36);
            heightPct = clampNum(obj.heightPct ?? obj.h, 6, 32, 11);
          }

          const bgTheme = normalizeBgTheme(
            obj.bgTheme ?? obj.theme ?? obj.background ?? obj.bg
          );

          items.push({
            xPct,
            yPct,
            widthPct,
            heightPct,
            bgTheme,
            arabic,
          });
        });

        if (items.length > 0) {
          return deOverlapBubbles(items);
        }
      }
    }
  } catch {
    // fallback below
  }

  const lines = cleaned
    .split(/\n+/)
    .map((l) => sanitizeArabic(l))
    .filter((l) => /[\u0600-\u06FF]/.test(l) && l.length >= 2);

  if (lines.length > 0) {
    return deOverlapBubbles(
      lines.slice(0, 6).map((arabic, idx) => ({
        xPct: 50,
        yPct: Math.min(86, 20 + idx * 17),
        widthPct: 38,
        heightPct: 11,
        bgTheme: "light",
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
        const res = await fetch(endpoint, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            contents: [{ role: "user", parts }],
          }),
          signal: AbortSignal.timeout(GEMINI_TIMEOUT_MS),
        });

        const data = await res.json().catch(() => ({}));
        lastStatus = res.status;

        if (res.ok) {
          const text =
            data?.candidates?.[0]?.content?.parts
              ?.map((p: { text?: string }) => p?.text || "")
              .join("\n")
              .trim() || "";
          return { ok: true, status: res.status, text };
        }

        lastErrorMsg =
          data?.error?.message || `فشل طلب الترجمة (${res.status})`;

        if (res.status === 404) {
          continue;
        }

        return {
          ok: false,
          status: res.status,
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

  const maxAttempts = Math.min(pool.length * 2, 10);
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

async function loadPanelImageBase64(
  req: NextRequest,
  imageUrl: string,
  sourceUrl?: string
): Promise<string> {
  let resolvedUrl = imageUrl;

  if (imageUrl.startsWith("/")) {
    const origin = req.nextUrl.origin;
    resolvedUrl = `${origin}${imageUrl}`;
  }

  const res = await fetch(resolvedUrl, {
    headers: {
      "User-Agent":
        "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1",
      Accept: "image/avif,image/webp,image/apng,image/*,*/*;q=0.8",
      ...(sourceUrl ? { Referer: sourceUrl } : {}),
    },
    redirect: "follow",
    signal: AbortSignal.timeout(IMAGE_TIMEOUT_MS),
  });

  if (!res.ok) {
    throw new Error(`تعذر تحميل صورة اللوحة (${res.status})`);
  }

  const rawBuf = Buffer.from(await res.arrayBuffer());
  if (rawBuf.length < 1000) {
    throw new Error("صورة اللوحة فارغة أو غير صالحة");
  }

  const meta = await sharp(rawBuf).metadata();
  const resized = await sharp(rawBuf)
    .resize({
      width: meta.width && meta.width > 420 ? 420 : meta.width || 420,
      withoutEnlargement: true,
    })
    .jpeg({ quality: 52 })
    .toBuffer();

  return resized.toString("base64");
}

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const imageUrl = typeof body?.imageUrl === "string" ? body.imageUrl.trim() : "";
    const sourceUrl = typeof body?.sourceUrl === "string" ? body.sourceUrl.trim() : "";
    const context = typeof body?.context === "string" ? body.context.trim() : "";

    if (!imageUrl) {
      return NextResponse.json(
        { error: "رابط صورة اللوحة مطلوب" },
        { status: 400 }
      );
    }

    const pool = getAssistantPool();
    if (pool.length === 0) {
      return NextResponse.json(
        { error: "مفتاح GEMINI_API_KEY غير مضبوط في إعدادات الخادم" },
        { status: 500 }
      );
    }

    const base64Data = await loadPanelImageBase64(req, imageUrl, sourceUrl);

    const contextSection = context
      ? `\nالسياق السابق من الفصل: "${context.slice(0, 180)}"`
      : "";

    const prompt = `أنت مترجم مانهوا محترف. اقرأ كل نص أو حوار أو عبارة أو صوت في هذه اللوحة وترجمه إلى عربية طبيعية وسلسة وواضحة جداً كأن المانهوا مترجمة من الأصل.${contextSection}

لكل نص تجده، حدد:
1. "box_2d": [ymin, xmin, ymax, xmax] من 0 إلى 1000.
2. "bgTheme": "dark" إذا كانت الفقاعة أو خلفية النص سوداء/داكنة، أو "light" إذا كانت بيضاء/فاتحة.
3. "arabic": الترجمة العربية الطبيعية.

أعد JSON فقط بصيغة مصفوفة:
[{"box_2d":[ymin,xmin,ymax,xmax],"bgTheme":"light","arabic":"النص العربي"}]
إذا لا يوجد أي نص أعد [].`;

    const rawGemini = await callMultiAssistantSmart(pool, [
      {
        inlineData: {
          mimeType: "image/jpeg",
          data: base64Data,
        },
      },
      { text: prompt },
    ]);

    const bubbles = parseBubblesFromResponse(rawGemini);

    return NextResponse.json(
      {
        bubbles,
        captions: bubbles.map((b) => b.arabic),
      },
      { status: 200 }
    );
  } catch (err) {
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
