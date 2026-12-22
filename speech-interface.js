// Thin speech-recognition interface: { start, stop, onText, onError,
// isSupported }. index.html only ever talks to this shape — the actual
// Web Speech API usage (and any future Capacitor native-plugin
// implementation behind the same interface) stays isolated here. See the
// "iPhone app (Capacitor)" section of the voice-logger spec: this file is
// the browser implementation only; a native one for the Capacitor WebView
// is a separate, not-yet-built piece (flagged in the summary, not guessed
// at here).

const SpeechRecognitionImpl = typeof window !== 'undefined'
  ? (window.SpeechRecognition || window.webkitSpeechRecognition)
  : null;

export function isSpeechSupported() {
  return !!SpeechRecognitionImpl;
}

// A fresh SpeechRecognition instance per start() — the browser ends a
// "continuous" session on its own fairly often regardless, so rebuilding
// on every (re)start is simpler than trying to keep one instance alive
// indefinitely, and it gives onEndedUnexpectedly a clean restart path.
export function createSpeechInterface() {
  let recognition = null;
  let shouldBeListening = false;
  let textHandler = () => {};
  let errorHandler = () => {};
  let consecutiveImmediateFailures = 0;
  let lastStartedAt = 0;

  function buildRecognition() {
    const r = new SpeechRecognitionImpl();
    r.continuous = true;
    r.interimResults = true;
    r.onresult = (e) => {
      let finalText = '';
      let interimText = '';
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const t = e.results[i][0].transcript;
        if (e.results[i].isFinal) finalText += t;
        else interimText += t;
      }
      const text = (finalText || interimText).trim();
      if (text) textHandler({ text, isFinal: !!finalText });
    };
    r.onerror = (e) => {
      // "no-speech"/"aborted" are routine (silence, or we called stop()
      // ourselves) — not failures worth surfacing.
      if (e.error === 'no-speech' || e.error === 'aborted') return;
      if (e.error === 'not-allowed' || e.error === 'service-not-allowed') {
        shouldBeListening = false;
        errorHandler('permission-denied');
        return;
      }
      errorHandler(e.error);
    };
    r.onend = () => {
      if (!shouldBeListening) return;
      const sinceStart = Date.now() - lastStartedAt;
      if (sinceStart < 300) {
        consecutiveImmediateFailures++;
        if (consecutiveImmediateFailures >= 5) {
          shouldBeListening = false;
          errorHandler('restart-failed');
          return;
        }
      } else {
        consecutiveImmediateFailures = 0;
      }
      try {
        lastStartedAt = Date.now();
        r.start();
      } catch {
        // start() while already starting throws in some browsers; the next
        // onend (or the visibilitychange handler below) will retry.
      }
    };
    return r;
  }

  function start() {
    if (!SpeechRecognitionImpl) { errorHandler('unsupported'); return; }
    shouldBeListening = true;
    consecutiveImmediateFailures = 0;
    recognition = buildRecognition();
    try {
      lastStartedAt = Date.now();
      recognition.start();
    } catch {
      errorHandler('start-failed');
    }
  }

  function stop() {
    shouldBeListening = false;
    if (recognition) {
      try { recognition.stop(); } catch { /* already stopped */ }
    }
  }

  function onText(cb) { textHandler = cb; }
  function onError(cb) { errorHandler = cb; }

  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', () => {
      if (!recognition) return;
      if (document.hidden) {
        try { recognition.stop(); } catch { /* ignore */ }
      } else if (shouldBeListening) {
        try { lastStartedAt = Date.now(); recognition.start(); } catch { /* onend will retry */ }
      }
    });
  }

  return { start, stop, onText, onError, isSupported: isSpeechSupported };
}
