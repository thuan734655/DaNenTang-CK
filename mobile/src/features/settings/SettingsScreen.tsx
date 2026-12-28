import { Ionicons } from '@expo/vector-icons';
import { useFocusEffect } from '@react-navigation/native';
import * as AuthSession from 'expo-auth-session';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Alert,
  AppState,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  Share,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';

import { APP_CONFIG } from '../../app/config';
import type { KnowledgePackageStatus } from '../../app/contracts';
import { liveKnowledgeModule } from '../../knowledge';
import { useScanSession } from '../../app/ScanSessionContext';
import { defaultLookupCacheStore, ModuleRegistry } from '../../app/moduleRegistry';
import { sqliteProfileModule } from '../../storage/sqliteProfiles';
import {
  buildKeycloakDiscovery,
  DeviceIdentityKeys,
  DeviceState,
  exchangeMobileAuthCode,
  ExpoSqliteSyncOutboxAdapter,
  formatShortFingerprint,
  getDefaultMobileOidcConfig,
  getOrCreateDeviceIdentityKeys,
  isTokenExpired,
  loadEpochKey,
  loadOidcTokens,
  logoutMobileOidc,
  OidcTokenBundle,
  PairingBundle,
  ServerDeviceRecord,
  SyncApiError,
  SyncEngine,
  SyncPairingClient,
} from '../../sync';
import {
  PrimaryButton,
  ScreenHeader,
  SecondaryButton,
  SectionTitle,
  StatusPill,
  SurfaceCard,
} from '../../ui/components';
import { formatFriendlySyncState } from '../../ui/formatters';
import { COLORS, RADIUS, TABULAR_NUMS } from '../../ui/theme';
import { toUserFriendlyAuthError, toUserFriendlySyncError } from '../../ui/userFriendlyErrors';
import { DiagnosticsScreen } from '../diagnostics/DiagnosticsScreen';

function ServerKnowledgeCard() {
  const [online, setOnline] = useState<boolean | null>(null);
  const [pkg, setPkg] = useState<KnowledgePackageStatus>();
  const [busy, setBusy] = useState(false);
  const [refresh, setRefresh] = useState(0);

  useFocusEffect(useCallback(() => {
    let timer: ReturnType<typeof setInterval> | undefined;
    let request: AbortController | undefined;
    const poll = async () => {
      const controller = new AbortController();
      request = controller;
      const timeout = setTimeout(() => controller.abort(), 3000);
      let ok = false;
      try {
        const response = await fetch(APP_CONFIG.apiBaseUrl.replace(/\/+$/, '') + '/health', {
          signal: controller.signal,
          headers: { 'Cache-Control': 'no-cache' },
        });
        ok = response.ok && (await response.json()).status === 'ok';
      } catch {
        // Wi-Fi may still be connected when the API is unreachable.
      } finally {
        clearTimeout(timeout);
      }
      if (request !== controller) return;
      setOnline(ok);
      const status = await liveKnowledgeModule.getPackageStatus();
      if (request === controller) setPkg(status);
    };
    const stop = () => {
      clearInterval(timer);
      request?.abort();
      request = undefined;
    };
    const resume = () => {
      stop();
      setOnline(null);
      void poll();
      timer = setInterval(poll, 5000);
    };
    if (AppState.currentState !== 'background') resume();
    const listener = AppState.addEventListener('change', state => {
      if (state === 'active') resume();
      else stop();
    });
    return () => { listener.remove(); stop(); };
  }, [refresh]));

  const checkUpdate = async () => {
    setBusy(true);
    try {
      setPkg(await liveKnowledgeModule.syncLatestRelease());
    } finally {
      setBusy(false);
      setRefresh(value => value + 1);
    }
  };
  const installed = pkg?.installedAt ? new Date(pkg.installedAt) : null;
  return (
    <SurfaceCard style={{ gap: 12 }}>
      <View style={[styles.kvRow, { flexWrap: 'wrap' }]}>
        <SectionTitle icon="server-outline" title="Máy chủ" />
        <StatusPill
          compact
          icon={online === null ? 'time-outline' : online ? 'checkmark-circle' : 'cloud-offline-outline'}
          label={online === null ? 'Đang kiểm tra…' : online ? 'Đã kết nối' : 'Mất kết nối'}
          bg={online === null ? COLORS.neutralBg : online ? COLORS.successBg : COLORS.dangerBg}
          border={online === null ? COLORS.neutralBorder : online ? COLORS.successBorder : COLORS.dangerBorder}
          textColor={online === null ? COLORS.neutralText : online ? COLORS.successText : COLORS.dangerText}
        />
      </View>
      <View style={styles.kvRow}>
        <Text style={styles.kvLabel}>Gói tri thức</Text>
        <Text style={styles.kvValue}>
          {!pkg ? 'Đang đọc…' : pkg.installed ? `Phiên bản #${pkg.release_no}` : 'Tích hợp sẵn'}
        </Text>
      </View>
      {installed && (
        <Text style={styles.helperText}>Cập nhật lần cuối · {installed.toLocaleString('vi-VN')}</Text>
      )}
      <Text style={styles.helperText} accessibilityLiveRegion="polite">
        {busy ? 'Đang kiểm tra gói tri thức…' : online === false
          ? 'Không thể kiểm tra cập nhật. Ứng dụng tiếp tục dùng dữ liệu trên thiết bị.'
          : pkg?.note}
      </Text>
      <SecondaryButton icon="refresh-outline" label="Kiểm tra cập nhật" loading={busy} onPress={checkUpdate} />
    </SurfaceCard>
  );
}

export function SettingsScreen() {
  const { showToast, devModeEnabled, setDevModeEnabled } = useScanSession();

  const [tokens, setTokens] = useState<OidcTokenBundle | null>(null);
  const [authError, setAuthError] = useState<string | null>(null);
  const [authBusy, setAuthBusy] = useState(false);

  const syncClient = useMemo(() => new SyncPairingClient(), []);
  const outboxAdapter = useMemo(() => new ExpoSqliteSyncOutboxAdapter(), []);
  const syncEngine = useMemo(() => new SyncEngine({ outbox: outboxAdapter }), [outboxAdapter]);

  const [deviceKeys, setDeviceKeys] = useState<DeviceIdentityKeys | null>(null);
  const [syncAccountId, setSyncAccountId] = useState<string | null>(null);
  const [deviceState, setDeviceState] = useState<DeviceState | 'unregistered'>('unregistered');
  const [pairedDevices, setPairedDevices] = useState<ServerDeviceRecord[]>([]);
  const [manageDevicesOpen, setManageDevicesOpen] = useState(false);
  const [addPhoneOpen, setAddPhoneOpen] = useState(false);
  const [pairingCodeText, setPairingCodeText] = useState<string | null>(null);
  const [confirmBundleInput, setConfirmBundleInput] = useState('');
  const [pendingPairingApproval, setPendingPairingApproval] = useState<{
    bundle: PairingBundle;
    recipient: ServerDeviceRecord;
    expectedEpoch: number;
    expectedSet: number;
  } | null>(null);
  const [pendingRevokeDevice, setPendingRevokeDevice] = useState<ServerDeviceRecord | null>(null);
  const [syncBusy, setSyncBusy] = useState(false);
  const [syncMessage, setSyncMessage] = useState<string | null>(null);
  const [syncError, setSyncError] = useState<string | null>(null);
  const [clearingCache, setClearingCache] = useState(false);

  const [devModalVisible, setDevModalVisible] = useState(false);
  const tapCountRef = useRef(0);
  const tapTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const oidcConfig = useMemo(() => getDefaultMobileOidcConfig(), []);
  const discovery = useMemo(() => buildKeycloakDiscovery(oidcConfig.issuer), [oidcConfig.issuer]);
  const [request, response, promptAsync] = AuthSession.useAuthRequest(
    {
      clientId: oidcConfig.clientId,
      scopes: oidcConfig.scopes,
      redirectUri: oidcConfig.redirectUri,
      usePKCE: true,
    },
    discovery,
  );

  useEffect(() => {
    let mounted = true;
    loadOidcTokens()
      .then((saved) => {
        if (mounted && saved && !isTokenExpired(saved)) {
          setTokens(saved);
        }
      })
      .catch(() => undefined);
    getOrCreateDeviceIdentityKeys()
      .then((keys) => {
        if (mounted) {
          setDeviceKeys(keys);
        }
      })
      .catch(() => undefined);
    outboxAdapter
      .getVaultSyncState()
      .then((v) => {
        if (mounted && v?.account_id && v.account_id !== 'local-default-account') {
          setSyncAccountId(v.account_id);
        }
      })
      .catch(() => undefined);
    return () => {
      mounted = false;
      if (tapTimerRef.current) {
        clearTimeout(tapTimerRef.current);
      }
    };
  }, [outboxAdapter]);

  useEffect(() => {
    if (response?.type === 'success' && response.params.code && request?.codeVerifier) {
      setAuthBusy(true);
      setAuthError(null);
      exchangeMobileAuthCode({
        code: response.params.code,
        codeVerifier: request.codeVerifier,
        config: oidcConfig,
      })
        .then((bundle) => {
          setTokens(bundle);
          showToast('success', 'Đăng nhập thành công', 'Bạn có thể đồng bộ hồ sơ gia đình ngay.');
        })
        .catch((err) => {
          setAuthError(toUserFriendlyAuthError(err));
        })
        .finally(() => {
          setAuthBusy(false);
        });
    } else if (response?.type === 'error') {
      setAuthError(toUserFriendlyAuthError(response.error));
    }
  }, [response, request, oidcConfig, showToast]);

  const refreshSyncDevices = useCallback(
    async (accountId: string, keys: DeviceIdentityKeys, accessToken: string) => {
      const list = await syncClient.listDevices(accessToken, accountId, keys);
      setPairedDevices(list.devices);
      const self = list.devices.find((d) => d.device_id === keys.deviceId);
      const nextState: DeviceState | 'unregistered' = self ? self.state : 'unregistered';
      setDeviceState(nextState);
      if (self) {
        await outboxAdapter.ensureVaultSyncState({
          accountId,
          deviceId: keys.deviceId,
          currentEpoch: list.current_epoch,
          noncePrefix: self.nonce_prefix,
        });
      }
      if (nextState === 'trusted') {
        const existingEpochKey = await loadEpochKey(accountId, list.current_epoch);
        if (!existingEpochKey) {
          await syncClient.fetchAndUnwrapEnvelopes({
            accessToken,
            accountId,
            recipientKeys: keys,
            devices: list.devices,
          });
        }
        sqliteProfileModule.setSyncEnqueueHandler(async (ev) => {
          await syncEngine.enqueueProfileChange({
            accountId,
            deviceId: keys.deviceId,
            ...ev,
          });
        });
      } else {
        sqliteProfileModule.setSyncEnqueueHandler(undefined);
      }
      return { list, nextState };
    },
    [outboxAdapter, syncClient, syncEngine],
  );

  const handleOneTapSync = async () => {
    if (!tokens?.accessToken || !deviceKeys) return;
    setSyncBusy(true);
    setSyncError(null);
    setSyncMessage(null);
    try {
      let accountId = syncAccountId;
      let currentState = deviceState;

      if (!accountId || currentState === 'unregistered') {
        const reg = await syncClient.registerDevice(tokens.accessToken, deviceKeys);
        accountId = reg.account_id;
        setSyncAccountId(reg.account_id);
        const refreshed = await refreshSyncDevices(reg.account_id, deviceKeys, tokens.accessToken);
        currentState = refreshed.nextState;
      }

      if (currentState === 'pending') {
        const latest = await syncClient.listDevices(tokens.accessToken, accountId, deviceKeys);
        setPairedDevices(latest.devices);
        const unlocked = await syncClient.fetchAndUnwrapEnvelopes({
          accessToken: tokens.accessToken,
          accountId,
          recipientKeys: deviceKeys,
          devices: latest.devices,
        });
        const refreshed = await refreshSyncDevices(accountId, deviceKeys, tokens.accessToken);
        currentState = refreshed.nextState;
        if (currentState !== 'trusted' && unlocked.length === 0) {
          setSyncMessage(
            'Điện thoại này đang chờ máy chính xác nhận. Hãy mở mục "Quản lý điện thoại liên kết" để tạo mã gửi sang máy chính.',
          );
          return;
        }
      }

      if (currentState === 'revoked') {
        setSyncError('Điện thoại này đã bị ngắt kết nối khỏi tài khoản gia đình.');
        return;
      }

      const refreshKeys = async () => {
        const latest = await syncClient.listDevices(tokens.accessToken, accountId!, deviceKeys);
        setPairedDevices(latest.devices);
        const self = latest.devices.find((d) => d.device_id === deviceKeys.deviceId);
        if (self) {
          setDeviceState(self.state);
          await outboxAdapter.updateVaultEpoch(accountId!, latest.current_epoch);
        }
        await syncClient.fetchAndUnwrapEnvelopes({
          accessToken: tokens.accessToken,
          accountId: accountId!,
          recipientKeys: deviceKeys,
          devices: latest.devices,
        });
        return latest.current_epoch;
      };

      const pushed = await syncEngine.flushOutbox({
        accessToken: tokens.accessToken,
        accountId,
        keys: deviceKeys,
        onRefreshEpochKeys: refreshKeys,
      });
      await syncEngine.pullChanges({
        accessToken: tokens.accessToken,
        accountId,
        keys: deviceKeys,
        onRefreshEpochKeys: refreshKeys,
      });
      sqliteProfileModule.notifyExternalChange();
      setSyncMessage(
        pushed.conflicts > 0
          ? 'Đã đồng bộ xong. Có thay đổi xung đột cần bạn xác nhận ở tab Gia đình.'
          : 'Đã đồng bộ hồ sơ gia đình mới nhất.',
      );
    } catch (err) {
      if (err instanceof SyncApiError && err.status === 403) {
        setDeviceState('revoked');
        sqliteProfileModule.setSyncEnqueueHandler(undefined);
      }
      setSyncError(toUserFriendlySyncError(err));
    } finally {
      setSyncBusy(false);
    }
  };

  const handleCreatePairingCode = async () => {
    if (!tokens?.accessToken || !deviceKeys || !syncAccountId) return;
    setSyncBusy(true);
    setSyncError(null);
    setSyncMessage(null);
    try {
      const bundle = await syncClient.createPairingBundle(
        tokens.accessToken,
        syncAccountId,
        deviceKeys,
      );
      setPairingCodeText(JSON.stringify(bundle));
      setSyncMessage('Đã tạo mã liên kết. Hãy gửi mã này sang điện thoại chính để xác nhận.');
    } catch (err) {
      setSyncError(toUserFriendlySyncError(err));
    } finally {
      setSyncBusy(false);
    }
  };

  const handleSharePairingCode = async () => {
    if (!pairingCodeText) return;
    try {
      await Share.share({
        message: pairingCodeText,
        title: 'Mã liên kết thiết bị NutriGuard AI',
      });
    } catch {
      // User dismissed share sheet
    }
  };

  const handlePreparePairingApproval = async () => {
    if (!tokens?.accessToken || !deviceKeys || !syncAccountId) return;
    setSyncBusy(true);
    setSyncError(null);
    setSyncMessage(null);
    try {
      const bundle = JSON.parse(confirmBundleInput.trim()) as PairingBundle;
      const latest = await syncClient.listDevices(tokens.accessToken, syncAccountId, deviceKeys);
      const recipient = latest.devices.find((d) => d.device_id === bundle.recipient);
      if (!recipient || recipient.fingerprint !== bundle.fingerprint) {
        throw new Error('Mã liên kết không hợp lệ');
      }
      setPendingPairingApproval({
        bundle,
        recipient,
        expectedEpoch: latest.current_epoch,
        expectedSet: latest.device_set_version,
      });
    } catch (err) {
      setSyncError(toUserFriendlySyncError(err));
    } finally {
      setSyncBusy(false);
    }
  };

  const executeApprovedPairing = async () => {
    if (!tokens?.accessToken || !deviceKeys || !syncAccountId || !pendingPairingApproval) return;
    setSyncBusy(true);
    setSyncError(null);
    setSyncMessage(null);
    try {
      await syncClient.confirmPairing({
        accessToken: tokens.accessToken,
        accountId: syncAccountId,
        issuerKeys: deviceKeys,
        bundle: pendingPairingApproval.bundle,
        expectedEpoch: pendingPairingApproval.expectedEpoch,
        expectedSet: pendingPairingApproval.expectedSet,
        recipientDevice: pendingPairingApproval.recipient,
      });
      setPendingPairingApproval(null);
      setConfirmBundleInput('');
      setAddPhoneOpen(false);
      await refreshSyncDevices(syncAccountId, deviceKeys, tokens.accessToken);
      setSyncMessage('Đã liên kết điện thoại mới thành công.');
    } catch (err) {
      setSyncError(toUserFriendlySyncError(err));
    } finally {
      setSyncBusy(false);
    }
  };

  const executeRevokeDevice = async () => {
    if (!tokens?.accessToken || !deviceKeys || !syncAccountId || !pendingRevokeDevice) return;
    setSyncBusy(true);
    setSyncError(null);
    setSyncMessage(null);
    try {
      const latest = await syncClient.listDevices(tokens.accessToken, syncAccountId, deviceKeys);
      const res = await syncClient.revokeDevice({
        accessToken: tokens.accessToken,
        accountId: syncAccountId,
        issuerKeys: deviceKeys,
        targetDeviceId: pendingRevokeDevice.device_id,
        expectedEpoch: latest.current_epoch,
        expectedSet: latest.device_set_version,
        trustedDevices: latest.devices,
      });
      await outboxAdapter.updateVaultEpoch(syncAccountId, res.current_epoch);
      setPendingRevokeDevice(null);
      await refreshSyncDevices(syncAccountId, deviceKeys, tokens.accessToken);
      setSyncMessage('Đã ngắt kết nối thiết bị thành công.');
    } catch (err) {
      setSyncError(toUserFriendlySyncError(err));
    } finally {
      setSyncBusy(false);
    }
  };

  const handleLogout = async () => {
    await logoutMobileOidc({ config: oidcConfig });
    setTokens(null);
    setAuthError(null);
    setSyncMessage(null);
    setSyncError(null);
    showToast('info', 'Đã đăng xuất', 'Hồ sơ gia đình trên máy vẫn được giữ nguyên.');
  };

  const handleClearProductCache = () => {
    const performClear = async () => {
      setClearingCache(true);
      try {
        await defaultLookupCacheStore.clear();
        await ModuleRegistry.ocr.tempStorage.sweepCrashOrphans({ activeScanId: null });
        showToast('success', 'Đã dọn dữ liệu tạm sản phẩm', 'Ứng dụng sẽ tải thông tin mới khi có mạng.');
      } catch {
        showToast('warning', 'Không thể dọn dữ liệu tạm', 'Vui lòng thử lại sau.');
      } finally {
        setClearingCache(false);
      }
    };

    if (Platform.OS === 'web' && typeof globalThis.confirm === 'function') {
      if (globalThis.confirm('Xóa thông tin sản phẩm đã lưu tạm trên máy?')) {
        void performClear();
      }
      return;
    }

    Alert.alert(
      'Xóa bộ nhớ tạm sản phẩm',
      'Thao tác này chỉ xóa thông tin sản phẩm đã lưu tạm, không ảnh hưởng đến hồ sơ gia đình của bạn.',
      [
        { text: 'Hủy', style: 'cancel' },
        { text: 'Xóa', style: 'destructive', onPress: () => void performClear() },
      ],
    );
  };

  const handleVersionTap = () => {
    if (devModeEnabled) {
      setDevModalVisible(true);
      return;
    }
    tapCountRef.current += 1;
    if (tapTimerRef.current) {
      clearTimeout(tapTimerRef.current);
    }
    tapTimerRef.current = setTimeout(() => {
      tapCountRef.current = 0;
    }, 4000);

    if (tapCountRef.current >= 7) {
      tapCountRef.current = 0;
      setDevModeEnabled(true);
      setDevModalVisible(true);
    }
  };

  const isSignedIn = Boolean(tokens && !isTokenExpired(tokens));
  const syncBadge = formatFriendlySyncState(deviceState);
  const syncBadgeColors =
    syncBadge.tone === 'success'
      ? { bg: COLORS.successBg, border: COLORS.successBorder, text: COLORS.successText, icon: 'shield-checkmark' as const }
      : syncBadge.tone === 'warning'
        ? { bg: COLORS.warningBg, border: COLORS.warningBorder, text: COLORS.warningText, icon: 'time-outline' as const }
        : syncBadge.tone === 'danger'
          ? { bg: COLORS.dangerBg, border: COLORS.dangerBorder, text: COLORS.dangerText, icon: 'ban-outline' as const }
          : { bg: COLORS.neutralBg, border: COLORS.neutralBorder, text: COLORS.neutralText, icon: 'cloud-offline-outline' as const };

  return (
    <View style={styles.root}>
      <ScreenHeader
        title="Cài đặt"
        subtitle="Tài khoản, đồng bộ và quyền riêng tư"
      />

      <ScrollView
        style={styles.scroll}
        contentContainerStyle={styles.content}
        showsVerticalScrollIndicator={false}
      >
        <ServerKnowledgeCard />
        {/* 1. Family Account Card */}
        <SurfaceCard style={{ gap: 12 }}>
          <SectionTitle icon="person-circle-outline" title="Tài khoản gia đình" />
          <View style={styles.kvRow}>
            <Text style={styles.kvLabel}>Trạng thái</Text>
            <StatusPill
              compact
              icon={isSignedIn ? 'checkmark-circle' : 'person-outline'}
              label={isSignedIn ? 'Đã đăng nhập' : 'Chưa đăng nhập'}
              bg={isSignedIn ? COLORS.successBg : COLORS.neutralBg}
              border={isSignedIn ? COLORS.successBorder : COLORS.neutralBorder}
              textColor={isSignedIn ? COLORS.successText : COLORS.neutralText}
            />
          </View>
          <Text style={styles.helperText}>
            {isSignedIn
              ? 'Tài khoản đã sẵn sàng để sao lưu và đồng bộ hồ sơ gia đình giữa nhiều điện thoại.'
              : 'Không bắt buộc đăng nhập để quét thực phẩm. Đăng nhập nếu bạn muốn đồng bộ hồ sơ sang điện thoại khác.'}
          </Text>

          {authError ? <Text style={styles.errorText}>{authError}</Text> : null}

          {isSignedIn ? (
            <SecondaryButton
              label="Đăng xuất"
              icon="log-out-outline"
              disabled={authBusy}
              onPress={() => void handleLogout()}
            />
          ) : (
            <PrimaryButton
              label={authBusy ? 'Đang đăng nhập...' : 'Đăng nhập tài khoản'}
              icon="log-in-outline"
              loading={authBusy}
              disabled={!request}
              onPress={() => {
                setAuthError(null);
                void promptAsync();
              }}
            />
          )}
        </SurfaceCard>

        {/* 2. Multi-device Sync Card */}
        <SurfaceCard style={{ gap: 12 }}>
          <SectionTitle icon="sync-outline" title="Đồng bộ nhiều điện thoại" />

          {!isSignedIn ? (
            <Text style={styles.helperText}>
              Hãy đăng nhập tài khoản gia đình ở mục trên để bật đồng bộ bảo mật giữa các điện thoại trong nhà.
            </Text>
          ) : (
            <>
              <View style={styles.kvRow}>
                <Text style={styles.kvLabel}>Trạng thái đồng bộ</Text>
                <StatusPill
                  compact
                  icon={syncBadgeColors.icon}
                  label={syncBadge.label}
                  bg={syncBadgeColors.bg}
                  border={syncBadgeColors.border}
                  textColor={syncBadgeColors.text}
                />
              </View>

              {deviceKeys ? (
                <View style={styles.kvRow}>
                  <Text style={styles.kvLabel}>Mã xác thực máy này</Text>
                  <Text style={[styles.kvValue, TABULAR_NUMS]}>
                    {formatShortFingerprint(deviceKeys.fingerprint)}
                  </Text>
                </View>
              ) : null}

              {syncError ? <Text style={styles.errorText}>{syncError}</Text> : null}
              {syncMessage ? <Text style={styles.successText}>{syncMessage}</Text> : null}

              <PrimaryButton
                label={syncBusy ? 'Đang đồng bộ...' : 'Đồng bộ ngay'}
                icon="cloud-upload-outline"
                loading={syncBusy}
                disabled={deviceState === 'revoked'}
                onPress={() => void handleOneTapSync()}
              />

              <Pressable
                onPress={() => setManageDevicesOpen((v) => !v)}
                style={styles.expandToggle}
                accessibilityRole="button"
                accessibilityState={{ expanded: manageDevicesOpen }}
              >
                <Text style={styles.expandToggleText}>
                  {manageDevicesOpen ? 'Ẩn quản lý điện thoại liên kết ▴' : 'Quản lý điện thoại liên kết ▾'}
                </Text>
              </Pressable>

              {manageDevicesOpen ? (
                <View style={styles.devicesDrawer}>
                  {deviceState === 'pending' ? (
                    <View style={{ gap: 8 }}>
                      <SecondaryButton
                        label="Tạo mã liên kết cho máy chính"
                        icon="key-outline"
                        disabled={syncBusy}
                        onPress={() => void handleCreatePairingCode()}
                      />
                      {pairingCodeText ? (
                        <View style={styles.codeBox}>
                          <Text style={styles.codeBoxHint}>
                            Gửi mã này sang điện thoại chính đã đăng nhập cùng tài khoản:
                          </Text>
                          <Text numberOfLines={2} ellipsizeMode="middle" style={styles.codePreview}>
                            {pairingCodeText}
                          </Text>
                          <SecondaryButton
                            label="Chia sẻ mã liên kết"
                            icon="share-social-outline"
                            onPress={() => void handleSharePairingCode()}
                          />
                        </View>
                      ) : null}
                    </View>
                  ) : null}

                  {deviceState === 'trusted' ? (
                    <View style={{ gap: 8 }}>
                      <SecondaryButton
                        label={addPhoneOpen ? 'Đóng khung thêm điện thoại' : 'Thêm điện thoại mới'}
                        icon="phone-portrait-outline"
                        onPress={() => setAddPhoneOpen((v) => !v)}
                      />
                      {addPhoneOpen ? (
                        <View style={styles.codeBox}>
                          <Text style={styles.codeBoxHint}>
                            Dán mã liên kết được tạo từ điện thoại mới vào ô bên dưới:
                          </Text>
                          <TextInput
                            style={styles.input}
                            value={confirmBundleInput}
                            onChangeText={setConfirmBundleInput}
                            placeholder="Dán mã liên kết tại đây"
                            placeholderTextColor={COLORS.textMuted}
                            autoCapitalize="none"
                          />
                          <PrimaryButton
                            label="Tiếp tục"
                            icon="checkmark-circle-outline"
                            disabled={syncBusy || !confirmBundleInput.trim()}
                            onPress={() => void handlePreparePairingApproval()}
                          />
                        </View>
                      ) : null}
                    </View>
                  ) : null}

                  {pairedDevices.length > 0 ? (
                    <View style={{ gap: 6, marginTop: 4 }}>
                      <Text style={styles.subLabel}>
                        Điện thoại đã liên kết ({pairedDevices.length})
                      </Text>
                      {pairedDevices.map((d, idx) => {
                        const isSelf = deviceKeys?.deviceId === d.device_id;
                        const statusText =
                          d.state === 'trusted'
                            ? 'Đang hoạt động'
                            : d.state === 'pending'
                              ? 'Chờ xác nhận'
                              : 'Đã ngắt';
                        return (
                          <View key={d.device_id} style={styles.deviceRow}>
                            <View style={{ flex: 1 }}>
                              <Text style={styles.deviceTitle}>
                                {isSelf ? 'Điện thoại này' : `Điện thoại #${idx + 1}`}
                              </Text>
                              <Text style={[styles.deviceSub, TABULAR_NUMS]}>
                                Mã {formatShortFingerprint(d.fingerprint)} · {statusText}
                              </Text>
                            </View>
                            {deviceState === 'trusted' && d.state === 'trusted' && !isSelf ? (
                              <Pressable
                                style={styles.revokeBtn}
                                disabled={syncBusy}
                                onPress={() => setPendingRevokeDevice(d)}
                              >
                                <Text style={styles.revokeBtnText}>Ngắt kết nối</Text>
                              </Pressable>
                            ) : null}
                          </View>
                        );
                      })}
                    </View>
                  ) : null}
                </View>
              ) : null}
            </>
          )}
        </SurfaceCard>

        {/* 3. Privacy & On-Device Data Card */}
        <SurfaceCard style={{ gap: 12 }}>
          <SectionTitle icon="shield-checkmark-outline" title="Quyền riêng tư & Dữ liệu" />
          <View style={styles.bulletRow}>
            <Ionicons name="lock-closed-outline" size={17} color={COLORS.primary} />
            <Text style={styles.bulletText}>
              Hồ sơ sức khỏe gia đình được bảo vệ riêng tư ngay trên điện thoại của bạn.
            </Text>
          </View>
          <View style={styles.bulletRow}>
            <Ionicons name="images-outline" size={17} color={COLORS.primary} />
            <Text style={styles.bulletText}>
              Ảnh chụp nhãn bao bì không lưu vào thư viện ảnh và tự xóa sau mỗi lượt xem.
            </Text>
          </View>
          <SecondaryButton
            label={clearingCache ? 'Đang dọn...' : 'Xóa bộ nhớ tạm sản phẩm'}
            icon="trash-outline"
            disabled={clearingCache}
            onPress={handleClearProductCache}
          />
        </SurfaceCard>

        {/* 4. About & Medical Disclaimer Card */}
        <SurfaceCard style={{ gap: 10 }}>
          <SectionTitle icon="information-circle-outline" title="Thông tin ứng dụng" />
          <View style={styles.disclaimerBox}>
            <Text style={styles.disclaimerTitle}>Lưu ý y tế quan trọng</Text>
            <Text style={styles.disclaimerText}>
              NutriGuard AI hỗ trợ đọc và đối chiếu thông tin trên bao bì theo hồ sơ bạn khai báo.
              Kết quả chỉ mang tính tham khảo, không thay thế tư vấn, chẩn đoán hoặc điều trị của
              bác sĩ.
            </Text>
          </View>

          <Pressable
            onPress={handleVersionTap}
            style={styles.versionRow}
            accessibilityRole="button"
            accessibilityLabel="Phiên bản ứng dụng"
          >
            <Text style={styles.kvLabel}>Phiên bản ứng dụng</Text>
            <Text style={[styles.kvValue, TABULAR_NUMS]}>
              {APP_CONFIG.appName} · {APP_CONFIG.appVersion}
            </Text>
          </Pressable>

          {devModeEnabled ? (
            <View style={styles.devActionRow}>
              <SecondaryButton
                label="Mở công cụ nhà phát triển"
                icon="construct-outline"
                onPress={() => setDevModalVisible(true)}
                style={{ flex: 1 }}
              />
              <Pressable
                onPress={() => setDevModeEnabled(false)}
                style={styles.devDisableBtn}
              >
                <Text style={styles.devDisableText}>Tắt</Text>
              </Pressable>
            </View>
          ) : null}
        </SurfaceCard>
      </ScrollView>

      {/* Confirm Device Linking Modal (8-char code verification) */}
      <Modal visible={pendingPairingApproval !== null} transparent animationType="fade">
        <View style={styles.modalBackdrop}>
          <View style={styles.modalCard}>
            <Text style={styles.modalTitle}>Xác nhận điện thoại mới</Text>
            <Text style={styles.helperText}>
              Kiểm tra mã xác thực 8 ký tự trên điện thoại mới có trùng khớp với mã dưới đây trước
              khi liên kết:
            </Text>
            {pendingPairingApproval ? (
              <View style={styles.codeBox}>
                <Text style={styles.subLabel}>Mã xác thực thiết bị mới</Text>
                <Text style={[styles.verifyCodeBig, TABULAR_NUMS]}>
                  {formatShortFingerprint(pendingPairingApproval.recipient.fingerprint)}
                </Text>
              </View>
            ) : null}
            <View style={styles.modalActions}>
              <Pressable
                style={styles.cancelBtn}
                disabled={syncBusy}
                onPress={() => setPendingPairingApproval(null)}
              >
                <Text style={styles.cancelBtnText}>Hủy</Text>
              </Pressable>
              <Pressable
                style={styles.saveBtn}
                disabled={syncBusy}
                onPress={() => void executeApprovedPairing()}
              >
                <Text style={styles.saveBtnText}>
                  {syncBusy ? 'Đang xử lý...' : 'Xác nhận liên kết'}
                </Text>
              </Pressable>
            </View>
          </View>
        </View>
      </Modal>

      {/* Confirm Device Disconnect Modal */}
      <Modal visible={pendingRevokeDevice !== null} transparent animationType="fade">
        <View style={styles.modalBackdrop}>
          <View style={styles.modalCard}>
            <Text style={styles.modalTitle}>Ngắt kết nối điện thoại?</Text>
            <Text style={styles.helperText}>
              Điện thoại này sẽ không còn nhận được cập nhật hồ sơ gia đình nữa.
            </Text>
            {pendingRevokeDevice ? (
              <View style={styles.codeBox}>
                <Text style={styles.subLabel}>Mã xác thực thiết bị</Text>
                <Text style={[styles.verifyCodeBig, TABULAR_NUMS]}>
                  {formatShortFingerprint(pendingRevokeDevice.fingerprint)}
                </Text>
              </View>
            ) : null}
            <View style={styles.modalActions}>
              <Pressable
                style={styles.cancelBtn}
                disabled={syncBusy}
                onPress={() => setPendingRevokeDevice(null)}
              >
                <Text style={styles.cancelBtnText}>Hủy</Text>
              </Pressable>
              <Pressable
                style={[styles.saveBtn, { backgroundColor: COLORS.danger }]}
                disabled={syncBusy}
                onPress={() => void executeRevokeDevice()}
              >
                <Text style={styles.saveBtnText}>
                  {syncBusy ? 'Đang ngắt...' : 'Ngắt kết nối'}
                </Text>
              </Pressable>
            </View>
          </View>
        </View>
      </Modal>

      {/* Hidden Developer Diagnostics Modal (unlocked only via 7 taps on version) */}
      <Modal
        visible={devModalVisible}
        animationType="slide"
        onRequestClose={() => setDevModalVisible(false)}
      >
        <DiagnosticsScreen onClose={() => setDevModalVisible(false)} />
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: COLORS.canvas },
  scroll: { flex: 1 },
  content: { padding: 16, gap: 16, paddingBottom: 28 },

  kvRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  kvLabel: { fontSize: 14, color: COLORS.textSecondary, fontWeight: '600' },
  kvValue: { fontSize: 14, color: COLORS.text, fontWeight: '700' },
  helperText: { fontSize: 13.5, color: COLORS.textSecondary, lineHeight: 20 },
  errorText: { fontSize: 13, color: COLORS.dangerText, fontWeight: '600' },
  successText: { fontSize: 13, color: COLORS.successText, fontWeight: '600' },

  expandToggle: {
    alignSelf: 'flex-start',
    minHeight: 44,
    justifyContent: 'center',
    paddingVertical: 8,
  },
  expandToggleText: { fontSize: 13.5, fontWeight: '700', color: COLORS.primaryDark },
  devicesDrawer: {
    gap: 10,
    borderTopWidth: 1,
    borderTopColor: COLORS.border,
    paddingTop: 10,
  },
  codeBox: {
    gap: 8,
    padding: 12,
    borderRadius: RADIUS.md,
    backgroundColor: COLORS.subtleSurface,
    borderWidth: 1,
    borderColor: COLORS.border,
  },
  codeBoxHint: { fontSize: 12.5, color: COLORS.textSecondary, lineHeight: 18 },
  codePreview: {
    fontSize: 12,
    color: COLORS.textMuted,
    backgroundColor: '#FFFFFF',
    borderWidth: 1,
    borderColor: COLORS.border,
    borderRadius: RADIUS.sm,
    padding: 8,
  },
  input: {
    borderWidth: 1,
    borderColor: COLORS.borderStrong,
    borderRadius: RADIUS.md,
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 14.5,
    color: COLORS.text,
    backgroundColor: '#FFFFFF',
  },
  subLabel: { fontSize: 13, fontWeight: '700', color: COLORS.textSecondary },
  deviceRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    paddingVertical: 8,
    borderTopWidth: 1,
    borderTopColor: COLORS.border,
  },
  deviceTitle: { fontSize: 14.5, fontWeight: '700', color: COLORS.text },
  deviceSub: { fontSize: 12.5, color: COLORS.textMuted, marginTop: 1 },
  revokeBtn: {
    minHeight: 44,
    justifyContent: 'center',
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: RADIUS.pill,
    backgroundColor: COLORS.dangerBg,
    borderWidth: 1,
    borderColor: COLORS.dangerBorder,
  },
  revokeBtnText: { fontSize: 12, fontWeight: '800', color: COLORS.dangerText },

  bulletRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 9,
  },
  bulletText: { flex: 1, fontSize: 13.5, color: COLORS.textSecondary, lineHeight: 20 },

  disclaimerBox: {
    gap: 4,
    padding: 12,
    borderRadius: RADIUS.md,
    backgroundColor: COLORS.infoBg,
    borderWidth: 1,
    borderColor: COLORS.infoBorder,
  },
  disclaimerTitle: { fontSize: 13.5, fontWeight: '800', color: COLORS.infoText },
  disclaimerText: { fontSize: 13, color: COLORS.infoText, lineHeight: 19 },
  versionRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    minHeight: 44,
    paddingTop: 6,
  },
  devActionRow: { flexDirection: 'row', alignItems: 'center', gap: 8, marginTop: 4 },
  devDisableBtn: {
    minHeight: 46,
    justifyContent: 'center',
    paddingHorizontal: 14,
    paddingVertical: 12,
    borderRadius: RADIUS.md,
    backgroundColor: COLORS.neutralBg,
  },
  devDisableText: { fontSize: 13.5, fontWeight: '700', color: COLORS.textSecondary },

  modalBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(15, 23, 42, 0.5)',
    justifyContent: 'center',
    padding: 20,
  },
  modalCard: {
    backgroundColor: '#FFFFFF',
    borderRadius: RADIUS.xl,
    padding: 20,
    gap: 12,
  },
  modalTitle: { fontSize: 18, fontWeight: '800', color: COLORS.text },
  verifyCodeBig: { fontSize: 20, fontWeight: '800', color: COLORS.primaryDark, letterSpacing: 1 },
  modalActions: { flexDirection: 'row', gap: 10, marginTop: 4 },
  cancelBtn: {
    flex: 1,
    minHeight: 46,
    justifyContent: 'center',
    alignItems: 'center',
    paddingVertical: 12,
    borderRadius: RADIUS.md,
    backgroundColor: COLORS.neutralBg,
  },
  cancelBtnText: { fontSize: 14.5, fontWeight: '700', color: COLORS.textSecondary },
  saveBtn: {
    flex: 1,
    minHeight: 46,
    justifyContent: 'center',
    alignItems: 'center',
    paddingVertical: 12,
    borderRadius: RADIUS.md,
    backgroundColor: COLORS.primaryDeep,
  },
  saveBtnText: { fontSize: 14.5, fontWeight: '700', color: '#FFFFFF' },
});
