import { OcrRegionKind, OcrRegionStatus } from './ocrTypes';

export interface RegionQualityThreshold {
  minConfidence: number;
  maxGlareRatio: number;
  minBlurVariance: number;
}

/**
 * Calibrated region-level quality gates for SCAN-03 Part 1:
 * Allergen and nutrition panels use stricter glare/confidence floors than ingredients
 * because a misread allergen or unit directly changes a safety verdict (NFR-02/03).
 */
export const OCR_QUALITY_THRESHOLDS: Record<OcrRegionKind, RegionQualityThreshold> = {
  allergens: {
    minConfidence: 0.78,
    maxGlareRatio: 0.25,
    minBlurVariance: 35,
  },
  nutrition: {
    minConfidence: 0.80,
    maxGlareRatio: 0.30,
    minBlurVariance: 35,
  },
  ingredients: {
    minConfidence: 0.70,
    maxGlareRatio: 0.35,
    minBlurVariance: 30,
  },
};

export const REGION_LABELS_VI: Record<OcrRegionKind, string> = {
  ingredients: 'Bảng thành phần',
  allergens: 'Cảnh báo dị nguyên',
  nutrition: 'Bảng giá trị dinh dưỡng',
};

export function buildRetakeReason(
  region: OcrRegionKind,
  status: Exclude<OcrRegionStatus, 'clear'>,
  detail?: string,
): string {
  const regionName = REGION_LABELS_VI[region];
  switch (status) {
    case 'glare_retake_required':
      return `${regionName} bị lóa sáng — hãy nghiêng nhẹ bao bì tránh ánh đèn rồi chụp lại.`;
    case 'occluded_retake_required':
      return `${regionName} bị che khuất hoặc trống — đảm bảo vùng chữ nằm trọn trong khung.`;
    case 'blur_retake_required':
      return `${regionName} bị mờ — giữ chắc tay ở khoảng cách 15–25 cm để lấy nét rõ.`;
    case 'low_confidence_retake_required':
      return `${regionName} có độ tin cậy nhận diện thấp (${detail ?? 'không rõ ký tự'}) — đề nghị chụp lại.`;
    case 'missing_region':
      return `Không phát hiện được ${regionName.toLowerCase()} trong ảnh chụp.`;
  }
}
