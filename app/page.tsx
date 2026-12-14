 
"use client";

import { useState } from "react";
import {
  Languages,
  Link as LinkIcon,
  ArrowLeft,
  ArrowRight,
  BookOpen,
  Sparkles,
  Loader2,
} from "lucide-react";

export default function Home() {
  const [url, setUrl] = useState("");
  const [chapter, setChapter] = useState("");
  const [translatedText, setTranslatedText] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  async function translateChapter() {
    if (!url.trim()) {
      setError("أدخلي رابط الفصل أولاً");
      return;
    }

    try {
      new URL(url);
    } catch {
      setError("الرابط غير صحيح");
      return;
    }

    setLoading(true);
    setError("");
    setTranslatedText("");

    try {
      const response = await fetch("/api/translate", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ url }),
      });

      const data = await response.json();

      if (!response.ok) {
        throw new Error(data.error || "تعذرت ترجمة الفصل");
      }

      setChapter(data.title || "الفصل المترجم");
      setTranslatedText(data.translatedText || "");
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "حدث خطأ غير متوقع"
      );
    } finally {
      setLoading(false);
    }
  }

  function nextChapter() {
    setTranslatedText("");
    setChapter("");
    setError("ضعي رابط الفصل التالي للمتابعة");
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  return (
    <main
      dir="rtl"
      className="min-h-screen bg-[#0c0b10] text-white"
    >
      <header className="border-b border-white/10 px-6 py-5">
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

      <section className="mx-auto max-w-3xl px-5 pb-20 pt-24">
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
            أدخلي رابط فصل المانهوا باللغة الإنجليزية،
            وسيعمل وِصال على استخراج محتوى الفصل وترجمته
            إلى العربية.
          </p>
        </div>

        <div className="rounded-3xl border border-white/10 bg-[#17151e] p-5 shadow-2xl md:p-8">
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
              placeholder="https://example.com/chapter-1"
              className="w-full bg-transparent text-sm text-white outline-none placeholder:text-gray-600"
              dir="ltr"
            />
          </div>

          <button
            onClick={translateChapter}
            disabled={loading}
            className="mt-5 flex w-full items-center justify-center gap-3 rounded-2xl bg-purple-600 py-4 font-bold transition hover:bg-purple-500 disabled:cursor-not-allowed disabled:opacity-60"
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

          {error && (
            <p className="mt-4 rounded-xl border border-red-500/20 bg-red-500/10 p-3 text-center text-sm text-red-300">
              {error}
            </p>
          )}
        </div>

        {translatedText && (
          <section className="mt-8 rounded-3xl border border-white/10 bg-[#17151e] p-5 md:p-8">
            <div className="mb-6 flex items-center gap-3 border-b border-white/10 pb-5">
              <BookOpen className="text-purple-400" size={24} />
              <h3 className="text-xl font-bold">{chapter}</h3>
            </div>

            <article className="whitespace-pre-wrap text-right leading-9 text-gray-200">
              {translatedText}
            </article>

            <div className="mt-8 flex justify-between gap-3">
              <button
                onClick={() => {
                  setTranslatedText("");
                  setChapter("");
                }}
                className="flex items-center gap-2 rounded-xl border border-white/10 px-5 py-3 text-sm hover:bg-white/5"
              >
                <ArrowRight size={18} />
                السابق
              </button>

              <button
                onClick={nextChapter}
                className="flex items-center gap-2 rounded-xl bg-purple-600 px-5 py-3 text-sm font-bold hover:bg-purple-500"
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
