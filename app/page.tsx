"use client";

import { useEffect, useRef, useState } from "react";
import {
  Languages,
  Link as LinkIcon,
  ArrowLeft,
  ArrowRight,
  BookOpen,
  Sparkles,
  Loader2,
  RotateCcw,
  Eye,
  EyeOff,
  ExternalLink,
  ScanText,
} from "lucide-react";

interface Petal {
  id: number;
  left: number;
  size: number;
  duration: number;
  delay: number;
  drift: number;
  rotate: number;
  opacity: number;
}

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
  translating?: boolean;
}

function SakuraPetals() {
  const [petals, setPetals] = useState<Petal[]>([]);

  useEffect(() => {
    const generated: Petal[] = Array.from({ length: 22 }, (_, i) => ({
      id: i,
      left: (i * 17 + 7) % 100,
      size: 10 + (i % 4) * 4,
      duration: 9 + (i % 6) * 2,
      delay: -(i % 8) * 1.5,
      drift: i % 2 === 0 ? 28 : -28,
      rotate: (i * 45) % 360,
      opacity: 0.25 + (i % 4) * 0.1,
    }));
    setPetals(generated);
  }, []);

  return (
    <div
      aria-hidden="true"
      className="pointer-events-none fixed inset-0 z-0 overflow-hidden"
    >
      <style>{`
        @keyframes sakuraFall {
          0% {
            transform: translate3d(0px, -10%, 0px) rotate(0deg);
          }
          50% {
            transform: translate3d(var(--drift), 50vh, 0px) rotate(180deg);
          }
          100% {
            transform: translate3d(calc(var(--drift) * -0.5), 110vh, 0px) rotate(360deg);
          }
        }
      `}</style>

      {petals.map((petal: Petal) => (
        <span
          key={petal.id}
          style={
            {
              left: `${petal.left}%`,
              top: "-24px",
              width: `${petal.size}px`,
              height: `${Math.round(petal.size * 0.72)}px`,
              opacity: petal.opacity,
              animation: `sakuraFall ${petal.duration}s linear ${petal.delay}s infinite`,
              ["--drift" as string]: `${petal.drift}px`,
            } as React.CSSProperties
          }
          className="absolute block rounded-tl-full rounded-br-full rounded-tr-sm rounded-bl-sm bg-gradient-to-br from-pink-200 via-pink-300 to-rose-300 shadow-[0_0_8px_rgba(244,114,182,0.25)]"
        />
      ))}
    </div>
  );
}

function guessNextChapterUrl(currentUrl: string): string | null {
  try {
    const parsed = new URL(currentUrl);
    let updated = false;

    if (parsed.searchParams.has("episode_no")) {
      const currentEp = parseInt(
        parsed.searchParams.get("episode_no") || "",
        10
      );
      if (!Number.isNaN(currentEp) && currentEp > 0) {
        parsed.searchParams.set("episode_no", String(currentEp + 1));
        updated = true;
      }
    }

    const pathPattern = /(episode[-_]?|chapter[-_]?|ch[-_]?|ep[-_]?)(\d+)/i;
    if (pathPattern.test(parsed.pathname)) {
      parsed.pathname = parsed.pathname.replace(
        pathPattern,
        (_match: string, prefix: string, numStr: string) => {
          const nextNum = parseInt(numStr, 10) + 1;
          return `${prefix}${nextNum}`;
        }
      );
      updated = true;
    }

    if (updated) {
      return parsed.toString();
    }

    const full = parsed.toString();
    const fallbackPattern = /(\/)(\d+)(?!.*\d)/;
    if (fallbackPattern.test(full)) {
      return full.replace(
        fallbackPattern,
        (_match: string, prefix: string, numStr: string) => {
          const nextNum = parseInt(numStr, 10) + 1;
          return `${prefix}${nextNum}`;
        }
      );
    }

    return null;
  } catch {
    return null;
  }
}

function extractDomainSafe(rawUrl: string): string {
  try {
    return new URL(rawUrl).hostname.replace(/^www\./i, "");
  } catch {
    return "";
  }
}

function cleanDisplayText(raw: string): string {
  return raw
    .replace(/```json|```/gi, "")
    .replace(/\*\*/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function normalizePanel(
  p: unknown,
  idx: number,
  fallbackImg = ""
): TranslatedPanel {
  const obj = p && typeof p === "object" ? (p as Record<string, unknown>) : {};
  const img =
    typeof obj.image === "string" && obj.image.length > 0
      ? obj.image
      : fallbackImg;

  const bubbles: BubbleItem[] = Array.isArray(obj.bubbles)
    ? obj.bubbles
        .map((b: unknown): BubbleItem | null => {
          if (!b || typeof b !== "object") return null;
          const bObj = b as Record<string, unknown>;
          const arabic =
            typeof bObj.arabic === "string" ? cleanDisplayText(bObj.arabic) : "";
          if (!arabic) return null;
          return {
            xPct:
              typeof bObj.xPct === "number" && Number.isFinite(bObj.xPct)
                ? bObj.xPct
                : 50,
            yPct:
              typeof bObj.yPct === "number" && Number.isFinite(bObj.yPct)
                ? bObj.yPct
                : 50,
            arabic,
          };
        })
        .filter((x: BubbleItem | null): x is BubbleItem => x !== null)
    : [];

  const captions = Array.isArray(obj.captions)
    ? obj.captions
        .map((c: unknown) => (typeof c === "string" ? cleanDisplayText(c) : ""))
        .filter((c: string) => c.length > 0)
    : bubbles.map((b: BubbleItem) => b.arabic);

  return {
    panelNumber:
      typeof obj.panelNumber === "number" ? obj.panelNumber : idx + 1,
    image: img,
    captions,
    bubbles,
    translating: false,
  };
}

function buildSummaryFromPanels(list: TranslatedPanel[]): string {
  return list
    .map((p) =>
      p.captions.length > 0
        ? `اللوحة ${p.panelNumber}:\n${p.captions.join("\n")}`
        : `اللوحة ${p.panelNumber}:\n(بدون حوار)`
    )
    .join("\n\n");
}

export default function Home() {
  const [url, setUrl] = useState("");
  const [activeUrl, setActiveUrl] = useState("");
  const [sourceDomain, setSourceDomain] = useState("");
  const [nextUrl, setNextUrl] = useState<string | null>(null);
  const [chapter, setChapter] = useState("");
  const [translatedText, setTranslatedText] = useState("");
  const [translationNote, setTranslationNote] = useState("");
  const [panels, setPanels] = useState<TranslatedPanel[]>([]);
  const [images, setImages] = useState<string[]>([]);
  const [loadingChapter, setLoadingChapter] = useState(false);
  const [chapterReady, setChapterReady] = useState(false);
  const [showSummaryList, setShowSummaryList] = useState(false);
  const [error, setError] = useState("");

  const abortControllerRef = useRef<AbortController | null>(null);
  const requestSeqRef = useRef(0);

  useEffect(() => {
    return () => {
      abortControllerRef.current?.abort();
    };
  }, []);

  async function loadAndTranslateChapter(
    targetUrl?: string,
    forceRefresh = false
  ) {
    const finalUrl = (targetUrl ?? url).trim();

    if (!finalUrl) {
      setError("أدخلي رابط الفصل أولاً");
      return;
    }

    try {
      new URL(finalUrl);
    } catch {
      setError("الرابط غير صحيح");
      return;
    }

    if (targetUrl) {
      setUrl(targetUrl);
    }

    abortControllerRef.current?.abort();
    const controller = new AbortController();
    abortControllerRef.current = controller;
    const seq = ++requestSeqRef.current;

    setLoadingChapter(true);
    setChapterReady(false);
    setShowSummaryList(false);
    setError("");
    setTranslationNote("");
    setTranslatedText("");
    setPanels([]);
    setImages([]);
    setNextUrl(null);

    try {
      const response = await fetch("/api/translate", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        signal: controller.signal,
        body: JSON.stringify({
          url: finalUrl,
          mode: "broadcast",
          stream: false,
          forceRefresh,
        }),
      });

      const data = await response.json().catch(() => ({}));

      if (seq !== requestSeqRef.current) return;

      if (!response.ok) {
        throw new Error(data.error || "تعذر جلب أو ترجمة الفصل");
      }

      const receivedPanels: TranslatedPanel[] = Array.isArray(data.panels)
        ? data.panels.map((p: unknown, idx: number) => normalizePanel(p, idx))
        : [];

      const receivedImages: string[] =
        receivedPanels.length > 0
          ? receivedPanels.map((p: TranslatedPanel) => p.image).filter(Boolean)
          : Array.isArray(data.images)
          ? data.images.filter(
              (item: unknown): item is string =>
                typeof item === "string" && item.length > 0
            )
          : [];

      if (receivedImages.length === 0) {
        throw new Error("تم استلام الرد ولكن لم تظهر صور الفصل.");
      }

      const finalPanels: TranslatedPanel[] =
        receivedPanels.length > 0
          ? receivedPanels
          : receivedImages.map((imgUrl: string, idx: number) => ({
              panelNumber: idx + 1,
              image: imgUrl,
              captions: [],
              bubbles: [],
              translating: false,
            }));

      const rawSummary =
        typeof data.translation === "string"
          ? data.translation
          : typeof data.translatedText === "string"
          ? data.translatedText
          : "";

      const cleanedSummary = rawSummary
        .replace(/```json|```/gi, "")
        .replace(/\*\*/g, "")
        .trim();

      const resolvedSourceUrl =
        typeof data.sourceUrl === "string" && data.sourceUrl
          ? data.sourceUrl
          : finalUrl;

      const resolvedDomain =
        typeof data.sourceDomain === "string" && data.sourceDomain
          ? data.sourceDomain
          : extractDomainSafe(resolvedSourceUrl);

      setActiveUrl(resolvedSourceUrl);
      setSourceDomain(resolvedDomain);
      setChapter(data.title || "الفصل");
      setImages(receivedImages);
      setPanels(finalPanels);
      setTranslatedText(cleanedSummary || buildSummaryFromPanels(finalPanels));
      setTranslationNote(
        typeof data.translationNote === "string" ? data.translationNote : ""
      );
      setNextUrl(
        typeof data.nextChapterUrl === "string" && data.nextChapterUrl
          ? data.nextChapterUrl
          : guessNextChapterUrl(resolvedSourceUrl)
      );
      setChapterReady(true);
    } catch (err) {
      if (seq !== requestSeqRef.current) return;
      if (err instanceof Error && err.name === "AbortError") return;
      setError(err instanceof Error ? err.message : "حدث خطأ غير متوقع");
    } finally {
      if (seq === requestSeqRef.current) {
        setLoadingChapter(false);
      }
    }
  }

  async function nextChapter() {
    const candidateNext = nextUrl || guessNextChapterUrl(activeUrl || url);

    if (!candidateNext) {
      abortControllerRef.current?.abort();
      setTranslatedText("");
      setTranslationNote("");
      setImages([]);
      setPanels([]);
      setChapter("");
      setSourceDomain("");
      setChapterReady(false);
      setError("ضعي رابط الفصل التالي للمتابعة");
      window.scrollTo({ top: 0, behavior: "auto" });
      return;
    }

    window.scrollTo({ top: 0, behavior: "auto" });
    await loadAndTranslateChapter(candidateNext, false);
  }

  const totalBubbles = panels.reduce((sum, p) => sum + p.bubbles.length, 0);

  return (
    <main dir="rtl" className="relative min-h-screen bg-[#0c0b10] text-white">
      <SakuraPetals />

      <header className="relative z-10 border-b border-white/10 px-6 py-5">
        <div className="mx-auto flex max-w-5xl items-center justify-between">
          <div className="flex items-center gap-3">
            <div className="rounded-xl bg-purple-600 p-2.5">
              <Languages size={23} />
            </div>
            <div>
              <h1 className="text-2xl font-bold tracking-wide">وِصال</h1>
              <p className="text-xs text-gray-400">عالم المانهوا بلغتك</p>
            </div>
          </div>

          <span className="inline-flex items-center gap-1.5 rounded-full border border-purple-500/30 bg-purple-500/10 px-4 py-2 text-xs text-purple-300">
            <ScanText size={14} />
            مسح وترجمة ذكية
          </span>
        </div>
      </header>

      <section className="relative z-10 mx-auto max-w-3xl px-5 pb-20 pt-24">
        <div className="mb-10 text-center">
          <div className="mb-6 inline-flex rounded-full border border-purple-500/30 bg-purple-500/10 px-4 py-2 text-sm text-purple-300">
            <Sparkles size={16} className="ml-2" />
            اقرأ المانهوا بلغتك
          </div>

          <h2 className="mb-5 text-4xl font-extrabold leading-tight md:text-6xl">
            قصتك المفضلة،
            <span className="block text-purple-400">بلغتك أنت.</span>
          </h2>

          <p className="mx-auto max-w-xl leading-8 text-gray-400">
            ضعي رابط فصل المانهوا من موقعك المفضل ليظهر الفصل قطعة متصلة واحدة
            مع ترجمة عربية سلسة وجاهزة دفعة واحدة.
          </p>
        </div>

        <div className="rounded-3xl border border-white/10 bg-[#17151e]/95 p-5 shadow-2xl md:p-8">
          <label className="mb-3 block text-sm font-semibold text-gray-200">
            رابط الفصل من موقع المانهوا
          </label>

          <div className="flex items-center gap-3 rounded-2xl border border-white/10 bg-[#0e0d13] px-4 py-4 focus-within:border-purple-500">
            <LinkIcon className="shrink-0 text-purple-400" size={20} />

            <input
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") loadAndTranslateChapter();
              }}
              placeholder="https://mangadex.org/chapter/..."
              className="w-full bg-transparent text-sm text-white outline-none placeholder:text-gray-600"
              dir="ltr"
            />
          </div>

          <button
            onClick={() => loadAndTranslateChapter()}
            disabled={loadingChapter}
            className="mt-5 flex w-full items-center justify-center gap-3 rounded-2xl bg-purple-600 py-4 font-bold transition hover:bg-purple-500 disabled:cursor-not-allowed disabled:opacity-60"
          >
            {loadingChapter ? (
              <>
                <Loader2 className="animate-spin" size={20} />
                جارٍ مسح الفصل وترجمته...
              </>
            ) : (
              <>
                <BookOpen size={20} />
                فتح الفصل المترجم
              </>
            )}
          </button>

          {error && (
            <p className="mt-4 rounded-xl border border-red-500/20 bg-red-500/10 p-3 text-center text-sm text-red-300">
              {error}
            </p>
          )}
        </div>

        {chapterReady && panels.length > 0 && (
          <section className="mt-8 rounded-3xl border border-white/10 bg-[#17151e]/95 p-5 md:p-8">
            <div className="mb-6 flex flex-wrap items-center justify-between gap-4 border-b border-white/10 pb-5">
              <div>
                <div className="flex items-center gap-3">
                  <BookOpen className="text-purple-400" size={24} />
                  <h3 className="text-xl font-bold">{chapter}</h3>
                </div>

                {activeUrl && (
                  <div className="mt-2 flex flex-wrap items-center gap-2 text-xs text-gray-400">
                    <span>المصدر: {sourceDomain || "موقع المانهوا"}</span>
                    <a
                      href={activeUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1 rounded-lg border border-white/10 bg-[#0e0d13] px-2.5 py-1 text-purple-300 transition hover:border-purple-500/40"
                    >
                      فتح المصدر الأصلي
                      <ExternalLink size={12} />
                    </a>
                  </div>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-2.5">
                <button
                  onClick={() =>
                    loadAndTranslateChapter(activeUrl || url, true)
                  }
                  disabled={loadingChapter}
                  className="flex items-center gap-2 rounded-xl bg-purple-600 px-4 py-2.5 text-sm font-bold text-white transition hover:bg-purple-500 disabled:cursor-not-allowed disabled:opacity-60"
                >
                  <RotateCcw size={16} />
                  إعادة مسح وترجمة
                </button>

                {translatedText && (
                  <button
                    onClick={() => setShowSummaryList((prev: boolean) => !prev)}
                    className="flex items-center gap-1.5 rounded-xl border border-white/15 bg-[#0e0d13] px-3.5 py-2.5 text-xs font-semibold text-gray-200 transition hover:border-purple-500/40"
                  >
                    {showSummaryList ? (
                      <>
                        <EyeOff size={15} />
                        إخفاء النص السفلي
                      </>
                    ) : (
                      <>
                        <Eye size={15} />
                        عرض النص السفلي
                      </>
                    )}
                  </button>
                )}
              </div>
            </div>

            {translationNote && (
              <div
                className={`mb-5 rounded-xl border px-4 py-2.5 text-xs font-medium ${
                  totalBubbles > 0
                    ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-200"
                    : "border-amber-500/30 bg-amber-500/10 text-amber-200"
                }`}
              >
                {translationNote}
              </div>
            )}

            <div className="mx-auto mb-8 w-full max-w-2xl overflow-hidden rounded-2xl border border-white/10 bg-[#0e0d13] shadow-xl">
              <div className="flex flex-col items-center gap-0">
                {panels.map((panel: TranslatedPanel) => (
                  <div
                    key={panel.panelNumber}
                    className="relative w-full overflow-hidden bg-[#0e0d13]"
                  >
                    <img
                      src={panel.image}
                      alt={`لوحة ${panel.panelNumber}`}
                      referrerPolicy="no-referrer"
                      className="-mb-px block w-full object-contain"
                    />

                    {panel.translating && (
                      <div className="pointer-events-none absolute bottom-3 left-3 z-20 inline-flex items-center gap-1.5 rounded-full border border-white/15 bg-[#121018]/90 px-3 py-1 text-[11px] font-medium text-gray-200 shadow-md backdrop-blur-xs">
                        <Loader2
                          size={12}
                          className="animate-spin text-purple-300"
                        />
                        Translating
                      </div>
                    )}

                    {panel.bubbles.length > 0 && (
                      <div
                        aria-label={`ترجمة اللوحة ${panel.panelNumber}`}
                        className="pointer-events-none absolute inset-0"
                      >
                        {panel.bubbles.map(
                          (bubble: BubbleItem, bIdx: number) => (
                            <div
                              key={bIdx}
                              style={{
                                left: `${bubble.xPct}%`,
                                top: `${bubble.yPct}%`,
                                transform: "translate(-50%, -50%)",
                              }}
                              className="absolute max-w-[82%] rounded-2xl bg-white/95 px-3.5 py-2 text-center text-xs font-extrabold leading-relaxed text-[#14121c] shadow-[0_4px_16px_rgba(0,0,0,0.28)] sm:text-sm"
                            >
                              {bubble.arabic}
                            </div>
                          )
                        )}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            </div>

            {showSummaryList && translatedText && (
              <article className="mb-6 whitespace-pre-wrap rounded-2xl border border-white/10 bg-[#0e0d13] p-5 text-right leading-9 text-gray-200">
                {translatedText}
              </article>
            )}

            <div className="mt-8 flex justify-between gap-3">
              <button
                onClick={() => {
                  abortControllerRef.current?.abort();
                  setTranslatedText("");
                  setTranslationNote("");
                  setImages([]);
                  setPanels([]);
                  setChapter("");
                  setSourceDomain("");
                  setChapterReady(false);
                  setShowSummaryList(false);
                }}
                className="flex items-center gap-2 rounded-xl border border-white/10 px-5 py-3 text-sm hover:bg-white/5"
              >
                <ArrowRight size={18} />
                السابق
              </button>

              <button
                onClick={nextChapter}
                disabled={loadingChapter}
                className="flex items-center gap-2 rounded-xl bg-purple-600 px-5 py-3 text-sm font-bold hover:bg-purple-500 disabled:opacity-60"
              >
                التالي
                <ArrowLeft size={18} />
              </button>
            </div>
          </section>
        )}

        <div className="mt-12 text-center text-xs text-gray-600">
          وِصال © 2026 — صُنع لعشاق المانهوا
        </div>
      </section>
    </main>
  );
}
