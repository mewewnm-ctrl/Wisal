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
  Radio,
  Eye,
  EyeOff,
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

function buildFallbackPanels(imageList: string[]): TranslatedPanel[] {
  return imageList.map((imgUrl: string, idx: number) => ({
    panelNumber: idx + 1,
    image: imgUrl,
    captions: [],
    bubbles: [],
  }));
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
            typeof bObj.arabic === "string" ? bObj.arabic.trim() : "";
          if (!arabic) return null;
          return {
            xPct: typeof bObj.xPct === "number" ? bObj.xPct : 50,
            yPct: typeof bObj.yPct === "number" ? bObj.yPct : 50,
            arabic,
          };
        })
        .filter((x: BubbleItem | null): x is BubbleItem => x !== null)
    : [];

  const captions = Array.isArray(obj.captions)
    ? obj.captions.filter(
        (c: unknown): c is string => typeof c === "string" && c.trim().length > 0
      )
    : bubbles.map((b: BubbleItem) => b.arabic);

  return {
    panelNumber:
      typeof obj.panelNumber === "number" ? obj.panelNumber : idx + 1,
    image: img,
    captions,
    bubbles,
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
  const [nextUrl, setNextUrl] = useState<string | null>(null);
  const [chapter, setChapter] = useState("");
  const [translatedText, setTranslatedText] = useState("");
  const [panels, setPanels] = useState<TranslatedPanel[]>([]);
  const [images, setImages] = useState<string[]>([]);
  const [loadingChapter, setLoadingChapter] = useState(false);
  const [broadcasting, setBroadcasting] = useState(false);
  const [broadcastReady, setBroadcastReady] = useState(false);
  const [showSummaryList, setShowSummaryList] = useState(false);
  const [error, setError] = useState("");

  const broadcastLockRef = useRef(false);

  async function runBroadcastStream(
    target: string,
    basePanels: TranslatedPanel[]
  ) {
    if (!target || broadcastLockRef.current) return;
    broadcastLockRef.current = true;
    setBroadcasting(true);
    setError("");

    const workingPanels: TranslatedPanel[] = basePanels.map((p) => ({
      ...p,
      captions: [...p.captions],
      bubbles: [...p.bubbles],
    }));

    try {
      const response = await fetch("/api/translate", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          url: target,
          mode: "broadcast",
          stream: true,
        }),
      });

      const contentType = response.headers.get("content-type") || "";

      if (!response.ok) {
        const errData = await response.json().catch(() => ({}));
        throw new Error(errData.error || "تعذر بث الترجمة العربية");
      }

      if (contentType.includes("application/x-ndjson") && response.body) {
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";

        while (true) {
          const { done, value } = await reader.read();
          if (done) break;

          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split("\n");
          buffer = lines.pop() || "";

          for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed) continue;

            try {
              const event = JSON.parse(trimmed) as Record<string, unknown>;

              if (event.type === "meta") {
                if (typeof event.title === "string" && event.title) {
                  setChapter(event.title);
                }
                if (typeof event.nextChapterUrl === "string" && event.nextChapterUrl) {
                  setNextUrl(event.nextChapterUrl);
                }
              } else if (event.type === "panel" && event.panel) {
                const incoming = normalizePanel(
                  event.panel,
                  0,
                  workingPanels[0]?.image || ""
                );
                const targetIdx = workingPanels.findIndex(
                  (item) => item.panelNumber === incoming.panelNumber
                );

                if (targetIdx >= 0) {
                  workingPanels[targetIdx] = {
                    ...workingPanels[targetIdx],
                    ...incoming,
                    image: incoming.image || workingPanels[targetIdx].image,
                  };
                } else {
                  workingPanels.push(incoming);
                  workingPanels.sort((a, b) => a.panelNumber - b.panelNumber);
                }

                setPanels([...workingPanels]);
                setBroadcastReady(true);
              } else if (event.type === "done") {
                const summary =
                  typeof event.translation === "string" && event.translation.trim()
                    ? event.translation
                        .replace(/```json|```/gi, "")
                        .replace(/\*\*/g, "")
                        .trim()
                    : buildSummaryFromPanels(workingPanels);
                setTranslatedText(summary);
                setBroadcastReady(true);
              } else if (event.type === "error") {
                throw new Error(
                  typeof event.error === "string"
                    ? event.error
                    : "حدث خطأ أثناء بث الترجمة"
                );
              }
            } catch (parseErr) {
              if (parseErr instanceof Error && parseErr.message.includes("بث")) {
                throw parseErr;
              }
            }
          }
        }

        if (buffer.trim()) {
          try {
            const lastEvent = JSON.parse(buffer.trim()) as Record<string, unknown>;
            if (lastEvent.type === "done" && typeof lastEvent.translation === "string") {
              setTranslatedText(
                lastEvent.translation.replace(/```json|```/gi, "").replace(/\*\*/g, "").trim()
              );
            }
          } catch {
            // ignore trailing fragment
          }
        }

        setTranslatedText((prev) => prev || buildSummaryFromPanels(workingPanels));
        setBroadcastReady(true);
      } else {
        const data = await response.json();
        const rawTranslation =
          typeof data.translation === "string"
            ? data.translation
            : typeof data.translatedText === "string"
            ? data.translatedText
            : "";

        const finalTranslation = rawTranslation
          .replace(/```json|```/gi, "")
          .replace(/\*\*/g, "")
          .trim();

        const updatedPanels: TranslatedPanel[] = Array.isArray(data.panels)
          ? data.panels.map((p: unknown, idx: number) =>
              normalizePanel(
                p,
                idx,
                workingPanels[idx]?.image || images[idx] || ""
              )
            )
          : workingPanels;

        setPanels(updatedPanels);
        setTranslatedText(finalTranslation || buildSummaryFromPanels(updatedPanels));
        setBroadcastReady(true);
      }
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "حدث خطأ أثناء بث الترجمة"
      );
    } finally {
      setBroadcasting(false);
      broadcastLockRef.current = false;
    }
  }

  async function loadChapter(targetUrl?: string) {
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

    broadcastLockRef.current = false;
    setLoadingChapter(true);
    setBroadcasting(false);
    setBroadcastReady(false);
    setShowSummaryList(false);
    setError("");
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
        body: JSON.stringify({ url: finalUrl, mode: "fetch" }),
      });

      const data = await response.json();

      if (!response.ok) {
        throw new Error(data.error || "تعذر جلب الفصل");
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

      const initialPanels =
        receivedPanels.length > 0
          ? receivedPanels
          : buildFallbackPanels(receivedImages);

      setActiveUrl(finalUrl);
      setChapter(data.title || "الفصل");
      setImages(receivedImages);
      setPanels(initialPanels);
      setNextUrl(
        typeof data.nextChapterUrl === "string" && data.nextChapterUrl
          ? data.nextChapterUrl
          : guessNextChapterUrl(finalUrl)
      );

      setLoadingChapter(false);

      // يبدأ بث الترجمة تلقائياً فوراً بدون انتظار ضغطة زر
      void runBroadcastStream(finalUrl, initialPanels);
    } catch (err) {
      setError(err instanceof Error ? err.message : "حدث خطأ غير متوقع");
      setLoadingChapter(false);
    }
  }

  async function startArabicBroadcast() {
    const target = (activeUrl || url).trim();
    if (!target || broadcasting) return;
    const base = panels.length > 0 ? panels : buildFallbackPanels(images);
    await runBroadcastStream(target, base);
  }

  async function nextChapter() {
    const candidateNext = nextUrl || guessNextChapterUrl(activeUrl || url);

    if (!candidateNext) {
      setTranslatedText("");
      setImages([]);
      setPanels([]);
      setChapter("");
      setBroadcastReady(false);
      setError("ضعي رابط الفصل التالي للمتابعة");
      window.scrollTo({ top: 0, behavior: "auto" });
      return;
    }

    window.scrollTo({ top: 0, behavior: "auto" });
    await loadChapter(candidateNext);
  }

  const isBusy = loadingChapter || broadcasting;
  const displayPanels: TranslatedPanel[] =
    panels.length > 0 ? panels : buildFallbackPanels(images);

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

          <span className="rounded-full border border-purple-500/30 px-4 py-2 text-xs text-purple-300">
            ترجمة ذكية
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
            أدخلي رابط فصل المانهوا باللغة الإنجليزية، وسيعمل وِصال على عرض
            الفصل وبث الترجمة العربية تلقائياً بشكل حي وواضح.
          </p>
        </div>

        <div className="rounded-3xl border border-white/10 bg-[#17151e]/95 p-5 shadow-2xl md:p-8">
          <label className="mb-3 block text-sm font-semibold text-gray-200">
            رابط الفصل
          </label>

          <div className="flex items-center gap-3 rounded-2xl border border-white/10 bg-[#0e0d13] px-4 py-4 focus-within:border-purple-500">
            <LinkIcon className="shrink-0 text-purple-400" size={20} />

            <input
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") loadChapter();
              }}
              placeholder="https://www.webtoons.com/..."
              className="w-full bg-transparent text-sm text-white outline-none placeholder:text-gray-600"
              dir="ltr"
            />
          </div>

          <button
            onClick={() => loadChapter()}
            disabled={isBusy}
            className="mt-5 flex w-full items-center justify-center gap-3 rounded-2xl bg-purple-600 py-4 font-bold transition hover:bg-purple-500 disabled:cursor-not-allowed disabled:opacity-60"
          >
            {loadingChapter ? (
              <>
                <Loader2 className="animate-spin" size={20} />
                جارٍ تجهيز الفصل...
              </>
            ) : (
              <>
                <BookOpen size={20} />
                عرض الفصل
              </>
            )}
          </button>

          {error && (
            <p className="mt-4 rounded-xl border border-red-500/20 bg-red-500/10 p-3 text-center text-sm text-red-300">
              {error}
            </p>
          )}
        </div>

        {displayPanels.length > 0 && (
          <section className="mt-8 rounded-3xl border border-white/10 bg-[#17151e]/95 p-5 md:p-8">
            <div className="mb-6 flex flex-wrap items-center justify-between gap-4 border-b border-white/10 pb-5">
              <div className="flex items-center gap-3">
                <BookOpen className="text-purple-400" size={24} />
                <h3 className="text-xl font-bold">{chapter}</h3>
              </div>

              <div className="flex flex-wrap items-center gap-2.5">
                <button
                  onClick={startArabicBroadcast}
                  disabled={broadcasting}
                  className="flex items-center gap-2 rounded-xl bg-purple-600 px-4 py-2.5 text-sm font-bold text-white transition hover:bg-purple-500 disabled:cursor-not-allowed disabled:opacity-60"
                >
                  {broadcasting ? (
                    <>
                      <Loader2 className="animate-spin" size={17} />
                      جارٍ بث الترجمة تلقائياً...
                    </>
                  ) : (
                    <>
                      <Radio size={17} />
                      {broadcastReady
                        ? "إعادة بث الترجمة العربية"
                        : "بث الترجمة العربية"}
                    </>
                  )}
                </button>

                {broadcastReady && translatedText && (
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

            <div className="mb-8 flex flex-col items-center gap-5">
              {displayPanels.map((panel: TranslatedPanel) => (
                <div
                  key={panel.panelNumber}
                  className="relative w-full max-w-2xl overflow-hidden rounded-2xl border border-white/10 bg-[#0e0d13]"
                >
                  <img
                    src={panel.image}
                    alt={`لوحة ${panel.panelNumber}`}
                    referrerPolicy="no-referrer"
                    className="block w-full object-contain"
                  />

                  {broadcastReady && panel.bubbles.length > 0 && (
                    <div
                      aria-label={`ترجمة اللوحة ${panel.panelNumber}`}
                      className="pointer-events-none absolute inset-0"
                    >
                      {panel.bubbles.map((bubble: BubbleItem, bIdx: number) => (
                        <div
                          key={bIdx}
                          style={{
                            left: `${bubble.xPct}%`,
                            top: `${bubble.yPct}%`,
                            transform: "translate(-50%, -50%)",
                          }}
                          className="absolute max-w-[82%] rounded-xl border border-purple-400/50 bg-[#0c0b10]/92 px-3 py-1.5 text-center text-xs font-bold leading-relaxed text-white shadow-lg backdrop-blur-xs sm:text-sm"
                        >
                          {bubble.arabic}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              ))}
            </div>

            {broadcastReady && showSummaryList && translatedText && (
              <article className="mb-6 whitespace-pre-wrap rounded-2xl border border-white/10 bg-[#0e0d13] p-5 text-right leading-9 text-gray-200">
                {translatedText}
              </article>
            )}

            <div className="mt-8 flex justify-between gap-3">
              <button
                onClick={() => {
                  broadcastLockRef.current = false;
                  setTranslatedText("");
                  setImages([]);
                  setPanels([]);
                  setChapter("");
                  setBroadcastReady(false);
                  setShowSummaryList(false);
                }}
                className="flex items-center gap-2 rounded-xl border border-white/10 px-5 py-3 text-sm hover:bg-white/5"
              >
                <ArrowRight size={18} />
                السابق
              </button>

              <button
                onClick={nextChapter}
                disabled={isBusy}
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
