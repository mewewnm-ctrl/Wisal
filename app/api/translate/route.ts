"use client";

import { useEffect, useState } from "react";
import {
  Languages,
  Link as LinkIcon,
  ArrowLeft,
  ArrowRight,
  BookOpen,
  Sparkles,
  Loader2,
  ImagePlus,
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

interface PanelItem {
  panelNumber: number;
  image: string;
  captions: string[];
}

function SakuraPetals() {
  const [petals, setPetals] = useState<Petal[]>([]);

  useEffect(() => {
    const generated: Petal[] = Array.from({ length: 28 }, (_, i) => ({
      id: i,
      left: (i * 13 + 5) % 100,
      size: 12 + (i % 4) * 4,
      duration: 8 + (i % 5) * 2,
      delay: -(i % 7) * 1.4,
      drift: i % 2 === 0 ? 32 : -32,
      opacity: 0.45 + (i % 3) * 0.15,
    }));
    setPetals(generated);
  }, []);

  return (
    <div
      aria-hidden="true"
      style={{
        position: "fixed",
        inset: 0,
        pointerEvents: "none",
        overflow: "hidden",
        zIndex: 1,
      }}
    >
      <style>{`
        @keyframes sakuraFall {
          0% {
            transform: translate3d(0px, -30px, 0px) rotate(0deg);
          }
          50% {
            transform: translate3d(var(--drift), 50vh, 0px) rotate(180deg);
          }
          100% {
            transform: translate3d(calc(var(--drift) * -0.6), 110vh, 0px) rotate(360deg);
          }
        }
      `}</style>

      {petals.map((petal) => (
        <span
          key={petal.id}
          style={
            {
              position: "absolute",
              top: "-28px",
              left: `${petal.left}%`,
              width: `${petal.size}px`,
              height: `${Math.round(petal.size * 0.72)}px`,
              opacity: petal.opacity,
              borderRadius: "100% 6px 100% 6px",
              background:
                "linear-gradient(135deg, #fbcfe8 0%, #f472b6 65%, #e879f9 100%)",
              boxShadow: "0 0 10px rgba(244, 114, 182, 0.35)",
              animation: `sakuraFall ${petal.duration}s linear ${petal.delay}s infinite`,
              ["--drift" as string]: `${petal.drift}px`,
            } as React.CSSProperties
          }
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
      const currentEp = parseInt(parsed.searchParams.get("episode_no") || "", 10);
      if (!Number.isNaN(currentEp) && currentEp > 0) {
        parsed.searchParams.set("episode_no", String(currentEp + 1));
        updated = true;
      }
    }

    const pathPattern = /(episode[-_]?|chapter[-_]?|ch[-_]?|ep[-_]?)(\d+)/i;
    if (pathPattern.test(parsed.pathname)) {
      parsed.pathname = parsed.pathname.replace(
        pathPattern,
        (_, prefix: string, numStr: string) => {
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
      return full.replace(fallbackPattern, (_, prefix: string, numStr: string) => {
        const nextNum = parseInt(numStr, 10) + 1;
        return `${prefix}${nextNum}`;
      });
    }

    return null;
  } catch {
    return null;
  }
}

function fileToDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () =>
      typeof reader.result === "string"
        ? resolve(reader.result)
        : reject(new Error("تعذر قراءة الصورة"));
    reader.onerror = () => reject(new Error("تعذر قراءة الصورة"));
    reader.readAsDataURL(file);
  });
}

export default function Home() {
  const [url, setUrl] = useState("");
  const [nextUrl, setNextUrl] = useState<string | null>(null);
  const [chapter, setChapter] = useState("");
  const [translatedText, setTranslatedText] = useState("");
  const [panels, setPanels] = useState<PanelItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  async function translateChapter(targetUrl?: string, dataImages?: string[]) {
    const hasImages = Array.isArray(dataImages) && dataImages.length > 0;
    const finalUrl = (targetUrl ?? url).trim();

    if (!hasImages && !finalUrl) {
      setError("أدخلي رابط الفصل أو اختاري صور اللوحات أولاً");
      return;
    }

    if (!hasImages) {
      try {
        new URL(finalUrl);
      } catch {
        setError("الرابط غير صحيح");
        return;
      }
    }

    if (targetUrl) {
      setUrl(targetUrl);
    }

    setLoading(true);
    setError("");
    setTranslatedText("");
    setPanels([]);
    setNextUrl(null);

    try {
      const response = await fetch("/api/translate", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify(
          hasImages ? { dataImages } : { url: finalUrl }
        ),
      });

      const data = await response.json();

      if (!response.ok) {
        throw new Error(data.error || "تعذرت ترجمة الفصل");
      }

      const rawTranslation =
        typeof data.translation === "string"
          ? data.translation
          : typeof data.translatedText === "string"
          ? data.translatedText
          : "";

      const finalTranslation = rawTranslation.replace(/\*\*/g, "").trim();

      const receivedPanels: PanelItem[] = Array.isArray(data.panels)
        ? data.panels.filter(
            (p: unknown): p is PanelItem =>
              typeof p === "object" &&
              p !== null &&
              typeof (p as PanelItem).image === "string"
          )
        : Array.isArray(data.images)
        ? data.images
            .filter(
              (item: unknown): item is string =>
                typeof item === "string" && item.length > 0
            )
            .map((img, idx) => ({
              panelNumber: idx + 1,
              image: img,
              captions: [],
            }))
        : [];

      if (!finalTranslation && receivedPanels.length === 0) {
        throw new Error("تم استلام الرد ولكن لم تظهر الترجمة أو الصور.");
      }

      setChapter(data.title || "الفصل المترجم");
      setTranslatedText(finalTranslation);
      setPanels(receivedPanels);
      if (!hasImages) {
        setNextUrl(
          typeof data.nextChapterUrl === "string" && data.nextChapterUrl
            ? data.nextChapterUrl
            : guessNextChapterUrl(finalUrl)
        );
      }
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "حدث خطأ غير متوقع"
      );
    } finally {
      setLoading(false);
    }
  }

  async function handleFilesSelected(e: React.ChangeEvent<HTMLInputElement>) {
    const files = Array.from(e.target.files || []).slice(0, 6);
    if (files.length === 0) return;

    try {
      const dataUrls = await Promise.all(files.map(fileToDataUrl));
      await translateChapter(undefined, dataUrls);
    } catch (err) {
      setError(err instanceof Error ? err.message : "تعذر قراءة الصور المختارة");
    } finally {
      e.target.value = "";
    }
  }

  async function nextChapter() {
    const candidateNext = nextUrl || guessNextChapterUrl(url);

    if (!candidateNext) {
      setTranslatedText("");
      setPanels([]);
      setChapter("");
      setError("ضعي رابط الفصل التالي للمتابعة");
      window.scrollTo({ top: 0, behavior: "auto" });
      return;
    }

    window.scrollTo({ top: 0, behavior: "auto" });
    await translateChapter(candidateNext);
  }

  return (
    <main
      dir="rtl"
      style={{ backgroundColor: "#0c0b10", color: "#ffffff" }}
      className="relative min-h-screen bg-[#0c0b10] text-white"
    >
      <SakuraPetals />

      <header className="relative z-10 border-b border-white/10 px-6 py-5">
        <div className="mx-auto flex max-w-5xl items-center justify-between">
          <div className="flex items-center gap-3">
            <div className="rounded-xl bg-purple-600 p-2.5">
              <Languages size={23} />
            </div>
            <div>
              <h1 className="text-2xl font-bold tracking-wide">
                وِصال
              </h1>
              <p className="text-xs text-gray-400">
                عالم المانهوا بلغتك
              </p>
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
            <span className="block text-purple-400">
              بلغتك أنت.
            </span>
          </h2>

          <p className="mx-auto max-w-xl leading-8 text-gray-400">
            أدخلي رابط فصل المانهوا أو اختاري صور اللوحات مباشرة،
            وسيقرأ وِصال الحوارات بدقة ويترجمها لكِ بسلاسة.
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
                if (e.key === "Enter") translateChapter();
              }}
              placeholder="https://..."
              className="w-full bg-transparent text-sm text-white outline-none placeholder:text-gray-600"
              dir="ltr"
            />
          </div>

          <div className="mt-4 flex flex-col gap-3 sm:flex-row">
            <button
              onClick={() => translateChapter()}
              disabled={loading}
              className="flex flex-1 items-center justify-center gap-3 rounded-2xl bg-purple-600 py-4 font-bold transition hover:bg-purple-500 disabled:cursor-not-allowed disabled:opacity-60"
            >
              {loading ? (
                <>
                  <Loader2 className="animate-spin" size={20} />
                  جارٍ تجهيز الفصل...
                </>
              ) : (
                <>
                  <Languages size={20} />
                  ابدأ الترجمة
                </>
              )}
            </button>

            <label className="flex cursor-pointer items-center justify-center gap-2 rounded-2xl border border-purple-500/30 bg-purple-500/10 px-5 py-4 text-sm font-semibold text-purple-200 transition hover:bg-purple-500/20">
              <ImagePlus size={19} />
              <span>ترجمة صور مباشرة</span>
              <input
                type="file"
                accept="image/*"
                multiple
                onChange={handleFilesSelected}
                className="hidden"
                disabled={loading}
              />
            </label>
          </div>

          {error && (
            <p className="mt-4 rounded-xl border border-red-500/20 bg-red-500/10 p-3 text-center text-sm text-red-300">
              {error}
            </p>
          )}
        </div>

        {(panels.length > 0 || translatedText) && (
          <section className="mt-8 rounded-3xl border border-white/10 bg-[#17151e]/95 p-5 md:p-8">
            <div className="mb-6 flex items-center gap-3 border-b border-white/10 pb-5">
              <BookOpen className="text-purple-400" size={24} />
              <h3 className="text-xl font-bold">{chapter}</h3>
            </div>

            {panels.length > 0 && (
              <div className="mb-8 flex flex-col items-center gap-6">
                {panels.map((panel, index) => (
                  <div
                    key={index}
                    className="w-full max-w-2xl overflow-hidden rounded-2xl border border-white/10 bg-[#0e0d13]"
                  >
                    <img
                      src={panel.image}
                      alt={`لوحة ${panel.panelNumber} مترجمة`}
                      referrerPolicy="no-referrer"
                      className="w-full object-contain"
                    />
                    {panel.captions.length > 0 && (
                      <div className="border-t border-white/10 bg-[#13111a] px-4 py-3 text-right text-sm leading-7 text-purple-100">
                        {panel.captions.map((line, cIdx) => (
                          <p key={cIdx}>{line}</p>
                        ))}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}

            {translatedText && (
              <article className="whitespace-pre-wrap rounded-2xl border border-white/10 bg-[#0e0d13] p-5 text-right leading-9 text-gray-200">
                {translatedText}
              </article>
            )}

            <div className="mt-8 flex justify-between gap-3">
              <button
                onClick={() => {
                  setTranslatedText("");
                  setPanels([]);
                  setChapter("");
                }}
                className="flex items-center gap-2 rounded-xl border border-white/10 px-5 py-3 text-sm hover:bg-white/5"
              >
                <ArrowRight size={18} />
                السابق
              </button>

              <button
                onClick={nextChapter}
                disabled={loading}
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
