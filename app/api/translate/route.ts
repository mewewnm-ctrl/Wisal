import { NextResponse } from "next/server";
import * as cheerio from "cheerio";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

export const runtime = "nodejs";

const HEADER_PROFILES: Record<string, string>[] = [
  {
    "User-Agent":
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    Accept:
      "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
    "Accept-Language": "en-US,en;q=0.9,ar;q=0.8",
    "Sec-Fetch-Dest": "document",
    "Sec-Fetch-Mode": "navigate",
    "Sec-Fetch-Site": "none",
    "Upgrade-Insecure-Requests": "1",
  },
  {
    "User-Agent":
      "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1",
    Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "Accept-Language": "en-US,en;q=0.9,ar;q=0.8",
  },
  {
    "User-Agent":
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_7_1) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15",
    Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "Accept-Language": "en-US,en;q=0.9,ar;q=0.8",
  },
];

function privateIP(ip: string) {
  if (isIP(ip) === 4) {
    const [a, b] = ip.split(".").map(Number);
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      a >= 224 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127)
    );
  }

  const value = ip.toLowerCase();
  return (
    value === "::" ||
    value === "::1" ||
    value.startsWith("fe80:") ||
    value.startsWith("fc") ||
    value.startsWith("fd") ||
    value.startsWith("::ffff:127.") ||
    value.startsWith("::ffff:10.") ||
    value.startsWith("::ffff:192.168.")
  );
}

async function checkHost(host: string) {
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) {
    throw new Error("هذا الموقع غير مسموح.");
  }

  const version = isIP(host);

  if (version) {
    if (privateIP(host)) throw new Error("عنوان الموقع غير مسموح.");
    return;
  }

  const addresses = await lookup(host, { all: true });

  if (!addresses.length || addresses.some((item) => privateIP(item.address))) {
    throw new Error("عنوان الموقع غير مسموح.");
  }
}

async function fetchWithProfile(
  targetUrl: URL,
  headers: Record<string, string>,
  referer?: string
): Promise<Response> {
  let currentUrl = new URL(targetUrl.toString());

  for (let i = 0; i < 4; i++) {
    if (!["http:", "https:"].includes(currentUrl.protocol)) {
      throw new Error("الرابط غير صالح.");
    }

    await checkHost(currentUrl.hostname);

    const response = await fetch(currentUrl, {
      redirect: "manual",
      signal: AbortSignal.timeout(14000),
      headers: {
        ...headers,
        Referer: referer || `${currentUrl.origin}/`,
      },
    });

    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get("location");
      if (!location) throw new Error("تعذر فتح الرابط.");
      currentUrl = new URL(location, currentUrl);
      continue;
    }

    return response;
  }

  throw new Error("عدد التحويلات أكبر من المسموح.");
}

async function getPage(url: URL): Promise<string> {
  let lastStatus: number | null = null;

  for (const profile of HEADER_PROFILES) {
    try {
      const response = await fetchWithProfile(url, profile);
      lastStatus = response.status;

      if (!response.ok) {
        continue;
      }

      const type = response.headers.get("content-type") || "";
      if (!type.includes("text/html") && !type.includes("application/xhtml+xml")) {
        continue;
      }

      const html = await response.text();
      if (html.length > 5_000_000) throw new Error("الصفحة كبيرة جدًا.");

      return html;
    } catch (err) {
      if (err instanceof Error && err.message === "الصفحة كبيرة جدًا.") {
        throw err;
      }
    }
  }

  throw new Error(
    lastStatus
      ? `الموقع لم يسمح بفتح الفصل مباشرة (${lastStatus}).`
      : "الموقع لم يسمح بفتح الفصل مباشرة."
  );
}

function extractMangaDexChapterId(url: URL): string | null {
  if (!url.hostname.endsWith("mangadex.org")) return null;
  const match = url.pathname.match(/\/chapter\/([0-9a-fA-F-]{36})/);
  return match ? match[1] : null;
}

async function findNextMangaDexChapterUrl(
  mangaId: string,
  currentChapterNum: string | null,
  currentChapterId: string
): Promise<string | null> {
  if (!mangaId || !currentChapterNum) return null;

  const parsedCurrent = parseFloat(currentChapterNum);
  if (Number.isNaN(parsedCurrent)) return null;

  try {
    const feedUrl = new URL(`https://api.mangadex.org/manga/${mangaId}/feed`);
    feedUrl.searchParams.set("limit", "100");
    feedUrl.searchParams.set("order[chapter]", "asc");
    feedUrl.searchParams.append("translatedLanguage[]", "en");

    const res = await fetch(feedUrl, {
      signal: AbortSignal.timeout(12000),
      headers: {
        ...HEADER_PROFILES[0],
        Accept: "application/json",
      },
    });

    if (!res.ok) return null;

    const json = await res.json();
    const chapters: Array<{ id?: string; attributes?: { chapter?: string | null } }> =
      Array.isArray(json?.data) ? json.data : [];

    for (const ch of chapters) {
      if (!ch?.id || ch.id === currentChapterId) continue;
      const numStr = ch.attributes?.chapter;
      if (!numStr) continue;
      const num = parseFloat(numStr);
      if (!Number.isNaN(num) && num > parsedCurrent) {
        return `https://mangadex.org/chapter/${ch.id}`;
      }
    }
  } catch {
    // تجاهل عند تعذر جلب الفصل التالي
  }

  return null;
}

function guessNextUrlFromPattern(rawUrl: URL): string | null {
  const href = rawUrl.toString();
  const match = href.match(/^(.*?(?:chapter|chap|ep|episode)[-_/\s=]*)(\d+)([^0-9]*)$/i);
  if (!match) return null;

  const [, prefix, numStr, suffix] = match;
  const nextNum = parseInt(numStr, 10) + 1;
  if (Number.isNaN(nextNum)) return null;

  return `${prefix}${nextNum}${suffix}`;
}

async function getMangaDexChapterData(chapterId: string): Promise<{
  title: string;
  imageUrls: string[];
  nextChapterUrl: string | null;
}> {
  let title = "فصل MangaDex";
  let mangaId: string | null = null;
  let chapterNum: string | null = null;

  try {
    const metaRes = await fetch(
      `https://api.mangadex.org/chapter/${chapterId}?includes[]=manga`,
      {
        signal: AbortSignal.timeout(12000),
        headers: {
          ...HEADER_PROFILES[0],
          Accept: "application/json",
        },
      }
    );

    if (metaRes.ok) {
      const meta = await metaRes.json();
      chapterNum = meta?.data?.attributes?.chapter ?? null;
      const chTitle = meta?.data?.attributes?.title ?? null;
      title = [chapterNum ? `الفصل ${chapterNum}` : "فصل", chTitle].filter(Boolean).join(" - ");

      const rels: Array<{ id?: string; type?: string }> = Array.isArray(meta?.data?.relationships)
        ? meta.data.relationships
        : [];
      const mangaRel = rels.find((r) => r.type === "manga");
      if (mangaRel?.id) mangaId = mangaRel.id;
    }
  } catch {
    // نكمل حتى لو لم يتوفر العنوان
  }

  const nextChapterUrl = mangaId
    ? await findNextMangaDexChapterUrl(mangaId, chapterNum, chapterId)
    : null;

  const atHomeRes = await fetch(`https://api.mangadex.org/at-home/server/${chapterId}`, {
    signal: AbortSignal.timeout(15000),
    headers: {
      ...HEADER_PROFILES[0],
      Accept: "application/json",
    },
  });

  if (!atHomeRes.ok) {
    throw new Error(
      `تعذر جلب صور الفصل من MangaDex حاليًا (${atHomeRes.status}). قد يتطلب الفصل صلاحيات أو يكون مقيّدًا من السيرفر.`
    );
  }

  const atHome = await atHomeRes.json();
  const baseUrl: string | undefined = atHome?.baseUrl;
  const hash: string | undefined = atHome?.chapter?.hash;
  const useDataSaver =
    Array.isArray(atHome?.chapter?.dataSaver) && atHome.chapter.dataSaver.length > 0;
  const files: string[] = useDataSaver
    ? atHome.chapter.dataSaver
    : Array.isArray(atHome?.chapter?.data)
      ? atHome.chapter.data
      : [];
  const qualityFolder = useDataSaver ? "data-saver" : "data";

  if (!baseUrl || !hash || !files.length) {
    throw new Error("لم يتم العثور على صفحات صور لهذا الفصل في MangaDex.");
  }

  const imageUrls = files.slice(0, 8).map((file) => `${baseUrl}/${qualityFolder}/${hash}/${file}`);

  return { title, imageUrls, nextChapterUrl };
}

function pickFromSrcset(srcset?: string): string {
  if (!srcset) return "";
  const firstPart = srcset.split(",")[0]?.trim() || "";
  return firstPart.split(/\s+/)[0]?.trim() || "";
}

function extractImageUrls($: cheerio.CheerioAPI, html: string, baseUrl: URL): string[] {
  const candidates: string[] = [];
  const seen = new Set<string>();

  const addCandidate = (raw?: string) => {
    const trimmed = (raw || "").trim();
    if (!trimmed || trimmed.startsWith("data:") || trimmed.startsWith("blob:")) return;

    try {
      const resolved = new URL(trimmed, baseUrl);
      if (!["http:", "https:"].includes(resolved.protocol)) return;

      const lower = resolved.href.toLowerCase();
      if (
        lower.includes("avatar") ||
        lower.includes("logo") ||
        lower.includes("icon") ||
        lower.includes("banner") ||
        lower.includes("ads") ||
        lower.includes("favicon") ||
        lower.endsWith(".svg") ||
        lower.endsWith(".gif")
      ) {
        return;
      }

      if (!seen.has(resolved.href)) {
        seen.add(resolved.href);
        candidates.push(resolved.href);
      }
    } catch {
      // تجاهل الروابط غير الصالحة
    }
  };

  $("img").each((_, el) => {
    addCandidate(
      $(el).attr("data-src") ||
        $(el).attr("data-lazy-src") ||
        $(el).attr("data-original") ||
        $(el).attr("data-cfsrc") ||
        pickFromSrcset($(el).attr("srcset")) ||
        $(el).attr("src")
    );
  });

  const jsonImageMatches = html.match(
    /https?:\/\/[^"'\\\s<>]+\.(?:jpg|jpeg|png|webp)(?:\?[^"'\\\s<>]*)?/gi
  );
  if (jsonImageMatches) {
    for (const matchUrl of jsonImageMatches.slice(0, 20)) {
      addCandidate(matchUrl);
    }
  }

  return candidates.slice(0, 8);
}

async function fetchImageParts(imageUrls: string[], referer: string) {
  const parts: Array<{ inlineData: { mimeType: string; data: string } }> = [];

  for (const imgUrl of imageUrls) {
    try {
      const parsed = new URL(imgUrl);
      await checkHost(parsed.hostname);

      const res = await fetch(parsed, {
        signal: AbortSignal.timeout(11000),
        headers: {
          ...HEADER_PROFILES[0],
          Accept: "image/avif,image/webp,image/apng,image/*,*/*;q=0.8",
          Referer: referer,
        },
      });

      if (!res.ok) continue;

      const mimeType = (res.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
      if (!["image/jpeg", "image/jpg", "image/png", "image/webp"].includes(mimeType)) {
        continue;
      }

      const buffer = Buffer.from(await res.arrayBuffer());
      if (buffer.length < 4000 || buffer.length > 3_500_000) continue;

      parts.push({
        inlineData: {
          mimeType: mimeType === "image/jpg" ? "image/jpeg" : mimeType,
          data: buffer.toString("base64"),
        },
      });
    } catch {
      // تجاهل أي صورة تعذر تحميلها لتجنب إسقاط الطلب بالكامل
    }
  }

  return parts;
}

export async function POST(request: Request) {
  try {
    const key = process.env.GEMINI_API_KEY;

    if (!key) {
      return NextResponse.json(
        { error: "خدمة الترجمة غير مفعلة. أضيفي مفتاح Gemini." },
        { status: 503 }
      );
    }

    const body = await request.json();
    const rawUrl = typeof body.url === "string" ? body.url.trim() : "";

    if (!rawUrl || rawUrl.length > 2048) {
      return NextResponse.json({ error: "أدخلي رابطًا صحيحًا." }, { status: 400 });
    }

    const url = new URL(rawUrl);
    const mangaDexId = extractMangaDexChapterId(url);

    let title = "الفصل";
    let hasEnoughText = false;
    let source = "";
    let nextChapterUrl: string | null = guessNextUrlFromPattern(url);
    let imageParts: Array<{ inlineData: { mimeType: string; data: string } }> = [];

    if (mangaDexId) {
      const md = await getMangaDexChapterData(mangaDexId);
      title = md.title;
      nextChapterUrl = md.nextChapterUrl || nextChapterUrl;
      imageParts = await fetchImageParts(md.imageUrls, "https://mangadex.org/");

      if (imageParts.length === 0) {
        return NextResponse.json(
          { error: "تعذر تحميل صور هذا الفصل من MangaDex حاليًا." },
          { status: 422 }
        );
      }
    } else {
      const html = await getPage(url);
      const $ = cheerio.load(html);

      title =
        $("h1").first().text().trim() ||
        $("title").text().trim() ||
        "الفصل";

      const imageUrls = extractImageUrls($, html, url);

      $("script, style, noscript, iframe, nav, footer, header, form").remove();

      const selectors = [
        ".reading-content",
        ".chapter-content",
        ".chapter-body",
        ".entry-content",
        "#chapter-content",
        ".reader-area",
        "article",
        "main",
      ];

      for (const selector of selectors) {
        const text = $(selector).first().text().replace(/\s+/g, " ").trim();
        if (text.length > source.length) source = text;
      }

      if (source.length < 80) {
        source = $("body").text().replace(/\s+/g, " ").trim();
      }

      hasEnoughText = source.length >= 80;
      imageParts = await fetchImageParts(imageUrls, url.href);

      if (!hasEnoughText && imageParts.length === 0) {
        return NextResponse.json(
          {
            error:
              "هذا الموقع يعتمد على حماية أو تحميل ديناميكي للمحتوى لا يستجيب لطلبات السيرفر المباشرة.",
          },
          { status: 422 }
        );
      }
    }

    const geminiParts: Array<{ text?: string; inlineData?: { mimeType: string; data: string } }> = [];

    if (hasEnoughText && imageParts.length === 0) {
      geminiParts.push({ text: source.slice(0, 24000) });
    } else if (hasEnoughText && imageParts.length > 0) {
      geminiParts.push({
        text: `النص المستخرج من الفصل:\n${source.slice(0, 12000)}\n\nاقرأ الحوارات والنصوص الموجودة في الصور المرفقة بالترتيب وادمجها مع النص السابق لترجمة الفصل إلى العربية بسلاسة ووضوح مع الحفاظ على أسماء الشخصيات والضمائر وتسلسل المشاهد. أخرج الترجمة العربية فقط دون أي مقدمات.`,
      });
      geminiParts.push(...imageParts);
    } else {
      geminiParts.push({
        text: "اقرأ الحوارات والنصوص الموجودة في صور صفحات الفصل بالترتيب، ثم ترجمها إلى العربية بسلاسة ووضوح كأنها مترجمة احترافيًا مع الحفاظ على أسماء الشخصيات والضمائر وتسلسل المشاهد. أخرج الترجمة العربية فقط دون أي مقدمات.",
      });
      geminiParts.push(...imageParts);
    }

    const result = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(key)}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal: AbortSignal.timeout(45000),
        body: JSON.stringify({
          systemInstruction: {
            parts: [
              {
                text: "أنت مترجم مانهوا ذكي ومساعد قراءة. ترجم إلى عربية سلسة وواضحة ومناسبة للسياق القصصي، وحافظ على أسماء الشخصيات وضمائرها واتساق المصطلحات وترتيب الأحداث دون تلخيص أو حذف أو شرح إضافي.",
              },
            ],
          },
          contents: [
            {
              role: "user",
              parts: geminiParts,
            },
          ],
          safetySettings: [
            {
              category: "HARM_CATEGORY_HARASSMENT",
              threshold: "BLOCK_NONE",
            },
            {
              category: "HARM_CATEGORY_HATE_SPEECH",
              threshold: "BLOCK_NONE",
            },
            {
              category: "HARM_CATEGORY_SEXUALLY_EXPLICIT",
              threshold: "BLOCK_NONE",
            },
            {
              category: "HARM_CATEGORY_DANGEROUS_CONTENT",
              threshold: "BLOCK_NONE",
            },
          ],
          generationConfig: {
            temperature: 0.25,
            maxOutputTokens: 8192,
          },
        }),
      }
    );

    const data = await result.json();

    if (!result.ok) {
      return NextResponse.json(
        { error: "تعذرت الترجمة. تحققي من مفتاح Gemini." },
        { status: 502 }
      );
    }

    const candidate = data.candidates?.[0];
    if (candidate?.finishReason === "SAFETY") {
      return NextResponse.json(
        {
          error: "تعذر إخراج الترجمة بسبب قيود الأمان التلقائية على هذا المحتوى.",
        },
        { status: 422 }
      );
    }

    const translatedText = candidate?.content?.parts
      ?.map((part: { text?: string }) => part.text || "")
      .join("\n")
      .trim();

    if (!translatedText) {
      return NextResponse.json({ error: "لم تصل نتيجة الترجمة." }, { status: 502 });
    }

    return NextResponse.json({ title, translatedText, nextChapterUrl });
  } catch (error) {
    return NextResponse.json(
      {
        error: error instanceof Error ? error.message : "حدث خطأ غير متوقع.",
      },
      { status: 500 }
    );
  }
}
