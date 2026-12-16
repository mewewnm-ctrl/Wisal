const DreadSystem = (() => {
  let overlayEl = null;
  let whisperEl = null;
  let whisperTimer = null;
  let pulseAnimTimer = null;

  const WHISPERS = [
    "STILL WATCHING.",
    "EVERY HESITATION SHOWS.",
    "YOUR MASK IS SLIPPING.",
    "THE PULSE GIVES YOU AWAY.",
    "NOTHING HERE IS ACCIDENTAL."
  ];

  function ensureElements() {
    if (!overlayEl) {
      overlayEl = document.createElement("div");
      overlayEl.id = "dreadOverlay";
      overlayEl.className = "dread-overlay";
      overlayEl.setAttribute("aria-hidden", "true");
      document.body.appendChild(overlayEl);
    }

    if (!whisperEl) {
      whisperEl = document.createElement("div");
      whisperEl.id = "dreadWhisper";
      whisperEl.className = "dread-whisper";
      whisperEl.setAttribute("aria-hidden", "true");
      document.body.appendChild(whisperEl);
    }
  }

  function triggerWhisper(customText) {
    ensureElements();
    if (!whisperEl) return;

    const line =
      customText || WHISPERS[Math.floor(Math.random() * WHISPERS.length)];

    whisperEl.textContent = line;
    whisperEl.classList.remove("is-visible");
    void whisperEl.offsetWidth;
    whisperEl.classList.add("is-visible");

    window.clearTimeout(whisperTimer);
    whisperTimer = window.setTimeout(() => {
      whisperEl.classList.remove("is-visible");
    }, 2200);
  }

  function startPulseGlow(bpm, isWrath) {
    ensureElements();
    if (pulseAnimTimer) {
      window.clearInterval(pulseAnimTimer);
      pulseAnimTimer = null;
    }

    const clampedBpm = Math.max(55, Math.min(180, Number(bpm) || 78));
    const intervalMs = Math.round(60000 / clampedBpm);

    const beat = () => {
      if (!overlayEl) return;
      overlayEl.classList.remove("is-beating", "is-wrath-beat");
      void overlayEl.offsetWidth;
      overlayEl.classList.add(isWrath ? "is-wrath-beat" : "is-beating");
    };

    beat();
    pulseAnimTimer = window.setInterval(beat, intervalMs);
  }

  function syncState(state) {
    ensureElements();
    if (!state || !overlayEl) return;

    const tension = Math.max(0, Math.min(100, Number(state.tension) || 25));
    const isWrath = Boolean(state.wrath);
    const intensity = Math.min(0.92, 0.25 + (tension / 100) * 0.55 + (isWrath ? 0.2 : 0));

    overlayEl.style.setProperty("--dread-opacity", intensity.toFixed(2));
    overlayEl.classList.toggle("is-wrath", isWrath);

    startPulseGlow(state.bpm, isWrath);
  }

  return {
    syncState,
    triggerWhisper
  };
})();
