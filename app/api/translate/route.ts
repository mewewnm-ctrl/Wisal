import { NextRequest, NextResponse } from "next/server";
import * as cheerio from "cheerio";
import sharp from "sharp";

const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
const MODEL_NAME = "gemini-3.5-flash-lite";
const MAX_IMAGES = 3;

interface PanelCaption {
  position: "top" | "middle" | "bottom";
  boxBg: "light" | "dark";
  arabic: string;
}

function escapeXml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function wrapArabic(text: string, maxChars: number): string[] {
  const words = text.replace(/\*\*/g, "").trim().split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let current = "";

  for (const w of words) {
    const next = current ? `${current} ${w}` : w;
    if (next.length <= maxChars) {
      current = next;
    } else {
      if (current) lines.push(current);
      current = w;
    }
  }
  if (current) lines.push(current);
  return lines.slice(0, 6);
}

function parseCaptions(raw: string): PanelCaption[] {
  const cleaned = raw
    .replace(/```json|```/gi, "")
    .replace(/\*\*/g, "")
    .trim();

  try {
    const parsed = JSON.parse(cleaned);
    if (Array.isArray(parsed)) {
      const items: PanelCaption[] = parsed
        .map((item): PanelCaption => {
          const pos: "top" | "middle" | "bottom" =
            item?.position === "top" || item?.position === "bottom"
              ? item.position
              : "middle";
          const bg: "light" | "dark" =
            item?.boxBg === "dark" ? "dark" : "light";
          const arabic =
            typeof item?.arabic === "string" ? item.arabic.trim() : "";
          return { position: pos, boxBg: bg, arabic };
        })
        .filter(
          (x) => x.arabic.length > 0 && !/^لا توجد نصوص/i.test(x.arabic)
        );
      return items;
    }
  } catch {
    // fallback إذا لم يرجع JSON سليم
  }

  if (!cleaned || /^لا توجد نصوص/i.test(cleaned)) {
    return [];
  }

  return [
    {
      position: "bottom",
      boxBg: "light",
      arabic: cleaned.slice(0, 240),
    },
  ];
}

async function renderOverlaysOnPanel(
  imageBuffer: Buffer,
  captions: PanelCaption[]
): Promise<string> {
  const image = sharp(imageBuffer);
  const meta = await image.metadata();
  const width = meta.width || 800;
  const height = meta.height || 1000;

  if (captions.length === 0) {
    const out = await image.jpeg({ quality: 82 }).toBuffer();
    return `data:image/jpeg;base64,${out.toString("base64")}`;
  }

  const fontSize = Math.max(18, Math.min(28, Math.round(width / 28)));
  const lineHeight = Math.round(fontSize * 1.45);
  const maxChars = Math.max(20, Math.floor((width * 0.78) / (fontSize * 0.62)));
  const boxWidth = Math.round(width * 0.86);
  const boxX = Math.round((width - boxWidth) / 2);

  const svgBlocks = captions
    .map((cap, idx) => {
      const lines = wrapArabic(cap.arabic, maxChars);
      const boxHeight = Math.max(
        lineHeight + 24,
        lines.length * lineHeight + 24
      );

      let baseY = Math.round(height * 0.45 - boxHeight / 2);
      if (cap.position === "top") {
        baseY = Math.round(height * 0.14);
      } else if (cap.position === "bottom") {
        baseY = Math.round(height * 0.72);
      }

      const boxY = Math.max(
        12,
        Math.min(height - boxHeight - 12, baseY + idx * 12)
      );

      const fillRect =
        cap.boxBg === "dark"
          ? "rgba(15, 14, 20, 0.92)"
          : "rgba(255, 255, 255, 0.95)";
      const borderStroke = cap.boxBg === "dark" ? "#a855f7" : "#111827";
      const textColor = cap.boxBg === "dark" ? "#ffffff" : "#111827";

      const textX = boxX + boxWidth - 18;
      const firstLineY = boxY + 18 + fontSize * 0.85;

      const tspans = lines
        .map(
          (line, lIdx) =>
            `<tspan x="${textX}" y="${firstLineY + lIdx * lineHeight}">${escapeXml(
              line
            )}</tspan>`
        )
        .join("");

      return `
        <rect
          x="${boxX}"
          y="${boxY}"
          width="${boxWidth}"
          height="${boxHeight}"
          rx="16"
          ry="16"
          fill="${fillRect}"
          stroke="${borderStroke}"
          stroke-width="2"
        />
        <text
          direction="rtl"
          unicode-bidi="plaintext"
          text-anchor="end"
          fill="${textColor}"
          font-size="${fontSize}"
          font-weight="700"
          font-family="DejaVu Sans, Arial Unicode MS, Tahoma, sans-serif"
        >
          ${tspans}
        </text>
      `;
    })
    .join("");

  const svgOverlay = Buffer.from(
    `<svg width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" xmlns="http://www.w3.org/2000/svg">
      ${svgBlocks}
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

    return (
      data?.candidates?.[0]?.content?.parts
        ?.map((p: { text?: string }) => p?.text || "")
        .join("\n")
        .trim() || ""
    );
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

  const regexMatches =
    html.match(
      /https?:\/\/[^"'\\\s<>]+\.(?:jpg|jpeg|png|webp)(?:\?[^"'\\\s<>]*)?/gi
    ) || [];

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

    const allImageUrls = extractImageUrls(html, targetUrl);
    if (allImageUrls.length === 0) {
      return NextResponse.json(
        { error: "لم يتم العثور على صور داخل رابط الفصل" },
        { status: 404 }
      );
    }

    const startIdx = allImageUrls.length > 5 ? 2 : 0;
    const imageUrls = allImageUrls.slice(startIdx, startIdx + MAX_IMAGES);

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

      const meta = await sharp(rawBuffer).metadata();
      if (!meta.width || !meta.height || meta.width < 120 || meta.height < 120) {
        continue;
      }

      const mimeType = imgRes.headers.get("content-type") || "image/jpeg";

      const geminiRaw = await callGeminiWithRetry([
        {
          inlineData: {
            mimeType,
            data: rawBuffer.toString("base64"),
          },
        },
        {
          text: `حلل هذه اللوحة من المانهوا وأرجع JSON فقط بدون أي نص إضافي أو markdown، على الشكل التالي:
[{"position":"top" | "middle" | "bottom","boxBg":"light" | "dark","arabic":"الترجمة العربية المختصرة والطبيعية للحوار أو النص الإنجليزي في هذا الجزء"}]
اجعل boxBg يساوي "light" إذا كان النص في فقاعة/خلفية فاتحة أو "dark" إذا كان في خلفية داكنة. إذا لم يكن هناك نص إنجليزي أو حوار واضح، أرجع [].`,
        },
      ]);

      const captions = parseCaptions(geminiRaw);
      const panelNumber = startIdx + i + 1;

      if (captions.length > 0) {
        summaryParts.push(
          `اللوحة ${panelNumber}:\n${captions.map((c) => c.arabic).join("\n")}`
        );
      } else {
        summaryParts.push(`اللوحة ${panelNumber}:\nلا توجد نصوص ظاهرة`);
      }

      const renderedDataUrl = await renderOverlaysOnPanel(rawBuffer, captions);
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
