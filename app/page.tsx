"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Link as LinkIcon,
  ArrowLeft,
  ArrowRight,
  BookOpen,
  Loader2,
  RotateCcw,
  Eye,
  EyeOff,
  ExternalLink,
  Play,
} from "lucide-react";

type BgTheme = "light" | "dark";

interface BubbleItem {
  xPct: number;
  yPct: number;
  widthPct: number;
  heightPct: number;
  bgTheme: BgTheme;
  arabic: string;
}

interface PanelState {
  panelNumber: number;
  image: string;
  bubbles: BubbleItem[];
  status: "idle" | "translating" | "done" | "error";
  errorMsg?: string;
}

const MAX_CONCURRENCY = 2;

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
        (_match, prefix, numStr) => `${prefix}${parseInt(numStr, 10) + 1}`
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
        (_match, prefix, numStr) => `${prefix}${parseInt(numStr, 10) + 1}`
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

function cleanArabic(raw: string): string {
  return raw
    .replace(/```json|```/gi, "")
    .replace(/\*\*/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

export default function WisalReaderPage() {
  const [url, setUrl] = useState("");
  const [activeUrl, setActiveUrl] = useState("");
  const [sourceDomain, setSourceDomain] = useState("");
  const [nextUrl, setNextUrl] = useState<string | null>(null);
  const [chapterTitle, setChapterTitle] = useState("");
  const [panels, setPanels] = useState<PanelState[]>([]);
  const [loadingChapter, setLoadingChapter] = useState(false);
  const [chapterReady, setChapterReady] = useState(false);
  const [autoTranslate, setAutoTranslate] = useState(true);
  const [showOverlays, setShowOverlays] = useState(true);
  const [error, setError] = useState("");

  const panelsRef = useRef<PanelState[]>([]);
  panelsRef.current = panels;

  const panelElementsRef = useRef(new Map<number, HTMLDivElement>());
  const queuedSetRef = useRef(new Set<number>());
  const queueRef = useRef<number[]>([]);
  const activeWorkersRef = useRef(0);
  const sessionTokenRef = useRef(0);
  const abortControllersRef = useRef(new Set<AbortController>());

  const resetSessionState = useCallback(() => {
    sessionTokenRef.current += 1;
    abortControllersRef.current.forEach((ctrl) => ctrl.abort());
    abortControllersRef.current.clear();
    queuedSetRef.current.clear();
    queueRef.current = [];
    activeWorkersRef.current = 0;
  }, []);

  useEffect(() => {
    return () => {
      resetSessionState();
    };
  }, [resetSessionState]);

  const runNextInQueue = useCallback(async (token: number) => {
    if (sessionTokenRef.current !== token) return;
    if (activeWorkersRef.current >= MAX_CONCURRENCY) return;

    const panelNumber = queueRef.current.shift();
    if (panelNumber === undefined) return;

    const currentPanel = panelsRef.current.find(
      (p) => p.panelNumber === panelNumber
    );
    if (!currentPanel || currentPanel.status === "done") {
      queuedSetRef.current.delete(panelNumber);
      if (queueRef.current.length > 0) {
        void runNextInQueue(token);
      }
      return;
    }

    activeWorkersRef.current += 1;

    setPanels((prev) =>
      prev.map((p) =>
        p.panelNumber === panelNumber
          ? { ...p, status: "translating", errorMsg: undefined }
          : p
      )
    );

    const prevPanel = panelsRef.current.find(
      (p) => p.panelNumber === panelNumber - 1
    );
    const contextText = prevPanel?.bubbles
      .map((b) => b.arabic)
      .join(" / ")
      .slice(0, 180);

    const controller = new AbortController();
    abortControllersRef.current.add(controller);

    try {
      const res = await fetch("/api/translate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal: controller.signal,
        body: JSON.stringify({
          imageUrl: currentPanel.image,
          sourceUrl: activeUrl || url,
          context: contextText || "",
        }),
      });

      const data = await res.json().catch(() => ({}));
      if (sessionTokenRef.current !== token) return;

      if (!res.ok) {
        throw new Error(data.error || "تعذر ترجمة اللوحة");
      }

      const rawBubbles: unknown[] = Array.isArray(data.bubbles)
        ? data.bubbles
        : [];

      const parsedBubbles: BubbleItem[] = rawBubbles
        .map((b): BubbleItem | null => {
          if (!b || typeof b !== "object") return null;
          const obj = b as Record<string, unknown>;
          const arabic =
            typeof obj.arabic === "string" ? cleanArabic(obj.arabic) : "";
          if (!arabic) return null;
          return {
            xPct:
              typeof obj.xPct === "number" && Number.isFinite(obj.xPct)
                ? obj.xPct
                : 50,
            yPct:
              typeof obj.yPct === "number" && Number.isFinite(obj.yPct)
                ? obj.yPct
                : 50,
            widthPct:
              typeof obj.widthPct === "number" &&
              Number.isFinite(obj.widthPct)
                ? obj.widthPct
                : 36,
            heightPct:
              typeof obj.heightPct === "number" &&
              Number.isFinite(obj.heightPct)
                ? obj.heightPct
                : 11,
            bgTheme: obj.bgTheme === "dark" ? "dark" : "light",
            arabic,
          };
        })
        .filter((item): item is BubbleItem => item !== null);

      setPanels((prev) =>
        prev.map((p) =>
          p.panelNumber === panelNumber
            ? {
                ...p,
                bubbles: parsedBubbles,
                status: "done",
                errorMsg: undefined,
              }
            : p
        )
      );
    } catch (err) {
      if (sessionTokenRef.current !== token) return;
      if (err instanceof Error && err.name === "AbortError") {
        setPanels((prev) =>
          prev.map((p) =>
            p.panelNumber === panelNumber ? { ...p, status: "idle" } : p
          )
        );
      } else {
        setPanels((prev) =>
          prev.map((p) =>
            p.panelNumber === panelNumber
              ? {
                  ...p,
                  status: "error",
                  errorMsg:
                    err instanceof Error
                      ? err.message
                      : "فشلت ترجمة هذه اللوحة",
                }
              : p
          )
        );
      }
    } finally {
      abortControllersRef.current.delete(controller);
      queuedSetRef.current.delete(panelNumber);
      activeWorkersRef.current = Math.max(0, activeWorkersRef.current - 1);

      if (
        sessionTokenRef.current === token &&
        queueRef.current.length > 0 &&
        activeWorkersRef.current < MAX_CONCURRENCY
      ) {
        void runNextInQueue(token);
      }
    }
  }, [activeUrl, url]);

  const enqueuePanels = useCallback(
    (panelNumbers: number[], forceRetry = false, prioritize = false) => {
      const token = sessionTokenRef.current;
      let added = false;

      const ordered = prioritize ? [...panelNumbers].reverse() : panelNumbers;

      for (const num of ordered) {
        const target = panelsRef.current.find((p) => p.panelNumber === num);
        if (!target) continue;
        if (
          !forceRetry &&
          (target.status === "done" || target.status === "translating")
        ) {
          continue;
        }

        if (forceRetry) {
          setPanels((prev) =>
            prev.map((p) =>
              p.panelNumber === num
                ? { ...p, status: "idle", errorMsg: undefined }
                : p
            )
          );
        }

        if (queuedSetRef.current.has(num)) {
          if (prioritize) {
            queueRef.current = [
              num,
              ...queueRef.current.filter((item) => item !== num),
            ];
            added = true;
          }
          continue;
        }

        queuedSetRef.current.add(num);
        if (prioritize) {
          queueRef.current.unshift(num);
        } else {
          queueRef.current.push(num);
        }
        added = true;
      }

      if (added) {
        const slots = Math.max(0, MAX_CONCURRENCY - activeWorkersRef.current);
        for (let i = 0; i < slots; i++) {
          void runNextInQueue(token);
        }
      }
    },
    [runNextInQueue]
  );

  useEffect(() => {
    if (!chapterReady || !autoTranslate || panels.length === 0) return;

    const observer = new IntersectionObserver(
      (entries) => {
        const visibleNums: number[] = [];
        const aheadNums: number[] = [];

        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const attr = entry.target.getAttribute("data-panel-number");
          const pNum = attr ? Number(attr) : NaN;
          if (Number.isFinite(pNum) && pNum > 0) {
            visibleNums.push(pNum);
            aheadNums.push(pNum + 1, pNum + 2);
          }
        }

        if (aheadNums.length > 0) {
          enqueuePanels(aheadNums, false, false);
        }
        if (visibleNums.length > 0) {
          enqueuePanels(visibleNums, false, true);
        }
      },
      {
        rootMargin: "320px 0px 420px 0px",
        threshold: 0.05,
      }
    );

    panelElementsRef.current.forEach((el) => {
      observer.observe(el);
    });

    return () => {
      observer.disconnect();
    };
  }, [chapterReady, autoTranslate, panels.length, enqueuePanels]);

  async function openChapter(targetUrl?: string) {
    const finalUrl = (targetUrl ?? url).trim();
    if (!finalUrl) {
      setError("أدخلي رابط الفصل أولاً");
      return;
    }

    try {
      new URL(finalUrl);
    } catch {
      setError("صيغة الرابط غير صحيحة");
      return;
    }

    if (targetUrl) {
      setUrl(targetUrl);
    }

    resetSessionState();
    const currentToken = sessionTokenRef.current;

    setLoadingChapter(true);
    setChapterReady(false);
    setError("");
    setPanels([]);
    setNextUrl(null);

    try {
      const res = await fetch("/api/chapter", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url: finalUrl }),
      });

      const data = await res.json().catch(() => ({}));
      if (sessionTokenRef.current !== currentToken) return;

      if (!res.ok) {
        throw new Error(data.error || "تعذر جلب صفحات الفصل");
      }

      const imgs: string[] = Array.isArray(data.images)
        ? data.images.filter(
            (u: unknown): u is string => typeof u === "string" && u.length > 0
          )
        : [];

      if (imgs.length === 0) {
        throw new Error("لم يتم العثور على لوحات في هذا الفصل");
      }

      const initialPanels: PanelState[] = imgs.map((imgUrl, idx) => ({
        panelNumber: idx + 1,
        image: imgUrl,
        bubbles: [],
        status: "idle",
      }));

      const resolvedSource =
        typeof data.sourceUrl === "string" && data.sourceUrl
          ? data.sourceUrl
          : finalUrl;

      setActiveUrl(resolvedSource);
      setSourceDomain(
        typeof data.sourceDomain === "string" && data.sourceDomain
          ? data.sourceDomain
          : extractDomainSafe(resolvedSource)
      );
      setChapterTitle(
        typeof data.title === "string" && data.title ? data.title : "الفصل"
      );
      setPanels(initialPanels);
      panelsRef.current = initialPanels;
      setNextUrl(
        typeof data.nextChapterUrl === "string" && data.nextChapterUrl
          ? data.nextChapterUrl
          : guessNextChapterUrl(resolvedSource)
      );
      setChapterReady(true);

      if (autoTranslate) {
        const firstBatch = [1, 2, 3].filter((n) => n <= initialPanels.length);
        enqueuePanels(firstBatch, false, true);
      }
    } catch (err) {
      if (sessionTokenRef.current !== currentToken) return;
      setError(err instanceof Error ? err.message : "حدث خطأ أثناء فتح الفصل");
    } finally {
      if (sessionTokenRef.current === currentToken) {
        setLoadingChapter(false);
      }
    }
  }

  async function handleNextChapter() {
    const candidate = nextUrl || guessNextChapterUrl(activeUrl || url);
    if (!candidate) {
      resetSessionState();
      setChapterReady(false);
      setPanels([]);
      setChapterTitle("");
      setError("ضعي رابط الفصل التالي للمتابعة");
      window.scrollTo({ top: 0, behavior: "auto" });
      return;
    }

    window.scrollTo({ top: 0, behavior: "auto" });
    await openChapter(candidate);
  }

  const stats = useMemo(() => {
    const total = panels.length;
    const translatedPanels = panels.filter((p) => p.status === "done").length;
    const totalBubbles = panels.reduce((acc, p) => acc + p.bubbles.length, 0);
    const activeCount = panels.filter((p) => p.status === "translating").length;
    return { total, translatedPanels, totalBubbles, activeCount };
  }, [panels]);

  return (
    <main dir="rtl" className="min-h-screen bg-black text-white">
      <section className="mx-auto max-w-3xl px-4 py-8 md:px-6 md:py-12">
        <div className="rounded-3xl border border-white/10 bg-black p-5 md:p-6">
          <label className="mb-3 block text-sm font-semibold text-gray-200">
            رابط الفصل
          </label>

          <div className="flex items-center gap-3 rounded-2xl border border-white/15 bg-black px-4 py-3.5 focus-within:border-purple-500">
            <LinkIcon className="shrink-0 text-purple-400" size={20} />
            <input
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") void openChapter();
              }}
              placeholder="https://..."
              className="w-full bg-transparent text-sm text-white outline-none placeholder:text-gray-600"
              dir="ltr"
            />
          </div>

          <button
            onClick={() => void openChapter()}
            disabled={loadingChapter}
            className="mt-4 flex w-full items-center justify-center gap-3 rounded-2xl bg-purple-600 py-3.5 font-bold transition hover:bg-purple-500 disabled:cursor-not-allowed disabled:opacity-60"
          >
            {loadingChapter ? (
              <>
                <Loader2 className="animate-spin" size={20} />
                جارٍ تحميل الفصل...
              </>
            ) : (
              <>
                <BookOpen size={20} />
                فتح الفصل
              </>
            )}
          </button>

          {error && (
            <p className="mt-4 rounded-xl border border-red-500/25 bg-red-950/40 p-3 text-center text-sm text-red-300">
              {error}
            </p>
          )}
        </div>

        {chapterReady && panels.length > 0 && (
          <section className="mt-6 rounded-3xl border border-white/10 bg-black p-4 md:p-6">
            <div className="mb-5 flex flex-wrap items-center justify-between gap-4 border-b border-white/10 pb-4">
              <div>
                <div className="flex items-center gap-2.5">
                  <BookOpen className="text-purple-400" size={20} />
                  <h1 className="text-lg font-bold">{chapterTitle}</h1>
                </div>

                <div className="mt-2 flex flex-wrap items-center gap-2 text-xs text-gray-400">
                  <span>{sourceDomain || "المصدر"}</span>
                  <span>•</span>
                  <span>{stats.total} لوحة</span>
                  <span>•</span>
                  <span>
                    مترجم: {stats.translatedPanels}/{stats.total} ({stats.totalBubbles} فقاعة)
                  </span>
                  {activeUrl && (
                    <a
                      href={activeUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1 rounded-lg border border-white/10 bg-black px-2.5 py-1 text-purple-300 transition hover:border-purple-500/40"
                    >
                      المصدر الأصلي
                      <ExternalLink size={12} />
                    </a>
                  )}
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <button
                  onClick={() => {
                    const nextAuto = !autoTranslate;
                    setAutoTranslate(nextAuto);
                    if (nextAuto) {
                      const pending = panels
                        .filter((p) => p.status === "idle")
                        .slice(0, 4)
                        .map((p) => p.panelNumber);
                      enqueuePanels(pending, false, true);
                    }
                  }}
                  className={`flex items-center gap-1.5 rounded-xl border px-3.5 py-2 text-xs font-semibold transition ${
                    autoTranslate
                      ? "border-emerald-500/40 bg-emerald-950/40 text-emerald-200"
                      : "border-white/15 bg-black text-gray-300 hover:border-purple-500/40"
                  }`}
                >
                  <Play size={14} />
                  {autoTranslate
                    ? "الترجمة التلقائية: مفعلة"
                    : "الترجمة التلقائية: متوقفة"}
                </button>

                <button
                  onClick={() =>
                    enqueuePanels(
                      panels.map((p) => p.panelNumber),
                      true,
                      false
                    )
                  }
                  className="flex items-center gap-1.5 rounded-xl bg-purple-600 px-3.5 py-2 text-xs font-bold text-white transition hover:bg-purple-500"
                >
                  <RotateCcw size={14} />
                  ترجمة الفصل كاملاً
                </button>

                <button
                  onClick={() => setShowOverlays((prev) => !prev)}
                  className="flex items-center gap-1.5 rounded-xl border border-white/15 bg-black px-3.5 py-2 text-xs font-semibold text-gray-200 transition hover:border-purple-500/40"
                >
                  {showOverlays ? (
                    <>
                      <EyeOff size={14} />
                      إخفاء الترجمة
                    </>
                  ) : (
                    <>
                      <Eye size={14} />
                      إظهار الترجمة
                    </>
                  )}
                </button>
              </div>
            </div>

            <div className="mx-auto mb-6 w-full max-w-2xl overflow-hidden rounded-2xl border border-white/10 bg-black">
              <div className="flex flex-col items-center gap-0">
                {panels.map((panel) => {
                  const isDarkBg = (theme: BgTheme) => theme === "dark";

                  return (
                    <div
                      key={panel.panelNumber}
                      data-panel-number={panel.panelNumber}
                      ref={(el) => {
                        if (el) {
                          panelElementsRef.current.set(panel.panelNumber, el);
                        } else {
                          panelElementsRef.current.delete(panel.panelNumber);
                        }
                      }}
                      className="relative w-full overflow-hidden bg-black"
                    >
                      <img
                        src={panel.image}
                        alt={`لوحة ${panel.panelNumber}`}
                        loading="lazy"
                        decoding="async"
                        className="-mb-px block w-full select-none object-contain"
                      />

                      {panel.status === "translating" && (
                        <div className="pointer-events-none absolute bottom-3 left-3 z-20 inline-flex items-center gap-1.5 rounded-full border border-white/15 bg-black/90 px-3 py-1 text-[11px] font-medium text-purple-200">
                          <Loader2
                            size={12}
                            className="animate-spin text-purple-300"
                          />
                          جارٍ الترجمة...
                        </div>
                      )}

                      {panel.status === "error" && (
                        <div className="absolute bottom-3 left-3 z-20 inline-flex items-center gap-2 rounded-full border border-amber-500/30 bg-black/95 px-3 py-1 text-[11px] text-amber-200">
                          <span>تعذرت ترجمة اللوحة</span>
                          <button
                            onClick={() =>
                              enqueuePanels([panel.panelNumber], true, true)
                            }
                            className="rounded-full bg-amber-500/20 px-2 py-0.5 font-bold text-amber-100 hover:bg-amber-500/30"
                          >
                            إعادة
                          </button>
                        </div>
                      )}

                      {showOverlays && panel.bubbles.length > 0 && (
                        <div
                          aria-label={`ترجمة اللوحة ${panel.panelNumber}`}
                          className="pointer-events-none absolute inset-0 z-10"
                        >
                          {panel.bubbles.map((bubble, bIdx) => {
                            const dark = isDarkBg(bubble.bgTheme);
                            const boxWidth = Math.min(
                              84,
                              Math.max(16, bubble.widthPct * 1.18)
                            );
                            const boxHeight = Math.min(
                              36,
                              Math.max(7, bubble.heightPct * 1.18)
                            );

                            return (
                              <div
                                key={`${panel.panelNumber}-${bIdx}`}
                                style={{
                                  left: `${bubble.xPct}%`,
                                  top: `${bubble.yPct}%`,
                                  width: `${boxWidth}%`,
                                  minHeight: `${boxHeight}%`,
                                  transform: "translate(-50%, -50%)",
                                }}
                                className={`absolute flex max-w-[88%] items-center justify-center rounded-2xl px-2.5 py-1 text-center text-xs font-extrabold leading-snug sm:text-sm ${
                                  dark
                                    ? "bg-[#121018] text-white shadow-[0_2px_10px_rgba(0,0,0,0.65)]"
                                    : "bg-white text-[#14121c] shadow-[0_2px_10px_rgba(0,0,0,0.28)]"
                                }`}
                              >
                                {bubble.arabic}
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>

            <div className="mt-6 flex justify-between gap-3">
              <button
                onClick={() => {
                  resetSessionState();
                  setChapterReady(false);
                  setPanels([]);
                  setChapterTitle("");
                  setSourceDomain("");
                  setError("");
                  window.scrollTo({ top: 0, behavior: "auto" });
                }}
                className="flex items-center gap-2 rounded-xl border border-white/10 px-5 py-3 text-sm hover:bg-white/5"
              >
                <ArrowRight size={18} />
                السابق
              </button>

              <button
                onClick={() => void handleNextChapter()}
                disabled={loadingChapter}
                className="flex items-center gap-2 rounded-xl bg-purple-600 px-5 py-3 text-sm font-bold hover:bg-purple-500 disabled:opacity-60"
              >
                التالي
                <ArrowLeft size={18} />
              </button>
            </div>
          </section>
        )}
      </section>
    </main>
  );
}
