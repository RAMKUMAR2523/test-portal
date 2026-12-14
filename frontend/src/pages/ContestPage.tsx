import React, { useState, useEffect, useRef, useCallback } from 'react';
import { useNavigate } from 'react-router-dom';
import Editor, { loader } from '@monaco-editor/react';
import * as monaco from 'monaco-editor';

loader.config({ monaco });
import { marked } from 'marked';
import { contestApi, questionApi, answerApi, securityApi } from '../services/api';
import {
  secureAddEventListener,
  getRealHidden,
  getRealHasFocus,
  getRealFullscreenElement,
  detectTampering,
  isDevToolsOpen,
} from '../utils/antiCheat';

// ============================================================
// Types
// ============================================================

interface Question {
  id: string;
  question_number: number;
  title: string;
  description: string;
  language: string;
  points: number;
  code: string;
  starter_code?: string;
  answer_status: string;
}

interface SecurityWarning {
  count: number;
  message: string;
  autoSubmitted?: boolean;
}

interface CheckResult {
  compilationError: boolean;
  safeMessage: string;
}

// ============================================================
// Language ID map for Monaco
// ============================================================

const MONACO_LANGUAGE: Record<string, string> = {
  C: 'c',
  JAVA: 'java',
  PYTHON: 'python',
};

// ============================================================
// Timer Component
// ============================================================

function Timer({ expiresAt, onExpire }: { expiresAt: string; onExpire: () => void }) {
  const [remaining, setRemaining] = useState<number>(0);
  const expiredRef = useRef(false);

  useEffect(() => {
    const compute = () => {
      const now = Date.now();
      const exp = new Date(expiresAt).getTime();
      return Math.max(0, Math.floor((exp - now) / 1000));
    };

    setRemaining(compute());

    const interval = setInterval(() => {
      const r = compute();
      setRemaining(r);
      if (r === 0 && !expiredRef.current) {
        expiredRef.current = true;
        onExpire();
      }
    }, 1000);

    return () => clearInterval(interval);
  }, [expiresAt]);

  const minutes = Math.floor(remaining / 60);
  const seconds = remaining % 60;
  const formatted = `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;

  const cls = remaining <= 300
    ? 'timer timer--critical'
    : remaining <= 600
    ? 'timer timer--warning'
    : 'timer';

  return <span className={cls} aria-label={`Time remaining: ${formatted}`}>{formatted}</span>;
}

// ============================================================
// Main Contest Page
// ============================================================

export default function ContestPage() {
  const navigate = useNavigate();
  const [attemptId, setAttemptId] = useState<string>('');
  const [attempt, setAttempt] = useState<any>(null);
  const [questions, setQuestions] = useState<Question[]>([]);
  const [currentIndex, setCurrentIndex] = useState(0);
  const [codes, setCodes] = useState<Record<string, string>>({});
  const [answerStatuses, setAnswerStatuses] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [saveStatus, setSaveStatus] = useState<'saved' | 'saving' | 'error' | 'idle'>('idle');
  const [checkResult, setCheckResult] = useState<CheckResult | null>(null);
  const [checking, setChecking] = useState(false);
  const [showSubmitModal, setShowSubmitModal] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [securityWarning, setSecurityWarning] = useState<SecurityWarning | null>(null);
  const [violationCount, setViolationCount] = useState(0);
  const [contestExpired, setContestExpired] = useState(false);
  const [fullscreenBlocked, setFullscreenBlocked] = useState(false);
  const [securityBlocked, setSecurityBlocked] = useState<string | null>(null);

  // Refs for debouncing & stable listener closures
  const autosaveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const heartbeatTimer = useRef<ReturnType<typeof setInterval> | null>(null);
  const visibilityTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const blurTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const fullscreenTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const securityWarningTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const isSubmitted = useRef(false);
  const attemptIdRef = useRef('');
  const currentQuestionIdRef = useRef<string | undefined>(undefined);
  const violationCountRef = useRef(0);
  const failedSecurityReportsRef = useRef(0);
  const pendingSecurityEventsRef = useRef<Array<{ eventType: string; questionId?: string; meta?: Record<string, any> }>>([]);

  // ============================================================
  // Initialize
  // ============================================================

  // Prevent browser back button / swipe back navigation during contest
  useEffect(() => {
    // Push state so back navigation is trapped on the contest page
    window.history.pushState(null, '', window.location.href);

    const handlePopState = () => {
      if (!isSubmitted.current) {
        window.history.pushState(null, '', window.location.href);
      }
    };

    const handleBeforeUnload = (e: BeforeUnloadEvent) => {
      if (!isSubmitted.current) {
        e.preventDefault();
        e.returnValue = '';
        return '';
      }
    };

    window.addEventListener('popstate', handlePopState);
    window.addEventListener('beforeunload', handleBeforeUnload);

    return () => {
      window.removeEventListener('popstate', handlePopState);
      window.removeEventListener('beforeunload', handleBeforeUnload);
    };
  }, []);

  useEffect(() => {
    const id = sessionStorage.getItem('attempt_id');
    if (!id) {
      navigate('/home', { replace: true });
      return;
    }
    setAttemptId(id);
    loadContest(id);
  }, []);

  const loadContest = async (id: string) => {
    try {
      const [attemptResp, questionsResp] = await Promise.all([
        contestApi.getAttempt(),
        questionApi.getQuestions(id),
      ]);

      const att = attemptResp.data.attempt;
      setAttempt(att);
      setViolationCount(att.violation_count || 0);
      violationCountRef.current = att.violation_count || 0;
      attemptIdRef.current = id;

      if (att.status === 'SUBMITTED' || att.status === 'AUTO_SUBMITTED') {
        navigate('/home', { replace: true });
        return;
      }

      // Enforce fullscreen on contest entry
      if (!getRealFullscreenElement()) {
        setFullscreenBlocked(true);
      }

      const qs: Question[] = questionsResp.data.questions;
      setQuestions(qs);

      // Initialize codes from loaded questions
      const codeMap: Record<string, string> = {};
      const statusMap: Record<string, string> = {};
      for (const q of qs) {
        codeMap[q.id] = q.code || '';
        statusMap[q.id] = q.answer_status || 'NOT_VISITED';
      }
      setCodes(codeMap);
      setAnswerStatuses(statusMap);
    } catch (err: any) {
      if (err.message.includes('401')) {
        navigate('/login', { replace: true });
      }
    } finally {
      setLoading(false);
    }
  };

  // Keep refs in sync without tearing down security listeners
  useEffect(() => {
    attemptIdRef.current = attemptId;
  }, [attemptId]);

  useEffect(() => {
    currentQuestionIdRef.current = questions[currentIndex]?.id;
  }, [questions, currentIndex]);

  useEffect(() => {
    violationCountRef.current = violationCount;
  }, [violationCount]);

  // ============================================================
  // Heartbeat
  // ============================================================

  useEffect(() => {
    if (!attemptId) return;

    heartbeatTimer.current = setInterval(async () => {
      if (isSubmitted.current) return;
      try {
        const resp = await contestApi.heartbeat(attemptId, {
          focus_ok: getRealHasFocus() && !getRealHidden(),
          fullscreen: Boolean(getRealFullscreenElement()),
          tamper_reasons: detectTampering(),
        });
        const data = resp.data;
        setViolationCount(data.violation_count || 0);
        violationCountRef.current = data.violation_count || 0;

        if (data.status === 'AUTO_SUBMITTED' || data.status === 'SUBMITTED' || data.expired) {
          handleContestEnd(data.auto_submit_reason || 'TIME_EXPIRED');
        }
      } catch {
        // Network error — don't panic, try again
      }
    }, 30000); // every 30 seconds

    return () => {
      if (heartbeatTimer.current) clearInterval(heartbeatTimer.current);
    };
  }, [attemptId]);

  // ============================================================
  // Security monitoring
  // ============================================================

  const reportSecurityEvent = useCallback(
    async (eventType: string, meta?: Record<string, any>) => {
      const activeAttemptId = attemptIdRef.current;
      if (!activeAttemptId || isSubmitted.current) return;

      const qId = currentQuestionIdRef.current;
      const warningTypes = [
        'TAB_SWITCH',
        'FULLSCREEN_EXIT',
        'PRINTSCREEN_ATTEMPT',
        'COPY_ATTEMPT',
        'CUT_ATTEMPT',
        'PASTE_ATTEMPT',
        'AI_SHORTCUT_ATTEMPT',
        'DEVTOOLS_SHORTCUT',
        'DEVTOOLS_OPEN',
        'TAMPER_DETECTED',
        'MULTIPLE_TABS',
        'PRINT_ATTEMPT',
        'CONTEXT_MENU_ATTEMPT',
      ];
      const violationTypes = [
        'TAB_SWITCH',
        'FULLSCREEN_EXIT',
        'PRINTSCREEN_ATTEMPT',
        'TAMPER_DETECTED',
        'DEVTOOLS_OPEN',
        'MULTIPLE_TABS',
      ];

      try {
        // Flush any queued events that previously failed due to network blocking
        if (pendingSecurityEventsRef.current.length > 0) {
          const queued = [...pendingSecurityEventsRef.current];
          pendingSecurityEventsRef.current = [];
          for (const item of queued) {
            await securityApi.reportEvent(activeAttemptId, item.eventType, item.questionId, item.meta);
          }
        }

        const resp = await securityApi.reportEvent(activeAttemptId, eventType, qId, meta);
        failedSecurityReportsRef.current = 0;
        setSecurityBlocked(prev => (prev && prev.includes('Security monitoring') ? null : prev));

        const data = resp.data;
        const newCount = data.violation_count ?? violationCountRef.current;
        setViolationCount(newCount);
        violationCountRef.current = newCount;

        if (data.auto_submitted) {
          handleContestEnd('VIOLATION_LIMIT');
          return;
        }

        if (warningTypes.includes(eventType) && !data.auto_submitted) {
          showSecurityWarning(newCount, eventType);
        }
      } catch {
        // Never silently ignore blocked security-event requests
        failedSecurityReportsRef.current += 1;
        if (pendingSecurityEventsRef.current.length < 20) {
          pendingSecurityEventsRef.current.push({ eventType, questionId: qId, meta });
        }
        const estimatedCount = violationTypes.includes(eventType)
          ? violationCountRef.current + 1
          : violationCountRef.current;
        if (violationTypes.includes(eventType)) {
          setViolationCount(estimatedCount);
          violationCountRef.current = estimatedCount;
        }
        if (warningTypes.includes(eventType)) {
          showSecurityWarning(estimatedCount, eventType);
        }
        if (failedSecurityReportsRef.current >= 2) {
          setSecurityBlocked('Security monitoring connection was blocked. Unblock network requests to continue the test.');
        }
      }
    },
    []
  );

  const wipeClipboard = useCallback(() => {
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText('').catch(() => {});
      }
    } catch {}
  }, []);

  const showSecurityWarning = (count: number, type: string) => {
    let message = 'A security violation was detected.';
    if (type === 'TAB_SWITCH') message = 'You left the contest window.';
    if (type === 'FULLSCREEN_EXIT') message = 'You exited fullscreen mode.';
    if (type === 'PRINTSCREEN_ATTEMPT') message = 'A screenshot shortcut was detected.';
    if (type === 'COPY_ATTEMPT') message = 'Copying code or questions is strictly prohibited.';
    if (type === 'CUT_ATTEMPT') message = 'Cutting code is strictly prohibited.';
    if (type === 'PASTE_ATTEMPT') message = 'Pasting code or text is strictly prohibited.';
    if (type === 'AI_SHORTCUT_ATTEMPT') message = 'AI extensions and shortcuts are strictly prohibited.';
    if (type === 'DEVTOOLS_SHORTCUT') message = 'Developer tools shortcut detected.';
    if (type === 'DEVTOOLS_OPEN') message = 'Developer tools must remain closed during the contest.';
    if (type === 'TAMPER_DETECTED') message = 'Browser tampering or script injection detected.';
    if (type === 'MULTIPLE_TABS') message = 'Multiple contest tabs detected. Close other tabs immediately.';
    if (type === 'PRINT_ATTEMPT') message = 'Printing is not allowed.';
    if (type === 'CONTEXT_MENU_ATTEMPT') message = 'Right-click context menu is disabled.';

    setSecurityWarning({ count, message });

    if (securityWarningTimer.current) clearTimeout(securityWarningTimer.current);
    securityWarningTimer.current = setTimeout(() => setSecurityWarning(null), 5000);
  };

  // Tab visibility, focus & polling fallback (using native captured listeners)
  useEffect(() => {
    let outOfFocusSeconds = 0;
    let lastTamperReport = 0;
    let lastDevtoolsReport = 0;

    const handleVisibilityChange = () => {
      if (getRealHidden() && !isSubmitted.current) {
        if (visibilityTimer.current) clearTimeout(visibilityTimer.current);
        visibilityTimer.current = setTimeout(() => {
          if (getRealHidden() && !isSubmitted.current) {
            reportSecurityEvent('TAB_SWITCH', { trigger: 'visibility_change' });
          }
        }, 150);
      } else if (!getRealHidden() && visibilityTimer.current) {
        clearTimeout(visibilityTimer.current);
        visibilityTimer.current = null;
      }
    };

    const handleBlur = () => {
      if (!isSubmitted.current) {
        if (blurTimer.current) clearTimeout(blurTimer.current);
        blurTimer.current = setTimeout(() => {
          if (!getRealHasFocus() && !isSubmitted.current) {
            reportSecurityEvent('TAB_SWITCH', { trigger: 'window_blur' });
          }
        }, 300);
      }
    };

    const handleFocus = () => {
      outOfFocusSeconds = 0;
      if (blurTimer.current) {
        clearTimeout(blurTimer.current);
        blurTimer.current = null;
      }
    };

    const removeVis = secureAddEventListener(document, 'visibilitychange', handleVisibilityChange);
    const removeBlur = secureAddEventListener(window, 'blur', handleBlur);
    const removeFocus = secureAddEventListener(window, 'focus', handleFocus);

    // Polling fallback: catches prototype overrides, suppressed events, and docked DevTools
    const integrityPoll = setInterval(() => {
      if (isSubmitted.current || !attemptIdRef.current) return;
      const now = Date.now();

      const tamperReasons = detectTampering();
      if (tamperReasons.length > 0 && now - lastTamperReport > 5000) {
        lastTamperReport = now;
        reportSecurityEvent('TAMPER_DETECTED', { reasons: tamperReasons });
      }

      if (isDevToolsOpen() && now - lastDevtoolsReport > 10000) {
        lastDevtoolsReport = now;
        reportSecurityEvent('DEVTOOLS_OPEN', {
          outerW: window.outerWidth,
          innerW: window.innerWidth,
          outerH: window.outerHeight,
          innerH: window.innerHeight,
        });
      }

      if (getRealHidden() || !getRealHasFocus()) {
        outOfFocusSeconds += 1;
        if (outOfFocusSeconds === 2) {
          reportSecurityEvent('TAB_SWITCH', { trigger: 'focus_poll' });
        }
      } else {
        outOfFocusSeconds = 0;
      }
    }, 1000);

    return () => {
      removeVis();
      removeBlur();
      removeFocus();
      clearInterval(integrityPoll);
      if (visibilityTimer.current) clearTimeout(visibilityTimer.current);
      if (blurTimer.current) clearTimeout(blurTimer.current);
    };
  }, [reportSecurityEvent]);

  // Strict Fullscreen monitoring (blocking overlay, never auto-dismissed)
  useEffect(() => {
    const handleFullscreenChange = () => {
      if (getRealFullscreenElement()) {
        if (fullscreenTimer.current) {
          clearTimeout(fullscreenTimer.current);
          fullscreenTimer.current = null;
        }
        setFullscreenBlocked(false);
      } else if (!isSubmitted.current) {
        if (fullscreenTimer.current) clearTimeout(fullscreenTimer.current);
        fullscreenTimer.current = setTimeout(() => {
          if (!getRealFullscreenElement() && !isSubmitted.current) {
            setFullscreenBlocked(true);
            reportSecurityEvent('FULLSCREEN_EXIT', { trigger: 'fullscreen_change' });
          }
        }, 250);
      }
    };

    const removeFs = secureAddEventListener(document, 'fullscreenchange', handleFullscreenChange);
    return () => {
      removeFs();
      if (fullscreenTimer.current) clearTimeout(fullscreenTimer.current);
    };
  }, [reportSecurityEvent]);

  // Multiple-tab detection via BroadcastChannel + localStorage
  useEffect(() => {
    if (!attemptId) return;
    const tabId = `${Date.now()}_${Math.random().toString(36).slice(2)}`;
    const channelName = `debug_contest_tab_${attemptId}`;
    const storageKey = `debug_contest_active_${attemptId}`;
    let channel: BroadcastChannel | null = null;

    localStorage.setItem(storageKey, tabId);

    if (typeof BroadcastChannel !== 'undefined') {
      channel = new BroadcastChannel(channelName);
      channel.postMessage({ type: 'TAB_OPEN', tabId });
      channel.onmessage = (ev) => {
        if (ev.data?.tabId && ev.data.tabId !== tabId && !isSubmitted.current) {
          if (ev.data.type === 'TAB_OPEN') {
            channel?.postMessage({ type: 'TAB_ACK', tabId });
          }
          setSecurityBlocked('Multiple contest tabs detected. Close the other tab and reload this window.');
          reportSecurityEvent('MULTIPLE_TABS', { trigger: 'broadcast_channel' });
        }
      };
    }

    const handleStorage = (e: StorageEvent) => {
      if (e.key === storageKey && e.newValue && e.newValue !== tabId && !isSubmitted.current) {
        setSecurityBlocked('Multiple contest tabs detected. Close the other tab and reload this window.');
        reportSecurityEvent('MULTIPLE_TABS', { trigger: 'local_storage' });
      }
    };
    const removeStorage = secureAddEventListener(window, 'storage', handleStorage as EventListener);

    return () => {
      removeStorage();
      channel?.close();
      if (localStorage.getItem(storageKey) === tabId) {
        localStorage.removeItem(storageKey);
      }
    };
  }, [attemptId, reportSecurityEvent]);

  // Comprehensive keyboard shortcut monitoring & blocking
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (isSubmitted.current) return;

      const key = e.key;
      const lowerKey = key.toLowerCase();
      const isCtrlOrCmd = e.ctrlKey || e.metaKey;

      // 1. Block Modern Windows/Linux/Mac Copy: Ctrl + C / Cmd + C
      // 2. Block Linux Terminal Copy: Ctrl + Shift + C
      if (isCtrlOrCmd && lowerKey === 'c') {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        wipeClipboard();
        reportSecurityEvent('COPY_ATTEMPT', { shortcut: e.shiftKey ? 'Ctrl+Shift+C' : 'Ctrl+C' });
        return;
      }

      // 3. Block Classic / IBM Legacy Copy: Ctrl + Insert
      if (isCtrlOrCmd && (key === 'Insert' || e.keyCode === 45)) {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        wipeClipboard();
        reportSecurityEvent('COPY_ATTEMPT', { shortcut: 'Ctrl+Insert' });
        return;
      }

      // 4. Block Modern Cut: Ctrl + X / Cmd + X
      if (isCtrlOrCmd && lowerKey === 'x') {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        wipeClipboard();
        reportSecurityEvent('CUT_ATTEMPT', { shortcut: 'Ctrl+X' });
        return;
      }

      // 5. Block Classic / IBM Legacy Cut: Shift + Delete
      if (e.shiftKey && (key === 'Delete' || e.keyCode === 46)) {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        wipeClipboard();
        reportSecurityEvent('CUT_ATTEMPT', { shortcut: 'Shift+Delete' });
        return;
      }

      // 6. Block Modern Paste: Ctrl + V / Cmd + V
      // 7. Block Linux / Plain Text Paste: Ctrl + Shift + V / Cmd + Opt + Shift + V
      if (isCtrlOrCmd && lowerKey === 'v') {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        reportSecurityEvent('PASTE_ATTEMPT', { shortcut: e.shiftKey ? 'Ctrl+Shift+V' : 'Ctrl+V' });
        return;
      }

      // 8. Block Classic / IBM Legacy Paste: Shift + Insert
      if (e.shiftKey && (key === 'Insert' || e.keyCode === 45)) {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        reportSecurityEvent('PASTE_ATTEMPT', { shortcut: 'Shift+Insert' });
        return;
      }

      // 9. Block Windows Key + V (Clipboard History)
      if ((e.metaKey || key === 'Meta' || key === 'OS') && lowerKey === 'v') {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        wipeClipboard();
        reportSecurityEvent('PASTE_ATTEMPT', { shortcut: 'Win+V' });
        return;
      }

      // 10. Block AI Assistant Extensions:
      // - Monica AI: Ctrl + J, Cmd + J, Alt + J
      // - Merlin / Sider: Ctrl + M, Cmd + M, Alt + M
      if ((isCtrlOrCmd && lowerKey === 'j') || (e.altKey && lowerKey === 'j')) {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        reportSecurityEvent('AI_SHORTCUT_ATTEMPT', { shortcut: e.altKey ? 'Alt+J' : 'Ctrl+J' });
        return;
      }
      if ((isCtrlOrCmd && lowerKey === 'm') || (e.altKey && lowerKey === 'm')) {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        reportSecurityEvent('AI_SHORTCUT_ATTEMPT', { shortcut: e.altKey ? 'Alt+M' : 'Ctrl+M' });
        return;
      }

      // 11. Block Print: Ctrl + P / Cmd + P
      if (isCtrlOrCmd && lowerKey === 'p') {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        reportSecurityEvent('PRINT_ATTEMPT', { key: 'Ctrl+P' });
        return;
      }

      // 12. Block DevTools shortcuts: F12, Ctrl+Shift+I, Ctrl+Shift+J, Ctrl+Shift+C, Ctrl+U
      if (key === 'F12') {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        reportSecurityEvent('DEVTOOLS_SHORTCUT', { key: 'F12' });
        return;
      }
      if (isCtrlOrCmd && e.shiftKey && ['i', 'j', 'c'].includes(lowerKey)) {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        reportSecurityEvent('DEVTOOLS_SHORTCUT', { key: `Ctrl+Shift+${key.toUpperCase()}` });
        return;
      }
      if (isCtrlOrCmd && lowerKey === 'u') {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        reportSecurityEvent('DEVTOOLS_SHORTCUT', { key: 'Ctrl+U' });
        return;
      }
      if (isCtrlOrCmd && lowerKey === 's') {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        return;
      }

      // 13. PrintScreen detection
      if (key === 'PrintScreen') {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        reportSecurityEvent('PRINTSCREEN_ATTEMPT', { key: 'PrintScreen' });
      }
    };

    return secureAddEventListener(window, 'keydown', handleKeyDown as EventListener, true);
  }, [reportSecurityEvent, wipeClipboard]);

  // Block copy/cut/paste/contextmenu/drag events everywhere (including editor)
  useEffect(() => {
    const handleCopyCut = (e: ClipboardEvent) => {
      if (isSubmitted.current) return;
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      if (e.clipboardData) {
        e.clipboardData.setData('text/plain', '');
      }
      wipeClipboard();
      reportSecurityEvent(e.type === 'cut' ? 'CUT_ATTEMPT' : 'COPY_ATTEMPT');
    };

    const handlePaste = (e: ClipboardEvent) => {
      if (isSubmitted.current) return;
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      reportSecurityEvent('PASTE_ATTEMPT');
    };

    const handleContextMenu = (e: MouseEvent) => {
      if (isSubmitted.current) return;
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      reportSecurityEvent('CONTEXT_MENU_ATTEMPT');
    };

    const handleDragDrop = (e: DragEvent) => {
      if (isSubmitted.current) return;
      e.preventDefault();
      e.stopPropagation();
    };

    const handleSelectStart = (e: Event) => {
      if (isSubmitted.current) return;
      // Allow selection inside Monaco Editor so students can highlight their code to edit/backspace
      const el = e.target as Element | null;
      if (el && (el.closest('.monaco-editor') || el.closest('[class*="monaco"]'))) {
        return;
      }
      // Outside the editor, prevent text selection completely
      e.preventDefault();
    };

    const cleanups = [
      secureAddEventListener(document, 'copy', handleCopyCut as EventListener, true),
      secureAddEventListener(document, 'cut', handleCopyCut as EventListener, true),
      secureAddEventListener(document, 'paste', handlePaste as EventListener, true),
      secureAddEventListener(document, 'beforecopy', handleCopyCut as EventListener, true),
      secureAddEventListener(document, 'beforecut', handleCopyCut as EventListener, true),
      secureAddEventListener(document, 'beforepaste', handlePaste as EventListener, true),
      secureAddEventListener(document, 'contextmenu', handleContextMenu as EventListener, true),
      secureAddEventListener(document, 'dragstart', handleDragDrop as EventListener, true),
      secureAddEventListener(document, 'dragover', handleDragDrop as EventListener, true),
      secureAddEventListener(document, 'drop', handleDragDrop as EventListener, true),
      secureAddEventListener(document, 'selectstart', handleSelectStart as EventListener, true),
    ];

    return () => {
      cleanups.forEach(fn => fn());
    };
  }, [reportSecurityEvent, wipeClipboard]);

  // Anti-Extension Shield: Detect and remove injected AI extension elements
  useEffect(() => {
    const AI_EXTENSION_SELECTORS = [
      'monica',
      'sider',
      'merlin',
      'harpa',
      'chathub',
      'ai-sidebar',
      'ai-copilot',
    ];

    const checkAndPurgeNode = (node: Node) => {
      if (!(node instanceof HTMLElement)) return;

      const tag = node.tagName.toLowerCase();
      const id = (node.id || '').toLowerCase();
      const cls = (node.className && typeof node.className === 'string' ? node.className : '').toLowerCase();

      const isAIExtension = AI_EXTENSION_SELECTORS.some(
        name => tag.includes(name) || id.includes(name) || cls.includes(name)
      );

      if (isAIExtension) {
        try {
          node.remove();
        } catch {
          node.style.display = 'none';
          node.style.visibility = 'hidden';
          node.style.pointerEvents = 'none';
        }
        reportSecurityEvent('AI_SHORTCUT_ATTEMPT', { detail: `Extension element blocked: ${id || tag}` });
      }
    };

    // Scan initial DOM
    document.querySelectorAll('*').forEach(el => checkAndPurgeNode(el));

    const observer = new MutationObserver((mutations) => {
      if (isSubmitted.current) return;
      for (const mutation of mutations) {
        mutation.addedNodes.forEach(node => checkAndPurgeNode(node));
      }
    });

    observer.observe(document.body, { childList: true, subtree: true });

    return () => {
      observer.disconnect();
    };
  }, [reportSecurityEvent]);

  // ============================================================
  // Autosave
  // ============================================================

  const triggerAutosave = useCallback(
    (questionId: string, code: string, retryCount = 0) => {
      if (autosaveTimer.current) clearTimeout(autosaveTimer.current);
      autosaveTimer.current = setTimeout(async () => {
        if (isSubmitted.current || !attemptId) return;
        setSaveStatus('saving');
        try {
          await answerApi.saveCode(questionId, attemptId, code);
          setSaveStatus('saved');
          setAnswerStatuses(prev => ({
            ...prev,
            [questionId]: prev[questionId] === 'NOT_VISITED' ? 'SAVED' : prev[questionId] === 'CHECKED' ? 'CHECKED' : 'SAVED',
          }));
        } catch {
          setSaveStatus('error');
          // Retry failed save up to 2 times with backoff
          if (retryCount < 2 && !isSubmitted.current) {
            setTimeout(() => {
              triggerAutosave(questionId, code, retryCount + 1);
            }, 2000);
          }
        }
      }, retryCount > 0 ? 0 : 1500); // 1.5s debounce, immediate on retry
    },
    [attemptId]
  );

  // Periodic autosave every 60 seconds
  useEffect(() => {
    const periodicTimer = setInterval(() => {
      const q = questions[currentIndex];
      if (q && codes[q.id] && !isSubmitted.current && attemptId) {
        const isModified = codes[q.id].trim() !== (q.starter_code || '').trim();
        const isChecked = answerStatuses[q.id] === 'CHECKED';
        if (isModified || isChecked) {
          answerApi.saveCode(q.id, attemptId, codes[q.id]).catch(() => {});
        }
      }
    }, 60000);

    return () => clearInterval(periodicTimer);
  }, [questions, currentIndex, codes, answerStatuses, attemptId]);

  // Save code for current question on question change
  const handleQuestionChange = async (newIndex: number) => {
    if (newIndex === currentIndex) return;

    // Save current code immediately ONLY if modified or checked
    const currentQ = questions[currentIndex];
    if (currentQ && codes[currentQ.id] !== undefined && !isSubmitted.current) {
      const currentCode = codes[currentQ.id];
      const isModified = currentCode.trim() !== (currentQ.starter_code || '').trim();
      const isChecked = answerStatuses[currentQ.id] === 'CHECKED';

      if (isModified || isChecked) {
        try {
          await answerApi.saveCode(currentQ.id, attemptId, currentCode);
          setAnswerStatuses(prev => ({
            ...prev,
            [currentQ.id]: isChecked ? 'CHECKED' : 'SAVED',
          }));
        } catch {}
      }
    }

    setCurrentIndex(newIndex);
    setCheckResult(null);
  };

  const handleCodeChange = (newCode: string | undefined) => {
    const q = questions[currentIndex];
    if (!q || isSubmitted.current) return;
    const code = newCode ?? '';
    setCodes(prev => ({ ...prev, [q.id]: code }));
    setSaveStatus('idle');

    const isModified = code.trim() !== (q.starter_code || '').trim();
    const isChecked = answerStatuses[q.id] === 'CHECKED';

    if (isModified || isChecked) {
      triggerAutosave(q.id, code);
    } else {
      setAnswerStatuses(prev => ({
        ...prev,
        [q.id]: 'VISITED',
      }));
    }
  };

  // ============================================================
  // Check Code
  // ============================================================

  const handleCheckCode = async () => {
    const q = questions[currentIndex];
    if (!q || checking || isSubmitted.current) return;

    setChecking(true);
    setCheckResult(null);

    try {
      const resp = await answerApi.checkCode(q.id, attemptId, codes[q.id] || '');
      const result: CheckResult = resp.data;
      setCheckResult({
        compilationError: result.compilationError,
        safeMessage: result.compilationError ? 'Compiled with error' : 'Compiled without error',
      });
      setAnswerStatuses(prev => ({ ...prev, [q.id]: 'CHECKED' }));
    } catch (err: any) {
      setCheckResult({
        compilationError: true,
        safeMessage: err?.response?.data?.error || 'Judge service unavailable — could not check code',
      });
    } finally {
      setChecking(false);
    }
  };

  // ============================================================
  // Contest end (expiry or auto-submit)
  // ============================================================

  const handleContestEnd = async (reason: string) => {
    if (isSubmitted.current) return;
    isSubmitted.current = true;
    setContestExpired(true);
    setAttempt((prev: any) => ({ ...prev, status: 'AUTO_SUBMITTED' }));

    if (reason === 'VIOLATION_LIMIT') {
      setSecurityWarning({
        count: 4,
        message: 'Maximum security violations exceeded. Your contest is being submitted automatically.',
        autoSubmitted: true,
      });
    }

    // Save all codes before redirect
    for (const q of questions) {
      try {
        await answerApi.saveCode(q.id, attemptId, codes[q.id] || '');
      } catch {}
    }

    setTimeout(() => {
      sessionStorage.removeItem('attempt_id');
      navigate('/home', { replace: true });
    }, 4000);
  };

  // ============================================================
  // Final Submit
  // ============================================================

  const handleSubmitConfirm = async () => {
    if (isSubmitted.current || submitting) return;
    setSubmitting(true);

    // Save only modified or checked codes first
    for (const q of questions) {
      const code = codes[q.id];
      const isModified = code && code.trim() !== (q.starter_code || '').trim();
      const isChecked = answerStatuses[q.id] === 'CHECKED';
      if (isModified || isChecked) {
        try {
          await answerApi.saveCode(q.id, attemptId, code || '');
        } catch {}
      }
    }

    try {
      await contestApi.submit(attemptId);
      isSubmitted.current = true;
      setShowSubmitModal(false);
      sessionStorage.removeItem('attempt_id');
      navigate('/home', { replace: true });
    } catch (err: any) {
      if (err.message.includes('already submitted')) {
        sessionStorage.removeItem('attempt_id');
        navigate('/home', { replace: true });
      } else {
        setSubmitting(false);
        setShowSubmitModal(false);
        alert('Submission failed: ' + err.message);
      }
    }
  };

  // ============================================================
  // Render
  // ============================================================

  if (loading) {
    return (
      <div className="page-center">
        <p className="loading-text">Loading contest...</p>
      </div>
    );
  }

  if (!attempt || questions.length === 0) {
    return (
      <div className="page-center">
        <div className="text-center">
          <p className="text-muted mb-4">No contest data found.</p>
          <button className="btn btn-primary" onClick={() => navigate('/home')}>
            Go to Home
          </button>
        </div>
      </div>
    );
  }

  const currentQ = questions[currentIndex];
  const answeredCount = questions.filter(q => {
    const code = codes[q.id];
    const isChecked = answerStatuses[q.id] === 'CHECKED';
    const isSaved = answerStatuses[q.id] === 'SAVED';
    const isModified = Boolean(code && code.trim() !== (q.starter_code || '').trim());
    return isChecked || (isSaved && isModified) || isModified;
  }).length;

  return (
    <div style={{ userSelect: 'none' }}>
      {/* ---- TOP BAR ---- */}
      <div className="topbar">
        <span className="topbar__title">Debugging Contest</span>
        <div className="topbar__center">
          {attempt?.expires_at && (
            <Timer
              expiresAt={attempt.expires_at}
              onExpire={() => handleContestEnd('TIME_EXPIRED')}
            />
          )}
          <span style={{
            fontSize: 'var(--font-size-xs)',
            color: violationCount > 0 ? 'var(--color-danger)' : 'var(--color-text-muted)',
            fontWeight: violationCount > 0 ? 600 : 400,
          }}>
            Violations: {violationCount} / 3
          </span>
        </div>
        <div className="topbar__right">
          <button
            className="btn btn-danger btn-sm"
            onClick={() => !isSubmitted.current && setShowSubmitModal(true)}
            disabled={isSubmitted.current || submitting}
            id="submit-test-btn"
          >
            Submit Test
          </button>
        </div>
      </div>

      {/* ---- CONTEST LAYOUT ---- */}
      <div className="contest-layout">
        {/* Sidebar */}
        <div className="contest-sidebar">
          <div className="qnav__title">Questions</div>
          {questions.map((q, i) => {
            const rawStatus = answerStatuses[q.id] || 'NOT_VISITED';
            const code = codes[q.id];
            const isChecked = rawStatus === 'CHECKED';
            const isModified = Boolean(code && code.trim() !== (q.starter_code || '').trim());
            const isSaved = (rawStatus === 'SAVED' && isModified) || isModified;

            return (
              <div
                key={q.id}
                className={`qnav__item ${i === currentIndex ? 'qnav__item--active' : ''} ${isChecked ? 'qnav__item--checked' : isSaved ? 'qnav__item--saved' : ''}`}
                onClick={() => handleQuestionChange(i)}
                role="button"
                tabIndex={0}
                onKeyDown={e => e.key === 'Enter' && handleQuestionChange(i)}
                aria-label={`Question ${q.question_number}: ${q.title}`}
                id={`qnav-q${q.question_number}`}
              >
                <span className={`qnav__dot ${i === currentIndex ? 'qnav__dot--active' : isChecked ? 'qnav__dot--checked' : isSaved ? 'qnav__dot--saved' : ''}`} />
                <span style={{ fontSize: 'var(--font-size-xs)' }}>Q{q.question_number}</span>
                <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: 'var(--font-size-xs)' }}>
                  {q.title}
                </span>
              </div>
            );
          })}

          {/* Save status */}
          <div style={{ padding: 'var(--space-4)', marginTop: 'auto' }}>
            <div style={{ fontSize: 'var(--font-size-xs)', color: 'var(--color-text-muted)' }}>
              {saveStatus === 'saving' && '● Saving...'}
              {saveStatus === 'saved' && '● Saved'}
              {saveStatus === 'error' && <span style={{ color: 'var(--color-danger)' }}>● Save failed</span>}
            </div>
          </div>
        </div>

        {/* Main panel */}
        <div className="contest-main">
          <div className="qpanel">
            {/* Left side: Problem Description & Sample Cases (Scrollable Markdown) */}
            <div className="qpanel__statement-panel">
              <div className="qpanel__meta">
                <span className="qpanel__number">Question {currentQ.question_number} of {questions.length}</span>
                <span className="badge badge-info">{currentQ.language}</span>
                <span className="badge badge-neutral">{currentQ.points} pts</span>
                {answerStatuses[currentQ.id] === 'CHECKED' && (
                  <span className="badge badge-info">Checked</span>
                )}
                {answerStatuses[currentQ.id] === 'SAVED' && Boolean(codes[currentQ.id] && codes[currentQ.id].trim() !== (currentQ.starter_code || '').trim()) && (
                  <span className="badge badge-success">Saved</span>
                )}
              </div>
              <h2 className="qpanel__title">{currentQ.title}</h2>
              <div
                className="qpanel__description markdown-body"
                dangerouslySetInnerHTML={{ __html: marked.parse(currentQ.description || '') as string }}
              />
            </div>

            {/* Right side: Monaco Code Editor & Actions */}
            <div className="qpanel__code-panel">
              <div className="qpanel__editor-area">
                <Editor
                  height="100%"
                  language={MONACO_LANGUAGE[currentQ.language] || 'c'}
                  value={codes[currentQ.id] ?? ''}
                  onChange={handleCodeChange}
                  onMount={(editor, monaco) => {
                    // Override Monaco internal clipboard & AI commands
                    editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyC, () => {
                      wipeClipboard();
                      reportSecurityEvent('COPY_ATTEMPT');
                    });
                    editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyX, () => {
                      wipeClipboard();
                      reportSecurityEvent('CUT_ATTEMPT');
                    });
                    editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyV, () => {
                      reportSecurityEvent('PASTE_ATTEMPT');
                    });
                    editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyMod.Shift | monaco.KeyCode.KeyC, () => {
                      wipeClipboard();
                      reportSecurityEvent('COPY_ATTEMPT');
                    });
                    editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyMod.Shift | monaco.KeyCode.KeyV, () => {
                      reportSecurityEvent('PASTE_ATTEMPT');
                    });
                    editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyJ, () => {
                      reportSecurityEvent('AI_SHORTCUT_ATTEMPT', { key: 'Ctrl+J' });
                    });
                    editor.addCommand(monaco.KeyMod.Alt | monaco.KeyCode.KeyJ, () => {
                      reportSecurityEvent('AI_SHORTCUT_ATTEMPT', { key: 'Alt+J' });
                    });
                    editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyM, () => {
                      reportSecurityEvent('AI_SHORTCUT_ATTEMPT', { key: 'Ctrl+M' });
                    });
                    editor.addCommand(monaco.KeyMod.Alt | monaco.KeyCode.KeyM, () => {
                      reportSecurityEvent('AI_SHORTCUT_ATTEMPT', { key: 'Alt+M' });
                    });
                  }}
                  options={{
                    fontSize: 14,
                    minimap: { enabled: false },
                    scrollBeyondLastLine: false,
                    wordWrap: 'on',
                    automaticLayout: true,
                    tabSize: 4,
                    lineNumbers: 'on',
                    folding: true,
                    readOnly: isSubmitted.current || contestExpired,
                    contextmenu: false, // disable Monaco's right-click menu
                  }}
                  theme="light"
                />
              </div>

              {/* Action bar */}
              <div className="qpanel__actions">
                <div className="qpanel__status-bar">
                  {saveStatus === 'saving' && <span>Saving...</span>}
                  {saveStatus === 'saved' && <span style={{ color: 'var(--color-success)' }}>● Code saved</span>}
                  {saveStatus === 'error' && <span style={{ color: 'var(--color-danger)' }}>● Save failed — retry</span>}
                  {checkResult && (
                    <span className={`eval-result ${checkResult.compilationError ? 'eval-result--compile-error' : 'eval-result--success'}`}>
                      {checkResult.compilationError ? 'Compiled with error' : 'Compiled without error'}
                    </span>
                  )}
                </div>
                <div style={{ display: 'flex', gap: 'var(--space-3)', alignItems: 'center' }}>
                  {currentIndex > 0 && (
                    <button className="btn btn-secondary btn-sm" onClick={() => handleQuestionChange(currentIndex - 1)}>
                      ← Prev
                    </button>
                  )}
                  {currentIndex < questions.length - 1 && (
                    <button className="btn btn-secondary btn-sm" onClick={() => handleQuestionChange(currentIndex + 1)}>
                      Next →
                    </button>
                  )}
                  <button
                    className="btn btn-secondary"
                    onClick={handleCheckCode}
                    disabled={checking || isSubmitted.current || contestExpired}
                    id="check-code-btn"
                  >
                    {checking ? 'Checking...' : 'Check Code'}
                  </button>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* ---- SUBMIT MODAL ---- */}
      {showSubmitModal && (
        <div className="modal-overlay" role="dialog" aria-modal="true" aria-labelledby="submit-modal-title">
          <div className="modal">
            <h2 className="modal__title" id="submit-modal-title">Submit Contest?</h2>
            <div className="modal__body">
              <p>You cannot make any changes after submission.</p>
              <p style={{ marginTop: 'var(--space-3)' }}>
                <strong>Answered:</strong> {answeredCount} / {questions.length}
              </p>
              <p style={{ marginTop: 'var(--space-2)', color: 'var(--color-danger)', fontSize: 'var(--font-size-sm)' }}>
                This action cannot be undone.
              </p>
            </div>
            <div className="modal__actions">
              <button
                className="btn btn-secondary"
                onClick={() => setShowSubmitModal(false)}
                disabled={submitting}
              >
                Cancel
              </button>
              <button
                className="btn btn-danger"
                onClick={handleSubmitConfirm}
                disabled={submitting}
                id="confirm-submit-btn"
              >
                {submitting ? 'Submitting...' : 'Submit Test'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ---- SECURITY WARNING ---- */}
      {securityWarning && (
        <div className="security-overlay" role="alertdialog" aria-live="assertive">
          <div className={`security-modal ${securityWarning.autoSubmitted ? '' : 'security-modal--warning'}`}>
            <div className="security-modal__icon">
              {securityWarning.autoSubmitted ? '🔴' : '⚠️'}
            </div>
            <h2 className="security-modal__title">
              {securityWarning.autoSubmitted ? 'Contest Auto-Submitted' : 'Security Warning'}
            </h2>
            <div className="security-modal__count">
              {securityWarning.autoSubmitted ? 'SUBMITTED' : `${securityWarning.count} / 3`}
            </div>
            <p className="security-modal__message">
              {securityWarning.message}
            </p>
            {!securityWarning.autoSubmitted && (
              <button
                className="btn btn-primary"
                onClick={() => setSecurityWarning(null)}
                id="dismiss-warning-btn"
              >
                Return to Contest
              </button>
            )}
            {securityWarning.autoSubmitted && (
              <p className="text-sm text-muted">Redirecting to home page...</p>
            )}
          </div>
        </div>
      )}

      {/* ---- EXPIRED BANNER ---- */}
      {contestExpired && !securityWarning && (
        <div style={{
          position: 'fixed',
          top: 0,
          left: 0,
          right: 0,
          background: 'var(--color-danger)',
          color: '#fff',
          padding: 'var(--space-4)',
          textAlign: 'center',
          zIndex: 999,
          fontWeight: 600,
        }}>
          Contest time has expired. Your work is being saved and submitted automatically.
        </div>
      )}

      {/* ---- SECURITY / MULTI-TAB BLOCKING OVERLAY ---- */}
      {securityBlocked && !securityWarning && (
        <div className="security-overlay" role="alertdialog" aria-modal="true">
          <div className="security-modal">
            <div className="security-modal__icon">🛡️</div>
            <h2 className="security-modal__title">Contest Paused</h2>
            <p className="security-modal__message">{securityBlocked}</p>
          </div>
        </div>
      )}

      {/* ---- FULLSCREEN REQUIRED BLOCKING OVERLAY ---- */}
      {fullscreenBlocked && !getRealFullscreenElement() && !securityWarning && !securityBlocked && !contestExpired && (
        <div className="security-overlay" role="alertdialog" aria-modal="true">
          <div className="security-modal security-modal--warning">
            <div className="security-modal__icon">⛶</div>
            <h2 className="security-modal__title">Fullscreen Required</h2>
            <p className="security-modal__message">
              Fullscreen mode is mandatory during the contest. Please return to fullscreen to continue.
            </p>
            <button
              className="btn btn-primary"
              onClick={() => {
                if (document.documentElement.requestFullscreen) {
                  document.documentElement.requestFullscreen()
                    .then(() => setFullscreenBlocked(false))
                    .catch(() => {});
                }
              }}
              id="reenter-fullscreen-btn"
            >
              Enter Fullscreen
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
