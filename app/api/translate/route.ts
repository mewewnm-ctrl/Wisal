import { NextRequest, NextResponse } from "next/server";
import * as cheerio from "cheerio";
import sharp from "sharp";

export const maxDuration = 60;

const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
const MODEL_NAME = "gemini-3.5-flash-lite";
const MAX_CHAPTER_PANELS = 12;
const DELAY_BETWEEN_PANELS_MS = 4200;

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

const globalForWisal = globalThis as typeof globalThis & {
  __wisalChapterCache?: Map<string, ChapterCacheEntry>;
};

const chapterCache =
  globalForWisal.__wisalChapterCache || new Map<string, ChapterCacheEntry>();
globalForWisal.__wisalChapterCache = chapterCache;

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

function sanitizeArabicText(text: string): string {
  return text
    .replace(/```json|```/gi, "")
    .replace(/\*\*/g, "")
    .replace(/[{}\[\]"]/g, "")
    .replace(/\b(xPct|yPct|boxBg|arabic|position)\s*:\s*[^,\n]+/gi, "")
    .replace(/\s+/g, " ")
    .trim();
}

function parseBubbles(raw: string): BubbleItem[] {
  const cleaned = raw.replace(/```json|```/gi, "").trim();

  try {
    const jsonMatch = cleaned.match(/\[[\s\S]*\]/);
    if (jsonMatch) {
      const parsed: unknown = JSON.parse(jsonMatch[0]);
      if (Array.isArray(parsed)) {
        const items = parsed
          .map((item): BubbleItem | null => {
            if (!item || typeof item !== "object") return null;
            const obj = item as Record<string, unknown>;

            let defaultY = 50;
            if (obj.position === "top") defaultY = 20;
            else if (obj.position === "bottom") defaultY = 80;

            const xPct = clampNumber(obj.xPct ?? obj.x, 15, 85, 50);
            const yPct = clampNumber(obj.yPct ?? obj.y, 10, 90, defaultY);
            const rawArabic =
              typeof obj.arabic === "string"
                ? obj.arabic
                : typeof obj.text === "string"
                ? obj.text
                : "";

            const arabic = sanitizeArabicText(rawArabic);
            if (
              !arabic ||
              /^(لا توجد نصوص|no text|none|null|\[\])$/i.test(arabic)
            ) {
              return null;
            }

            return { xPct, yPct, arabic };
          })
          .filter((x): x is BubbleItem => x !== null);

        if (items.length > 0) {
          return items;
        }
      }
    }
  } catch {
    // fallback if JSON is truncated
  }

  const fallbackCleaned = sanitizeArabicText(cleaned);
  if (
    !fallbackCleaned ||
    /^(لا توجد نصوص|no text|none|null|\[\])$/i.test(fallbackCleaned) ||
    /^[0-9.,:\s-]+$/.test(fallbackCleaned)
  ) {
    return [];
  }

  return [
    {
      xPct: 50,
      yPct: 75,
      arabic: fallbackCleaned.slice(0, 220),
    },
  ];
}

async function callGeminiWithRetry(
  parts: Array<Record<string, unknown>>,
  retries = 1
): Promise<string> {
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${MODEL_NAME}:generateContent?key=${GEMINI_API_KEY}`;

  for (let attempt = 0; attempt <= retries; attempt++) {
    const response = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        contents: [{ role: "user", parts }],
      }),
    });

    if (response.status === 429 || response.status >= 500) {
      if (attempt < retries) {
        await new Promise((r) => setTimeout(r, 2500 * (attempt + 1)));
        continue;
      }
    }

    const data = await response.json();
    if (!response.ok) {
      throw new Error(data?.error?.message || "فشل طلب الترجمة من Gemini");
    }

    return (
      data?.candidates?.[0]?.content?.parts
        ?.map((p: { text?: string }) => p?.text || "")
        .join("\n")
        .trim() || ""
    );
  }

  return "";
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
        signal: AbortSignal.timeout(12000),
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
  const referers = [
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
        signal: AbortSignal.timeout(10000),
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

  const displayBuffer = await sharp(rawBuffer)
    .resize({
      width: meta.width > 960 ? 960 : meta.width,
      withoutEnlargement: true,
    })
    .jpeg({ quality: 84 })
    .toBuffer();

  const geminiBuffer = await sharp(rawBuffer)
    .resize({
      width: meta.width > 640 ? 640 : meta.width,
      withoutEnlargement: true,
    })
    .jpeg({ quality: 72 })
    .toBuffer();

  return {
    displayImage: `data:image/jpeg;base64,${displayBuffer.toString("base64")}`,
    geminiBuffer,
  };
}

async function translatePreparedPanel(
  displayImage: string,
  geminiBuffer: Buffer,
  panelNumber: number
): Promise<TranslatedPanel> {
  const geminiRaw = await callGeminiWithRetry([
    {
      inlineData: {
        mimeType: "image/jpeg",
        data: geminiBuffer.toString("base64"),
      },
    },
    {
      text: `أنت مترجم مانهوا فائق الدقة والسرعة.
النظام الإحداثي للوحة: (0,0) أعلى اليسار و (100,100) أسفل اليمين.
استخرج كل فقاعة كلام أو نص إنجليزي ظاهر في اللوحة، وترجم كل فقاعة على حدة إلى العربية الطبيعية السلسة (دون دمج فقاعتين في عنصر واحد).
ضع لكل فقاعة مركزها التقريبي بدقة (xPct و yPct) مباشرة على نفس الفقاعة في الصورة.
أرجع JSON فقط بدون أي شرح أو markdown بالشكل التالي:
[{"xPct":50,"yPct":25,"arabic":"الترجمة العربية"}]
إذا لم يكن هناك أي نص إنجليزي ظاهر في اللوحة، أرجع [].`,
    },
  ]);

  const bubbles = parseBubbles(geminiRaw);

  return {
    panelNumber,
    image: displayImage,
    captions: bubbles.map((b) => b.arabic),
    bubbles,
  };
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

    if (mode === "broadcast" && !GEMINI_API_KEY) {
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

    const pageRes = await fetchChapterSmart(targetUrl);
    if (!pageRes.ok) {
      return NextResponse.json(
        {
          error:
            pageRes.status === 403
              ? "هذا الموقع محمي بجدار حماية يمنع الوصول الآلي من السيرفر (403)؛ جرّبي رابط فصل من موقع آخر لا يستخدم حماية Cloudflare."
              : `تعذر فتح صفحة الفصل (${pageRes.status})`,
        },
        { status: pageRes.status === 403 ? 403 : 502 }
      );
    }

    const html = pageRes.html;
    const $ = cheerio.load(html);
    const pageTitle =
      $("meta[property='og:title']").attr("content")?.trim() ||
      $("h1").first().text().trim() ||
      $("title").text().trim() ||
      "الفصل المترجم";

    const nextChapterUrl = extractNextChapterLink(html, targetUrl);
    const allImageUrls = extractAllChapterImages(html, targetUrl);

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
    const preparedPanels: Array<{
      panelNumber: number;
      displayImage: string;
      geminiBuffer: Buffer;
    }> = [];

    for (let i = 0; i < candidateUrls.length; i++) {
      const fetched = await tryFetchImageBuffer(candidateUrls[i], targetUrl);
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

    if (streamMode) {
      const encoder = new TextEncoder();
      const readable = new ReadableStream({
        async start(controller) {
          const finalPanels: TranslatedPanel[] = [];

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

            for (let i = 0; i < preparedPanels.length; i++) {
              const p = preparedPanels[i];
              const translated = await translatePreparedPanel(
                p.displayImage,
                p.geminiBuffer,
                p.panelNumber
              );
              finalPanels.push(translated);

              controller.enqueue(
                encoder.encode(
                  JSON.stringify({
                    type: "panel",
                    panel: translated,
                    progress: i + 1,
                    total: preparedPanels.length,
                  }) + "\n"
                )
              );

              if (i + 1 < preparedPanels.length) {
                await new Promise((r) =>
                  setTimeout(r, DELAY_BETWEEN_PANELS_MS)
                );
              }
            }

            const translationSummary = finalPanels
              .map((p) =>
                p.captions.length > 0
                  ? `اللوحة ${p.panelNumber}:\n${p.captions.join("\n")}`
                  : `اللوحة ${p.panelNumber}:\n(بدون حوار)`
              )
              .join("\n\n");

            chapterCache.set(targetUrl, {
              title: pageTitle,
              nextChapterUrl,
              panels: finalPanels,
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
          } catch (streamErr) {
            controller.enqueue(
              encoder.encode(
                JSON.stringify({
                  type: "error",
                  error:
                    streamErr instanceof Error
                      ? streamErr.message
                      : "حدث خطأ أثناء البث",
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
    for (let i = 0; i < preparedPanels.length; i++) {
      const p = preparedPanels[i];
      const translated = await translatePreparedPanel(
        p.displayImage,
        p.geminiBuffer,
        p.panelNumber
      );
      translatedPanels.push(translated);

      if (i + 1 < preparedPanels.length) {
        await new Promise((r) => setTimeout(r, DELAY_BETWEEN_PANELS_MS));
      }
    }

    const translationSummary = translatedPanels
      .map((p) =>
        p.captions.length > 0
          ? `اللوحة ${p.panelNumber}:\n${p.captions.join("\n")}`
          : `اللوحة ${p.panelNumber}:\n(بدون حوار)`
      )
      .join("\n\n");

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
