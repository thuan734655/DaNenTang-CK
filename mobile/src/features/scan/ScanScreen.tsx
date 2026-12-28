import { Ionicons } from '@expo/vector-icons';
import { BottomTabScreenProps } from '@react-navigation/bottom-tabs';
import { useFocusEffect, useIsFocused } from '@react-navigation/native';
import { BarcodeScanningResult, CameraView, useCameraPermissions } from 'expo-camera';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Image, Animated, Easing, Linking, Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, Vibration, View } from 'react-native';

import { RootTabParamList } from '../../app/AppNavigator';
import { APP_CONFIG } from '../../app/config';
import { CatalogLookupResponse, CatalogSearchCandidate } from '../../app/contracts';
import { ModuleRegistry } from '../../app/moduleRegistry';
import { useScanSession } from '../../app/ScanSessionContext';
import {
  PrimaryButton,
  ScreenHeader,
  SecondaryButton,
  StatusPill,
  SurfaceCard,
} from '../../ui/components';
import { resolveProductImage } from '../../ui/productImages';
import { formatDisplayBarcode, resolveCatalogBadgeToken } from '../../ui/formatters';
import { OcrCaptureModal } from '../ocr/OcrCaptureModal';
import {
  CATALOG_STATUS_TOKENS,
  COLORS,
  RADIUS,
  TABULAR_NUMS,
  cardShadow,
  floatingShadow,
} from '../../ui/theme';
import { CachedCatalogService } from './cachedCatalogService';
import { normalizeBarcode } from './gtin';
import { ScanSessionController } from './scanSessionController';

type Props = BottomTabScreenProps<RootTabParamList, 'Scan'>;
type InputTab = 'search' | 'manual';

function getCacheBadgeMeta(lookup: CatalogLookupResponse | null): {
  label: string;
  bg: string;
  border: string;
  text: string;
  icon: 'save-outline' | 'time-outline' | 'trash-outline';
} | null {
  if (!lookup) return null;
  if (lookup.cache_state === 'cache_valid' || lookup.cache_state === 'cache_revalidated') {
    return {
      label: 'Đã lưu trên máy',
      bg: COLORS.primarySoft,
      border: '#BCE3DC',
      text: COLORS.primaryDark,
      icon: 'save-outline',
    };
  }
  if (lookup.cache_state === 'cache_expired') {
    return {
      label: 'Thông tin cũ · Cần cập nhật',
      bg: COLORS.warningBg,
      border: COLORS.warningBorder,
      text: COLORS.warningText,
      icon: 'time-outline',
    };
  }
  if (lookup.cache_state === 'cache_invalidated' || lookup.cached_entry_invalidated) {
    return {
      label: 'Thông tin sản phẩm đã thay đổi',
      bg: COLORS.neutralBg,
      border: COLORS.neutralBorder,
      text: COLORS.neutralText,
      icon: 'trash-outline',
    };
  }
  return null;
}

export function ScanScreen({ navigation }: Props) {
  const isFocused = useIsFocused();
  const [permission, requestPermission] = useCameraPermissions();
  const {
    session,
    setSession,
    recordCapture,
    recentScans,
    recordRecentScan,
    clearRecentScans,
    showToast,
    dismissToast,
    isOfflineMode,
    ocrCaptureActive,
    addOcrEvidence,
  } = useScanSession();
  const [captureVisible, setCaptureVisible] = useState(false);

  const [scanningActive, setScanningActive] = useState(true);
  const [torchOn, setTorchOn] = useState(false);
  const [activeInputTab, setActiveInputTab] = useState<InputTab>('search');

  const [manualCode, setManualCode] = useState('');
  const [explicit8Type, setExplicit8Type] = useState<'ean8' | 'upc_e' | undefined>(undefined);
  const [need8BitChoice, setNeed8BitChoice] = useState(false);

  const [searchQuery, setSearchQuery] = useState('');
  const [searchResults, setSearchResults] = useState<CatalogSearchCandidate[]>([]);
  const [hasSearched, setHasSearched] = useState(false);
  const [searchNotice, setSearchNotice] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [busyLookup, setBusyLookup] = useState(false);

  const lastCameraCodeRef = useRef<string | null>(null);
  const lookupTokenRef = useRef(0);
  const scrollRef = useRef<ScrollView | null>(null);
  const laserAnim = useRef(new Animated.Value(0)).current;

  const controller = useMemo(
    () =>
      new ScanSessionController({
        catalog: ModuleRegistry.catalog,
        initialSession: session,
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [ModuleRegistry.catalog],
  );

  // Keep controller synchronized if another screen (e.g. Results) cleared the session
  useEffect(() => {
    controller.setSession(session);
    if (!session) {
      lastCameraCodeRef.current = null;
      setManualCode('');
      setErrorMessage(null);
      setNeed8BitChoice(false);
      setScanningActive(true);
    }
  }, [session, controller]);

  // Re-arm the camera immediately whenever the Scan tab gains focus after clearing/resetting
  useFocusEffect(
    useCallback(() => {
      if (!session) {
        lastCameraCodeRef.current = null;
        setScanningActive(true);
      }
    }, [session]),
  );

  useEffect(() => {
    if (!isFocused || !permission?.granted || !scanningActive) {
      laserAnim.setValue(0);
      return undefined;
    }
    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(laserAnim, {
          toValue: 1,
          duration: 1800,
          easing: Easing.inOut(Easing.ease),
          useNativeDriver: true,
        }),
        Animated.timing(laserAnim, {
          toValue: 0,
          duration: 1800,
          easing: Easing.inOut(Easing.ease),
          useNativeDriver: true,
        }),
      ]),
    );
    loop.start();
    return () => loop.stop();
  }, [isFocused, permission?.granted, scanningActive, laserAnim]);

  const handleNewScan = useCallback(() => {
    lastCameraCodeRef.current = null;
    controller.resetSession();
    setSession(null);
    setErrorMessage(null);
    setManualCode('');
    setExplicit8Type(undefined);
    setNeed8BitChoice(false);
    dismissToast();
    setScanningActive(true);
    scrollRef.current?.scrollTo({ y: 0, animated: true });
  }, [controller, setSession, dismissToast]);

  const presentLookupFeedback = useCallback(
    (
      lookup: CatalogLookupResponse,
      rawCode: string,
      isDuplicate: boolean,
      shouldNavigate: boolean,
    ) => {
      if (isDuplicate) {
        showToast(
          'info',
          'Đã giữ cùng 1 lượt quét',
          lookup.product?.name ?? `Mã ${rawCode}`,
        );
        if (shouldNavigate) {
          navigation.navigate('Results');
        }
        return;
      }

      if (lookup.status === 'found' && lookup.product) {
        if (!shouldNavigate) {
          const suffix =
            lookup.source_mode === 'cache' ? ' (Từ bộ nhớ máy)' : '';
          showToast('success', 'Đã quét thành công!', `${lookup.product.name}${suffix}`);
        }
      } else if (lookup.status === 'ambiguous') {
        showToast(
          'info',
          'Nhiều sản phẩm trùng mã',
          'Vui lòng chọn đúng loại sản phẩm bên dưới.',
        );
      } else if (lookup.status === 'needs_verification') {
        showToast(
          'warning',
          lookup.cache_state === 'cache_expired'
            ? 'Thông tin sản phẩm đã cũ'
            : 'Cần kiểm tra lại nhãn',
          lookup.product?.name ?? 'Nên kiểm tra lại thông tin mới nhất khi có mạng.',
        );
      } else if (lookup.status === 'network_error') {
        showToast(
          'danger',
          'Không có kết nối mạng',
          lookup.network_error?.message ?? 'Sản phẩm này chưa được lưu sẵn trên máy.',
        );
      } else {
        showToast(
          'info',
          lookup.cached_entry_invalidated
            ? 'Thông tin sản phẩm đã thay đổi'
            : 'Chưa có trong hệ thống',
          'Bạn có thể kiểm tra lại mã hoặc chụp nhãn bao bì ở bước tiếp theo.',
        );
      }

      if (shouldNavigate) {
        navigation.navigate('Results');
      }
    },
    [showToast, navigation],
  );

  const rememberProductScan = useCallback(
    (rawCode: string, gtin14: string | null | undefined, lookup: CatalogLookupResponse) => {
      if (!lookup.product) return;
      recordRecentScan({
        rawCode,
        displayCode: formatDisplayBarcode(rawCode, lookup.product.gtin13, gtin14 ?? undefined),
        name: lookup.product.name,
        brand: lookup.product.brand,
        pack: lookup.product.pack,
        imageKey: lookup.product.image_key ?? undefined,
        scannedAt: Date.now(),
      });
    },
    [recordRecentScan],
  );

  const runLookupWithNormalized = async (
    rawData: string,
    rawType: string,
    source: 'camera' | 'manual' | 'quick_fixture',
    sym8?: 'ean8' | 'upc_e',
    forceNavigateOnFound = false,
  ) => {
    const token = ++lookupTokenRef.current;
    setErrorMessage(null);
    setNeed8BitChoice(false);

    // Instant SWR fast-path: if the product already has a fresh local cache entry, show Results immediately
    // while revalidating ETag / withdrawal status in the background.
    if (ModuleRegistry.catalog instanceof CachedCatalogService && !isOfflineMode) {
      const norm = normalizeBarcode({
        rawData,
        rawType,
        explicit8DigitSymbology: sym8,
      });
      if (norm.valid && norm.gtin14) {
        try {
          const fastHit = await ModuleRegistry.catalog.peekFreshCache(
            norm.gtin14,
            APP_CONFIG.defaultMarket,
          );
          if (fastHit && lookupTokenRef.current === token) {
            const nowIso = new Date().toISOString();
            const fastSession = {
              scan_id: `scan-${Date.now()}-${token}`,
              gtin14: norm.gtin14,
              rawCode: norm.rawData,
              rawType,
              market: APP_CONFIG.defaultMarket,
              normalizedSymbology: norm.normalizedSymbology,
              inputSource: source,
              selectedProductId: fastHit.product?.id ?? null,
              label_revision: fastHit.label_version ?? fastHit.product?.revision ?? null,
              evidence_revision: 0,
              duplicateCount: 0,
              lookup: fastHit,
              createdAt: nowIso,
              updatedAt: nowIso,
            };
            recordCapture({
              platform: Platform.OS,
              source,
              rawType,
              rawData,
              gtin14: norm.gtin14,
              validChecksum: true,
              capturedAt: nowIso,
            });
            Vibration.vibrate(45);
            controller.setSession(fastSession);
            setSession(fastSession);
            rememberProductScan(fastSession.rawCode, fastSession.gtin14, fastHit);
            presentLookupFeedback(fastHit, fastSession.rawCode, false, true);

            ModuleRegistry.catalog
              .lookupByGtin14(norm.gtin14, APP_CONFIG.defaultMarket)
              .then((liveLookup) => {
                if (lookupTokenRef.current !== token) {
                  return;
                }
                const changed =
                  liveLookup.status === 'not_found' ||
                  Boolean(liveLookup.cached_entry_invalidated) ||
                  liveLookup.status !== fastHit.status ||
                  liveLookup.label_version !== fastHit.label_version ||
                  liveLookup.product?.revision !== fastHit.product?.revision;
                if (changed) {
                  const updatedSession = {
                    ...fastSession,
                    selectedProductId: liveLookup.product?.id ?? null,
                    label_revision:
                      liveLookup.label_version ?? liveLookup.product?.revision ?? null,
                    lookup: liveLookup,
                    updatedAt: new Date().toISOString(),
                  };
                  controller.setSession(updatedSession);
                  setSession(updatedSession);
                  rememberProductScan(updatedSession.rawCode, updatedSession.gtin14, liveLookup);
                }
              })
              .catch(() => {
                // Keep fresh cached session seamlessly when background check fails
              });
            return;
          }
        } catch {
          // Fall through to standard lookup flow
        }
      }
    }

    setBusyLookup(true);

    try {
      controller.setSession(session);
      const outcome = await controller.scanBarcode({
        rawData,
        rawType,
        source,
        platform: Platform.OS,
        explicit8DigitSymbology: sym8,
        market: APP_CONFIG.defaultMarket,
      });

      if (lookupTokenRef.current !== token) {
        return;
      }

      recordCapture(outcome.captureEvent);

      if (outcome.kind === 'invalid_code') {
        if (outcome.normalization.ambiguousSymbology) {
          setNeed8BitChoice(true);
        }
        const msg = outcome.normalization.errorMessage ?? 'Mã vạch không hợp lệ.';
        setErrorMessage(msg);
        showToast('danger', 'Mã vạch chưa hợp lệ', msg);
        return;
      }

      Vibration.vibrate(45);
      setSession(outcome.session);

      if (outcome.session.lookup) {
        rememberProductScan(outcome.session.rawCode, outcome.session.gtin14, outcome.session.lookup);
        const st = outcome.session.lookup.status;
        const canJumpStatus =
          st === 'found' || st === 'needs_verification' || st === 'not_found';
        const shouldNav =
          canJumpStatus &&
          (outcome.shouldNavigateToResults || forceNavigateOnFound || source === 'camera');
        presentLookupFeedback(
          outcome.session.lookup,
          outcome.session.rawCode,
          outcome.kind === 'deduplicated',
          shouldNav,
        );
      }
    } finally {
      setBusyLookup(false);
    }
  };

  const handleSelectCandidate = async (
    cand: CatalogSearchCandidate,
    source: 'search' | 'disambiguation',
  ) => {
    setErrorMessage(null);
    setBusyLookup(true);
    try {
      controller.setSession(session);
      const outcome = await controller.selectCandidate(
        cand,
        source,
        APP_CONFIG.defaultMarket,
      );
      Vibration.vibrate(40);
      setSession(outcome.session);
      if (outcome.session.lookup) {
        rememberProductScan(outcome.session.rawCode, outcome.session.gtin14, outcome.session.lookup);
        presentLookupFeedback(
          outcome.session.lookup,
          outcome.session.rawCode,
          false,
          outcome.shouldNavigateToResults || outcome.session.lookup.status === 'found',
        );
      }
    } finally {
      setBusyLookup(false);
    }
  };

  const handleRetryLookup = async () => {
    setErrorMessage(null);
    setBusyLookup(true);
    try {
      controller.setSession(session);
      const outcome = await controller.retryCurrentLookup();
      if (!outcome || outcome.kind === 'invalid_code') {
        return;
      }
      setSession(outcome.session);
      if (outcome.session.lookup) {
        rememberProductScan(outcome.session.rawCode, outcome.session.gtin14, outcome.session.lookup);
        presentLookupFeedback(
          outcome.session.lookup,
          outcome.session.rawCode,
          false,
          outcome.shouldNavigateToResults,
        );
      }
    } finally {
      setBusyLookup(false);
    }
  };

  const handleBarcodeScanned = async (result: BarcodeScanningResult) => {
    if (!scanningActive || busyLookup) {
      return;
    }
    const dedupKey = `${result.type}:${result.data}`;
    if (lastCameraCodeRef.current === dedupKey && session?.lookup?.status !== 'network_error') {
      return;
    }
    lastCameraCodeRef.current = dedupKey;
    setScanningActive(false);
    await runLookupWithNormalized(result.data, result.type, 'camera');
  };

  const handleManualSubmit = async () => {
    await runLookupWithNormalized(manualCode, 'manual', 'manual', explicit8Type, true);
  };

  const handleSearch = async () => {
    setErrorMessage(null);
    setSearchNotice(null);
    setHasSearched(true);

    if (ModuleRegistry.catalog instanceof CachedCatalogService) {
      const meta = await ModuleRegistry.catalog.searchWithMeta(
        searchQuery,
        APP_CONFIG.defaultMarket,
        5,
      );
      setSearchResults(meta.candidates);
      if (meta.source === 'cache') {
        setSearchNotice('Đang hiển thị kết quả từ các sản phẩm đã lưu trên máy.');
      } else if (meta.source === 'network_error') {
        setSearchNotice(
          meta.network_error?.message ?? 'Không thể tìm kiếm khi mất kết nối mạng.',
        );
      }
      return;
    }

    const hits = await ModuleRegistry.catalog.searchByName(
      searchQuery,
      APP_CONFIG.defaultMarket,
      5,
    );
    setSearchResults(hits);
  };

  const laserTranslateY = laserAnim.interpolate({
    inputRange: [0, 1],
    outputRange: [8, 112],
  });

  const activeLookup = session?.lookup ?? null;
  const activeStatusToken = activeLookup ? resolveCatalogBadgeToken(activeLookup) : null;
  const displayBarcode = session
    ? formatDisplayBarcode(session.rawCode, activeLookup?.product?.gtin13, session.gtin14)
    : '';
  const activeProductImage = useMemo(
    () => resolveProductImage(activeLookup?.product ?? null),
    [activeLookup?.product],
  );
  const cacheBadge = getCacheBadgeMeta(activeLookup);
  const isPostScanOverlay = permission?.granted && !scanningActive && !!session;

  return (
    <View style={styles.root}>
      <ScreenHeader
        showBrandMark
        title="NutriGuard AI"
        subtitle="Bảo vệ bữa ăn gia đình"
        rightSlot={
          isOfflineMode ? (
            <StatusPill
              compact
              icon="cloud-offline-outline"
              label="Ngoại tuyến"
              bg={COLORS.warningBg}
              border={COLORS.warningBorder}
              textColor={COLORS.warningText}
            />
          ) : undefined
        }
      />

      <ScrollView
        ref={scrollRef}
        style={styles.scroll}
        contentContainerStyle={styles.content}
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
      >
        {/* Hero Camera Viewfinder */}
        <View style={styles.viewfinderCard}>
          {!permission ? (
            <View style={styles.permissionFallback}>
              <Ionicons name="camera-outline" size={36} color={COLORS.accentBright} />
              <Text style={styles.permissionTitle}>Đang kiểm tra quyền camera...</Text>
            </View>
          ) : !permission.granted ? (
            <View style={styles.permissionFallback}>
              <View style={styles.permissionIconBadge}>
                <Ionicons name="camera" size={30} color={COLORS.accentBright} />
              </View>
              <Text style={styles.permissionTitle}>Cho phép camera để quét mã vạch</Text>
              <Text style={styles.permissionDesc}>
                Hình ảnh chỉ dùng trên điện thoại để đọc mã sản phẩm. Bạn vẫn có thể nhập số mã
                vạch hoặc tìm theo tên ở khung bên dưới.
              </Text>
              <View style={styles.permissionActions}>
                {permission.canAskAgain ? (
                  <Pressable
                    style={({ pressed }) => [styles.camPrimaryBtn, pressed && { opacity: 0.9 }]}
                    onPress={requestPermission}
                  >
                    <Ionicons name="checkmark-circle" size={19} color="#FFFFFF" />
                    <Text style={styles.camPrimaryBtnText}>Cấp quyền Camera</Text>
                  </Pressable>
                ) : null}
                <Pressable
                  style={({ pressed }) => [styles.camSecondaryBtn, pressed && { opacity: 0.85 }]}
                  onPress={() => Linking.openSettings()}
                >
                  <Ionicons name="settings-outline" size={17} color="#E2E8F0" />
                  <Text style={styles.camSecondaryBtnText}>Mở Cài đặt</Text>
                </Pressable>
              </View>
            </View>
          ) : (
            <View style={styles.cameraWrap}>
              {isFocused && !ocrCaptureActive ? (
                <CameraView
                  style={StyleSheet.absoluteFill}
                  facing="back"
                  enableTorch={torchOn}
                  barcodeScannerSettings={{
                    barcodeTypes: ['ean13', 'ean8', 'upc_a', 'upc_e'],
                  }}
                  onBarcodeScanned={isFocused && scanningActive ? handleBarcodeScanned : undefined}
                />
              ) : null}

              {/* Top Overlay Bar */}
              <View style={styles.overlayTop}>
                <View style={styles.livePill}>
                  <View
                    style={[
                      styles.liveDot,
                      { backgroundColor: scanningActive ? '#22C55E' : '#2DD4BF' },
                    ]}
                  />
                  <Text style={styles.livePillText}>
                    {scanningActive ? 'Đang tìm mã vạch...' : 'Đã quét xong'}
                  </Text>
                </View>

                <Pressable
                  style={[styles.iconGlassBtn, torchOn && styles.iconGlassBtnActive]}
                  onPress={() => setTorchOn((v) => !v)}
                  hitSlop={{ top: 6, bottom: 6, left: 6, right: 6 }}
                  accessibilityRole="button"
                  accessibilityLabel="Bật hoặc tắt đèn flash"
                  accessibilityState={{ selected: torchOn }}
                >
                  <Ionicons
                    name={torchOn ? 'flash' : 'flash-off-outline'}
                    size={19}
                    color={torchOn ? '#FEF08A' : '#FFFFFF'}
                  />
                </Pressable>
              </View>

              {/* Center Target or Post-Scan Confirmation */}
              {isPostScanOverlay ? (
                <View style={styles.postScanOverlay}>
                  <View
                    style={[
                      styles.postScanCheckCircle,
                      activeLookup?.status === 'network_error' && {
                        backgroundColor: COLORS.danger,
                      },
                    ]}
                  >
                    <Ionicons
                      name={
                        activeLookup?.status === 'network_error'
                          ? 'cloud-offline-outline'
                          : 'checkmark'
                      }
                      size={28}
                      color="#FFFFFF"
                    />
                  </View>
                  <Text style={styles.postScanTitle}>
                    {activeLookup?.status === 'network_error'
                      ? 'Mất kết nối khi tra mã'
                      : 'Đã quét thành công'}
                  </Text>
                  <Text style={styles.postScanSubtitle} numberOfLines={2}>
                    {activeLookup?.product?.name ?? `Mã ${session.rawCode}`}
                  </Text>
                  <Pressable
                    style={({ pressed }) => [styles.rescanHeroBtn, pressed && { opacity: 0.9 }]}
                    onPress={handleNewScan}
                  >
                    <Ionicons name="refresh" size={17} color="#FFFFFF" />
                    <Text style={styles.rescanHeroBtnText}>Quét mã mới</Text>
                  </Pressable>
                </View>
              ) : (
                <>
                  <View style={styles.targetCenter}>
                    <View style={styles.reticleBox}>
                      <View style={[styles.corner, styles.cornerTL]} />
                      <View style={[styles.corner, styles.cornerTR]} />
                      <View style={[styles.corner, styles.cornerBL]} />
                      <View style={[styles.corner, styles.cornerBR]} />
                      {scanningActive ? (
                        <Animated.View
                          style={[
                            styles.laserLine,
                            { transform: [{ translateY: laserTranslateY }] },
                          ]}
                        />
                      ) : null}
                    </View>
                    <View style={styles.reticleHintPill}>
                      <Text style={styles.reticleHint}>Đưa mã vào khung</Text>
                    </View>
                  </View>

                  <View style={styles.overlayBottom}>
                    <Pressable
                      style={({ pressed }) => [styles.glassActionBtn, pressed && { opacity: 0.85 }]}
                      onPress={handleNewScan}
                      accessibilityRole="button"
                      accessibilityLabel="Quét mã mới"
                    >
                      <Ionicons name="refresh" size={16} color="#FFFFFF" importantForAccessibility="no" accessible={false} />
                      <Text style={styles.glassActionText}>Quét mã mới</Text>
                    </Pressable>

                    <Pressable
                      style={({ pressed }) => [styles.glassActionBtn, pressed && { opacity: 0.85 }]}
                      onPress={() => setScanningActive((v) => !v)}
                      accessibilityRole="button"
                      accessibilityLabel={scanningActive ? 'Tạm dừng camera quét' : 'Tiếp tục quét'}
                    >
                      <Ionicons name={scanningActive ? 'pause' : 'play'} size={16} color="#FFFFFF" importantForAccessibility="no" accessible={false} />
                      <Text style={styles.glassActionText}>
                        {scanningActive ? 'Tạm dừng' : 'Tiếp tục'}
                      </Text>
                    </Pressable>
                  </View>
                </>
              )}
            </View>
          )}
        </View>

        {/* Error Feedback */}
        {errorMessage ? (
          <View style={styles.errorBanner}>
            <Ionicons name="alert-circle" size={22} color={COLORS.danger} />
            <Text style={styles.errorBannerText}>{errorMessage}</Text>
          </View>
        ) : null}

        {/* Network Error Card (Explicitly distinguished from catalog not_found) */}
        {session && activeLookup?.status === 'network_error' && activeStatusToken ? (
          <SurfaceCard style={styles.networkErrorCard}>
            <View style={styles.quickResultTop}>
              <StatusPill
                compact
                icon={activeStatusToken.icon}
                label={activeStatusToken.label}
                bg={activeStatusToken.bg}
                border={activeStatusToken.border}
                textColor={activeStatusToken.text}
              />
              {displayBarcode ? (
                <View style={styles.gtinPillBox}>
                  <Text style={[styles.gtinChip, TABULAR_NUMS]}>Mã {displayBarcode}</Text>
                </View>
              ) : null}
            </View>

            <Text style={styles.quickProductTitle}>Không thể tra cứu sản phẩm lúc này</Text>
            <Text style={styles.quickProductMeta}>
              {activeLookup.network_error?.message ??
                'Thiết bị đang ngoại tuyến hoặc máy chủ không phản hồi, và sản phẩm này chưa được lưu sẵn trên máy.'}
            </Text>

            <View style={styles.quickBtnGroup}>
              <PrimaryButton
                label="Thử tra lại"
                icon="refresh-circle-outline"
                loading={busyLookup}
                onPress={handleRetryLookup}
              />
              <SecondaryButton
                label="Quét sản phẩm khác"
                icon="scan-outline"
                onPress={handleNewScan}
              />
              <SecondaryButton
                label="Chụp nhãn bao bì"
                icon="camera-outline"
                onPress={() => setCaptureVisible(true)}
              />
            </View>
          </SurfaceCard>
        ) : null}

        {/* Ambiguous Candidates Picker (TC-24: never auto-merge variants) */}
        {session && activeLookup?.status === 'ambiguous' && activeStatusToken ? (
          <SurfaceCard style={styles.quickResultCard}>
            <View style={styles.quickResultTop}>
              <StatusPill
                compact
                icon={activeStatusToken.icon}
                label={activeStatusToken.label}
                bg={activeStatusToken.bg}
                border={activeStatusToken.border}
                textColor={activeStatusToken.text}
              />
              {cacheBadge ? (
                <StatusPill
                  compact
                  icon={cacheBadge.icon}
                  label={cacheBadge.label}
                  bg={cacheBadge.bg}
                  border={cacheBadge.border}
                  textColor={cacheBadge.text}
                />
              ) : null}
            </View>

            <Text style={styles.quickProductTitle}>Chọn đúng sản phẩm trên tay bạn</Text>
            <Text style={styles.quickProductMeta}>
              Mã {displayBarcode} trùng với {activeLookup.candidates.length} loại. Vui lòng chọn đúng
              sản phẩm để xem đánh giá cho gia đình:
            </Text>

            {activeLookup.candidates.map((cand) => (
              <Pressable
                key={cand.id}
                style={({ pressed }) => [
                  styles.candidateCard,
                  pressed && { backgroundColor: COLORS.primarySoft },
                ]}
                onPress={() => handleSelectCandidate(cand, 'disambiguation')}
              >
                <View style={styles.candidateMain}>
                  <Text style={styles.candidateName}>
                    {cand.name} ({cand.pack})
                  </Text>
                  <Text style={styles.candidateMeta}>
                    {cand.brand} · {cand.variant}
                  </Text>
                </View>
                <Ionicons name="chevron-forward" size={20} color={COLORS.primary} />
              </Pressable>
            ))}
          </SurfaceCard>
        ) : null}

        {/* Standard Quick Result Preview Card */}
        {session &&
        activeLookup &&
        activeStatusToken &&
        activeLookup.status !== 'network_error' &&
        activeLookup.status !== 'ambiguous' ? (
          <SurfaceCard style={styles.quickResultCard}>
            <View style={styles.quickResultTop}>
              <StatusPill
                compact
                icon={activeStatusToken.icon}
                label={activeStatusToken.label}
                bg={activeStatusToken.bg}
                border={activeStatusToken.border}
                textColor={activeStatusToken.text}
              />
              {cacheBadge ? (
                <StatusPill
                  compact
                  icon={cacheBadge.icon}
                  label={cacheBadge.label}
                  bg={cacheBadge.bg}
                  border={cacheBadge.border}
                  textColor={cacheBadge.text}
                />
              ) : null}
              <View style={styles.gtinPillBox}>
                <Text style={[styles.gtinChip, TABULAR_NUMS]}>Mã {displayBarcode}</Text>
              </View>
            </View>

            {activeLookup.product ? (
              <View style={styles.quickProductRow}>
                {activeProductImage ? (
                  <Image
                    source={activeProductImage}
                    style={styles.quickThumb}
                    resizeMode="cover"
                  />
                ) : null}
                <View style={{ flex: 1, gap: 4 }}>
                  <Text style={styles.quickProductTitle}>{activeLookup.product.name}</Text>
                  <Text style={styles.quickProductMeta}>
                    {activeLookup.product.brand} · {activeLookup.product.pack} ·{' '}
                    {activeLookup.product.declared_allergens.length > 0
                      ? `${activeLookup.product.declared_allergens.length} cảnh báo dị nguyên`
                      : 'Không ghi nhận dị nguyên'}
                  </Text>
                </View>
              </View>
            ) : (
              <>
                <Text style={styles.quickProductTitle}>Sản phẩm chưa có trong hệ thống</Text>
                <Text style={styles.quickProductMeta}>
                  {activeLookup.cached_entry_invalidated
                    ? `Thông tin của mã ${displayBarcode} vừa thay đổi. Bạn có thể chụp trực tiếp nhãn bao bì để kiểm tra ngay.`
                    : `Mã ${displayBarcode} hiện chưa có thông tin công bố. Bạn có thể chụp trực tiếp nhãn bao bì để kiểm tra ngay.`}
                </Text>
              </>
            )}

            <View style={styles.quickBtnGroup}>
              <PrimaryButton
                label="Xem đánh giá gia đình"
                icon="shield-checkmark-outline"
                onPress={() => navigation.navigate('Results')}
              />
              <SecondaryButton
                label="Quét sản phẩm khác"
                icon="refresh"
                onPress={handleNewScan}
              />
              {activeLookup.status === 'not_found' ||
              activeLookup.status === 'needs_verification' ||
              activeLookup.missing_fields.length > 0 ? (
                <SecondaryButton
                  label="Chụp nhãn bao bì để bổ sung"
                  icon="camera-outline"
                  onPress={() => setCaptureVisible(true)}
                />
              ) : null}
            </View>
          </SurfaceCard>
        ) : null}

        {/* Segmented Control Card for Search / Manual */}
        <SurfaceCard>
          <View style={styles.segmentWrap}>
            {(
              [
                { key: 'search', label: 'Tìm theo tên', icon: 'search-outline' },
                { key: 'manual', label: 'Nhập mã vạch', icon: 'barcode-outline' },
              ] as const
            ).map((tab) => {
              const active = activeInputTab === tab.key;
              return (
                <Pressable
                  key={tab.key}
                  style={[styles.segmentBtn, active && styles.segmentBtnActive]}
                  onPress={() => setActiveInputTab(tab.key)}
                  accessibilityRole="tab"
                  accessibilityLabel={tab.label}
                  accessibilityState={{ selected: active }}
                >
                  <Ionicons
                    name={tab.icon}
                    size={16}
                    color={active ? COLORS.primaryDark : COLORS.textMuted}
                    importantForAccessibility="no"
                    accessible={false}
                  />
                  <Text style={[styles.segmentText, active && styles.segmentTextActive]}>
                    {tab.label}
                  </Text>
                </Pressable>
              );
            })}
          </View>

          {activeInputTab === 'manual' ? (
            <View style={styles.tabBody}>
              <Text style={styles.helperText}>
                Nhập dãy số in dưới mã vạch trên bao bì để tra cứu ngay.
              </Text>
              <View style={styles.inputRow}>
                <Ionicons name="barcode-outline" size={21} color={COLORS.textMuted} />
                <TextInput
                  style={[styles.textInput, TABULAR_NUMS]}
                  value={manualCode}
                  onChangeText={(txt) => {
                    setManualCode(txt);
                    setExplicit8Type(undefined);
                    setNeed8BitChoice(false);
                  }}
                  placeholder="Ví dụ: 8934614015025"
                  placeholderTextColor={COLORS.textMuted}
                  keyboardType="number-pad"
                  returnKeyType="search"
                  onSubmitEditing={handleManualSubmit}
                  accessibilityLabel="Nhập mã vạch sản phẩm"
                />
                {manualCode.length > 0 ? (
                  <Pressable onPress={() => setManualCode('')} hitSlop={10}>
                    <Ionicons name="close-circle" size={20} color={COLORS.textMuted} />
                  </Pressable>
                ) : null}
              </View>

              {need8BitChoice ? (
                <View style={styles.choice8Box}>
                  <Text style={styles.choice8Title}>Chọn loại mã 8 chữ số in trên bao bì:</Text>
                  <View style={styles.choice8Row}>
                    <Pressable
                      style={[
                        styles.choicePill,
                        explicit8Type === 'ean8' && styles.choicePillActive,
                      ]}
                      onPress={() => {
                        setExplicit8Type('ean8');
                        runLookupWithNormalized(manualCode, 'manual', 'manual', 'ean8', false);
                      }}
                    >
                      <Text style={styles.choicePillText}>Mã 8 số chuẩn (EAN-8)</Text>
                    </Pressable>
                    <Pressable
                      style={[
                        styles.choicePill,
                        explicit8Type === 'upc_e' && styles.choicePillActive,
                      ]}
                      onPress={() => {
                        setExplicit8Type('upc_e');
                        runLookupWithNormalized(manualCode, 'manual', 'manual', 'upc_e', false);
                      }}
                    >
                      <Text style={styles.choicePillText}>Mã 8 số gọn (UPC-E)</Text>
                    </Pressable>
                  </View>
                </View>
              ) : null}

              <PrimaryButton
                label="Tra cứu sản phẩm"
                icon="search"
                loading={busyLookup}
                onPress={handleManualSubmit}
              />
            </View>
          ) : null}

          {activeInputTab === 'search' ? (
            <View style={styles.tabBody}>
              <Text style={styles.helperText}>
                Gõ tên sản phẩm hoặc thương hiệu (có dấu hoặc không dấu đều được).
              </Text>
              <View style={styles.inputRow}>
                <Ionicons name="search-outline" size={20} color={COLORS.textMuted} />
                <TextInput
                  style={styles.textInput}
                  value={searchQuery}
                  onChangeText={setSearchQuery}
                  placeholder="Ví dụ: sữa đậu nành Fami, mì Hảo Hảo, nước mắm..."
                  placeholderTextColor={COLORS.textMuted}
                  returnKeyType="search"
                  onSubmitEditing={handleSearch}
                  accessibilityLabel="Tìm theo tên sản phẩm"
                />
                {searchQuery.length > 0 ? (
                  <Pressable
                    onPress={() => {
                      setSearchQuery('');
                      setSearchResults([]);
                      setHasSearched(false);
                      setSearchNotice(null);
                    }}
                    hitSlop={10}
                  >
                    <Ionicons name="close-circle" size={20} color={COLORS.textMuted} />
                  </Pressable>
                ) : null}
              </View>

              <SecondaryButton
                label="Tìm sản phẩm"
                icon="search"
                onPress={handleSearch}
              />

              {searchNotice ? (
                <Text style={styles.searchNoticeText}>{searchNotice}</Text>
              ) : null}

              {hasSearched && searchResults.length === 0 ? (
                <Text style={styles.emptySearchText}>
                  Không tìm thấy sản phẩm phù hợp với từ khóa vừa nhập.
                </Text>
              ) : null}

              {searchResults.map((cand) => {
                const token =
                  CATALOG_STATUS_TOKENS[
                    cand.status === 'needs_verification' ? 'needs_verification' : 'found'
                  ];
                return (
                  <Pressable
                    key={cand.id}
                    style={({ pressed }) => [
                      styles.candidateCard,
                      pressed && { backgroundColor: COLORS.primarySoft },
                    ]}
                    onPress={() => handleSelectCandidate(cand, 'search')}
                  >
                    <View style={styles.candidateMain}>
                      <Text style={styles.candidateName}>
                        {cand.name} ({cand.pack})
                      </Text>
                      <Text style={styles.candidateMeta}>
                        {cand.brand} · {cand.variant} · {formatDisplayBarcode(undefined, undefined, cand.gtin14)}
                      </Text>
                      <View style={{ marginTop: 4 }}>
                        <StatusPill
                          compact
                          icon={token.icon}
                          label={token.label}
                          bg={token.bg}
                          border={token.border}
                          textColor={token.text}
                        />
                      </View>
                    </View>
                    <Ionicons name="chevron-forward" size={20} color={COLORS.textMuted} />
                  </Pressable>
                );
              })}
            </View>
          ) : null}
        </SurfaceCard>

        {/* Recent Scans (persisted locally across restarts) */}
        {recentScans.length > 0 ? (
          <SurfaceCard style={{ gap: 10 }}>
            <View style={styles.recentHeaderBar}>
              <View style={styles.recentHeaderRow}>
                <Ionicons name="time-outline" size={16} color={COLORS.primary} />
                <Text style={styles.recentHeaderTitle}>Quét gần đây</Text>
              </View>
              <Pressable
                onPress={() => {
                  clearRecentScans().then(() => {
                    showToast('info', 'Đã xóa lịch sử quét', 'Danh sách sản phẩm quét gần đây đã được làm trống.');
                  });
                }}
                hitSlop={8}
                accessibilityRole="button"
                accessibilityLabel="Xóa lịch sử quét gần đây"
                style={({ pressed }) => [styles.recentClearBtn, pressed && { opacity: 0.7 }]}
              >
                <Text style={styles.recentClearText}>Xóa lịch sử</Text>
              </Pressable>
            </View>
            {recentScans.slice(0, 8).map((item) => (
              <Pressable
                key={item.displayCode}
                style={({ pressed }) => [
                  styles.candidateCard,
                  pressed && { backgroundColor: COLORS.primarySoft },
                ]}
                onPress={() => {
                  setManualCode(item.displayCode);
                  runLookupWithNormalized(item.displayCode, 'manual', 'manual', undefined, true);
                }}
              >
                <View style={styles.candidateMain}>
                  <Text style={styles.candidateName} numberOfLines={1}>
                    {item.name}
                    {item.pack ? ` (${item.pack})` : ''}
                  </Text>
                  <Text style={styles.candidateMeta} numberOfLines={1}>
                    {item.brand ? `${item.brand} · ` : ''}
                    Mã {item.displayCode}
                  </Text>
                </View>
                <Ionicons name="chevron-forward" size={18} color={COLORS.textMuted} />
              </Pressable>
            ))}
          </SurfaceCard>
        ) : null}
      </ScrollView>

      <OcrCaptureModal
        visible={captureVisible}
        scanId={session?.scan_id ?? 'scan-adhoc'}
        initialRegion={
          activeLookup?.status === 'needs_verification' ? 'allergens' : 'nutrition'
        }
        labelRevision={session?.label_revision ?? activeLookup?.product?.revision ?? 1}
        productIdHint={activeLookup?.product?.id}
        productLabel={activeLookup?.product?.name ?? (session ? `Mã ${session.rawCode}` : null)}
        onClose={() => setCaptureVisible(false)}
        onAccept={(result) => {
          addOcrEvidence(result);
          showToast('success', 'Đã đối soát xong nhãn', 'Xem đánh giá cập nhật ở tab Kết quả.');
        }}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: COLORS.canvas },
  scroll: { flex: 1 },
  content: { padding: 16, gap: 16, paddingBottom: 28 },

  viewfinderCard: {
    height: 296,
    borderRadius: RADIUS.xl,
    overflow: 'hidden',
    backgroundColor: COLORS.darkChrome,
    ...floatingShadow,
  },
  cameraWrap: { flex: 1, justifyContent: 'space-between', padding: 14 },
  overlayTop: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  livePill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    backgroundColor: 'rgba(13, 25, 24, 0.78)',
    paddingHorizontal: 13,
    paddingVertical: 7,
    borderRadius: RADIUS.pill,
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.18)',
  },
  liveDot: { width: 9, height: 9, borderRadius: 4.5 },
  livePillText: { color: '#F8FAFC', fontSize: 13, fontWeight: '700' },
  iconGlassBtn: {
    width: 44,
    height: 44,
    borderRadius: 22,
    backgroundColor: 'rgba(13, 25, 24, 0.78)',
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.2)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  iconGlassBtnActive: {
    borderColor: '#FDE047',
    backgroundColor: 'rgba(202, 138, 4, 0.5)',
  },

  targetCenter: { alignItems: 'center', gap: 10 },
  reticleBox: {
    width: 236,
    height: 122,
    borderRadius: 14,
    backgroundColor: 'rgba(15, 118, 110, 0.06)',
    position: 'relative',
    overflow: 'hidden',
  },
  corner: {
    position: 'absolute',
    width: 24,
    height: 24,
    borderColor: '#2DD4BF',
  },
  cornerTL: { top: 0, left: 0, borderTopWidth: 3.5, borderLeftWidth: 3.5, borderTopLeftRadius: 12 },
  cornerTR: { top: 0, right: 0, borderTopWidth: 3.5, borderRightWidth: 3.5, borderTopRightRadius: 12 },
  cornerBL: { bottom: 0, left: 0, borderBottomWidth: 3.5, borderLeftWidth: 3.5, borderBottomLeftRadius: 12 },
  cornerBR: { bottom: 0, right: 0, borderBottomWidth: 3.5, borderRightWidth: 3.5, borderBottomRightRadius: 12 },
  laserLine: {
    height: 2.5,
    marginHorizontal: 10,
    backgroundColor: '#2DD4BF',
    borderRadius: 2,
    opacity: 0.92,
  },
  reticleHintPill: {
    backgroundColor: 'rgba(13, 25, 24, 0.74)',
    paddingHorizontal: 14,
    paddingVertical: 5,
    borderRadius: RADIUS.pill,
  },
  reticleHint: {
    color: '#F8FAFC',
    fontSize: 13,
    fontWeight: '600',
  },

  overlayBottom: {
    flexDirection: 'row',
    justifyContent: 'center',
    gap: 12,
  },
  glassActionBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    minHeight: 44,
    gap: 6,
    backgroundColor: 'rgba(13, 25, 24, 0.82)',
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.22)',
    paddingHorizontal: 16,
    paddingVertical: 10,
    borderRadius: RADIUS.pill,
  },
  glassActionText: { color: '#FFFFFF', fontSize: 13, fontWeight: '700' },

  postScanOverlay: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: 'rgba(10, 32, 29, 0.76)',
    borderRadius: RADIUS.lg,
    padding: 16,
    gap: 8,
    marginTop: 8,
  },
  postScanCheckCircle: {
    width: 48,
    height: 48,
    borderRadius: 24,
    backgroundColor: COLORS.success,
    alignItems: 'center',
    justifyContent: 'center',
  },
  postScanTitle: {
    color: '#FFFFFF',
    fontSize: 17,
    fontWeight: '800',
  },
  postScanSubtitle: {
    width: '100%',
    color: '#CCFBF1',
    fontSize: 13.5,
    fontWeight: '600',
    textAlign: 'center',
    paddingHorizontal: 14,
    lineHeight: 19,
  },
  rescanHeroBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 7,
    marginTop: 4,
    backgroundColor: COLORS.primary,
    paddingHorizontal: 18,
    paddingVertical: 10,
    borderRadius: RADIUS.pill,
    borderWidth: 1,
    borderColor: '#5EEAD4',
  },
  rescanHeroBtnText: { color: '#FFFFFF', fontSize: 14, fontWeight: '800' },

  permissionFallback: {
    flex: 1,
    padding: 22,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 10,
    backgroundColor: COLORS.darkCard,
  },
  permissionIconBadge: {
    width: 58,
    height: 58,
    borderRadius: 29,
    backgroundColor: 'rgba(45, 212, 191, 0.16)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  permissionTitle: {
    color: '#F8FAFC',
    fontSize: 17,
    fontWeight: '800',
    textAlign: 'center',
  },
  permissionDesc: {
    color: '#CBD5E1',
    fontSize: 14,
    lineHeight: 20,
    textAlign: 'center',
  },
  permissionActions: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'center',
    gap: 10,
    marginTop: 4,
  },
  camPrimaryBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    backgroundColor: COLORS.primary,
    paddingHorizontal: 18,
    paddingVertical: 11,
    borderRadius: RADIUS.md,
  },
  camPrimaryBtnText: { color: '#FFFFFF', fontSize: 14, fontWeight: '700' },
  camSecondaryBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    backgroundColor: 'rgba(255,255,255,0.12)',
    paddingHorizontal: 16,
    paddingVertical: 11,
    borderRadius: RADIUS.md,
  },
  camSecondaryBtnText: { color: '#F1F5F9', fontSize: 14, fontWeight: '600' },

  errorBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    backgroundColor: COLORS.dangerBg,
    borderWidth: 1,
    borderColor: COLORS.dangerBorder,
    borderRadius: RADIUS.md,
    padding: 13,
  },
  errorBannerText: { flex: 1, color: COLORS.dangerText, fontSize: 14, fontWeight: '600', lineHeight: 20 },

  networkErrorCard: {
    gap: 12,
    borderColor: COLORS.dangerBorder,
    backgroundColor: COLORS.dangerBg,
  },

  quickResultCard: {
    gap: 12,
    borderColor: '#99F6E4',
    backgroundColor: '#FFFFFF',
  },
  quickResultTop: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'flex-start',
    gap: 8,
  },
  gtinPillBox: {
    backgroundColor: COLORS.mutedSurface,
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: RADIUS.pill,
  },
  gtinChip: {
    fontSize: 12,
    fontWeight: '700',
    color: COLORS.textSecondary,
  },
  quickProductRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },
  quickThumb: {
    width: 60,
    height: 60,
    borderRadius: RADIUS.sm,
    borderWidth: 1,
    borderColor: COLORS.borderStrong,
    backgroundColor: COLORS.subtleSurface,
  },
  quickProductTitle: { fontSize: 18.5, fontWeight: '800', color: COLORS.text, lineHeight: 24 },
  quickProductMeta: { fontSize: 14.5, color: COLORS.textSecondary, lineHeight: 21 },
  quickBtnGroup: { gap: 8 },

  segmentWrap: {
    flexDirection: 'row',
    backgroundColor: COLORS.mutedSurface,
    borderRadius: RADIUS.md,
    padding: 4,
    gap: 4,
    marginBottom: 14,
  },
  segmentBtn: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    minHeight: 44,
    gap: 6,
    paddingVertical: 10,
    borderRadius: RADIUS.sm,
  },
  segmentBtnActive: {
    backgroundColor: '#FFFFFF',
    ...cardShadow,
  },
  segmentText: { fontSize: 14, fontWeight: '600', color: COLORS.textMuted },
  segmentTextActive: { color: COLORS.primaryDark, fontWeight: '800' },

  tabBody: { gap: 12 },
  helperText: { fontSize: 14, color: COLORS.textSecondary, lineHeight: 20 },
  inputRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    backgroundColor: COLORS.subtleSurface,
    borderWidth: 1.5,
    borderColor: COLORS.borderStrong,
    borderRadius: RADIUS.md,
    paddingHorizontal: 14,
    paddingVertical: Platform.OS === 'ios' ? 12 : 4,
  },
  textInput: {
    flex: 1,
    fontSize: 16,
    color: COLORS.text,
    fontWeight: '600',
    paddingVertical: 10,
  },

  choice8Box: {
    backgroundColor: COLORS.infoBg,
    borderWidth: 1,
    borderColor: COLORS.infoBorder,
    borderRadius: RADIUS.md,
    padding: 12,
    gap: 8,
  },
  choice8Title: { fontSize: 14, fontWeight: '700', color: COLORS.infoText },
  choice8Row: { flexDirection: 'row', flexWrap: 'wrap', gap: 10 },
  choicePill: {
    backgroundColor: '#FFFFFF',
    borderWidth: 1,
    borderColor: COLORS.infoBorder,
    borderRadius: RADIUS.pill,
    paddingHorizontal: 14,
    paddingVertical: 8,
  },
  choicePillActive: { backgroundColor: COLORS.primaryLight, borderColor: COLORS.primary },
  choicePillText: { fontSize: 13.5, fontWeight: '700', color: COLORS.text },
  recentHeaderBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
  },
  recentHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 7,
  },
  recentClearBtn: {
    minHeight: 44,
    justifyContent: 'center',
    paddingVertical: 6,
    paddingHorizontal: 10,
  },
  recentClearText: {
    fontSize: 12.5,
    fontWeight: '700',
    color: COLORS.textMuted,
  },
  recentHeaderTitle: {
    fontSize: 13,
    fontWeight: '700',
    color: COLORS.textSecondary,
    textTransform: 'uppercase',
    letterSpacing: 0.5,
  },

  searchNoticeText: {
    fontSize: 13.5,
    color: COLORS.infoText,
    fontWeight: '600',
    backgroundColor: COLORS.infoBg,
    borderRadius: RADIUS.sm,
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  emptySearchText: { fontSize: 14, color: COLORS.textMuted, fontStyle: 'italic' },
  candidateCard: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    borderWidth: 1,
    borderColor: COLORS.border,
    borderRadius: RADIUS.md,
    padding: 13,
    backgroundColor: COLORS.subtleSurface,
  },
  candidateMain: { flex: 1, gap: 3 },
  candidateName: { fontSize: 15, fontWeight: '700', color: COLORS.text },
  candidateMeta: { fontSize: 13, color: COLORS.textMuted },

  sampleGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 10,
  },
  sampleCard: {
    width: '48%',
    borderWidth: 1,
    borderColor: COLORS.border,
    borderRadius: RADIUS.md,
    backgroundColor: COLORS.subtleSurface,
    padding: 12,
    gap: 7,
  },
  sampleTag: {
    alignSelf: 'flex-start',
    borderWidth: 1,
    borderRadius: RADIUS.pill,
    paddingHorizontal: 8,
    paddingVertical: 3,
  },
  sampleTagText: { fontSize: 11, fontWeight: '800' },
  sampleTitle: { fontSize: 14, fontWeight: '700', color: COLORS.text, lineHeight: 19 },
  sampleCode: { fontSize: 12, color: COLORS.textMuted, fontWeight: '600' },
});
