import { NextRequest, NextResponse } from "next/server";

export const runtime = "nodejs";
export const maxDuration = 60;

type TranslateRequestBody = {
  url?: string;
  chapterUrl?: string;
};

function extractChapterImages(html: string, baseUrl: string): string[] {
  const matches = [
    ...html.matchAll(
      /<img[^>]+(?:data-url|data-src|src)=["']([^"']*pstatic\.net[^"']*)["'][^>]*>/gi
    ),
  ];

  const uniqueUrls = new Set<string>();

  for (const match of matches) {
    const rawUrl = match[1]?.trim();
    if (!rawUrl) continue;

    try {
      const resolved = new URL(rawUrl, baseUrl).toString();
      if (
        resolved.includes("webtoon-phinf.pstatic.net") &&
        !resolved.includes("thumb") &&
        !resolved.includes("profile")
      ) {
        uniqueUrls.add(resolved);
      }
    } catch {
      // تجاهل الروابط غير الصالحة
    }
  }

  return Array.from(uniqueUrls).slice(0, 8);
}

async function fetchImageAsInlinePart(imageUrl: string, refererUrl: string) {
  const res = await fetch(imageUrl, {
    headers: {
      Referer: refererUrl,
      "User-Agent":
        "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
    },
    cache: "no-store",
  });

  if (!res.ok) {
    return null;
  }

  const contentType = res.headers.get("content-type") || "image/jpeg";
  const mimeType = contentType.split(";")[0].trim() || "image/jpeg";
  const arrayBuffer = await res.arrayBuffer();
  const base64Data = Buffer.from(arrayBuffer).toString("base64");

  return {
    inlineData: {
      mimeType,
      data: base64Data,
    },
  };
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
        { error: "صيغة بيانات الطلب غير صالحة." },
        { status: 400 }
      );
    }

    const chapterUrl = (body.url || body.chapterUrl || "").trim();
    if (!chapterUrl) {
      return NextResponse.json(
        { error: "يرجى إدخال رابط الفصل أولاً." },
        { status: 400 }
      );
    }

    let parsedUrl: URL;
    try {
      parsedUrl = new URL(chapterUrl);
    } catch {
      return NextResponse.json(
        { error: "رابط الفصل غير صحيح." },
        { status: 400 }
      );
    }

    const pageRes = await fetch(parsedUrl.toString(), {
      headers: {
        "User-Agent":
          "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
        "Accept-Language": "en-US,en;q=0.9",
      },
      cache: "no-store",
    });

    if (!pageRes.ok) {
      return NextResponse.json(
        { error: `تعذر الوصول إلى صفحة الفصل (رمز الحالة ${pageRes.status}).` },
        { status: 502 }
      );
    }

    const html = await pageRes.text();
    const imageUrls = extractChapterImages(html, parsedUrl.toString());

    if (imageUrls.length === 0) {
      return NextResponse.json(
        { error: "لم يتم العثور على صور للفصل في الرابط المدخل." },
        { status: 404 }
      );
    }

    const imageParts = (
      await Promise.all(
        imageUrls.map((imgUrl) =>
          fetchImageAsInlinePart(imgUrl, parsedUrl.toString())
        )
      )
    ).filter((part): part is NonNullable<typeof part> => part !== null);

    if (imageParts.length === 0) {
      return NextResponse.json(
        { error: "تعذر تحميل صور الفصل من المصدر." },
        { status: 502 }
      );
    }

    const promptText =
      "استخرج كل النصوص والحوارات الإنجليزية الظاهرة في صور المانهوا المرفقة وترجمها إلى اللغة العربية بأسلوب واضح ومرتب، واذكر رقم كل صورة متبوعًا بترجمتها.";

    const geminiRes = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(
        apiKey
      )}`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          contents: [
            {
              parts: [{ text: promptText }, ...imageParts],
            },
          ],
        }),
        cache: "no-store",
      }
    );

    const geminiData = await geminiRes.json().catch(() => null);

    if (!geminiRes.ok) {
      const googleMessage: string =
        geminiData?.error?.message || "رفض Gemini الطلب.";

      if (geminiRes.status === 401 || geminiRes.status === 403) {
        return NextResponse.json(
          {
            error: `تعذرت الترجمة. تحققي من مفتاح Gemini (${googleMessage}).`,
          },
          { status: 401 }
        );
      }

      if (geminiRes.status === 429) {
        return NextResponse.json(
          {
            error:
              "تم تجاوز حد الاستخدام المسموح لمفتاح Gemini مؤقتًا. حاولي مرة أخرى بعد قليل.",
          },
          { status: 429 }
        );
      }

      return NextResponse.json(
        { error: `خطأ من خدمة Gemini (${geminiRes.status}): ${googleMessage}` },
        { status: 502 }
      );
    }

    const translatedText: string | undefined =
      geminiData?.candidates?.[0]?.content?.parts
        ?.map((p: { text?: string }) => p?.text || "")
        .join("\n")
        .trim();

    if (!translatedText) {
      return NextResponse.json(
        { error: "أعاد Gemini استجابة فارغة بدون نص مترجم." },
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
  } catch (err) {
    const message =
      err instanceof Error ? err.message : "حدث خطأ غير متوقع في الخادم.";
    console.error("Error in /api/translate:", err);
    return NextResponse.json(
      { error: `خطأ داخلي في الخادم: ${message}` },
      { status: 500 }
    );
  }
}
