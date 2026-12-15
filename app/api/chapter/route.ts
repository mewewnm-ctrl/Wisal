import { NextRequest, NextResponse } from "next/server";
import * as cheerio from "cheerio";

export const maxDuration = 60;

interface ChapterPayload {
  title: string;
  sourceUrl: string;
  sourceDomain: string;
  nextChapterUrl: string | null;
  images: string[];
}

function extractDomainName(rawUrl: string): string {
  try {
    return new URL(rawUrl).hostname.replace(/^www\./i, "");
  } catch {
    return "manhwa-source";
  }
}

function extractMangaDexChapterId(targetUrl: string): string | null {
  try {
    const parsed = new URL(targetUrl);
    if (!/(^|\.)mangadex\.(org|com)$/i.test(parsed.hostname)) {
      return null;
    }
    const match = parsed.pathname.match(
      /\/chapter\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i
    );
    return match ? match[1] : null;
  } catch {
    return null;
  }
}

async function fetchMangaDexChapter(
  chapterId: string
): Promise<{ title: string; imageUrls: string[] } | null> {
  try {
    const headers = {
      "User-Agent": "WisalReader/2.0 (+https://railway.app)",
      Accept: "application/json",
    };

    const [atHomeRes, metaRes] = await Promise.all([
      fetch(`https://api.mangadex.org/at-home/server/${chapterId}`, {
        headers,
        signal: AbortSignal.timeout(8000),
      }),
      fetch(`https://api.mangadex.org/chapter/${chapterId}`, {
        headers,
        signal: AbortSignal.timeout(6000),
      }).catch(() => null),
    ]);

    if (!atHomeRes.ok) return null;

    const atHomeData = (await atHomeRes.json().catch(() => null)) as {
      baseUrl?: string;
      chapter?: {
        hash?: string;
        data?: string[];
        dataSaver?: string[];
      };
    } | null;

    const baseUrl = atHomeData?.baseUrl;
    const hash = atHomeData?.chapter?.hash;
    const files =
      Array.isArray(atHomeData?.chapter?.data) &&
      atHomeData!.chapter!.data!.length > 0
        ? atHomeData!.chapter!.data!
        : Array.isArray(atHomeData?.chapter?.dataSaver)
        ? atHomeData!.chapter!.dataSaver!
        : [];

    if (!baseUrl || !hash || files.length === 0) {
      return null;
    }

    const useData =
      Array.isArray(atHomeData?.chapter?.data) &&
      atHomeData!.chapter!.data === files;
    const qualityFolder = useData ? "data" : "data-saver";

    const imageUrls = files.map(
      (fileName) =>
        `${baseUrl.replace(/\/+$/, "")}/${qualityFolder}/${hash}/${fileName}`
    );

    let title = "فصل MangaDex";
    if (metaRes && metaRes.ok) {
      const metaJson = (await metaRes.json().catch(() => null)) as {
        data?: {
          attributes?: {
            chapter?: string | null;
            title?: string | null;
          };
        };
      } | null;
      const chapNum = metaJson?.data?.attributes?.chapter;
      const chapTitle = metaJson?.data?.attributes?.title;
      if (chapNum && chapTitle) {
        title = `الفصل ${chapNum} — ${chapTitle}`;
      } else if (chapNum) {
        title = `الفصل ${chapNum}`;
      } else if (chapTitle) {
        title = chapTitle;
      }
    }

    return { title, imageUrls };
  } catch {
    return null;
  }
}

async function fetchViaFlareSolverr(
  targetUrl: string
): Promise<{ ok: boolean; html: string }> {
  const baseSolverUrl = (process.env.FLARESOLVERR_URL || "").trim();
  if (!baseSolverUrl) {
    return { ok: false, html: "" };
  }

  const endpoint = baseSolverUrl.endsWith("/v1")
    ? baseSolverUrl
    : `${baseSolverUrl.replace(/\/+$/, "")}/v1`;

  try {
    const res = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        cmd: "request.get",
        url: targetUrl,
        maxTimeout: 40000,
      }),
      signal: AbortSignal.timeout(45000),
    });

    if (!res.ok) return { ok: false, html: "" };

    const data = (await res.json().catch(() => null)) as {
      solution?: { response?: string };
    } | null;

    const html = data?.solution?.response || "";
    if (!html || html.length < 500) {
      return { ok: false, html: "" };
    }

    return { ok: true, html };
  } catch {
    return { ok: false, html: "" };
  }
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
    },
    {
      "User-Agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36",
      Accept:
        "text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8",
      "Accept-Language": "en-US,en;q=0.9",
      Referer: `${origin}/`,
    },
  ];

  let lastStatus = 502;

  for (const headers of profiles) {
    try {
      const res = await fetch(targetUrl, {
        headers,
        redirect: "follow",
        signal: AbortSignal.timeout(7000),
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

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const targetUrl = typeof body?.url === "string" ? body.url.trim() : "";

    if (!targetUrl) {
      return NextResponse.json(
        { error: "يرجى إدخال رابط الفصل أولاً" },
        { status: 400 }
      );
    }

    try {
      new URL(targetUrl);
    } catch {
      return NextResponse.json(
        { error: "صيغة رابط الفصل غير صحيحة" },
        { status: 400 }
      );
    }

    const sourceDomain = extractDomainName(targetUrl);
    let pageTitle = "الفصل";
    let nextChapterUrl: string | null = null;
    let rawImageUrls: string[] = [];

    const mdChapterId = extractMangaDexChapterId(targetUrl);

    if (mdChapterId) {
      const mdData = await fetchMangaDexChapter(mdChapterId);
      if (!mdData || mdData.imageUrls.length === 0) {
        return NextResponse.json(
          {
            error:
              "تعذر جلب صفحات الفصل من MangaDex؛ تأكدي أن الفصل متاح للعامة.",
          },
          { status: 502 }
        );
      }
      pageTitle = mdData.title;
      rawImageUrls = mdData.imageUrls;
    } else {
      let html = "";
      const pageRes = await fetchChapterSmart(targetUrl);
      if (pageRes.ok) {
        html = pageRes.html;
      } else if (pageRes.status === 403 && process.env.FLARESOLVERR_URL) {
        const solved = await fetchViaFlareSolverr(targetUrl);
        if (solved.ok) {
          html = solved.html;
        }
      }

      if (!html) {
        return NextResponse.json(
          {
            error:
              pageRes.status === 403
                ? "الموقع محمي بجدار حماية (403)؛ جرّبي رابط فصل آخر أو اربطي FLARESOLVERR_URL."
                : `تعذر فتح صفحة الفصل (${pageRes.status})`,
          },
          { status: pageRes.status === 403 ? 403 : 502 }
        );
      }

      const $ = cheerio.load(html);
      pageTitle =
        $("meta[property='og:title']").attr("content")?.trim() ||
        $("h1").first().text().trim() ||
        $("title").text().trim() ||
        "الفصل";

      nextChapterUrl = extractNextChapterLink(html, targetUrl);
      rawImageUrls = extractAllChapterImages(html, targetUrl);
    }

    if (rawImageUrls.length === 0) {
      return NextResponse.json(
        {
          error:
            "تم فتح الصفحة ولكن لم يتم العثور على صور لوحات الفصل؛ تأكدي أن الرابط يفتح صفحة الفصل مباشرة.",
        },
        { status: 404 }
      );
    }

    const proxiedImages = rawImageUrls.map(
      (imgUrl) =>
        `/api/image?url=${encodeURIComponent(imgUrl)}&ref=${encodeURIComponent(
          targetUrl
        )}`
    );

    const payload: ChapterPayload = {
      title: pageTitle,
      sourceUrl: targetUrl,
      sourceDomain,
      nextChapterUrl,
      images: proxiedImages,
    };

    return NextResponse.json(payload, { status: 200 });
  } catch (err) {
    return NextResponse.json(
      {
        error:
          err instanceof Error ? err.message : "حدث خطأ أثناء جلب الفصل",
      },
      { status: 500 }
    );
  }
}
