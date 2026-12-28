import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { AppState } from 'react-native';

import { CachedCatalogService } from '../features/scan/cachedCatalogService';
import type { OcrRunResult } from '../features/ocr/ocrTypes';
import {
  ReconciledProductEvidence,
  reconcileLabelEvidence,
} from '../features/ocr/reconciliation';
import { liveKnowledgeModule } from '../knowledge';
import { CrashSweepResult } from '../storage/ocrTempStorage';
import { defaultOcrTempManager } from '../storage/ocrTempStorageFs';
import {
  DEFAULT_SCAN_HISTORY_LIMIT,
  defaultScanHistoryStore,
  mergeAndSortRecentScans,
  RecentScanRecord,
} from '../storage/sqliteScanHistory';
import { liveSyncModule } from '../sync';
import { ToastData, ToastTone } from '../ui/components';
import { BarcodeCaptureEvent, ScanSession } from './contracts';
import { ModuleRegistry } from './moduleRegistry';

export type RecentScanSummary = RecentScanRecord;

interface ScanSessionContextValue {
  session: ScanSession | null;
  setSession: (session: ScanSession | null) => void;
  captureLog: BarcodeCaptureEvent[];
  recordCapture: (event: BarcodeCaptureEvent) => void;
  recentScans: RecentScanSummary[];
  recordRecentScan: (item: RecentScanSummary) => void;
  clearRecentScans: () => Promise<void>;
  toast: ToastData | null;
  showToast: (tone: ToastTone, title: string, message: string, durationMs?: number) => void;
  dismissToast: () => void;
  isOfflineMode: boolean;
  setOfflineMode: (offline: boolean) => void;
  lastTempSweep: CrashSweepResult | null;
  /** Accepted offline-OCR evidence for the active scan (cleared when the scan changes). */
  ocrEvidence: OcrRunResult[];
  reconciledEvidence: ReconciledProductEvidence | null;
  addOcrEvidence: (result: OcrRunResult) => void;
  clearOcrEvidence: () => void;
  /** True while the OCR capture modal owns the camera (other camera previews must unmount). */
  ocrCaptureActive: boolean;
  setOcrCaptureActive: (active: boolean) => void;
  /** Hidden developer tools mode (unlocked via 7 taps on version in Settings, resets on restart). */
  devModeEnabled: boolean;
  setDevModeEnabled: (enabled: boolean) => void;
}

const ScanSessionContext = createContext<ScanSessionContextValue | undefined>(undefined);

export function ScanSessionProvider({ children }: { children: React.ReactNode }) {
  const [session, setSessionState] = useState<ScanSession | null>(null);
  const [captureLog, setCaptureLog] = useState<BarcodeCaptureEvent[]>([]);
  const [recentScans, setRecentScans] = useState<RecentScanSummary[]>([]);
  const [toast, setToast] = useState<ToastData | null>(null);
  const [isOfflineMode, setIsOfflineModeState] = useState<boolean>(false);
  const [lastTempSweep, setLastTempSweep] = useState<CrashSweepResult | null>(null);
  const [ocrEvidence, setOcrEvidence] = useState<OcrRunResult[]>([]);
  const [ocrCaptureActive, setOcrCaptureActive] = useState(false);
  const [devModeEnabled, setDevModeEnabled] = useState(false);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const activeScanIdRef = useRef<string | null>(null);
  const historyClearedRef = useRef(false);

  const dismissToast = useCallback(() => {
    if (toastTimerRef.current) {
      clearTimeout(toastTimerRef.current);
      toastTimerRef.current = null;
    }
    setToast(null);
  }, []);

  const showToast = useCallback(
    (tone: ToastTone, title: string, message: string, durationMs = 2800) => {
      if (toastTimerRef.current) {
        clearTimeout(toastTimerRef.current);
      }
      setToast({ id: Date.now(), tone, title, message });
      toastTimerRef.current = setTimeout(() => {
        setToast(null);
        toastTimerRef.current = null;
      }, durationMs);
    },
    [],
  );

  useEffect(() => {
    let active = true;

    defaultScanHistoryStore
      .listRecentScans(DEFAULT_SCAN_HISTORY_LIMIT)
      .then((persisted) => {
        if (!active || historyClearedRef.current || persisted.length === 0) {
          return;
        }
        setRecentScans((prev) =>
          mergeAndSortRecentScans([...prev, ...persisted], DEFAULT_SCAN_HISTORY_LIMIT),
        );
      })
      .catch(() => {
        // Ignore scan history hydration error and keep in-memory state
      });

    // SCAN-03: Sweep orphaned temporary OCR captures left over from a prior crash/restart
    defaultOcrTempManager
      .sweepCrashOrphans({ activeScanId: null })
      .then((res) => setLastTempSweep(res))
      .catch(() => {
        // Ignore temp storage sweep failure if cache dir is not initialized yet
      });

    liveKnowledgeModule.syncLatestRelease().catch(() => {
      // Offline / unsigned backend -> safely keep bundled verified package
    });
    liveSyncModule.refreshDeviceStatus().catch(() => {
      // Ignore sync status refresh error when running without local SQLite
    });

    const appStateSub = AppState.addEventListener('change', (nextState) => {
      if (nextState === 'active') {
        liveKnowledgeModule.syncLatestRelease().catch(() => {
          // Offline / transient network failure -> keep active package untouched
        });
      }
    });

    return () => {
      active = false;
      appStateSub.remove();
      if (toastTimerRef.current) {
        clearTimeout(toastTimerRef.current);
      }
    };
  }, []);

  const setSession = useCallback((next: ScanSession | null) => {
    const prevScanId = activeScanIdRef.current;
    const nextScanId = next?.scan_id ?? null;
    if (prevScanId && prevScanId !== nextScanId) {
      defaultOcrTempManager.cleanupScanSession(prevScanId).catch(() => {});
    }
    if (prevScanId !== nextScanId) {
      setOcrEvidence([]);
    }
    activeScanIdRef.current = nextScanId;
    setSessionState(next);
  }, []);

  const addOcrEvidence = useCallback((result: OcrRunResult) => {
    setOcrEvidence((prev) => {
      const regions = new Set(result.regions.filter((r) => r.usable).map((r) => r.region));
      if (regions.size === 0) {
        return [...prev, result];
      }
      const kept = prev.filter(
        (p) => !p.regions.some((r) => r.usable && regions.has(r.region)),
      );
      return [...kept, result];
    });
  }, []);

  const clearOcrEvidence = useCallback(() => {
    setOcrEvidence([]);
  }, []);

  const recordCapture = useCallback((event: BarcodeCaptureEvent) => {
    setCaptureLog((prev) => [event, ...prev].slice(0, 15));
  }, []);

  const recordRecentScan = useCallback((item: RecentScanSummary) => {
    historyClearedRef.current = false;
    setRecentScans((prev) =>
      mergeAndSortRecentScans([item, ...prev], DEFAULT_SCAN_HISTORY_LIMIT),
    );
    defaultScanHistoryStore
      .upsertRecentScan(item, DEFAULT_SCAN_HISTORY_LIMIT)
      .catch(() => {
        // Ignore disk write failure cleanly
      });
  }, []);

  const clearRecentScans = useCallback(async () => {
    historyClearedRef.current = true;
    setRecentScans([]);
    try {
      await defaultScanHistoryStore.clearRecentScans();
    } catch {
      // Ignore disk clear error cleanly
    }
  }, []);

  const setOfflineMode = useCallback((offline: boolean) => {
    setIsOfflineModeState(offline);
    if (ModuleRegistry.catalog instanceof CachedCatalogService) {
      ModuleRegistry.catalog.setOnline(!offline);
    }
  }, []);

  const reconciledEvidence = useMemo<ReconciledProductEvidence | null>(() => {
    if (!session) return null;
    return reconcileLabelEvidence({
      scan_id: session.scan_id,
      lookup: session.lookup,
      ocrRuns: ocrEvidence,
    });
  }, [session, ocrEvidence]);

  const contextValue = useMemo<ScanSessionContextValue>(
    () => ({
      session,
      setSession,
      captureLog,
      recordCapture,
      recentScans,
      recordRecentScan,
      clearRecentScans,
      toast,
      showToast,
      dismissToast,
      isOfflineMode,
      setOfflineMode,
      lastTempSweep,
      ocrEvidence,
      reconciledEvidence,
      addOcrEvidence,
      clearOcrEvidence,
      ocrCaptureActive,
      setOcrCaptureActive,
      devModeEnabled,
      setDevModeEnabled,
    }),
    [
      session,
      setSession,
      captureLog,
      recordCapture,
      recentScans,
      recordRecentScan,
      clearRecentScans,
      toast,
      showToast,
      dismissToast,
      isOfflineMode,
      setOfflineMode,
      lastTempSweep,
      ocrEvidence,
      reconciledEvidence,
      addOcrEvidence,
      clearOcrEvidence,
      ocrCaptureActive,
      devModeEnabled,
    ],
  );

  return (
    <ScanSessionContext.Provider value={contextValue}>
      {children}
    </ScanSessionContext.Provider>
  );
}

export function useScanSession(): ScanSessionContextValue {
  const ctx = useContext(ScanSessionContext);
  if (!ctx) {
    throw new Error('useScanSession must be used inside ScanSessionProvider');
  }
  return ctx;
}
