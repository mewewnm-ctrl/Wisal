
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
  Sparkles,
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

interface SnowPetal {
  id: number;
  leftPct: number;
  widthPx: number;
  heightPx: number;
  durationSec: number;
  delaySec: number;
  driftPx: number;
  opacity: number;
  rotateDeg: number;
}

// ترجمة لوحة واحدة في كل مرة لضمان تسلسل السياق
const MAX_CONCURRENCY = 1;
const MAX_CONTEXT_LENGTH = 1200;

const SNOW_PETALS: SnowPetal[] = [
  { id: 1, leftPct: 7, widthPx: 10, heightPx: 15, durationSec: 12.5, delaySec: 0, driftPx: 18, opacity: 0.42, rotateDeg: 18 },
  { id: 2, leftPct: 18, widthPx: 8, heightPx: 12, durationSec: 15.5, delaySec: -4, driftPx: -15, opacity: 0.32, rotateDeg: -22 },
  { id: 3, leftPct: 30, widthPx: 11, heightPx: 16, durationSec: 13.5, delaySec: -7, driftPx: 20, opacity: 0.4, rotateDeg: 28 },
  { id: 4, leftPct: 44, widthPx: 8, heightPx: 13, durationSec: 16.5, delaySec: -2, driftPx: -16, opacity: 0.3, rotateDeg: -15 },
  { id: 5, leftPct: 58, widthPx: 10, heightPx: 15, durationSec: 14, delaySec: -9, driftPx: 16, opacity: 0.42, rotateDeg: 24 },
  { id: 6, leftPct: 70, widthPx: 8, heightPx: 12, durationSec: 15.8, delaySec: -5, driftPx: -18, opacity: 0.34, rotateDeg: -20 },
  { id: 7, leftPct: 82, widthPx: 11, heightPx: 16, durationSec: 13, delaySec: -8, driftPx: 18, opacity: 0.38, rotateDeg: 14 },
  { id: 8, leftPct: 92, widthPx: 9, heightPx: 14, durationSec: 14.8, delaySec: -3, driftPx: -14, opacity: 0.35, rotateDeg: -18 },
];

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
        (_match, prefix, numStr) =>
          `${prefix}${parseInt(numStr, 10) + 1}`
      );
      updated = true;
    }

    if (updated) return parsed.toString();

    const full = parsed.toString();
    const fallbackPattern = /(\/)(\d+)(?!.*\d)/;

    if (fallbackPattern.test(full)) {
      return full.replace(
        fallbackPattern,
        (_match, prefix, numStr) =>
          `${prefix}${parseInt(numStr, 10) + 1}`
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

function clampPct(val: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, val));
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

  // ==================================================
  // محرك الترجمة المتسلسل مع ذاكرة سياق مشتركة
  // ==================================================

  const runNextInQueue = useCallback(async (token: number) => {
    if (sessionTokenRef.current !== token) return;
    if (activeWorkersRef.current >= MAX_CONCURRENCY) return;

    const nextPanelNumber = queueRef.current[0];

    if (nextPanelNumber === undefined) return;

    // لا نتجاوز أي لوحة سابقة لم تكتمل ترجمتها
    const hasIncompletePrevious = panelsRef.current.some(
      (p) =>
        p.panelNumber < nextPanelNumber &&
        p.status !== "done"
    );

    if (hasIncompletePrevious) return;

    const panelNumber = queueRef.current.shift()!;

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
          ? {
              ...p,
              status: "translating",
              errorMsg: undefined,
            }
          : p
      )
    );

    // جمع سياق جميع اللوحات السابقة المكتملة
    const previousPanels = panelsRef.current
      .filter(
        (p) =>
          p.panelNumber < panelNumber &&
          p.status === "done"
      )
      .sort((a, b) => a.panelNumber - b.panelNumber);

    const contextText = previousPanels
      .map((p) => {
        const dialogue = p.bubbles
          .map((b) => b.arabic)
          .filter(Boolean)
          .join(" / ");

        return dialogue
          ? `اللوحة ${p.panelNumber}: ${dialogue}`
          : "";
      })
      .filter(Boolean)
      .join("\n")
      .slice(-MAX_CONTEXT_LENGTH);

    const controller = new AbortController();
    abortControllersRef.current.add(controller);

    try {
      const res = await fetch("/api/translate", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        signal: controller.signal,
        body: JSON.stringify({
          imageUrl: currentPanel.image,
          sourceUrl: activeUrl || url,
          context: contextText,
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
            typeof obj.arabic === "string"
              ? cleanArabic(obj.arabic)
              : "";

          if (!arabic) return null;

          return {
            xPct:
              typeof obj.xPct === "number" &&
              Number.isFinite(obj.xPct)
                ? clampPct(obj.xPct, 5, 95)
                : 50,

            yPct:
              typeof obj.yPct === "number" &&
              Number.isFinite(obj.yPct)
                ? clampPct(obj.yPct, 5, 95)
                : 50,

            widthPct:
              typeof obj.widthPct === "number" &&
              Number.isFinite(obj.widthPct)
                ? clampPct(obj.widthPct, 14, 85)
                : 36,

            heightPct:
              typeof obj.heightPct === "number" &&
              Number.isFinite(obj.heightPct)
                ? clampPct(obj.heightPct, 6, 40)
                : 11,

            bgTheme: obj.bgTheme === "dark" ? "dark" : "light",
            arabic,
          };
        })
        .filter((item): item is BubbleItem => item !== null);

      // تحديث المرجع مباشرة لضمان وصول السياق للوحة التالية
      const updatedPanels = panelsRef.current.map((p) =>
        p.panelNumber === panelNumber
          ? {
              ...p,
              bubbles: parsedBubbles,
              status: "done" as const,
              errorMsg: undefined,
            }
          : p
      );

      panelsRef.current = updatedPanels;
      setPanels(updatedPanels);

    } catch (err) {
      if (sessionTokenRef.current !== token) return;

      if (err instanceof Error && err.name === "AbortError") {
        setPanels((prev) => {
          const updated = prev.map((p) =>
            p.panelNumber === panelNumber
              ? { ...p, status: "idle" as const }
              : p
          );

          panelsRef.current = updated;
          return updated;
        });
      } else {
        setPanels((prev) => {
          const updated = prev.map((p) =>
            p.panelNumber === panelNumber
              ? {
                  ...p,
                  status: "error" as const,
                  errorMsg:
                    err instanceof Error
                      ? err.message
                      : "فشلت ترجمة هذه اللوحة",
                }
              : p
          );

          panelsRef.current = updated;
          return updated;
        });
      }
    } finally {
      abortControllersRef.current.delete(controller);
      queuedSetRef.current.delete(panelNumber);

      activeWorkersRef.current = Math.max(
        0,
        activeWorkersRef.current - 1
      );

      if (sessionTokenRef.current !== token) return;

      // متابعة الطابور فقط إذا كانت اللوحة التالية قابلة للترجمة
      if (queueRef.current.length > 0) {
        void runNextInQueue(token);
      }
    }
  }, [activeUrl, url]);

  // ==================================================
  // إضافة اللوحات إلى طابور الترجمة بالترتيب الصحيح
  // ==================================================

  const enqueuePanels = useCallback(
    (
      panelNumbers: number[],
      forceRetry = false,
      prioritize = false
    ) => {
      const token = sessionTokenRef.current;

      const requested = [...new Set(panelNumbers)].filter(
        (n) => Number.isInteger(n) && n > 0
      );

      if (requested.length === 0) return;

      const maxRequested = Math.max(...requested);
      const requestedSet = new Set(requested);

      let added = false;

      // تجهيز اللوحات المطلوبة لإعادة المحاولة
      if (forceRetry) {
        for (const num of requested) {
          const target = panelsRef.current.find(
            (p) => p.panelNumber === num
          );

          if (!target || target.status === "translating") continue;

          if (!queuedSetRef.current.has(num)) {
            queuedSetRef.current.add(num);
            queueRef.current.push(num);
            added = true;
          }

          setPanels((prev) => {
            const updated = prev.map((p) =>
              p.panelNumber === num
                ? {
                    ...p,
                    status: "idle" as const,
                    errorMsg: undefined,
                    bubbles: [],
                  }
                : p
            );

            panelsRef.current = updated;
            return updated;
          });
        }
      }

      // ضمان عدم تخطي أي لوحة سابقة
      for (let num = 1; num <= maxRequested; num++) {
        const target = panelsRef.current.find(
          (p) => p.panelNumber === num
        );

        if (!target) continue;

        const isRequested = requestedSet.has(num);

        if (
          target.status === "done" &&
          !(forceRetry && isRequested)
        ) {
          continue;
        }

        if (target.status === "translating") continue;
        if (queuedSetRef.current.has(num)) continue;

        queuedSetRef.current.add(num);
        queueRef.current.push(num);
        added = true;
      }

      // ترتيب الطابور من أول لوحة إلى آخر لوحة
      queueRef.current.sort((a, b) => a - b);

      if (added && activeWorkersRef.current < MAX_CONCURRENCY) {
        void runNextInQueue(token);
      }
    },
    [runNextInQueue]
  );

  // ==================================================
  // مراقبة اللوحات الظاهرة وتحميل ترجماتها
  // ==================================================

  useEffect(() => {
    if (!chapterReady || !autoTranslate || panels.length === 0) {
      return;
    }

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

  // ==================================================
  // تحميل الفصل
  // ==================================================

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
    panelsRef.current = [];
    setNextUrl(null);

    try {
      const res = await fetch("/api/chapter", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          url: finalUrl,
        }),
      });

      const data = await res.json().catch(() => ({}));

      if (sessionTokenRef.current !== currentToken) return;

      if (!res.ok) {
        throw new Error(data.error || "تعذر جلب صفحات الفصل");
      }

      const imgs: string[] = Array.isArray(data.images)
        ? data.images.filter(
            (u: unknown): u is string =>
              typeof u === "string" && u.length > 0
          )
        : [];

      if (imgs.length === 0) {
        throw new Error("لم يتم العثور على لوحات في هذا الفصل");
      }

      const initialPanels: PanelState[] = imgs.map(
        (imgUrl, idx) => ({
          panelNumber: idx + 1,
          image: imgUrl,
          bubbles: [],
          status: "idle",
        })
      );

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
        typeof data.title === "string" && data.title
          ? data.title
          : "الفصل"
      );

      panelsRef.current = initialPanels;
      setPanels(initialPanels);

      setNextUrl(
        typeof data.nextChapterUrl === "string" &&
        data.nextChapterUrl
          ? data.nextChapterUrl
          : guessNextChapterUrl(resolvedSource)
      );

      setChapterReady(true);

      if (autoTranslate) {
        const firstBatch = [1, 2, 3].filter(
          (n) => n <= initialPanels.length
        );

        enqueuePanels(firstBatch, false, true);
      }
    } catch (err) {
      if (sessionTokenRef.current !== currentToken) return;

      setError(
        err instanceof Error
          ? err.message
          : "حدث خطأ أثناء فتح الفصل"
      );
    } finally {
      if (sessionTokenRef.current === currentToken) {
        setLoadingChapter(false);
      }
    }
  }

  // ==================================================
  // الانتقال للفصل التالي
  // ==================================================

  async function handleNextChapter() {
    const candidate =
      nextUrl || guessNextChapterUrl(activeUrl || url);

    if (!candidate) {
      resetSessionState();
      setChapterReady(false);
      setPanels([]);
      panelsRef.current = [];
      setChapterTitle("");
      setError("ضعي رابط الفصل التالي للمتابعة");

      window.scrollTo({
        top: 0,
        behavior: "auto",
      });

      return;
    }

    window.scrollTo({
      top: 0,
      behavior: "auto",
    });

    await openChapter(candidate);
  }

  // ==================================================
  // إحصائيات الفصل
  // ==================================================

  const stats = useMemo(() => {
    const total = panels.length;

    const translatedPanels = panels.filter(
      (p) => p.status === "done"
    ).length;

    const totalBubbles = panels.reduce(
      (acc, p) => acc + p.bubbles.length,
      0
    );

    const activeCount = panels.filter(
      (p) => p.status === "translating"
    ).length;

    return {
      total,
      translatedPanels,
      totalBubbles,
      activeCount,
    };
  }, [panels]);

  // ==================================================
  // واجهة وِصال
  // ==================================================

  return (
    <main
      dir="rtl"
      className="relative min-h-screen overflow-x-hidden bg-black text-white"
    >
      <style jsx global>{`
        @keyframes snowPetalFall {
          0% {
            transform: translate3d(0, -10vh, 0) rotate(var(--rot, 0deg));
          }
          50% {
            transform: translate3d(var(--drift, 16px), 50vh, 0)
              rotate(calc(var(--rot, 0deg) + 110deg));
          }
          100% {
            transform: translate3d(calc(var(--drift, 16px) * -0.4), 110vh, 0)
              rotate(calc(var(--rot, 0deg) + 220deg));
          }
        }

        .snow-petal {
          animation-name: snowPetalFall;
          animation-timing-function: linear;
          animation-iteration-count: infinite;
          will-change: transform;
        }

        @media (prefers-reduced-motion: reduce) {
          .snow-petal {
            animation: none;
            display: none;
          }
        }
      `}</style>

      {/* بتلات الثلج المتحركة */}
      <div
        aria-hidden="true"
        className="pointer-events-none fixed inset-0 z-0 overflow-hidden"
      >
        {SNOW_PETALS.map((petal) => (
          <span
            key={petal.id}
            style={
              {
                left: `${petal.leftPct}%`,
                top: "-24px",
                width: `${petal.widthPx}px`,
                height: `${petal.heightPx}px`,
                opacity: petal.opacity,
                animationDuration: `${petal.durationSec}s`,
                animationDelay: `${petal.delaySec}s`,
                "--drift": `${petal.driftPx}px`,
                "--rot": `${petal.rotateDeg}deg`,
              } as React.CSSProperties
            }
            className="snow-petal absolute block select-none"
          >
            <svg
              viewBox="0 0 24 34"
              fill="none"
              xmlns="http://www.w3.org/2000/svg"
              className="h-full w-full"
            >
              <path
                d="M12 1.5C12 1.5 22 12.8 22 21.5C22 27.575 17.523 32.5 12 32.5C6.477 32.5 2 27.575 2 21.5C2 12.8 12 1.5 12 1.5Z"
                fill="rgba(255, 255, 255, 0.72)"
                stroke="rgba(224, 242, 254, 0.85)"
                strokeWidth="1.2"
              />
              <path
                d="M12 7C12 7 16.5 14.5 16.5 20.5C16.5 23.6 14.5 26 12 26"
                stroke="rgba(255, 255, 255, 0.45)"
                strokeWidth="1"
                strokeLinecap="round"
              />
            </svg>
          </span>
        ))}
      </div>

      <section className="relative z-10 mx-auto max-w-3xl px-4 py-8 md:px-6 md:py-12">

        {/* العنوان */}
        <header className="mb-6 flex flex-col items-center justify-center text-center">
          <div className="mb-3 flex h-14 w-14 items-center justify-center rounded-2xl border border-pink-400/30 bg-pink-500/10 text-pink-300 shadow-[0_0_25px_rgba(244,114,182,0.18)]">
            <Sparkles size={26} />
          </div>

          <h1 className="text-xl font-extrabold tracking-tight text-white sm:text-2xl">
            مانجاتك بلغتك ! 💜
          </h1>
        </header>

        {/* إدخال رابط الفصل */}
        <div className="rounded-3xl border border-white/10 bg-black/85 p-5 backdrop-blur-xs md:p-6">
          <label className="mb-3 block text-sm font-semibold text-gray-200">
            رابط الفصل
          </label>

          <div className="flex items-center gap-3 rounded-2xl border border-white/15 bg-black px-4 py-3.5 focus-within:border-purple-500">
            <LinkIcon
              className="shrink-0 text-purple-400"
              size={20}
            />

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

        {/* محتوى الفصل */}
        {chapterReady && panels.length > 0 && (
          <section className="mt-6 rounded-3xl border border-white/10 bg-black/85 p-4 backdrop-blur-xs md:p-6">

            <div className="mb-5 flex flex-wrap items-center justify-between gap-4 border-b border-white/10 pb-4">
              <div>
                <div className="flex items-center gap-2.5">
                  <BookOpen
                    className="text-purple-400"
                    size={20}
                  />

                  <h2 className="text-lg font-bold">
                    {chapterTitle}
                  </h2>
                </div>

                <div className="mt-2 flex flex-wrap items-center gap-2 text-xs text-gray-400">
                  <span>{sourceDomain || "المصدر"}</span>
                  <span>•</span>
                  <span>{stats.total} لوحة</span>
                  <span>•</span>

                  <span>
                    مترجم: {stats.translatedPanels}/{stats.total} (
                    {stats.totalBubbles} فقاعة)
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

              {/* أزرار التحكم */}
              <div className="flex flex-wrap items-center gap-2">
                <button
                  onClick={() => {
                    const nextAuto = !autoTranslate;

                    setAutoTranslate(nextAuto);

                    if (nextAuto) {
                      const pending = panels
                        .filter(
                          (p) =>
                            p.status === "idle" ||
                            p.status === "error"
                        )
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
                  onClick={() =>
                    setShowOverlays((prev) => !prev)
                  }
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

            {/* اللوحات */}
            <div className="mx-auto mb-6 w-full max-w-2xl overflow-hidden rounded-2xl border border-white/10 bg-black">
              <div className="flex flex-col items-center gap-0">
                {panels.map((panel) => {
                  const isDarkBg = (theme: BgTheme) =>
                    theme === "dark";

                  return (
                    <div
                      key={panel.panelNumber}
                      data-panel-number={panel.panelNumber}
                      ref={(el) => {
                        if (el) {
                          panelElementsRef.current.set(
                            panel.panelNumber,
                            el
                          );
                        } else {
                          panelElementsRef.current.delete(
                            panel.panelNumber
                          );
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
                              enqueuePanels(
                                [panel.panelNumber],
                                true,
                                true
                              )
                            }
                            className="rounded-full bg-amber-500/20 px-2 py-0.5 font-bold text-amber-100 hover:bg-amber-500/30"
                          >
                            إعادة
                          </button>
                        </div>
                      )}

                      {/* الفقاعات المترجمة */}
                      {showOverlays &&
                        panel.bubbles.length > 0 && (
                          <div
                            aria-label={`ترجمة اللوحة ${panel.panelNumber}`}
                            className="pointer-events-none absolute inset-0 z-10"
                          >
                            {panel.bubbles.map((bubble, bIdx) => {
                              const dark = isDarkBg(
                                bubble.bgTheme
                              );

                              const boxWidth = Math.min(
                                82,
                                Math.max(
                                  16,
                                  bubble.widthPct * 1.1
                                )
                              );

                              const longText =
                                bubble.arabic.length > 48;

                              return (
                                <div
                                  key={`${panel.panelNumber}-${bIdx}`}
                                  style={{
                                    left: `${bubble.xPct}%`,
                                    top: `${bubble.yPct}%`,
                                    width: `${boxWidth}%`,
                                    transform:
                                      "translate(-50%, -50%)",
                                    color: dark
                                      ? "#FFFFFF"
                                      : "#111111",
                                    textShadow: dark
                                      ? "0 0 5px rgba(0,0,0,0.98), 0 1px 3px rgba(0,0,0,0.98), 0 0 10px rgba(0,0,0,0.85)"
                                      : "0 0 5px rgba(255,255,255,0.98), 0 1px 3px rgba(255,255,255,0.98), 0 0 10px rgba(255,255,255,0.85)",
                                  }}
                                  className={`absolute flex items-center justify-center px-1.5 py-0.5 text-center font-extrabold leading-snug transition-opacity duration-200 ${
                                    longText
                                      ? "text-[11px] sm:text-xs"
                                      : "text-xs sm:text-sm"
                                  }`}
                                >
                                  <span
                                    dir="rtl"
                                    className="break-words"
                                  >
                                    {bubble.arabic}
                                  </span>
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

            {/* التنقل بين الفصول */}
            <div className="mt-6 flex justify-between gap-3">
              <button
                onClick={() => {
                  resetSessionState();

                  setChapterReady(false);
                  setPanels([]);
                  panelsRef.current = [];
                  setChapterTitle("");
                  setSourceDomain("");
                  setError("");

                  window.scrollTo({
                    top: 0,
                    behavior: "auto",
                  });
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
