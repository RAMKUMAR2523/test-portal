// ============================================================
// Tamper-Resistant Anti-Cheat Bootstrap
// Imported first in main.tsx so native browser APIs are captured
// before any user console script or extension can override them.
// ============================================================

const nativeAddEventListener = EventTarget.prototype.addEventListener;
const nativeRemoveEventListener = EventTarget.prototype.removeEventListener;
const nativeHasFocus = Document.prototype.hasFocus;
const nativeHiddenDesc = Object.getOwnPropertyDescriptor(Document.prototype, 'hidden');
const nativeVisibilityDesc = Object.getOwnPropertyDescriptor(Document.prototype, 'visibilityState');
const nativeFullscreenDesc = Object.getOwnPropertyDescriptor(Document.prototype, 'fullscreenElement');
const nativeFetch = window.fetch;
const nativeXhrOpen = XMLHttpRequest.prototype.open;
const nativeXhrSend = XMLHttpRequest.prototype.send;
const nativeFnToString = Function.prototype.toString;

function isNativeFunction(fn: unknown): boolean {
  if (typeof fn !== 'function') return false;
  try {
    return nativeFnToString.call(fn).includes('[native code]');
  } catch {
    return false;
  }
}

/**
 * Attach an event listener using the original native EventTarget.prototype.addEventListener,
 * bypassing any monkey-patched document.addEventListener / window.addEventListener.
 */
export function secureAddEventListener<K extends keyof DocumentEventMap>(
  target: EventTarget,
  type: string,
  listener: EventListenerOrEventListenerObject,
  options?: boolean | AddEventListenerOptions
): () => void {
  nativeAddEventListener.call(target, type, listener, options);
  return () => {
    nativeRemoveEventListener.call(target, type, listener, options);
  };
}

/**
 * Read document.hidden via the captured native getter, immune to
 * Object.defineProperty(document, 'hidden', ...) spoofing.
 */
export function getRealHidden(): boolean {
  try {
    if (nativeHiddenDesc?.get) {
      return Boolean(nativeHiddenDesc.get.call(document));
    }
  } catch {
    // fallback below
  }
  return Boolean(document.hidden);
}

export function getRealVisibilityState(): string {
  try {
    if (nativeVisibilityDesc?.get) {
      return String(nativeVisibilityDesc.get.call(document));
    }
  } catch {
    // fallback below
  }
  return document.visibilityState;
}

export function getRealHasFocus(): boolean {
  try {
    return Boolean(nativeHasFocus.call(document));
  } catch {
    return document.hasFocus();
  }
}

export function getRealFullscreenElement(): Element | null {
  try {
    if (nativeFullscreenDesc?.get) {
      return nativeFullscreenDesc.get.call(document) as Element | null;
    }
  } catch {
    // fallback below
  }
  return document.fullscreenElement;
}

/**
 * Detect if a user script, extension, or DevTools snippet has overridden
 * visibility, focus, event listener, or network APIs.
 */
export function detectTampering(): string[] {
  const reasons: string[] = [];

  try {
    if (Object.getOwnPropertyDescriptor(document, 'hidden')) {
      reasons.push('document.hidden overridden');
    }
    if (Object.getOwnPropertyDescriptor(document, 'visibilityState')) {
      reasons.push('document.visibilityState overridden');
    }
    if (Object.getOwnPropertyDescriptor(document, 'hasFocus')) {
      reasons.push('document.hasFocus overridden');
    }
    if (Object.getOwnPropertyDescriptor(document, 'fullscreenElement')) {
      reasons.push('document.fullscreenElement overridden');
    }
    if (Object.getOwnPropertyDescriptor(document, 'addEventListener')) {
      reasons.push('document.addEventListener overridden');
    }
    if (Object.getOwnPropertyDescriptor(window, 'addEventListener')) {
      reasons.push('window.addEventListener overridden');
    }

    const currentHiddenDesc = Object.getOwnPropertyDescriptor(Document.prototype, 'hidden');
    if (nativeHiddenDesc?.get && currentHiddenDesc?.get !== nativeHiddenDesc.get) {
      reasons.push('Document.prototype.hidden modified');
    }

    const currentVisDesc = Object.getOwnPropertyDescriptor(Document.prototype, 'visibilityState');
    if (nativeVisibilityDesc?.get && currentVisDesc?.get !== nativeVisibilityDesc.get) {
      reasons.push('Document.prototype.visibilityState modified');
    }

    if (EventTarget.prototype.addEventListener !== nativeAddEventListener) {
      reasons.push('EventTarget.prototype.addEventListener modified');
    }
    if (Document.prototype.hasFocus !== nativeHasFocus) {
      reasons.push('Document.prototype.hasFocus modified');
    }
    if (window.fetch !== nativeFetch || !isNativeFunction(window.fetch)) {
      reasons.push('window.fetch modified');
    }
    if (XMLHttpRequest.prototype.open !== nativeXhrOpen) {
      reasons.push('XMLHttpRequest.prototype.open modified');
    }
    if (XMLHttpRequest.prototype.send !== nativeXhrSend) {
      reasons.push('XMLHttpRequest.prototype.send modified');
    }
  } catch {
    reasons.push('integrity_check_error');
  }

  return reasons;
}

/**
 * Heuristic check for docked browser DevTools.
 */
export function isDevToolsOpen(): boolean {
  try {
    if (window.outerWidth > 0 && window.innerWidth > 0) {
      const widthDiff = window.outerWidth - window.innerWidth;
      const heightDiff = window.outerHeight - window.innerHeight;
      if (widthDiff > 220 || heightDiff > 220) {
        return true;
      }
    }
  } catch {
    // ignore
  }
  return false;
}
