 
import { NextResponse } from "next/server";
import * as cheerio from "cheerio";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

export const runtime = "nodejs";

function privateIP(ip: string) {
  if (isIP(ip) === 4) {
    const [a, b] = ip.split(".").map(Number);
    return a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127);
  }

  const value = ip.toLowerCase();
  return value === "::" || value === "::1" ||
    value.startsWith("fe80:") ||
    value.startsWith("fc") ||
    value.startsWith("fd") ||
    value.startsWith("::ffff:127.") ||
    value.startsWith("::ffff:10.") ||
    value.startsWith("::ffff:192.168.");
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

async function getPage(url: URL): Promise<string> {
  for (let i = 0; i < 4; i++) {
    if (!["http:", "https:"].includes(url.protocol)) {
      throw new Error("الرابط غير صالح.");
    }

    await checkHost(url.hostname);

    const response = await fetch(url, {
      redirect: "manual",
      signal: AbortSignal.timeout(15000),
      headers: {
        "User-Agent": "WisalReader/1.0",
        "Accept": "text/html",
      },
    });

    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get("location");
      if (!location) throw new Error("تعذر فتح الرابط.");
      url = new URL(location, url);
      continue;
    }

    if (!response.ok) throw new Error("الموقع لم يسمح بفتح الفصل.");

    const type = response.headers.get("content-type") || "";
    if (!type.includes("text/html")) {
      throw new Error("الرابط ليس صفحة HTML.");
    }

    const html = await response.text();
    if (html.length > 5_000_000) throw new Error("الصفحة كبيرة جدًا.");

    return html;
  }

  throw new Error("عدد التحويلات أكبر من المسموح.");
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
    const html = await getPage(url);
    const $ = cheerio.load(html);

    $("script, style, noscript, iframe, nav, footer, header, form").remove();

    const title =
      $("h1").first().text().trim() ||
      $("title").text().trim() ||
      "الفصل";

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

    let source = "";

    for (const selector of selectors) {
      const text = $(selector).first().text().replace(/\s+/g, " ").trim();
      if (text.length > source.length) source = text;
    }

    if (source.length < 80) {
      source = $("body").text().replace(/\s+/g, " ").trim();
    }

    if (source.length < 80) {
      return NextResponse.json(
        { error: "لم أتمكن من استخراج نص الفصل. قد يكون معروضًا كصور." },
        { status: 422 }
      );
    }

    source = source.slice(0, 24000);

    const result = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(key)}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal: AbortSignal.timeout(45000),
        body: JSON.stringify({
          systemInstruction: {
            parts: [{
              text: "ترجم النص إلى العربية الفصحى السلسة. حافظ على الحوار والمعنى وأسماء الشخصيات وترتيب الفقرات. لا تلخص ولا تضف شرحًا. أخرج الترجمة فقط."
            }]
          },
          contents: [{
            role: "user",
            parts: [{ text: source }]
          }],
          generationConfig: {
            temperature: 0.25,
            maxOutputTokens: 8192
          }
        })
      }
    );

    const data = await result.json();

    if (!result.ok) {
      return NextResponse.json(
        { error: "تعذرت الترجمة. تحققي من مفتاح Gemini." },
        { status: 502 }
      );
    }

    const translatedText = data.candidates?.[0]?.content?.parts
      ?.map((part: { text?: string }) => part.text || "")
      .join("\n")
      .trim();

    if (!translatedText) {
      return NextResponse.json({ error: "لم تصل نتيجة الترجمة." }, { status: 502 });
    }

    return NextResponse.json({ title, translatedText });

  } catch (error) {
    return NextResponse.json(
      {
        error: error instanceof Error ? error.message : "حدث خطأ غير متوقع."
      },
      { status: 500 }
    );
  }
}
