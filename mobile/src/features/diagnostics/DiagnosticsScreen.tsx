import { Ionicons } from '@expo/vector-icons';
import React, { useCallback, useEffect, useState } from 'react';
import { Platform, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import { APP_CONFIG } from '../../app/config';
import {
  OnnxProbeResult,
  SecureStoreProbeResult,
  SqliteProbeResult,
} from '../../app/contracts';
import { defaultLookupCacheStore, ModuleRegistry } from '../../app/moduleRegistry';
import { useScanSession } from '../../app/ScanSessionContext';
import { LookupCacheEntry } from '../../storage/lookupCache';
import { OcrCaptureModal } from '../ocr/OcrCaptureModal';
import type { OfflineOcrProbeResult } from '../ocr/onnxOcrEngine';
import { runSecureStoreProbe } from '../../storage/secureStoreProbe';
import { runSqliteProbe } from '../../storage/sqliteClient';
import {
  PrimaryButton,
  ScreenHeader,
  SectionTitle,
  StatusPill,
  SurfaceCard,
} from '../../ui/components';
import { COLORS, IoniconName, MONO_FONT, RADIUS, TABULAR_NUMS } from '../../ui/theme';

function ProbeBadge({ result }: { result: { ok: boolean } | null }) {
  if (!result) {
    return (
      <StatusPill
        compact
        icon="ellipse-outline"
        label="Chưa chạy"
        bg={COLORS.neutralBg}
        border={COLORS.neutralBorder}
        textColor={COLORS.neutralText}
      />
    );
  }
  return result.ok ? (
    <StatusPill
      compact
      icon="checkmark-circle"
      label="Đạt"
      bg={COLORS.successBg}
      border={COLORS.successBorder}
      textColor={COLORS.successText}
    />
  ) : (
    <StatusPill
      compact
      icon="close-circle"
      label="Lỗi"
      bg={COLORS.dangerBg}
      border={COLORS.dangerBorder}
      textColor={COLORS.dangerText}
    />
  );
}

function MetricRow({ label, value }: { label: string; value: string }) {
  return (
    <View style={styles.metricRow}>
      <Text style={styles.metricLabel}>{label}</Text>
      <Text style={[styles.metricValue, TABULAR_NUMS]} numberOfLines={1}>
        {value}
      </Text>
    </View>
  );
}

export function DiagnosticsScreen({ onClose }: { onClose?: () => void } = {}) {
  const { captureLog, isOfflineMode, setOfflineMode, showToast, lastTempSweep } =
    useScanSession();
  const [running, setRunning] = useState(false);
  const [onnxRes, setOnnxRes] = useState<OnnxProbeResult | null>(null);
  const [sqliteRes, setSqliteRes] = useState<SqliteProbeResult | null>(null);
  const [secureRes, setSecureRes] = useState<SecureStoreProbeResult | null>(null);
  const [expandedJson, setExpandedJson] = useState<Record<string, boolean>>({});
  const [cacheRows, setCacheRows] = useState<LookupCacheEntry[]>([]);
  const [tempSessionDirs, setTempSessionDirs] = useState<string[]>([]);
  const [ocrProbe, setOcrProbe] = useState<OfflineOcrProbeResult | null>(null);
  const [ocrProbeRunning, setOcrProbeRunning] = useState(false);
  const [diagCaptureVisible, setDiagCaptureVisible] = useState(false);

  const refreshTempSummary = useCallback(async () => {
    try {
      const dirs = await ModuleRegistry.ocr.tempStorage.listActiveSessions();
      setTempSessionDirs(dirs);
    } catch {
      setTempSessionDirs([]);
    }
  }, []);

  const refreshCacheRows = useCallback(async () => {
    try {
      const rows = await defaultLookupCacheStore.list();
      setCacheRows(rows);
    } catch {
      setCacheRows([]);
    }
  }, []);

  useEffect(() => {
    refreshCacheRows();
    refreshTempSummary();
  }, [refreshCacheRows, refreshTempSummary, captureLog.length]);

  const handleSweepTemp = async () => {
    const res = await ModuleRegistry.ocr.tempStorage.sweepCrashOrphans({ activeScanId: null });
    await refreshTempSummary();
    showToast(
      'info',
      'Đã dọn thư mục ảnh tạm OCR',
      `Đã xóa ${res.deletedDirs} phiên tạm khỏi vùng nhớ riêng của app.`,
    );
  };

  const runOcrProbe = async () => {
    setOcrProbeRunning(true);
    try {
      setOcrProbe(await ModuleRegistry.ocr.runOfflineProbe());
    } finally {
      setOcrProbeRunning(false);
    }
  };

  const handleToggleOffline = () => {
    const next = !isOfflineMode;
    setOfflineMode(next);
    showToast(
      next ? 'warning' : 'success',
      next ? 'Đã bật mô phỏng ngoại tuyến' : 'Đã khôi phục kết nối mạng',
      next
        ? 'Các lượt tra mới sẽ đọc từ SQLite lookup_cache.'
        : 'Các lượt tra tiếp theo sẽ gọi upstream catalog.',
    );
  };

  const handleExpireCache = async () => {
    const updated = await defaultLookupCacheStore.expireAllForTesting();
    await refreshCacheRows();
    showToast(
      'info',
      'Đã làm hết hạn cache (TC-12)',
      `Cập nhật ${updated} bản ghi sang trạng thái quá hạn.`,
    );
  };

  const handleClearCache = async () => {
    await defaultLookupCacheStore.clear();
    await refreshCacheRows();
    showToast('info', 'Đã xóa sạch lookup_cache', 'Các bản ghi sản phẩm đã lưu đã được gỡ.');
  };

  const toggleJson = (key: string) => {
    setExpandedJson((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  const runOnnx = async () => {
    setRunning(true);
    try {
      setOnnxRes(await ModuleRegistry.ocr.runSmokeProbe());
    } finally {
      setRunning(false);
    }
  };

  const runSqlite = async () => {
    setRunning(true);
    try {
      setSqliteRes(await runSqliteProbe());
    } finally {
      setRunning(false);
    }
  };

  const runSecure = async () => {
    setRunning(true);
    try {
      setSecureRes(await runSecureStoreProbe());
    } finally {
      setRunning(false);
    }
  };

  const runAllProbes = async () => {
    setRunning(true);
    try {
      const [o, s, k] = await Promise.all([
        ModuleRegistry.ocr.runSmokeProbe(),
        runSqliteProbe(),
        runSecureStoreProbe(),
      ]);
      setOnnxRes(o);
      setSqliteRes(s);
      setSecureRes(k);
    } finally {
      setRunning(false);
    }
  };

  const passedCount = [onnxRes?.ok, sqliteRes?.ok, secureRes?.ok].filter(Boolean).length;
  const ranCount = [onnxRes, sqliteRes, secureRes].filter(Boolean).length;

  const moduleSlots: Array<{ name: string; owner: string; status: string; icon: IoniconName }> = [
    { name: 'Catalog & Cache SQLite', owner: 'SCAN-02 / CAT-02', status: APP_CONFIG.catalogMode === 'fixture' ? 'Cached + Fixture v1' : 'Cached + API', icon: 'storefront-outline' },
    { name: 'Hồ sơ gia đình', owner: 'ID-02', status: ModuleRegistry.profiles.isFixture ? 'Fixture slot' : 'SQLite local (4 hồ sơ)', icon: 'people-outline' },
    { name: 'Bộ đánh giá quy tắc', owner: 'KB-02', status: ModuleRegistry.evaluator.isFixtureStub ? 'Fixture stub' : 'Live', icon: 'calculator-outline' },
    { name: 'Gói tri thức offline', owner: 'KB-05', status: ModuleRegistry.knowledge.isStub ? 'Fallback mẫu' : 'Signed SQLite', icon: 'book-outline' },
    { name: 'OCR ONNX Runtime', owner: 'SCAN-01 / 03', status: ModuleRegistry.ocr.status === 'ready' ? 'YOLOv8n + PP-OCRv4 (offline)' : 'Pipeline P1 + smoke', icon: 'scan-outline' },
    { name: 'Đồng bộ hai máy', owner: 'ID-03 / 04', status: ModuleRegistry.sync.isStub ? 'Chờ ghép' : 'Active', icon: 'sync-outline' },
  ];

  return (
    <View style={styles.root}>
      <ScreenHeader
        title="Hệ thống & Kiểm tra"
        subtitle={`${Platform.OS.toUpperCase()} API ${String(Platform.Version)} · App v${APP_CONFIG.appVersion}`}
        rightSlot={
          onClose ? (
            <Pressable style={styles.retryChip} onPress={onClose}>
              <Text style={styles.retryChipText}>Đóng</Text>
            </Pressable>
          ) : undefined
        }
      />

      <ScrollView
        style={styles.scroll}
        contentContainerStyle={styles.content}
        showsVerticalScrollIndicator={false}
      >
        {/* Dark System Health Banner */}
        <View style={styles.healthHero}>
          <View style={styles.healthTop}>
            <View style={{ flex: 1, gap: 4 }}>
              <Text style={styles.healthEyebrow}>KIỂM CHỨNG PHỤ THUỘC NATIVE (SCAN-01)</Text>
              <Text style={styles.healthTitle}>
                {ranCount === 0
                  ? 'Sẵn sàng kiểm tra offline'
                  : `${passedCount}/3 mô-đun native đạt`}
              </Text>
              <Text style={styles.healthMeta}>
                SQLite schema v{APP_CONFIG.deviceSchemaVersion} · ONNX + Keystore/Keychain
              </Text>
            </View>
            <View style={styles.scoreRing}>
              <Text style={[styles.scoreNumber, TABULAR_NUMS]}>{passedCount}/3</Text>
            </View>
          </View>

          <PrimaryButton
            label={running ? 'Đang chạy kiểm tra...' : 'Chạy toàn bộ kiểm tra'}
            icon="play-circle-outline"
            loading={running}
            onPress={runAllProbes}
            style={{ backgroundColor: COLORS.accent }}
          />
        </View>

        {/* 1. ONNX Runtime Probe */}
        <SurfaceCard style={styles.probeCard}>
          <View style={styles.probeHeader}>
            <View style={styles.probeTitleRow}>
              <Ionicons name="hardware-chip-outline" size={19} color={COLORS.primary} />
              <Text style={styles.probeTitle}>1. ONNX Runtime</Text>
            </View>
            <View style={styles.probeActions}>
              <ProbeBadge result={onnxRes} />
              <Pressable style={styles.retryChip} onPress={runOnnx} disabled={running}>
                <Text style={styles.retryChipText}>Thử</Text>
              </Pressable>
            </View>
          </View>

          {onnxRes ? (
            <View style={styles.probeMetrics}>
              <MetricRow label="Model" value={onnxRes.modelFile} />
              <MetricRow label="Init / Inference" value={`${onnxRes.initMs} ms / ${onnxRes.inferenceMs} ms`} />
              <MetricRow
                label="Mean Luma (thực / chuẩn)"
                value={`${onnxRes.outputMeanLuma?.toFixed(6) ?? 'null'} / ${onnxRes.expectedMeanLuma}`}
              />
              <MetricRow
                label="Sai số tuyệt đối"
                value={onnxRes.maxAbsError !== null ? onnxRes.maxAbsError.toExponential(2) : 'N/A'}
              />
              {onnxRes.error ? <Text style={styles.errText}>{onnxRes.error}</Text> : null}
              <Pressable style={styles.jsonToggle} onPress={() => toggleJson('onnx')}>
                <Text style={styles.jsonToggleText}>
                  {expandedJson.onnx ? 'Ẩn JSON chi tiết' : 'Xem JSON chi tiết'}
                </Text>
              </Pressable>
              {expandedJson.onnx ? (
                <Text style={styles.monoBox}>{JSON.stringify(onnxRes, null, 2)}</Text>
              ) : null}
            </View>
          ) : (
            <Text style={styles.muted}>
              Nạp smoke_grayscale_norm.onnx từ asset cục bộ và suy luận trên tensor của
              oat-original.png khi offline.
            </Text>
          )}
        </SurfaceCard>

        {/* 2. Expo SQLite Probe */}
        <SurfaceCard style={styles.probeCard}>
          <View style={styles.probeHeader}>
            <View style={styles.probeTitleRow}>
              <Ionicons name="server-outline" size={19} color={COLORS.primary} />
              <Text style={styles.probeTitle}>2. SQLite cục bộ</Text>
            </View>
            <View style={styles.probeActions}>
              <ProbeBadge result={sqliteRes} />
              <Pressable style={styles.retryChip} onPress={runSqlite} disabled={running}>
                <Text style={styles.retryChipText}>Thử</Text>
              </Pressable>
            </View>
          </View>

          {sqliteRes ? (
            <View style={styles.probeMetrics}>
              <MetricRow label="SQLite engine" value={sqliteRes.sqliteVersion ?? 'null'} />
              <MetricRow label="PRAGMA user_version" value={String(sqliteRes.userVersion ?? 'null')} />
              <MetricRow label="Số bảng đã tạo" value={`${sqliteRes.tableCount} bảng`} />
              <MetricRow
                label="Đọc/ghi blob & lookup_cache"
                value={`${sqliteRes.roundTripVerified ? 'Khớp 100%' : 'Thất bại'} (${sqliteRes.probeMs} ms)`}
              />
              {sqliteRes.error ? <Text style={styles.errText}>{sqliteRes.error}</Text> : null}
              <Pressable style={styles.jsonToggle} onPress={() => toggleJson('sqlite')}>
                <Text style={styles.jsonToggleText}>
                  {expandedJson.sqlite ? 'Ẩn JSON chi tiết' : 'Xem JSON chi tiết'}
                </Text>
              </Pressable>
              {expandedJson.sqlite ? (
                <Text style={styles.monoBox}>{JSON.stringify(sqliteRes, null, 2)}</Text>
              ) : null}
            </View>
          ) : (
            <Text style={styles.muted}>
              Áp DDL từ 001_device.sql và kiểm chứng đọc/ghi bảng lookup_cache cùng profile.
            </Text>
          )}
        </SurfaceCard>

        {/* 3. Expo SecureStore Probe */}
        <SurfaceCard style={styles.probeCard}>
          <View style={styles.probeHeader}>
            <View style={styles.probeTitleRow}>
              <Ionicons name="key-outline" size={19} color={COLORS.primary} />
              <Text style={styles.probeTitle}>3. SecureStore</Text>
            </View>
            <View style={styles.probeActions}>
              <ProbeBadge result={secureRes} />
              <Pressable style={styles.retryChip} onPress={runSecure} disabled={running}>
                <Text style={styles.retryChipText}>Thử</Text>
              </Pressable>
            </View>
          </View>

          {secureRes ? (
            <View style={styles.probeMetrics}>
              <MetricRow label="Keystore / Keychain" value={secureRes.available ? 'Khả dụng' : 'Không'} />
              <MetricRow
                label="Ghi / Đọc khóa giả lập"
                value={secureRes.roundTripVerified ? 'Khớp 100%' : 'Lỗi'}
              />
              <MetricRow
                label="Xóa khóa sau kiểm thử"
                value={`${secureRes.deleteVerified ? 'Đã xóa sạch' : 'Còn tồn tại'} (${secureRes.probeMs} ms)`}
              />
              {secureRes.error ? <Text style={styles.errText}>{secureRes.error}</Text> : null}
              <Pressable style={styles.jsonToggle} onPress={() => toggleJson('secure')}>
                <Text style={styles.jsonToggleText}>
                  {expandedJson.secure ? 'Ẩn JSON chi tiết' : 'Xem JSON chi tiết'}
                </Text>
              </Pressable>
              {expandedJson.secure ? (
                <Text style={styles.monoBox}>{JSON.stringify(secureRes, null, 2)}</Text>
              ) : null}
            </View>
          ) : (
            <Text style={styles.muted}>
              Kiểm tra lưu, đọc và xóa bí mật nhỏ trong Android Keystore / iOS Keychain.
            </Text>
          )}
        </SurfaceCard>

        {/* 4. Barcode Telemetry */}
        <SurfaceCard style={styles.probeCard}>
          <SectionTitle
            icon="barcode-outline"
            title="4. Nhật ký Camera Barcode (TC-16)"
            rightText={`${captureLog.length} lượt`}
          />
          {captureLog.length === 0 ? (
            <Text style={styles.muted}>Chưa có lượt đọc mã nào trong phiên này.</Text>
          ) : (
            <Text style={styles.monoBox}>{JSON.stringify(captureLog.slice(0, 3), null, 2)}</Text>
          )}
        </SurfaceCard>

        {/* 5. Network & Local Lookup Cache Controls (SCAN-02 / TC-12) */}
        <SurfaceCard style={styles.probeCard}>
          <View style={styles.probeHeader}>
            <View style={styles.probeTitleRow}>
              <Ionicons
                name={isOfflineMode ? 'cloud-offline-outline' : 'cloud-done-outline'}
                size={19}
                color={isOfflineMode ? COLORS.warning : COLORS.primary}
              />
              <Text style={styles.probeTitle}>5. Mạng & Cache cục bộ (SCAN-02)</Text>
            </View>
            <StatusPill
              compact
              icon={isOfflineMode ? 'cloud-offline-outline' : 'wifi-outline'}
              label={isOfflineMode ? 'Ngoại tuyến' : 'Trực tuyến'}
              bg={isOfflineMode ? COLORS.warningBg : COLORS.successBg}
              border={isOfflineMode ? COLORS.warningBorder : COLORS.successBorder}
              textColor={isOfflineMode ? COLORS.warningText : COLORS.successText}
            />
          </View>

          <Text style={styles.muted}>
            Dùng công tắc bên dưới để thử nghiệm nhanh TC-12 (cache còn hạn / cache hết hạn /
            offline miss) ngay trên thiết bị thật.
          </Text>

          <View style={styles.cacheBtnRow}>
            <Pressable style={styles.cacheActionBtn} onPress={handleToggleOffline}>
              <Ionicons
                name={isOfflineMode ? 'wifi-outline' : 'cloud-offline-outline'}
                size={15}
                color={COLORS.primaryDark}
              />
              <Text style={styles.cacheActionText}>
                {isOfflineMode ? 'Bật lại mạng' : 'Mô phỏng mất mạng'}
              </Text>
            </Pressable>

            <Pressable style={styles.cacheActionBtn} onPress={refreshCacheRows}>
              <Ionicons name="refresh" size={15} color={COLORS.primaryDark} />
              <Text style={styles.cacheActionText}>Tải lại ({cacheRows.length})</Text>
            </Pressable>

            <Pressable style={styles.cacheActionBtn} onPress={handleExpireCache}>
              <Ionicons name="time-outline" size={15} color={COLORS.warningText} />
              <Text style={[styles.cacheActionText, { color: COLORS.warningText }]}>
                Làm hết hạn
              </Text>
            </Pressable>

            <Pressable style={styles.cacheActionBtn} onPress={handleClearCache}>
              <Ionicons name="trash-outline" size={15} color={COLORS.dangerText} />
              <Text style={[styles.cacheActionText, { color: COLORS.dangerText }]}>Xóa cache</Text>
            </Pressable>
          </View>

          {cacheRows.length === 0 ? (
            <Text style={styles.muted}>Bảng SQLite lookup_cache hiện đang trống.</Text>
          ) : (
            <View style={styles.probeMetrics}>
              {cacheRows.slice(0, 6).map((row) => {
                const nowSec = Math.floor(Date.now() / 1000);
                const expired = row.verified_until <= nowSec;
                return (
                  <View key={`${row.market}:${row.gtin14}`} style={styles.metricRow}>
                    <View style={{ flex: 1 }}>
                      <Text style={[styles.metricValue, TABULAR_NUMS, { textAlign: 'left' }]}>
                        {row.gtin14} · {row.payload.product?.name ?? row.lookup_status}
                      </Text>
                      <Text style={styles.slotOwner}>
                        {row.lookup_status} · {expired ? 'Hết hạn xác minh' : 'Còn hạn'} · {row.etag}
                      </Text>
                    </View>
                  </View>
                );
              })}
            </View>
          )}
        </SurfaceCard>

        {/* 6. App-Private OCR Temp Storage & Crash Recovery (SCAN-03 Part 1) */}
        <SurfaceCard style={styles.probeCard}>
          <View style={styles.probeHeader}>
            <View style={styles.probeTitleRow}>
              <Ionicons name="folder-outline" size={19} color={COLORS.primary} />
              <Text style={styles.probeTitle}>6. Ảnh tạm OCR riêng tư (SCAN-03)</Text>
            </View>
            <StatusPill
              compact
              icon="shield-checkmark-outline"
              label="Sandbox app"
              bg={COLORS.primarySoft}
              border="#BCE3DC"
              textColor={COLORS.primaryDark}
            />
          </View>

          <MetricRow
            label="Số phiên ảnh tạm đang mở"
            value={`${tempSessionDirs.length} thư mục`}
          />
          <MetricRow
            label="Dọn sau crash lúc khởi động"
            value={
              lastTempSweep
                ? `${lastTempSweep.deletedDirs} phiên cũ đã dọn`
                : 'Đã kiểm tra sạch'
            }
          />
          <Pressable style={styles.cacheActionBtn} onPress={handleSweepTemp}>
            <Ionicons name="trash-bin-outline" size={15} color={COLORS.dangerText} />
            <Text style={[styles.cacheActionText, { color: COLORS.dangerText }]}>
              Dọn ảnh tạm ngay
            </Text>
          </Pressable>
        </SurfaceCard>

        {/* 7. Real offline OCR (SCAN-03 Part 2) */}
        <SurfaceCard style={styles.probeCard}>
          <View style={styles.probeHeader}>
            <View style={styles.probeTitleRow}>
              <Ionicons name="scan-circle-outline" size={19} color={COLORS.primary} />
              <Text style={styles.probeTitle}>7. OCR offline thật (SCAN-03)</Text>
            </View>
            <ProbeBadge result={ocrProbe} />
          </View>
          <Text style={styles.muted}>
            Chạy YOLOv8n + PP-OCRv4 (det/rec) bằng onnxruntime-react-native trên 2 ảnh mẫu đóng gói
            sẵn (TC-05 lóa, TC-16 sạch). Không dùng mạng.
          </Text>
          <View style={styles.cacheBtnRow}>
            <Pressable style={styles.cacheActionBtn} onPress={runOcrProbe} disabled={ocrProbeRunning}>
              <Ionicons name="play" size={15} color={COLORS.primaryDark} />
              <Text style={styles.cacheActionText}>
                {ocrProbeRunning ? 'Đang chạy OCR...' : 'Chạy kiểm thử OCR offline'}
              </Text>
            </Pressable>
            <Pressable style={styles.cacheActionBtn} onPress={() => setDiagCaptureVisible(true)}>
              <Ionicons name="camera-outline" size={15} color={COLORS.primaryDark} />
              <Text style={styles.cacheActionText}>Chụp nhãn thật</Text>
            </Pressable>
          </View>
          {ocrProbeRunning ? <Text style={styles.muted}>Lần đầu cần nạp 3 model ONNX (~27 MB)...</Text> : null}
          {ocrProbe ? (
            <View style={styles.probeMetrics}>
              <MetricRow label="Model" value={ocrProbe.modelVersion} />
              <MetricRow label="Nạp 3 model (lần đầu)" value={`${ocrProbe.initMs} ms`} />
              {ocrProbe.models.map((m) => (
                <MetricRow
                  key={m.file}
                  label={m.file.replace('.onnx', '')}
                  value={`${(m.sizeBytes / 1048576).toFixed(1)} MB · ${m.sha256.slice(0, 10)}…`}
                />
              ))}
              {ocrProbe.error ? <Text style={styles.errText}>{ocrProbe.error}</Text> : null}
              {ocrProbe.samples.map((s) => (
                <View key={s.sample} style={styles.ocrSample}>
                  <View style={styles.probeHeader}>
                    <Text style={styles.slotName}>{s.sample}</Text>
                    <ProbeBadge result={{ ok: s.pass }} />
                  </View>
                  <Text style={styles.slotOwner}>{s.expectation}</Text>
                  {s.checks.map((c) => (
                    <Text
                      key={c.name}
                      style={[styles.slotOwner, { color: c.ok ? COLORS.successText : COLORS.dangerText }]}
                    >
                      {c.ok ? '✓' : '✗'} {c.name}: {c.detail}
                    </Text>
                  ))}
                  <Text style={[styles.slotOwner, TABULAR_NUMS]}>
                    YOLO {s.timings.yoloMs} ms · Det {s.timings.detMs} ms · Rec {s.timings.recMs} ms (
                    {s.timings.recLines} dòng) · Tổng {s.timings.totalMs} ms
                  </Text>
                </View>
              ))}
              <Pressable style={styles.jsonToggle} onPress={() => toggleJson('ocr')}>
                <Text style={styles.jsonToggleText}>
                  {expandedJson.ocr ? 'Ẩn JSON chi tiết' : 'Xem JSON chi tiết'}
                </Text>
              </Pressable>
              {expandedJson.ocr ? (
                <Text style={styles.monoBox}>{JSON.stringify(ocrProbe, null, 2)}</Text>
              ) : null}
            </View>
          ) : null}
        </SurfaceCard>

        {/* Module Registry Status */}
        <SurfaceCard style={styles.probeCard}>
          <SectionTitle icon="git-network-outline" title="Điểm cắm Module Registry" />
          {moduleSlots.map((slot) => (
            <View key={slot.name} style={styles.slotRow}>
              <Ionicons name={slot.icon} size={17} color={COLORS.primary} />
              <View style={{ flex: 1 }}>
                <Text style={styles.slotName}>{slot.name}</Text>
                <Text style={styles.slotOwner}>{slot.owner}</Text>
              </View>
              <View style={styles.slotPill}>
                <Text style={styles.slotPillText}>{slot.status}</Text>
              </View>
            </View>
          ))}
        </SurfaceCard>
      </ScrollView>

      <OcrCaptureModal
        visible={diagCaptureVisible}
        scanId="diagnostics-live"
        initialRegion="nutrition"
        productLabel="Kiểm thử OCR trên thiết bị"
        onClose={() => {
          setDiagCaptureVisible(false);
          ModuleRegistry.ocr.tempStorage.cleanupScanSession('diagnostics-live').catch(() => {});
          refreshTempSummary();
        }}
        onAccept={(result) => {
          showToast(
            'success',
            'OCR thật hoàn tất',
            `${result.usable_regions.length} vùng dùng được · ${result.latency_ms} ms`,
          );
        }}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: COLORS.canvas },
  scroll: { flex: 1 },
  content: { padding: 16, gap: 14, paddingBottom: 28 },

  healthHero: {
    backgroundColor: COLORS.darkCard,
    borderRadius: RADIUS.xl,
    padding: 18,
    gap: 14,
  },
  healthTop: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  healthEyebrow: {
    fontSize: 11,
    fontWeight: '800',
    color: '#5EEAD4',
    letterSpacing: 0.7,
  },
  healthTitle: { fontSize: 20, fontWeight: '800', color: '#FFFFFF' },
  healthMeta: { fontSize: 13, color: '#CBD5E1' },
  scoreRing: {
    width: 56,
    height: 56,
    borderRadius: 28,
    backgroundColor: 'rgba(20, 184, 166, 0.2)',
    borderWidth: 2,
    borderColor: '#14B8A6',
    alignItems: 'center',
    justifyContent: 'center',
  },
  scoreNumber: { fontSize: 16, fontWeight: '800', color: '#99F6E4' },

  probeCard: { gap: 10 },
  probeHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  probeTitleRow: { flexDirection: 'row', alignItems: 'center', gap: 8, flex: 1 },
  probeTitle: { fontSize: 15.5, fontWeight: '800', color: COLORS.text, flexShrink: 1 },
  probeActions: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  retryChip: {
    backgroundColor: COLORS.primarySoft,
    borderWidth: 1,
    borderColor: '#BCE3DC',
    borderRadius: RADIUS.pill,
    paddingHorizontal: 11,
    paddingVertical: 5,
  },
  retryChipText: { fontSize: 12.5, fontWeight: '700', color: COLORS.primaryDark },

  probeMetrics: {
    gap: 7,
    borderTopWidth: 1,
    borderTopColor: COLORS.border,
    paddingTop: 10,
  },
  metricRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: 10,
  },
  metricLabel: { fontSize: 13.5, color: COLORS.textSecondary, fontWeight: '600' },
  metricValue: { fontSize: 13.5, color: COLORS.text, fontWeight: '700', flexShrink: 1, textAlign: 'right' },
  muted: { fontSize: 13.5, color: COLORS.textSecondary, lineHeight: 20 },
  errText: { fontSize: 13, color: COLORS.dangerText, fontWeight: '600' },

  jsonToggle: { alignSelf: 'flex-start', paddingVertical: 4 },
  jsonToggleText: { fontSize: 13, fontWeight: '700', color: COLORS.primary },
  monoBox: {
    fontFamily: MONO_FONT,
    fontSize: 11.5,
    color: COLORS.textSecondary,
    backgroundColor: COLORS.subtleSurface,
    borderWidth: 1,
    borderColor: COLORS.border,
    borderRadius: RADIUS.sm,
    padding: 10,
  },

  slotRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingVertical: 7,
    borderBottomWidth: 1,
    borderBottomColor: COLORS.border,
  },
  slotName: { fontSize: 14, fontWeight: '700', color: COLORS.text },
  slotOwner: { fontSize: 12, color: COLORS.textMuted },
  slotPill: {
    backgroundColor: COLORS.mutedSurface,
    borderRadius: RADIUS.pill,
    paddingHorizontal: 10,
    paddingVertical: 4,
  },
  slotPillText: { fontSize: 11.5, fontWeight: '700', color: COLORS.textSecondary },
  cacheBtnRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
  cacheActionBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    backgroundColor: COLORS.primarySoft,
    borderWidth: 1,
    borderColor: '#BCE3DC',
    borderRadius: RADIUS.pill,
    paddingHorizontal: 11,
    paddingVertical: 7,
  },
  cacheActionText: { fontSize: 12.5, fontWeight: '700', color: COLORS.primaryDark },
  ocrSample: {
    gap: 4,
    backgroundColor: COLORS.subtleSurface,
    borderWidth: 1,
    borderColor: COLORS.border,
    borderRadius: RADIUS.sm,
    padding: 10,
  },
});
