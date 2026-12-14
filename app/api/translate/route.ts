function extractChapterImages(html: string, baseUrl: string): string[] {
  const candidates = new Set<string>();

  // 1) البحث في سمات الصور (src, data-url, data-src, data-original)
  const attrMatches = [
    ...html.matchAll(
      /(?:data-url|data-src|data-original|src)=["']([^"']*(?:pstatic\.net|webtoon)[^"']*\.(?:jpg|jpeg|png|webp)[^"']*)["']/gi
    ),
  ];
  for (const m of attrMatches) {
    if (m[1]) candidates.add(m[1].replace(/\\u002F/g, "/").replace(/\\\//g, "/"));
  }

  // 2) البحث عن روابط الصور داخل النصوص أو JSON في الصفحة
  const rawUrlMatches = [
    ...html.matchAll(
      /https?:\/\/[^"'\s<>\\]*(?:pstatic\.net|webtoon)[^"'\s<>\\]*\.(?:jpg|jpeg|png|webp)[^"'\s<>\\]*/gi
    ),
  ];
  for (const m of rawUrlMatches) {
    if (m[0]) candidates.add(m[0]);
  }

  const cleanUrls: string[] = [];
  const seen = new Set<string>();

  for (const raw of candidates) {
    const trimmed = raw.trim().replace(/&amp;/g, "&");
    try {
      const resolved = new URL(trimmed, baseUrl).toString();
      const lower = resolved.toLowerCase();

      const isBlocked =
        lower.includes("thumb") ||
        lower.includes("profile") ||
        lower.includes("icon") ||
        lower.includes("logo") ||
        lower.includes("banner") ||
        lower.includes("badge");

      if (!isBlocked && !seen.has(resolved)) {
        seen.add(resolved);
        cleanUrls.push(resolved);
      }
    } catch {
      // تجاهل الروابط غير الصالحة
    }
  }

  return cleanUrls.slice(0, 8);
}
