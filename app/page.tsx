"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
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
  Play,
} from "lucide-react";

interface Petal {
  id: number;
  left: number;
  size: number;
  duration: number;
  delay: number;
  drift: number;
  opacity: number;
}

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

function SakuraPetals() {
  const [petals, setPetals] = useState<Petal[]>([]);

  useEffect(() => {
    const generated: Petal[] = Array.from({ length: 18 }, (_, i) => ({
      id: i,
      left: (i * 19 + 5) % 100,
      size: 10 + (i % 4) * 3,
      duration: 10 + (i % 5) * 2,
      delay: -(i % 7) * 1.4,
      drift: i % 2 === 0 ? 24 : -24,
      opacity: 0.22 + (i % 3) * 0.08,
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

      {petals.map((petal) => (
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
          className="absolute block rounded-tl-full rounded-br-full rounded-tr-sm rounded-bl-sm bg-gradient-to-br from-pink-200 via-pink-300 to-rose-300 shadow-[0_0_8px_rgba(244,114,182,0.22)]"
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
  const isProcessingQueueRef = useRef(false);
  const sessionTokenRef = useRef(0);
  const activeAbortRef = useRef<AbortController | null>(null);

  const resetSessionState = useCallback(() => {
    sessionTokenRef.current += 1;
    activeAbortRef.current?.abort();
    activeAbortRef.current = null;
    queuedSetRef.current.clear();
    queueRef.current = [];
    isProcessingQueueRef.current = false;
  }, []);

  useEffect(() => {
    return () => {
      resetSessionState();
    };
  }, [resetSessionState]);

  const processQueue = useCallback(async (token: number) => {
    if (isProcessingQueueRef.current) return;
    isProcessingQueueRef.current = true;

    try {
      while (queueRef.current.length > 0) {
        if (sessionTokenRef.current !== token) break;

        const panelNumber = queueRef.current.shift();
        if (panelNumber === undefined) continue;

        const currentPanel = panelsRef.current.find(
          (p) => p.panelNumber === panelNumber
        );
        if (!currentPanel || currentPanel.status === "done") {
          queuedSetRef.current.delete(panelNumber);
          continue;
        }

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
        activeAbortRef.current = controller;

        try {
          const res = await fetch("/api/translate-panel", {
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
          if (sessionTokenRef.current !== token) break;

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
          if (sessionTokenRef.current !== token) break;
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
          queuedSetRef.current.delete(panelNumber);
          if (activeAbortRef.current === controller) {
            activeAbortRef.current = null;
          }
        }
      }
    } finally {
      isProcessingQueueRef.current = false;
    }
  }, [activeUrl, url]);

  const enqueuePanels = useCallback(
    (panelNumbers: number[], forceRetry = false) => {
      const token = sessionTokenRef.current;
      let added = false;

      for (const num of panelNumbers) {
        const target = panelsRef.current.find((p) => p.panelNumber === num);
        if (!target) continue;
        if (
          !forceRetry &&
          (target.status === "done" || target.status === "translating")
        ) {
          continue;
        }
        if (queuedSetRef.current.has(num)) continue;

        if (forceRetry) {
          setPanels((prev) =>
            prev.map((p) =>
              p.panelNumber === num
                ? { ...p, status: "idle", errorMsg: undefined }
                : p
            )
          );
        }

        queuedSetRef.current.add(num);
        queueRef.current.push(num);
        added = true;
      }

      if (added) {
        void processQueue(token);
      }
    },
    [processQueue]
  );

  useEffect(() => {
    if (!chapterReady || !autoTranslate || panels.length === 0) return;

    const observer = new IntersectionObserver(
      (entries) => {
        const toQueue: number[] = [];
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const attr = entry.target.getAttribute("data-panel-number");
          const pNum = attr ? Number(attr) : NaN;
          if (Number.isFinite(pNum) && pNum > 0) {
            toQueue.push(pNum, pNum + 1, pNum + 2);
          }
        }
        if (toQueue.length > 0) {
          enqueuePanels(toQueue);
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
        enqueuePanels(firstBatch);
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
            قارئ متصل وترجمة ذكية
          </span>
        </div>
      </header>

      <section className="relative z-10 mx-auto max-w-3xl px-5 pb-20 pt-16 md:pt-20">
        <div className="mb-9 text-center">
          <div className="mb-5 inline-flex items-center rounded-full border border-purple-500/30 bg-purple-500/10 px-4 py-2 text-sm text-purple-300">
            <Sparkles size={16} className="ml-2" />
            الفصل كامل وترجمة داخل الفقاعات
          </div>

          <h2 className="mb-4 text-4xl font-extrabold leading-tight md:text-5xl">
            قصتك المفضلة،
            <span className="block text-purple-400">بلغتك أنت.</span>
          </h2>

          <p className="mx-auto max-w-xl leading-8 text-gray-400">
            يُفتح الفصل بالكامل في شريط متصل فوراً، وتُترجم اللوحات بذكاء
            أثناء القراءة داخل الفقاعات الفاتحة والداكنة.
          </p>
        </div>

        <div className="rounded-3xl border border-white/10 bg-[#17151e]/95 p-5 shadow-2xl md:p-7">
          <label className="mb-3 block text-sm font-semibold text-gray-200">
            رابط الفصل من موقع المانهوا
          </label>

          <div className="flex items-center gap-3 rounded-2xl border border-white/10 bg-[#0e0d13] px-4 py-4 focus-within:border-purple-500">
            <LinkIcon className="shrink-0 text-purple-400" size={20} />
            <input
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") void openChapter();
              }}
              placeholder="https://mangadex.org/chapter/... أو رابط الفصل"
              className="w-full bg-transparent text-sm text-white outline-none placeholder:text-gray-600"
              dir="ltr"
            />
          </div>

          <button
            onClick={() => void openChapter()}
            disabled={loadingChapter}
            className="mt-5 flex w-full items-center justify-center gap-3 rounded-2xl bg-purple-600 py-4 font-bold transition hover:bg-purple-500 disabled:cursor-not-allowed disabled:opacity-60"
          >
            {loadingChapter ? (
              <>
                <Loader2 className="animate-spin" size={20} />
                جارٍ تحميل الفصل كامل...
              </>
            ) : (
              <>
                <BookOpen size={20} />
                فتح الفصل الكامل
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
          <section className="mt-8 rounded-3xl border border-white/10 bg-[#17151e]/95 p-4 shadow-2xl md:p-7">
            <div className="mb-5 flex flex-wrap items-center justify-between gap-4 border-b border-white/10 pb-5">
              <div>
                <div className="flex items-center gap-2.5">
                  <BookOpen className="text-purple-400" size={22} />
                  <h3 className="text-xl font-bold">{chapterTitle}</h3>
                </div>

                <div className="mt-2 flex flex-wrap items-center gap-2 text-xs text-gray-400">
                  <span>المصدر: {sourceDomain || "موقع المانهوا"}</span>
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
                      className="inline-flex items-center gap-1 rounded-lg border border-white/10 bg-[#0e0d13] px-2.5 py-1 text-purple-300 transition hover:border-purple-500/40"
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
                      enqueuePanels(pending);
                    }
                  }}
                  className={`flex items-center gap-1.5 rounded-xl border px-3.5 py-2 text-xs font-semibold transition ${
                    autoTranslate
                      ? "border-emerald-500/40 bg-emerald-500/15 text-emerald-200"
                      : "border-white/15 bg-[#0e0d13] text-gray-300 hover:border-purple-500/40"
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
                      true
                    )
                  }
                  className="flex items-center gap-1.5 rounded-xl bg-purple-600 px-3.5 py-2 text-xs font-bold text-white transition hover:bg-purple-500"
                >
                  <RotateCcw size={14} />
                  ترجمة الفصل كاملاً
                </button>

                <button
                  onClick={() => setShowOverlays((prev) => !prev)}
                  className="flex items-center gap-1.5 rounded-xl border border-white/15 bg-[#0e0d13] px-3.5 py-2 text-xs font-semibold text-gray-200 transition hover:border-purple-500/40"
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

            <div className="mx-auto mb-8 w-full max-w-2xl overflow-hidden rounded-2xl border border-white/10 bg-[#0e0d13] shadow-xl">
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
                      className="relative w-full overflow-hidden bg-[#0e0d13]"
                    >
                      <img
                        src={panel.image}
                        alt={`لوحة ${panel.panelNumber}`}
                        loading="lazy"
                        decoding="async"
                        className="-mb-px block w-full select-none object-contain"
                      />

                      {panel.status === "translating" && (
                        <div className="pointer-events-none absolute bottom-3 left-3 z-20 inline-flex items-center gap-1.5 rounded-full border border-white/15 bg-[#121018]/90 px-3 py-1 text-[11px] font-medium text-purple-200 shadow-md">
                          <Loader2
                            size={12}
                            className="animate-spin text-purple-300"
                          />
                          جارٍ الترجمة...
                        </div>
                      )}

                      {panel.status === "error" && (
                        <div className="absolute bottom-3 left-3 z-20 inline-flex items-center gap-2 rounded-full border border-amber-500/30 bg-[#1a1412]/95 px-3 py-1 text-[11px] text-amber-200 shadow-md">
                          <span>تعذرت ترجمة اللوحة</span>
                          <button
                            onClick={() => enqueuePanels([panel.panelNumber], true)}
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
                            return (
                              <div
                                key={`${panel.panelNumber}-${bIdx}`}
                                style={{
                                  left: `${bubble.xPct}%`,
                                  top: `${bubble.yPct}%`,
                                  minWidth: `${Math.min(
                                    76,
                                    Math.max(18, bubble.widthPct)
                                  )}%`,
                                  minHeight: `${Math.min(
                                    28,
                                    Math.max(6, bubble.heightPct)
                                  )}%`,
                                  transform: "translate(-50%, -50%)",
                                }}
                                className={`absolute flex max-w-[84%] items-center justify-center rounded-2xl px-3 py-1.5 text-center text-xs font-extrabold leading-snug sm:text-sm ${
                                  dark
                                    ? "border border-white/15 bg-[#111017]/95 text-white shadow-[0_4px_14px_rgba(0,0,0,0.55)]"
                                    : "border border-black/10 bg-white/95 text-[#14121c] shadow-[0_4px_14px_rgba(0,0,0,0.25)]"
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

        <div className="mt-12 text-center text-xs text-gray-600">
          وِصال © 2026 — صُنع لعشاق المانهوا
        </div>
      </section>
    </main>
  );
}
