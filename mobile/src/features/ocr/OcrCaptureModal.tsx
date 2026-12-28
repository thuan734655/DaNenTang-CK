import { Ionicons } from '@expo/vector-icons';
import { CameraView, useCameraPermissions } from 'expo-camera';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Image,
  Linking,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  Vibration,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { CatalogProductRecord } from '../../app/contracts';
import { useScanSession } from '../../app/ScanSessionContext';
import { defaultOcrTempManager } from '../../storage/ocrTempStorageFs';
import { PrimaryButton, SecondaryButton, StatusPill } from '../../ui/components';
import { COLORS, IoniconName, RADIUS, TABULAR_NUMS } from '../../ui/theme';
import { toUserFriendlyOcrError } from '../../ui/userFriendlyErrors';
import { ManualLabelEntryModal } from './ManualLabelEntryModal';
import { OnDeviceOcrOutcome, runOnDeviceOcr } from './onnxOcrEngine';
import { REGION_LABELS_VI } from './ocrThresholds';
import { OcrRegionKind, OcrRunResult } from './ocrTypes';

interface RegionGuide {
  label: string;
  short: string;
  icon: IoniconName;
  tip: string;
}

const REGION_GUIDES: Record<OcrRegionKind, RegionGuide> = {
  nutrition: {
    label: 'Bảng dinh dưỡng',
    short: 'Dinh dưỡng',
    icon: 'nutrition-outline',
    tip: 'Đặt cả bảng “Thông tin dinh dưỡng” vào khung, giữ máy cách 15–25 cm.',
  },
  allergens: {
    label: 'Cảnh báo dị nguyên',
    short: 'Dị nguyên',
    icon: 'warning-outline',
    tip: 'Đưa dòng “Có chứa / Có thể chứa …” vào khung, tránh ánh đèn phản chiếu.',
  },
  ingredients: {
    label: 'Bảng thành phần',
    short: 'Thành phần',
    icon: 'list-outline',
    tip: 'Đặt đoạn “Thành phần …” nằm gọn trong khung và chữ nằm ngang.',
  },
};

const FIELD_LABELS: Record<string, string> = {
  energy_kcal: 'Năng lượng',
  sodium_mg: 'Natri',
  salt_g: 'Muối (tách riêng Natri)',
  carbohydrate_g: 'Carbohydrate',
  total_sugars_g: 'Đường tổng số',
  protein_g: 'Chất đạm',
  fat_g: 'Chất béo',
  saturated_fat_g: 'Chất béo bão hòa',
  potassium_mg: 'Kali',
  phosphorus_mg: 'Phốt pho',
  allergen_declaration: 'Khai báo dị nguyên',
  ingredients_text: 'Thành phần',
  nutrition_panel: 'Bảng dinh dưỡng',
};

type Phase = 'camera' | 'processing' | 'review';

export interface OcrCaptureModalProps {
  visible: boolean;
  scanId: string;
  initialRegion?: OcrRegionKind;
  /** Regions requested by capturePlanner so tabs can mark recommended targets. */
  recommendedRegions?: OcrRegionKind[];
  /** Revision of the matched catalog record (`label_revision`) for SCAN-04 repair guard. */
  labelRevision?: number;
  /** Product ID hint when bound to a known catalog record (`product_id_hint`). */
  productIdHint?: string;
  /** Product name shown in the header for context, when known. */
  productLabel?: string | null;
  /** Optional product snapshot used to pre-fill manual label editing. */
  initialProduct?: CatalogProductRecord | null;
  onClose: () => void;
  /** Called when the user confirms an OCR result (usable or glare/needs-retake evidence). */
  onAccept: (result: OcrRunResult) => void;
}

function formatSeconds(ms: number): string {
  return `${(ms / 1000).toFixed(1).replace('.', ',')} giây`;
}

function pickPictureSize(sizes: string[]): string | undefined {
  let best: { s: string; px: number } | null = null;
  for (const s of sizes) {
    const m = s.match(/^(\d+)x(\d+)$/);
    if (!m) continue;
    const px = Number(m[1]) * Number(m[2]);
    // JPEG decoding is pure JS: stay between ~1.2 and ~2.2 megapixels for speed + legibility.
    if (px < 1_200_000 || px > 2_300_000) continue;
    if (!best || px > best.px) best = { s, px };
  }
  return best?.s;
}

export function OcrCaptureModal({
  visible,
  scanId,
  initialRegion = 'nutrition',
  recommendedRegions = [],
  labelRevision = 1,
  productIdHint,
  productLabel,
  initialProduct,
  onClose,
  onAccept,
}: OcrCaptureModalProps) {
  const insets = useSafeAreaInsets();
  const [permission, requestPermission] = useCameraPermissions();
  const cameraRef = useRef<CameraView | null>(null);
  const [region, setRegion] = useState<OcrRegionKind>(initialRegion);
  const [phase, setPhase] = useState<Phase>('camera');
  const [torchOn, setTorchOn] = useState(false);
  const [cameraReady, setCameraReady] = useState(false);
  const [pictureSize, setPictureSize] = useState<string | undefined>(undefined);
  const [outcome, setOutcome] = useState<OnDeviceOcrOutcome | null>(null);
  const [privateUri, setPrivateUri] = useState<string | null>(null);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [showRawText, setShowRawText] = useState(false);
  const [manualModalVisible, setManualModalVisible] = useState(false);
  const busyRef = useRef(false);
  const { setOcrCaptureActive, devModeEnabled } = useScanSession();
  const [cameraGate, setCameraGate] = useState(false);

  // Only one camera preview may be live: tell other screens to release theirs, and give the
  // native camera a moment to be released before this modal binds it. Only manage the flag when
  // visible is true so closed modals on other mounted tabs never overwrite an open modal's flag.
  useEffect(() => {
    if (!visible) {
      setCameraGate(false);
      return undefined;
    }
    setOcrCaptureActive(true);
    const t = setTimeout(() => setCameraGate(true), 450);
    return () => {
      clearTimeout(t);
      setCameraGate(false);
      setOcrCaptureActive(false);
    };
  }, [visible, setOcrCaptureActive]);

  useEffect(() => {
    if (phase !== 'camera') {
      setCameraReady(false);
    }
  }, [phase]);

  useEffect(() => {
    if (visible) {
      setRegion(initialRegion);
      setPhase('camera');
      setOutcome(null);
      setPrivateUri(null);
      setErrorText(null);
      setShowRawText(false);
      setManualModalVisible(false);
      setTorchOn(false);
    }
  }, [visible, initialRegion]);

  const handleCameraReady = useCallback(async () => {
    setCameraReady(true);
    try {
      const sizes = await cameraRef.current?.getAvailablePictureSizesAsync?.();
      if (sizes && sizes.length > 0) {
        setPictureSize(pickPictureSize(sizes));
      }
    } catch {
      // Picture size selection is best-effort (Android only).
    }
  }, []);

  const handleCapture = useCallback(async () => {
    if (busyRef.current || !cameraRef.current) return;
    busyRef.current = true;
    setErrorText(null);
    try {
      const photo = await cameraRef.current.takePictureAsync({
        quality: 0.7,
        exif: false,
        skipProcessing: false,
        shutterSound: false,
      });
      Vibration.vibrate(35);
      setPhase('processing');
      const imageId = `${region}-${Date.now()}`;
      // Captures never touch the public gallery: copy into the app-private temp area, then
      // delete the camera cache original.
      const staged = await defaultOcrTempManager.stageCapture({
        scanId,
        imageId,
        sourceUri: photo.uri,
        deleteSourceAfterCopy: true,
      });
      setPrivateUri(staged.privateImageUri);
      const result = await runOnDeviceOcr({
        scan_id: scanId,
        image_id: imageId,
        image_uri: staged.privateImageUri,
        requested_regions: [region],
        label_revision: labelRevision,
        product_id_hint: productIdHint,
      });
      setOutcome(result);
      setPhase('review');
    } catch (error) {
      setErrorText(toUserFriendlyOcrError(error));
      setPhase('camera');
    } finally {
      busyRef.current = false;
    }
  }, [region, scanId, labelRevision, productIdHint]);

  const regionObs = useMemo(
    () => outcome?.result.regions.find((r) => r.region === region) ?? null,
    [outcome, region],
  );
  const regionFields = useMemo(
    () =>
      outcome
        ? outcome.result.fields.filter((f) =>
            region === 'nutrition'
              ? f.kind === 'nutrient'
              : region === 'allergens'
                ? f.kind === 'allergen'
                : f.kind === 'ingredient',
          )
        : [],
    [outcome, region],
  );

  const guide = REGION_GUIDES[region];

  const renderCamera = () => {
    if (!permission) {
      return (
        <View style={styles.centerFill}>
          <ActivityIndicator color={COLORS.accentBright} />
        </View>
      );
    }
    if (!permission.granted) {
      return (
        <View style={styles.centerFill}>
          <View style={styles.permIcon}>
            <Ionicons name="camera" size={30} color={COLORS.accentBright} />
          </View>
          <Text style={styles.permTitle}>Cần quyền camera để chụp nhãn</Text>
          <Text style={styles.permDesc}>
            Ảnh chỉ được xử lý ngay trên điện thoại và tự xóa khi bạn kết thúc lượt quét.
          </Text>
          {permission.canAskAgain ? (
            <PrimaryButton label="Cấp quyền camera" icon="checkmark-circle" onPress={requestPermission} />
          ) : (
            <PrimaryButton label="Mở Cài đặt" icon="settings-outline" onPress={() => Linking.openSettings()} />
          )}
        </View>
      );
    }
    return (
      <View style={styles.cameraStage}>
        <View style={styles.cameraFrame}>
          {cameraGate ? (
            <CameraView
              ref={cameraRef}
              style={StyleSheet.absoluteFill}
              facing="back"
              enableTorch={torchOn}
              pictureSize={pictureSize}
              onCameraReady={handleCameraReady}
            />
          ) : null}
          <View style={styles.reticle} pointerEvents="none">
            <View style={[styles.corner, styles.cTL]} />
            <View style={[styles.corner, styles.cTR]} />
            <View style={[styles.corner, styles.cBL]} />
            <View style={[styles.corner, styles.cBR]} />
          </View>
          <View style={styles.reticleLabelWrap} pointerEvents="none">
            <View style={styles.reticleLabel}>
              <Ionicons name={guide.icon} size={14} color="#FFFFFF" />
              <Text style={styles.reticleLabelText}>{guide.label}</Text>
            </View>
          </View>
        </View>
        <Text style={styles.tipText}>{guide.tip}</Text>
        {errorText ? (
          <View style={styles.errorBox}>
            <Ionicons name="alert-circle" size={18} color={COLORS.dangerText} />
            <Text style={styles.errorText}>{errorText}</Text>
          </View>
        ) : null}
      </View>
    );
  };

  const renderProcessing = () => (
    <View style={styles.centerFill}>
      <ActivityIndicator size="large" color={COLORS.accentBright} />
      <Text style={styles.procTitle}>Đang đọc nhãn ngay trên máy…</Text>
      <Text style={styles.permDesc}>
        Không cần mạng. Ảnh không được lưu vào thư viện và sẽ tự xóa khi kết thúc lượt quét.
      </Text>
    </View>
  );

  const renderReview = () => {
    if (!outcome || !regionObs) return null;
    const usable = regionObs.usable;
    return (
      <ScrollView
        style={styles.reviewScroll}
        contentContainerStyle={styles.reviewContent}
        showsVerticalScrollIndicator={false}
      >
        <View style={styles.reviewTop}>
          {privateUri ? <Image source={{ uri: privateUri }} style={styles.thumb} /> : null}
          <View style={{ flex: 1, gap: 6 }}>
            <Text style={styles.reviewTitle}>{REGION_LABELS_VI[region]}</Text>
            {usable ? (
              <StatusPill
                compact
                icon="checkmark-circle"
                label="Đọc rõ · Có thể dùng"
                bg={COLORS.successBg}
                border={COLORS.successBorder}
                textColor={COLORS.successText}
              />
            ) : (
              <StatusPill
                compact
                icon="camera-reverse-outline"
                label="Cần chụp lại vùng này"
                bg={COLORS.warningBg}
                border={COLORS.warningBorder}
                textColor={COLORS.warningText}
              />
            )}
          </View>
        </View>

        {!usable ? (
          <View style={styles.retakeBox}>
            <Ionicons name="information-circle" size={20} color={COLORS.warningText} />
            <Text style={styles.retakeText}>
              {regionObs.retake_reason ?? 'Chưa đọc rõ vùng này, vui lòng chụp lại.'}
            </Text>
          </View>
        ) : (
          <>
            {regionFields.length > 0 ? (
              <View style={styles.fieldWrap}>
                {regionFields.map((f, idx) => {
                  const needsCheck = f.status === 'needs_verification' || f.unit === null;
                  const unitUnclear = f.value !== null && f.unit === null && f.kind === 'nutrient';
                  return (
                    <View
                      key={`${f.field_key}-${idx}`}
                      style={[styles.fieldChip, needsCheck && f.kind === 'nutrient' && styles.fieldChipWarn]}
                    >
                      <View style={styles.fieldChipHead}>
                        <Text style={styles.fieldLabel}>{FIELD_LABELS[f.field_key] ?? f.field_key}</Text>
                        {needsCheck && f.kind === 'nutrient' ? (
                          <View style={styles.fieldWarnBadge}>
                            <Text style={styles.fieldWarnBadgeText}>
                              {unitUnclear ? 'Cần kiểm tra đơn vị' : 'Cần đối chiếu'}
                            </Text>
                          </View>
                        ) : null}
                      </View>
                      <Text style={[styles.fieldValue, TABULAR_NUMS]} numberOfLines={3}>
                        {f.value !== null
                          ? `${f.value.replace('.', ',')}${f.unit ? ` ${f.unit}` : ' (chưa rõ đơn vị)'}`
                          : f.raw_text || 'Chưa đọc được'}
                      </Text>
                    </View>
                  );
                })}
              </View>
            ) : null}
            <Pressable
              onPress={() => setShowRawText((v) => !v)}
              style={styles.rawTextToggle}
            >
              <Text style={styles.rawTextToggleLabel}>
                {showRawText ? 'Ẩn toàn bộ chữ đọc từ ảnh ▴' : 'Xem toàn bộ chữ đọc từ ảnh ▾'}
              </Text>
            </Pressable>
            {showRawText ? (
              <View style={styles.textBox}>
                <Text style={styles.textBoxLabel}>Chữ nhận diện từ ảnh</Text>
                {regionObs.lines.map((l, idx) => (
                  <Text key={idx} style={styles.textLine}>
                    {l.text}
                  </Text>
                ))}
              </View>
            ) : null}
          </>
        )}

        <Text style={styles.footMeta}>
          {devModeEnabled
            ? `Xử lý trong ${formatSeconds(outcome.timings.totalMs)} · độ tin cậy ${Math.round(regionObs.confidence * 100)}%`
            : 'Đã xử lý ngay trên điện thoại · ảnh sẽ tự xóa sau khi xem xong'}
        </Text>

        <View style={styles.reviewActions}>
          {usable ? (
            <PrimaryButton
              label="Dùng kết quả này"
              icon="checkmark-circle-outline"
              onPress={() => {
                onAccept(outcome.result);
                onClose();
              }}
            />
          ) : null}
          <SecondaryButton
            label="Chụp lại"
            icon="camera-outline"
            onPress={() => {
              setOutcome(null);
              setPhase('camera');
            }}
          />
          <SecondaryButton
            label="Sửa / Nhập thông số bằng tay"
            icon="create-outline"
            onPress={() => setManualModalVisible(true)}
          />
        </View>
      </ScrollView>
    );
  };

  return (
    <Modal visible={visible} animationType="slide" onRequestClose={onClose} statusBarTranslucent>
      <View style={[styles.root, { paddingTop: Math.max(insets.top, 12) }]}>
        <View style={styles.topBar}>
          <Pressable
            onPress={onClose}
            style={styles.iconBtn}
            accessibilityLabel="Đóng"
            hitSlop={8}
          >
            <Ionicons name="close" size={22} color="#FFFFFF" />
          </Pressable>
          <View style={{ flex: 1 }}>
            <Text style={styles.topTitle}>Chụp nhãn bao bì</Text>
            {productLabel ? (
              <Text style={styles.topSub} numberOfLines={1}>
                {productLabel}
              </Text>
            ) : null}
          </View>
          {phase === 'camera' && permission?.granted ? (
            <Pressable
              onPress={() => setTorchOn((v) => !v)}
              style={[styles.iconBtn, torchOn && styles.iconBtnActive]}
              accessibilityLabel="Bật hoặc tắt đèn flash"
            >
              <Ionicons
                name={torchOn ? 'flash' : 'flash-off-outline'}
                size={20}
                color={torchOn ? '#FEF08A' : '#FFFFFF'}
              />
            </Pressable>
          ) : null}
        </View>

        {phase !== 'processing' ? (
          <View style={styles.chipRow}>
            {(['nutrition', 'allergens', 'ingredients'] as OcrRegionKind[]).map((r) => {
              const active = r === region;
              const isRecommended = recommendedRegions.includes(r);
              return (
                <Pressable
                  key={r}
                  onPress={() => {
                    setRegion(r);
                    if (phase === 'review') {
                      setOutcome(null);
                      setPhase('camera');
                    }
                  }}
                  style={[styles.chip, active && styles.chipActive]}
                >
                  <Ionicons
                    name={REGION_GUIDES[r].icon}
                    size={13.5}
                    color={active ? '#063B36' : '#CBD5E1'}
                  />
                  <Text style={[styles.chipText, active && styles.chipTextActive]}>
                    {REGION_GUIDES[r].short}
                  </Text>
                  {isRecommended ? (
                    <View
                      style={[
                        styles.recommendedDot,
                        active && styles.recommendedDotActive,
                      ]}
                    />
                  ) : null}
                </Pressable>
              );
            })}
          </View>
        ) : null}

        <View style={styles.body}>
          {phase === 'camera' ? renderCamera() : phase === 'processing' ? renderProcessing() : renderReview()}
        </View>

        {phase === 'camera' && permission?.granted ? (
          <View style={[styles.shutterBar, { paddingBottom: Math.max(insets.bottom, 14) + 4 }]}>
            <Pressable
              onPress={handleCapture}
              disabled={!cameraReady}
              style={({ pressed }) => [
                styles.shutterOuter,
                !cameraReady && { opacity: 0.45 },
                pressed && { transform: [{ scale: 0.96 }] },
              ]}
              accessibilityLabel="Chụp ảnh vùng nhãn"
            >
              <View style={styles.shutterInner} />
            </Pressable>
            <Text style={styles.shutterHint}>Chạm để chụp nhãn bao bì</Text>
            <Pressable
              onPress={() => setManualModalVisible(true)}
              style={({ pressed }) => [styles.manualEntryLink, pressed && { opacity: 0.78 }]}
            >
              <Ionicons name="create-outline" size={15} color={COLORS.accentBright} />
              <Text style={styles.manualEntryLinkText}>
                Khó chụp hoặc chữ mờ? Nhập thông số nhãn bằng tay
              </Text>
            </Pressable>
          </View>
        ) : (
          <View style={{ height: Math.max(insets.bottom, 12) }} />
        )}
      </View>

      <ManualLabelEntryModal
        visible={manualModalVisible}
        scanId={scanId}
        labelRevision={labelRevision}
        productIdHint={productIdHint}
        initialProduct={initialProduct}
        initialFromOcr={outcome?.result ?? null}
        onClose={() => setManualModalVisible(false)}
        onAccept={(manualResult) => {
          onAccept(manualResult);
          onClose();
        }}
      />
    </Modal>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: COLORS.darkChrome },
  topBar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 16,
    paddingBottom: 10,
  },
  iconBtn: {
    width: 44,
    height: 44,
    borderRadius: 22,
    backgroundColor: 'rgba(255,255,255,0.12)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  iconBtnActive: { backgroundColor: 'rgba(250, 204, 21, 0.28)' },
  topTitle: { fontSize: 17, fontWeight: '800', color: '#FFFFFF' },
  topSub: { fontSize: 12.5, color: '#CBD5E1', marginTop: 1 },

  chipRow: { flexDirection: 'row', gap: 6, paddingHorizontal: 12, paddingBottom: 10 },
  chip: {
    flex: 1,
    position: 'relative',
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 4,
    minHeight: 42,
    paddingHorizontal: 6,
    borderRadius: RADIUS.pill,
    backgroundColor: 'rgba(255,255,255,0.1)',
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.14)',
  },
  chipActive: { backgroundColor: COLORS.accentBright, borderColor: COLORS.accentBright },
  chipText: { fontSize: 12, fontWeight: '700', color: '#E2E8F0' },
  chipTextActive: { color: '#063B36' },
  recommendedDot: {
    position: 'absolute',
    top: 4,
    right: 6,
    width: 6,
    height: 6,
    borderRadius: 3,
    backgroundColor: '#FBBF24',
  },
  recommendedDotActive: {
    backgroundColor: '#063B36',
  },

  body: { flex: 1 },
  centerFill: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 12,
    paddingHorizontal: 28,
  },
  permIcon: {
    width: 64,
    height: 64,
    borderRadius: 32,
    backgroundColor: 'rgba(45, 212, 191, 0.16)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  permTitle: { fontSize: 18, fontWeight: '800', color: '#FFFFFF', textAlign: 'center' },
  permDesc: { fontSize: 14, color: '#CBD5E1', textAlign: 'center', lineHeight: 21 },
  procTitle: { fontSize: 18, fontWeight: '800', color: '#FFFFFF', textAlign: 'center' },

  cameraStage: { flex: 1, paddingHorizontal: 16, gap: 10 },
  cameraFrame: {
    width: '100%',
    aspectRatio: 3 / 4,
    maxHeight: '100%',
    alignSelf: 'center',
    borderRadius: RADIUS.lg,
    overflow: 'hidden',
    backgroundColor: '#000',
  },
  // Must mirror GUIDED_FRAME_BOX_RATIO in ocrEngineCore.ts (x 5-95 %, y 18-82 %).
  reticle: {
    position: 'absolute',
    left: '5%',
    right: '5%',
    top: '18%',
    bottom: '18%',
  },
  corner: { position: 'absolute', width: 28, height: 28, borderColor: COLORS.accentBright },
  cTL: { top: 0, left: 0, borderTopWidth: 4, borderLeftWidth: 4, borderTopLeftRadius: 10 },
  cTR: { top: 0, right: 0, borderTopWidth: 4, borderRightWidth: 4, borderTopRightRadius: 10 },
  cBL: { bottom: 0, left: 0, borderBottomWidth: 4, borderLeftWidth: 4, borderBottomLeftRadius: 10 },
  cBR: { bottom: 0, right: 0, borderBottomWidth: 4, borderRightWidth: 4, borderBottomRightRadius: 10 },
  reticleLabelWrap: { position: 'absolute', left: 0, right: 0, top: 10, alignItems: 'center' },
  reticleLabel: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    backgroundColor: 'rgba(13, 25, 24, 0.72)',
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: RADIUS.pill,
  },
  reticleLabelText: { color: '#FFFFFF', fontSize: 13, fontWeight: '700' },
  tipText: { color: '#E2E8F0', fontSize: 14, lineHeight: 20, textAlign: 'center' },
  errorBox: {
    flexDirection: 'row',
    gap: 8,
    alignItems: 'center',
    backgroundColor: COLORS.dangerBg,
    borderRadius: RADIUS.md,
    padding: 10,
  },
  errorText: { flex: 1, color: COLORS.dangerText, fontSize: 13.5, fontWeight: '600' },

  shutterBar: { alignItems: 'center', gap: 8, paddingTop: 8 },
  shutterOuter: {
    width: 76,
    height: 76,
    borderRadius: 38,
    borderWidth: 4,
    borderColor: '#FFFFFF',
    alignItems: 'center',
    justifyContent: 'center',
  },
  shutterInner: { width: 58, height: 58, borderRadius: 29, backgroundColor: COLORS.accentBright },
  shutterHint: { color: '#CBD5E1', fontSize: 12.5 },

  reviewScroll: { flex: 1, backgroundColor: COLORS.canvas, borderTopLeftRadius: 22, borderTopRightRadius: 22 },
  reviewContent: { padding: 18, gap: 14, paddingBottom: 28 },
  reviewTop: { flexDirection: 'row', alignItems: 'center', gap: 14 },
  thumb: {
    width: 84,
    height: 84,
    borderRadius: RADIUS.md,
    backgroundColor: COLORS.mutedSurface,
    borderWidth: 1,
    borderColor: COLORS.borderStrong,
  },
  reviewTitle: { fontSize: 18, fontWeight: '800', color: COLORS.text },
  retakeBox: {
    flexDirection: 'row',
    gap: 10,
    alignItems: 'flex-start',
    backgroundColor: COLORS.warningBg,
    borderWidth: 1,
    borderColor: COLORS.warningBorder,
    borderRadius: RADIUS.md,
    padding: 12,
  },
  retakeText: { flex: 1, color: COLORS.warningText, fontSize: 14.5, lineHeight: 21, fontWeight: '600' },
  fieldWrap: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  fieldChip: {
    minWidth: '47%',
    flexGrow: 1,
    backgroundColor: '#FFFFFF',
    borderWidth: 1,
    borderColor: COLORS.border,
    borderRadius: RADIUS.md,
    paddingHorizontal: 12,
    paddingVertical: 9,
    gap: 3,
  },
  fieldChipWarn: {
    backgroundColor: COLORS.warningBg,
    borderColor: COLORS.warningBorder,
  },
  fieldChipHead: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 6,
    flexWrap: 'wrap',
  },
  fieldLabel: { fontSize: 12, color: COLORS.textMuted, fontWeight: '700' },
  fieldWarnBadge: {
    backgroundColor: '#FEF3C7',
    borderRadius: RADIUS.pill,
    paddingHorizontal: 7,
    paddingVertical: 2,
  },
  fieldWarnBadgeText: { fontSize: 10.5, fontWeight: '800', color: COLORS.warningText },
  fieldValue: { fontSize: 16.5, color: COLORS.text, fontWeight: '800' },
  textBox: {
    backgroundColor: '#FFFFFF',
    borderWidth: 1,
    borderColor: COLORS.border,
    borderRadius: RADIUS.md,
    padding: 12,
    gap: 4,
  },
  textBoxLabel: { fontSize: 12, color: COLORS.textMuted, fontWeight: '700', marginBottom: 2 },
  textLine: { fontSize: 14.5, color: COLORS.text, lineHeight: 21 },
  rawTextToggle: { alignSelf: 'flex-start', paddingVertical: 4 },
  rawTextToggleLabel: { fontSize: 13.5, fontWeight: '700', color: COLORS.primaryDark },
  footMeta: { fontSize: 12.5, color: COLORS.textMuted, textAlign: 'center' },
  reviewActions: { gap: 10 },
  manualEntryLink: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    paddingHorizontal: 14,
    paddingVertical: 8,
    marginTop: 4,
    borderRadius: RADIUS.pill,
    backgroundColor: 'rgba(255,255,255,0.1)',
  },
  manualEntryLinkText: {
    fontSize: 12.5,
    fontWeight: '700',
    color: COLORS.accentBright,
  },
});
