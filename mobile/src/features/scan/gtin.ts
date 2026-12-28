import { BarcodeSymbology, GtinNormalizationResult } from '../../app/contracts';

/**
 * Compute GS1 Modulo-10 check digit for any digit payload excluding check digit.
 * Weights alternate 3, 1 from right-most payload digit toward the left.
 */
export function computeGs1CheckDigit(digitsWithoutCheck: string): number {
  let sum = 0;
  for (let i = digitsWithoutCheck.length - 1, pos = 0; i >= 0; i -= 1, pos += 1) {
    const digit = Number(digitsWithoutCheck[i]);
    sum += digit * (pos % 2 === 0 ? 3 : 1);
  }
  return (10 - (sum % 10)) % 10;
}

export function isValidGs1CheckDigit(digits: string): boolean {
  if (!/^\d+$/.test(digits) || digits.length < 2) {
    return false;
  }
  const body = digits.slice(0, -1);
  const check = Number(digits.slice(-1));
  return computeGs1CheckDigit(body) === check;
}

export function isValidGtin14(value: string): boolean {
  return value.length === 14 && /^\d{14}$/.test(value) && isValidGs1CheckDigit(value);
}

/**
 * Expand an 8-digit UPC-E code [S, D1..D6, C] into a 12-digit UPC-A string.
 * Validates number system digit (0 or 1) and GS1 check digit on the expanded UPC-A.
 */
export function expandUpcEToUpcA(upce8: string): string | null {
  if (!/^\d{8}$/.test(upce8)) {
    return null;
  }
  const sys = upce8[0];
  if (sys !== '0' && sys !== '1') {
    return null;
  }
  const d1 = upce8[1];
  const d2 = upce8[2];
  const d3 = upce8[3];
  const d4 = upce8[4];
  const d5 = upce8[5];
  const d6 = upce8[6];
  const check = upce8[7];

  let body11: string;
  if (d6 === '0' || d6 === '1' || d6 === '2') {
    body11 = `${sys}${d1}${d2}${d6}0000${d3}${d4}${d5}`;
  } else if (d6 === '3') {
    body11 = `${sys}${d1}${d2}${d3}00000${d4}${d5}`;
  } else if (d6 === '4') {
    body11 = `${sys}${d1}${d2}${d3}${d4}00000${d5}`;
  } else {
    body11 = `${sys}${d1}${d2}${d3}${d4}${d5}0000${d6}`;
  }

  const upcA = `${body11}${check}`;
  return isValidGs1CheckDigit(upcA) ? upcA : null;
}

function mapCameraType(rawType: string): BarcodeSymbology | 'unknown' {
  const t = rawType.trim().toLowerCase();
  if (t === 'ean13' || t === 'ean-13' || t === 'org.gs1.ean-13') {
    return 'ean13';
  }
  if (t === 'ean8' || t === 'ean-8' || t === 'org.gs1.ean-8') {
    return 'ean8';
  }
  if (t === 'upc_a' || t === 'upca' || t === 'upc-a' || t === 'org.gs1.upc-a') {
    return 'upc_a';
  }
  if (t === 'upc_e' || t === 'upce' || t === 'upc-e' || t === 'org.gs1.upc-e') {
    return 'upc_e';
  }
  if (t === 'gtin14' || t === 'gtin-14' || t === 'itf14' || t === 'itf-14') {
    return 'gtin14';
  }
  if (t === 'manual') {
    return 'manual';
  }
  return 'unknown';
}

export interface NormalizeBarcodeInput {
  rawData: string;
  rawType?: string;
  explicit8DigitSymbology?: 'ean8' | 'upc_e';
}

/**
 * Normalize camera or manual barcode into 14-digit ASCII GTIN-14 string.
 * Implements §10 integration contract v1:
 * - Preserves GTIN as ASCII string (never coerced to JS number).
 * - Expands UPC-E using symbology before check-digit validation and zero-padding.
 * - Flags manual 8-digit entry without explicit symbology for user confirmation.
 */
export function normalizeBarcode(input: NormalizeBarcodeInput): GtinNormalizationResult {
  const cleaned = input.rawData.trim().replace(/[\s-]+/g, '');
  const rawType = input.rawType ?? 'manual';
  const mapped = mapCameraType(rawType);

  if (!cleaned) {
    return {
      valid: false,
      rawData: input.rawData,
      rawType,
      normalizedSymbology: mapped,
      gtin14: null,
      ambiguousSymbology: false,
      errorCode: 'EMPTY_CODE',
      errorMessage: 'Vui lòng nhập hoặc quét mã vạch.',
    };
  }

  if (!/^\d+$/.test(cleaned)) {
    return {
      valid: false,
      rawData: input.rawData,
      rawType,
      normalizedSymbology: mapped,
      gtin14: null,
      ambiguousSymbology: false,
      errorCode: 'NON_DIGIT_CHARACTERS',
      errorMessage: 'Mã GTIN chỉ được chứa chữ số ASCII.',
    };
  }

  // Handle 8-digit codes (EAN-8 vs UPC-E)
  if (cleaned.length === 8) {
    const resolved8 =
      mapped === 'ean8' || mapped === 'upc_e'
        ? mapped
        : input.explicit8DigitSymbology;

    if (!resolved8) {
      return {
        valid: false,
        rawData: input.rawData,
        rawType,
        normalizedSymbology: 'manual',
        gtin14: null,
        ambiguousSymbology: true,
        errorCode: 'AMBIGUOUS_8_DIGIT_MANUAL',
        errorMessage: 'Mã 8 chữ số nhập tay cần chọn loại mã EAN-8 hoặc UPC-E.',
      };
    }

    if (resolved8 === 'upc_e') {
      if (cleaned[0] !== '0' && cleaned[0] !== '1') {
        return {
          valid: false,
          rawData: input.rawData,
          rawType,
          normalizedSymbology: 'upc_e',
          gtin14: null,
          ambiguousSymbology: false,
          errorCode: 'INVALID_UPCE_SYSTEM_DIGIT',
          errorMessage: 'Mã UPC-E hợp lệ phải bắt đầu bằng 0 hoặc 1.',
        };
      }
      const upcA = expandUpcEToUpcA(cleaned);
      if (!upcA) {
        return {
          valid: false,
          rawData: input.rawData,
          rawType,
          normalizedSymbology: 'upc_e',
          gtin14: null,
          expandedUpcA: null,
          ambiguousSymbology: false,
          errorCode: 'INVALID_CHECKSUM',
          errorMessage: 'Sai chữ số kiểm tra UPC-E.',
        };
      }
      return {
        valid: true,
        rawData: cleaned,
        rawType,
        normalizedSymbology: 'upc_e',
        expandedUpcA: upcA,
        gtin14: upcA.padStart(14, '0'),
        ambiguousSymbology: false,
      };
    }

    if (!isValidGs1CheckDigit(cleaned)) {
      return {
        valid: false,
        rawData: input.rawData,
        rawType,
        normalizedSymbology: 'ean8',
        gtin14: null,
        ambiguousSymbology: false,
        errorCode: 'INVALID_CHECKSUM',
        errorMessage: 'Sai chữ số kiểm tra EAN-8.',
      };
    }
    return {
      valid: true,
      rawData: cleaned,
      rawType,
      normalizedSymbology: 'ean8',
      gtin14: cleaned.padStart(14, '0'),
      ambiguousSymbology: false,
    };
  }

  if (cleaned.length === 12 || cleaned.length === 13 || cleaned.length === 14) {
    const inferred: BarcodeSymbology =
      cleaned.length === 12
        ? 'upc_a'
        : cleaned.length === 13
          ? 'ean13'
          : mapped === 'manual'
            ? 'manual'
            : 'gtin14';

    if (!isValidGs1CheckDigit(cleaned)) {
      return {
        valid: false,
        rawData: input.rawData,
        rawType,
        normalizedSymbology: mapped === 'unknown' ? inferred : mapped,
        gtin14: null,
        ambiguousSymbology: false,
        errorCode: 'INVALID_CHECKSUM',
        errorMessage: 'Mã vạch sai chữ số kiểm tra GS1.',
      };
    }

    return {
      valid: true,
      rawData: cleaned,
      rawType,
      normalizedSymbology: mapped === 'unknown' ? inferred : mapped,
      gtin14: cleaned.padStart(14, '0'),
      ambiguousSymbology: false,
    };
  }

  return {
    valid: false,
    rawData: input.rawData,
    rawType,
    normalizedSymbology: mapped,
    gtin14: null,
    ambiguousSymbology: false,
    errorCode: 'UNSUPPORTED_LENGTH',
    errorMessage: `Độ dài mã (${cleaned.length} chữ số) không thuộc EAN-8, UPC-E, UPC-A, EAN-13 hoặc GTIN-14.`,
  };
}
