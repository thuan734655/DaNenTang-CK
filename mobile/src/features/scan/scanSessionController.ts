import {
  BarcodeCaptureEvent,
  CatalogLookupResponse,
  CatalogSearchCandidate,
  GtinNormalizationResult,
  ScanSession,
} from '../../app/contracts';
import { CatalogAdapter } from './catalogTypes';
import { normalizeBarcode } from './gtin';
import { VN_UNLISTED_OPTIONAL_NUTRIENTS } from '../ocr/capturePlanner';

export function isCompleteFoundLookup(lookup: CatalogLookupResponse | null): boolean {
  return Boolean(
    lookup &&
      lookup.status === 'found' &&
      lookup.product !== null &&
      lookup.missing_fields.every((field) => VN_UNLISTED_OPTIONAL_NUTRIENTS.has(field)),
  );
}

export interface ScanBarcodeInput {
  rawData: string;
  rawType: string;
  source: 'camera' | 'manual' | 'quick_fixture';
  platform?: string;
  explicit8DigitSymbology?: 'ean8' | 'upc_e';
  market?: string;
  bypassDedup?: boolean;
}

export type ScanTurnOutcome =
  | {
      kind: 'invalid_code';
      normalization: GtinNormalizationResult;
      captureEvent: BarcodeCaptureEvent;
      session: ScanSession | null;
      shouldNavigateToResults: false;
    }
  | {
      kind: 'deduplicated';
      normalization: GtinNormalizationResult;
      captureEvent: BarcodeCaptureEvent;
      session: ScanSession;
      shouldNavigateToResults: boolean;
    }
  | {
      kind: 'resolved';
      normalization: GtinNormalizationResult;
      captureEvent: BarcodeCaptureEvent;
      session: ScanSession;
      shouldNavigateToResults: boolean;
    };

export interface SelectCandidateOutcome {
  kind: 'resolved';
  session: ScanSession;
  shouldNavigateToResults: boolean;
}

export class ScanSessionController {
  private currentSession: ScanSession | null;
  private readonly catalog: CatalogAdapter;
  private readonly nowMs: () => number;
  private readonly generateScanId: () => string;

  constructor(options: {
    catalog: CatalogAdapter;
    initialSession?: ScanSession | null;
    nowMs?: () => number;
    generateScanId?: () => string;
  }) {
    this.catalog = options.catalog;
    this.currentSession = options.initialSession ?? null;
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.generateScanId =
      options.generateScanId ??
      (() => `scan-${this.nowMs()}-${Math.random().toString(36).slice(2, 7)}`);
  }

  getSession(): ScanSession | null {
    return this.currentSession;
  }

  setSession(session: ScanSession | null): void {
    this.currentSession = session;
  }

  resetSession(): void {
    this.currentSession = null;
  }

  async scanBarcode(input: ScanBarcodeInput): Promise<ScanTurnOutcome> {
    const market = input.market ?? 'VN';
    const platform = input.platform ?? 'unknown';
    const nowIso = new Date(this.nowMs()).toISOString();

    const normalization = normalizeBarcode({
      rawData: input.rawData,
      rawType: input.rawType,
      explicit8DigitSymbology: input.explicit8DigitSymbology,
    });

    const captureEvent: BarcodeCaptureEvent = {
      platform,
      source: input.source,
      rawType: input.rawType,
      rawData: input.rawData,
      gtin14: normalization.gtin14,
      validChecksum: normalization.valid,
      capturedAt: nowIso,
    };

    if (!normalization.valid || !normalization.gtin14) {
      return {
        kind: 'invalid_code',
        normalization,
        captureEvent,
        session: this.currentSession,
        shouldNavigateToResults: false,
      };
    }

    // TC-02: Repeated scans of the same code in one active turn do not create a duplicate
    // ScanSession or issue redundant API calls (unless recovering from network_error/ambiguous).
    const active = this.currentSession;
    if (
      !input.bypassDedup &&
      active &&
      active.gtin14 === normalization.gtin14 &&
      active.market === market &&
      active.lookup &&
      active.lookup.status !== 'network_error' &&
      active.lookup.status !== 'ambiguous'
    ) {
      const updated: ScanSession = {
        ...active,
        rawCode: normalization.rawData,
        rawType: normalization.rawType,
        duplicateCount: active.duplicateCount + 1,
        updatedAt: nowIso,
      };
      this.currentSession = updated;
      return {
        kind: 'deduplicated',
        normalization,
        captureEvent,
        session: updated,
        shouldNavigateToResults: isCompleteFoundLookup(updated.lookup),
      };
    }

    const lookup = await this.catalog.lookupByGtin14(normalization.gtin14, market);
    const created: ScanSession = {
      scan_id: this.generateScanId(),
      gtin14: normalization.gtin14,
      rawCode: normalization.rawData,
      rawType: normalization.rawType,
      market,
      normalizedSymbology: normalization.normalizedSymbology,
      inputSource: input.source,
      selectedProductId: lookup.product?.id ?? null,
      label_revision: lookup.label_version,
      evidence_revision: 1,
      duplicateCount: 0,
      lookup,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    this.currentSession = created;

    return {
      kind: 'resolved',
      normalization,
      captureEvent,
      session: created,
      shouldNavigateToResults: isCompleteFoundLookup(lookup),
    };
  }

  async selectCandidate(
    candidate: CatalogSearchCandidate,
    source: 'search' | 'disambiguation',
    market = 'VN',
  ): Promise<SelectCandidateOutcome> {
    const nowIso = new Date(this.nowMs()).toISOString();
    const rawLookup = await this.catalog.getProductById(candidate.id, market);
    const lookup: CatalogLookupResponse = {
      ...rawLookup,
      from_search_selection: source === 'search',
    };

    const gtin14 = lookup.product?.gtin14 ?? candidate.gtin14;
    const preserveScanId =
      source === 'disambiguation' &&
      this.currentSession &&
      this.currentSession.gtin14 === gtin14;

    const nextSession: ScanSession = {
      scan_id: preserveScanId
        ? this.currentSession!.scan_id
        : this.generateScanId(),
      gtin14,
      rawCode: lookup.product?.gtin13 ?? gtin14,
      rawType: 'gtin14',
      market,
      normalizedSymbology: 'gtin14',
      inputSource: source === 'search' ? 'search' : (this.currentSession?.inputSource ?? 'manual'),
      selectedProductId: candidate.id,
      label_revision: lookup.label_version,
      evidence_revision: preserveScanId
        ? this.currentSession!.evidence_revision + 1
        : 1,
      duplicateCount: 0,
      lookup,
      createdAt: preserveScanId ? this.currentSession!.createdAt : nowIso,
      updatedAt: nowIso,
    };
    this.currentSession = nextSession;

    return {
      kind: 'resolved',
      session: nextSession,
      shouldNavigateToResults: isCompleteFoundLookup(lookup),
    };
  }

  async retryCurrentLookup(): Promise<ScanTurnOutcome | null> {
    const active = this.currentSession;
    if (!active || !active.rawCode) {
      return null;
    }
    return this.scanBarcode({
      rawData: active.gtin14 ?? active.rawCode,
      rawType: active.gtin14 ? 'gtin14' : active.rawType,
      source: active.inputSource === 'search' ? 'manual' : active.inputSource,
      market: active.market,
      bypassDedup: true,
    });
  }
}
