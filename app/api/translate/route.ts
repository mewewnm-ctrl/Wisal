import { NextRequest, NextResponse } from "next/server";

export const runtime = "nodejs";
export const maxDuration = 60;

type TranslateRequestBody = {
  url?: string;
  chapterUrl?: string;
};

type GeminiInlinePart = {
  inlineData: {
    mimeType: string;
    data: string;
  };
};

function extractChapterImages(html: string, baseUrl: string): string[] {
  const unescaped = html
    .replace(/\\u002F/gi, "/")
    .replace(/\\\//g, "/")
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"');

  const candidates = new Set<string>();

  const pstaticMatches = unescaped.matchAll(
    /https?:\/\/[^"'\s<>\\)]*pstatic\.net[^"'\s<>\\)]*/gi
  );
  for (const match of pstaticMatches) {
    if (match[0]) {
      candidates.add(match[0]);
    }
  }

  const attrMatches = unescaped.matchAll(
    /(?:data-url|data-src|data-original|src)=["']([^"']+\.(?:jpg|jpeg|png|webp)[^"']*)["']/gi
  );
  for (const match of attrMatches) {
    if (match[1]) {
      candidates.add(match[1]);
    }
  }

  const chapterImages: string[] = [];
  const seen = new Set<string>();

  for (const raw of candidates) {
    const cleaned = raw.trim().replace(/[),;]+$/, "");
    try {
      const resolved = new URL(cleaned, baseUrl).toString();
      const lower = resolved.toLowerCase();

      const isJunk =
        lower.includes("profile") ||
        lower.includes("icon") ||
        lower.includes("logo") ||
        lower.includes("badge") ||
        lower.includes("sns") ||
        lower.includes("banner") ||
        lower.includes("thumb") ||
        lower.includes("stair") ||
        lower.includes("blank");

      const looksLikePanel =
        lower.includes("webtoon-phinf.pstatic.net") ||
        lower.includes("pstatic.net");

      if (looksLikePanel && !isJunk && !seen.has(resolved)) {
        seen.add(resolved);
        chapterImages.push(resolved);
      }
    } catch {
      // تجاهل الروابط غير الصالحة
    }
  }

  return chapterImages.slice(0, 6);
}

async function fetchImagePart(
  imageUrl: string,
  refererUrl: string
): Promise<GeminiInlinePart | null> {
  try {
    const response = await fetch(imageUrl, {
      headers: {
        Referer: refererUrl,
        "User-Agent":
          "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
      },
      cache: "no-store",
    });

    if (!response.ok) {
      return null;
    }

    const headerType = response.headers.get("content-type") || "image/jpeg";
    const mimeType = headerType.split(";")[0].trim() || "image/jpeg";

    if (!mimeType.startsWith("image/")) {
      return null;
    }

    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.byteLength === 0 || buffer.byteLength > 8 * 1024 * 1024) {
      return null;
    }

    return {
      inlineData: {
        mimeType,
        data: buffer.toString("base64"),
      },
    };
  } catch {
    return null;
  }
}

export async function POST(req: NextRequest) {
  try {
    const apiKey = process.env.GEMINI_API_KEY?.trim();
    if (!apiKey) {
      return NextResponse.json(
        {
          error:
            "تعذرت الترجمة. تحققي من مفتاح Gemini (المتغير GEMINI_API_KEY غير مضبوط).",
        },
        { status: 400 }
      );
    }

    let body: TranslateRequestBody;
    try {
      body = (await req.json()) as TranslateRequestBody;
    } catch {
      return NextResponse.json(
        { error: "تعذر قراءة بيانات الطلب المرسلة." },
        { status: 400 }
      );
    }

    const rawChapterUrl = (body.url ?? body.chapterUrl ?? "").trim();
    if (!rawChapterUrl) {
      return NextResponse.json(
        { error: "يرجى إدخال رابط الفصل أولاً." },
        { status: 400 }
      );
    }

    let chapterUrl: URL;
    try {
      chapterUrl = new URL(rawChapterUrl);
      if (chapterUrl.protocol !== "http:" && chapterUrl.protocol !== "https:") {
        return NextResponse.json(
          { error: "يجب أن يبدأ رابط الفصل بـ http:// أو https://." },
          { status: 400 }
        );
      }
    } catch {
      return NextResponse.json(
        { error: "رابط الفصل غير صالح." },
        { status: 400 }
      );
    }

    const pageResponse = await fetch(chapterUrl.toString(), {
      headers: {
        "User-Agent":
          "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
        "Accept-Language": "en-US,en;q=0.9",
      },
      cache: "no-store",
    });

    if (!pageResponse.ok) {
      return NextResponse.json(
        {
          error: `تعذر فتح صفحة الفصل (رمز الحالة ${pageResponse.status}).`,
        },
        { status: 502 }
      );
    }

    const html = await pageResponse.text();
    const imageUrls = extractChapterImages(html, chapterUrl.toString());

    if (imageUrls.length === 0) {
      return NextResponse.json(
        {
          error:
            "لم يتم العثور على صور للفصل في هذا الرابط. قد تكون صور الفصل محمّلة برمجيًا بعد فتح الصفحة.",
        },
        { status: 404 }
      );
    }

    const loadedParts = await Promise.all(
      imageUrls
        .slice(0, 4)
        .map((imgUrl) => fetchImagePart(imgUrl, chapterUrl.toString()))
    );
    const imageParts = loadedParts.filter(
      (part): part is GeminiInlinePart => part !== null
    );

    if (imageParts.length === 0) {
      return NextResponse.json(
        { error: "تم العثور على روابط الصور لكن تعذر تحميلها من المصدر." },
        { status: 502 }
      );
    }

    const prompt =
      "استخرج جميع الحوارات والنصوص الإنجليزية الظاهرة في صور المانهوا وترجمها إلى اللغة العربية بأسلوب واضح وسلس، واذكر رقم كل صورة متبوعًا بترجمتها.";

    const geminiUrl = `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent?key=${encodeURIComponent(
      apiKey
    )}`;

    const payloadBody = JSON.stringify({
      contents: [
        {
          parts: [{ text: prompt }, ...imageParts],
        },
      ],
    });

    let geminiResponse: Response | null = null;
    let geminiPayload: any = null;

    for (let attempt = 1; attempt <= 3; attempt++) {
      geminiResponse = await fetch(geminiUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: payloadBody,
        cache: "no-store",
      });

      geminiPayload = await geminiResponse.json().catch(() => null);

      if (
        (geminiResponse.status !== 503 && geminiResponse.status !== 429) ||
        attempt === 3
      ) {
        break;
      }

      await new Promise((resolve) => setTimeout(resolve, 1200 * attempt));
    }

    if (!geminiResponse || !geminiResponse.ok) {
      const statusCode = geminiResponse?.status ?? 502;
      const apiErrorMessage: string =
        typeof geminiPayload?.error?.message === "string"
          ? geminiPayload.error.message
          : "رفضت خدمة Gemini الطلب.";

      if (statusCode === 401 || statusCode === 403) {
        return NextResponse.json(
          {
            error: `تعذرت الترجمة. تحققي من مفتاح Gemini (${apiErrorMessage}).`,
          },
          { status: 401 }
        );
      }

      if (statusCode === 429) {
        return NextResponse.json(
          {
            error:
              "تم تجاوز حد الاستخدام المسموح لمفتاح Gemini مؤقتًا. حاولي مرة أخرى بعد قليل.",
          },
          { status: 429 }
        );
      }

      return NextResponse.json(
        {
          error: `خطأ من خدمة Gemini (${statusCode}): ${apiErrorMessage}`,
        },
        { status: 502 }
      );
    }

    const parts = geminiPayload?.candidates?.[0]?.content?.parts;
    const translatedText = Array.isArray(parts)
      ? parts
          .map((p: { text?: unknown }) =>
            typeof p?.text === "string" ? p.text : ""
          )
          .join("\n")
          .trim()
      : "";

    if (!translatedText) {
      return NextResponse.json(
        { error: "لم يُعد Gemini نصًا مترجمًا لهذا الفصل." },
        { status: 502 }
      );
    }

    return NextResponse.json(
      {
        translation: translatedText,
        imagesCount: imageParts.length,
      },
      { status: 200 }
    );
  } catch (error) {
    const details =
      error instanceof Error ? error.message : "خطأ غير متوقع في الخادم.";
    console.error("Error in POST /api/translate:", error);
    return NextResponse.json(
      { error: `حدث خطأ داخلي في الخادم: ${details}` },
      { status: 500 }
    );
  }
}
