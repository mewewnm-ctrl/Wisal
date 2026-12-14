import { NextRequest, NextResponse } from "next/server";
import * as cheerio from "cheerio";
import sharp from "sharp";

const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
const MODEL_NAME = "gemini-3.5-flash-lite";
const MAX_IMAGES = 6;

interface PanelCaption {
  position: "top" | "middle" | "bottom";
  boxBg: "light" | "dark";
  arabic: string;
}

interface PanelResult {
  panelNumber: number;
  image: string;
  captions: string[];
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
  return lines.slice(0, 5);
}

function parseCaptions(raw: string): PanelCaption[] {
  const cleaned = raw
    .replace(/```json|```/gi, "")
    .replace(/\*\*/g, "")
    .trim();

  try {
    const jsonMatch = cleaned.match(/\[[\s\S]*\]/);
    const targetJson = jsonMatch ? jsonMatch[0] : cleaned;
    const parsed = JSON.parse(targetJson);

    if (Array.isArray(parsed)) {
      return parsed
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
          (x) =>
            x.arabic.length > 0 &&
            !/^(لا توجد نصوص|no text|none)$/i.test(x.arabic)
        );
    }
  } catch {
    // fallback إذا لم يرجع JSON سليم
  }

  if (
    !cleaned ||
    /^(لا توجد نصوص|\[\]|no text|none)$/i.test(cleaned)
  ) {
    return [];
  }

  return [
    {
      position: "bottom",
      boxBg: "dark",
      arabic: cleaned.slice(0, 220),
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

  const fontSize = Math.max(16, Math.min(26, Math.round(width / 30)));
  const lineHeight = Math.round(fontSize * 1.42);
  const maxChars = Math.max(22, Math.floor((width * 0.74) / (fontSize * 0.6)));
  const boxWidth = Math.round(width * 0.82);
  const boxX = Math.round((width - boxWidth) / 2);

  const svgBlocks = captions
    .map((cap, idx) => {
      const lines = wrapArabic(cap.arabic, maxChars);
      const boxHeight = Math.max(
        lineHeight + 18,
        lines.length * lineHeight + 18
      );

      let baseY = Math.round(height * 0.45 - boxHeight / 2);
      if (cap.position === "top") {
        baseY = Math.round(height * 0.12);
      } else if (cap.position === "bottom") {
        baseY = Math.round(height * 0.75);
      }

      const boxY = Math.max(
        10,
        Math.min(height - boxHeight - 10, baseY + idx * 12)
      );

      const fillRect =
        cap.boxBg === "dark"
          ? "rgba(12, 11, 16, 0.78)"
          : "rgba(255, 255, 255, 0.85)";
      const borderStroke =
        cap.boxBg === "dark"
          ? "rgba(192, 132, 252, 0.45)"
          : "rgba(17, 24, 39, 0.22)";
      const textColor = cap.boxBg === "dark" ? "#ffffff" : "#111827";

      const textX = boxX + boxWidth - 16;
      const firstLineY = boxY + 14 + fontSize * 0.85;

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
          rx="14"
          ry="14"
          fill="${fillRect}"
          stroke="${borderStroke}"
          stroke-width="1.2"
        />
        <text
          direction="rtl"
          unicode-bidi="plaintext"
          text-anchor="end"
          fill="${textColor}"
          font-size="${fontSize}"
          font-weight="700"
          font-family="Noto Sans Arabic, DejaVu Sans, Arial Unicode MS, Tahoma, sans-serif"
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

  const imgAttrCandidates: string[] = [];
  $("img").each((_, el) => {
    const attrs = [
      $(el).attr("data-url"),
      $(el).attr("data-src"),
      $(el).attr("data-lazy-src"),
      $(el).attr("data-original"),
      $(el).attr("src"),
    ];
    for (const a of attrs) {
      if (a) imgAttrCandidates.push(a);
    }
    const srcset = $(el).attr("srcset");
    if (srcset) {
      for (const part of srcset.split(",")) {
        const u = part.trim().split(/\s+/)[0];
        if (u) imgAttrCandidates.push(u);
      }
    }
  });

  const normalizedHtml = html.replace(/\\u002F/g, "/").replace(/\\\//g, "/");
  const regexMatches =
    normalizedHtml.match(
      /https?:\/\/[^"'\\\s<>]+\.(?:jpg|jpeg|png|webp)(?:\?[^"'\\\s<>]*)?/gi
    ) || [];

  const allRaw = [...imgAttrCandidates, ...regexMatches];

  const isExcludedAsset = (u: string) =>
    /logo|icon|avatar|badge|banner|pixel|tracker|sprite|profile|promo|ad|thumb|cover|creator|author/i.test(
      u
    );

  const isLikelyPanel = (u: string) =>
    /webtoon-phinf|comic|episode|viewer|chapter|panel|page|manhwa|manga/i.test(
      u
    );

  const likelyPanels: string[] = [];
  const otherImages: string[] = [];

  for (const raw of allRaw) {
    const cleaned = raw.replace(/&amp;/g, "&").trim();
    if (!cleaned || cleaned.startsWith("data:")) continue;

    try {
      const resolved = new URL(cleaned, baseUrl).toString();
      if (seen.has(resolved)) continue;
      if (isExcludedAsset(resolved)) continue;
      seen.add(resolved);

      if (isLikelyPanel(resolved)) {
        likelyPanels.push(resolved);
      } else {
        otherImages.push(resolved);
      }
    } catch {
      // تجاهل الروابط غير الصالحة
    }
  }

  for (const u of [...likelyPanels, ...otherImages]) {
    found.push(u);
  }

  return found;
}

async function tryFetchImageBuffer(
  imgUrl: string,
  targetUrl: string
): Promise<{ buffer: Buffer; mimeType: string } | null> {
  const referers = [
    targetUrl,
    "https://m.webtoons.com/",
    "https://www.webtoons.com/",
  ];

  for (const ref of referers) {
    try {
      const res = await fetch(imgUrl, {
        headers: {
          "User-Agent":
            "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
          Accept: "image/avif,image/webp,image/apng,image/*,*/*;q=0.8",
          Referer: ref,
        },
      });

      if (!res.ok) continue;

      const contentType = res.headers.get("content-type") || "image/jpeg";
      if (contentType.includes("text/html")) continue;

      const arr = await res.arrayBuffer();
      const buf = Buffer.from(arr);
      if (buf.length < 1000) continue;

      return { buffer: buf, mimeType: contentType };
    } catch {
      // جرب المرجع التالي
    }
  }

  return null;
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
    const uploadedDataUrls: string[] = Array.isArray(body?.dataImages)
      ? body.dataImages
          .filter(
            (x: unknown): x is string =>
              typeof x === "string" && x.startsWith("data:image/")
          )
          .slice(0, MAX_IMAGES)
      : [];

    const panels: PanelResult[] = [];
    const summaryParts: string[] = [];
    let pageTitle = "الفصل المترجم";

    if (uploadedDataUrls.length > 0) {
      pageTitle = "لوحات مرفوعة للترجمة";
      for (let i = 0; i < uploadedDataUrls.length; i++) {
        const match = uploadedDataUrls[i].match(
          /^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/
        );
        if (!match) continue;
        const mimeType = match[1];
        const rawBuffer = Buffer.from(match[2], "base64");

        const geminiRaw = await callGeminiWithRetry([
          {
            inlineData: {
              mimeType,
              data: rawBuffer.toString("base64"),
            },
          },
          {
            text: `افحص هذه اللوحة من المانهوا بدقة واستخرج أي كلام أو حوار أو نص إنجليزي وترجمه إلى العربية الطبيعية.
أرجع JSON فقط بدون أي شرح أو markdown بالشكل التالي:
[{"position":"top" | "middle" | "bottom","boxBg":"light" | "dark","arabic":"الترجمة العربية"}]
إذا لم يكن هناك أي نص إنجليزي أو حوار على الإطلاق في اللوحة، أرجع [].`,
          },
        ]);

        const captions = parseCaptions(geminiRaw);
        const panelNumber = panels.length + 1;
        const renderedDataUrl = await renderOverlaysOnPanel(rawBuffer, captions);

        panels.push({
          panelNumber,
          image: renderedDataUrl,
          captions: captions.map((c) => c.arabic),
        });

        summaryParts.push(
          captions.length > 0
            ? `اللوحة ${panelNumber}:\n${captions.map((c) => c.arabic).join("\n")}`
            : `اللوحة ${panelNumber}:\nلا توجد نصوص ظاهرة`
        );
      }
    } else {
      if (!targetUrl) {
        return NextResponse.json(
          { error: "يرجى إدخال رابط الفصل أو اختيار صور للترجمة" },
          { status: 400 }
        );
      }

      const pageRes = await fetch(targetUrl, {
        headers: {
          "User-Agent":
            "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
          Referer: "https://m.webtoons.com/",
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
      pageTitle =
        $("meta[property='og:title']").attr("content")?.trim() ||
        $("title").text().trim() ||
        "الفصل المترجم";

      const allImageUrls = extractImageUrls(html, targetUrl);
      if (allImageUrls.length === 0) {
        return NextResponse.json(
          {
            error:
              "لم يتم العثور على صور اللوحات في صفحة الفصل؛ يمكنكِ رفع صور اللوحات مباشرة لترجمتها.",
          },
          { status: 404 }
        );
      }

      for (
        let i = 0;
        i < allImageUrls.length && panels.length < MAX_IMAGES;
        i++
      ) {
        const fetched = await tryFetchImageBuffer(allImageUrls[i], targetUrl);
        if (!fetched) continue;

        const { buffer: rawBuffer, mimeType } = fetched;

        let meta;
        try {
          meta = await sharp(rawBuffer).metadata();
        } catch {
          continue;
        }

        if (!meta.width || !meta.height || meta.width < 150 || meta.height < 150) {
          continue;
        }

        const geminiRaw = await callGeminiWithRetry([
          {
            inlineData: {
              mimeType,
              data: rawBuffer.toString("base64"),
            },
          },
          {
            text: `افحص هذه اللوحة من المانهوا بدقة واستخرج أي كلام أو حوار أو نص إنجليزي وترجمه إلى العربية الطبيعية.
أرجع JSON فقط بدون أي شرح أو markdown بالشكل التالي:
[{"position":"top" | "middle" | "bottom","boxBg":"light" | "dark","arabic":"الترجمة العربية"}]
إذا لم يكن هناك أي نص إنجليزي أو حوار على الإطلاق في اللوحة، أرجع [].`,
          },
        ]);

        const captions = parseCaptions(geminiRaw);
        const panelNumber = panels.length + 1;
        const renderedDataUrl = await renderOverlaysOnPanel(rawBuffer, captions);

        panels.push({
          panelNumber,
          image: renderedDataUrl,
          captions: captions.map((c) => c.arabic),
        });

        summaryParts.push(
          captions.length > 0
            ? `اللوحة ${panelNumber}:\n${captions.map((c) => c.arabic).join("\n")}`
            : `اللوحة ${panelNumber}:\nلا توجد نصوص ظاهرة`
        );
      }

      if (panels.length === 0) {
        return NextResponse.json(
          {
            error:
              "هذا المصدر (مثل Webtoon) يحجب سحب صور اللوحات تلقائيًا من الخادم؛ جرّبي رابطًا من مصدر غير محجوب أو اختاري صور اللوحات من جهازكِ مباشرة لترجمتها.",
          },
          { status: 502 }
        );
      }
    }

    return NextResponse.json(
      {
        title: pageTitle,
        translation: summaryParts.join("\n\n"),
        images: panels.map((p) => p.image),
        panels,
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
