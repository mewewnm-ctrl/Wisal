import { NextRequest, NextResponse } from "next/server";
import * as cheerio from "cheerio";
import sharp from "sharp";

const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
const MODEL_NAME = "gemini-3.5-flash-lite";
const MAX_IMAGES = 3;

function escapeXml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function wrapArabicLines(text: string, maxCharsPerLine = 42): string[] {
  const paragraphs = text
    .replace(/\*\*/g, "")
    .split(/\n+/)
    .map((p) => p.trim())
    .filter(Boolean);

  const lines: string[] = [];

  for (const para of paragraphs) {
    const words = para.split(/\s+/);
    let current = "";

    for (const word of words) {
      const candidate = current ? `${current} ${word}` : word;
      if (candidate.length <= maxCharsPerLine) {
        current = candidate;
      } else {
        if (current) lines.push(current);
        current = word;
      }
    }

    if (current) lines.push(current);
  }

  return lines.slice(0, 14);
}

async function renderArabicOnImage(
  imageBuffer: Buffer,
  arabicText: string
): Promise<string> {
  const image = sharp(imageBuffer);
  const metadata = await image.metadata();
  const width = metadata.width || 800;
  const height = metadata.height || 1000;

  const cleanText = arabicText.trim();
  if (!cleanText || /لا توجد نصوص/i.test(cleanText)) {
    const out = await image.jpeg({ quality: 82 }).toBuffer();
    return `data:image/jpeg;base64,${out.toString("base64")}`;
  }

  const maxChars = Math.max(26, Math.floor(width / 20));
  const lines = wrapArabicLines(cleanText, maxChars);
  const lineHeight = 34;
  const paddingY = 24;
  const boxHeight = lines.length * lineHeight + paddingY * 2;
  const boxY = Math.max(0, height - boxHeight);
  const startY = boxY + paddingY + 24;

  const tspans = lines
    .map(
      (line, idx) =>
        `<tspan x="${width - 28}" y="${startY + idx * lineHeight}">${escapeXml(
          line
        )}</tspan>`
    )
    .join("");

  const svgOverlay = Buffer.from(
    `<svg width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" xmlns="http://www.w3.org/2000/svg">
      <rect x="0" y="${boxY}" width="${width}" height="${boxHeight}" fill="rgba(12, 11, 16, 0.90)" />
      <rect x="0" y="${boxY}" width="${width}" height="3" fill="#a855f7" />
      <text
        direction="rtl"
        unicode-bidi="plaintext"
        text-anchor="end"
        fill="#ffffff"
        font-size="23"
        font-weight="600"
        font-family="DejaVu Sans, Arial Unicode MS, Tahoma, sans-serif"
      >
        ${tspans}
      </text>
    </svg>`
  );

  const composited = await image
    .composite([{ input: svgOverlay, top: 0, left: 0 }])
    .jpeg({ quality: 82 })
    .toBuffer();

  return `data:image/jpeg;base64,${composited.toString("base64")}`;
}

async function callGeminiWithRetry(
  parts: Array<Record<string, unknown>>,
  retries = 2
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
        await new Promise((r) => setTimeout(r, 1200 * (attempt + 1)));
        continue;
      }
    }

    const data = await response.json();
    if (!response.ok) {
      throw new Error(data?.error?.message || "فشل طلب Gemini");
    }

    const text =
      data?.candidates?.[0]?.content?.parts
        ?.map((p: { text?: string }) => p?.text || "")
        .join("\n")
        .trim() || "";

    return text;
  }

  return "";
}

function extractImageUrls(html: string, baseUrl: string): string[] {
  const $ = cheerio.load(html);
  const found: string[] = [];
  const seen = new Set<string>();

  const candidates = [
    ...$("img")
      .map((_, el) => $(el).attr("data-url") || $(el).attr("src") || "")
      .get(),
  ];

  const regexMatches = html.match(/https?:\/\/[^"'\\\s<>]+\.(?:jpg|jpeg|png|webp)(?:\?[^"'\\\s<>]*)?/gi) || [];

  for (const raw of [...candidates, ...regexMatches]) {
    const cleaned = raw.replace(/&amp;/g, "&").trim();
    if (!cleaned) continue;

    try {
      const resolved = new URL(cleaned, baseUrl).toString();
      if (seen.has(resolved)) continue;
      if (/logo|icon|avatar|badge|banner|pixel|tracker|sprite/i.test(resolved)) {
        continue;
      }
      seen.add(resolved);
      found.push(resolved);
    } catch {
      // تجاهل الروابط غير الصالحة
    }
  }

  return found;
}

export async function POST(req: NextRequest) {
  try {
    if (!GEMINI_API_KEY) {
      return NextResponse.json(
        { error: "مفتاح GEMINI_API_KEY غير مضبوط في الإعدادات" },
        { status: 500 }
      );
    }

    const body = await req.json();
    const targetUrl = typeof body?.url === "string" ? body.url.trim() : "";

    if (!targetUrl) {
      return NextResponse.json(
        { error: "يرجى إدخال رابط الفصل" },
        { status: 400 }
      );
    }

    const pageRes = await fetch(targetUrl, {
      headers: {
        "User-Agent":
          "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
        Referer: "https://www.webtoons.com/",
      },
    });

    if (!pageRes.ok) {
      return NextResponse.json(
        { error: `تعذر الوصول لصفحة الفصل (${pageRes.status})` },
        { status: 502 }
      );
    }

    const html = await pageRes.text();
    const $ = cheerio.load(html);
    const pageTitle =
      $("meta[property='og:title']").attr("content")?.trim() ||
      $("title").text().trim() ||
      "الفصل المترجم";

    const imageUrls = extractImageUrls(html, targetUrl).slice(0, MAX_IMAGES);

    if (imageUrls.length === 0) {
      return NextResponse.json(
        { error: "لم يتم العثور على صور داخل رابط الفصل" },
        { status: 404 }
      );
    }

    const renderedImages: string[] = [];
    const summaryParts: string[] = [];

    for (let i = 0; i < imageUrls.length; i++) {
      const imgUrl = imageUrls[i];
      const imgRes = await fetch(imgUrl, {
        headers: {
          "User-Agent":
            "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15",
          Referer: targetUrl,
        },
      });

      if (!imgRes.ok) continue;

      const arrayBuffer = await imgRes.arrayBuffer();
      const rawBuffer = Buffer.from(arrayBuffer);
      const mimeType = imgRes.headers.get("content-type") || "image/jpeg";

      const translatedPanelText = await callGeminiWithRetry([
        {
          inlineData: {
            mimeType,
            data: rawBuffer.toString("base64"),
          },
        },
        {
          text: "استخرج كل النصوص والحوارات الإنجليزية الموجودة في هذه اللوحة من المانهوا وترجمها إلى العربية بأسلوب طبيعي ومختصر مناسب لفقاعات الحوار. إذا لم يوجد نص في اللوحة اكتب: لا توجد نصوص ظاهرة. لا تضف مقدمات أو شروحات.",
        },
      ]);

      const finalPanelText =
        translatedPanelText.replace(/\*\*/g, "").trim() || "لا توجد نصوص ظاهرة";

      summaryParts.push(`اللوحة ${i + 1}:\n${finalPanelText}`);

      const renderedDataUrl = await renderArabicOnImage(rawBuffer, finalPanelText);
      renderedImages.push(renderedDataUrl);
    }

    if (renderedImages.length === 0) {
      return NextResponse.json(
        { error: "تعذر تحميل أو معالجة صور الفصل" },
        { status: 502 }
      );
    }

    return NextResponse.json(
      {
        title: pageTitle,
        translation: summaryParts.join("\n\n"),
        images: renderedImages,
      },
      { status: 200 }
    );
  } catch (err) {
    return NextResponse.json(
      {
        error: err instanceof Error ? err.message : "حدث خطأ أثناء معالجة الفصل",
      },
      { status: 500 }
    );
  }
}
