import { Ionicons } from '@expo/vector-icons';
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Alert,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { FamilyProfileSnapshot } from '../app/contracts';
import { ModuleRegistry } from '../app/moduleRegistry';
import { sqliteProfileModule } from '../storage/sqliteProfiles';
import {
  CONFLICT_FIELD_LABELS_VI,
  DecryptedConflictBranch,
  ExpoSqliteSyncOutboxAdapter,
  getOrCreateDeviceIdentityKeys,
  loadOidcTokens,
  SyncedSnapshotBase,
  SyncEngine,
  isTokenExpired,
  mergeConflictingSnapshots,
} from '../sync';
import {
  EmptyStateCard,
  ScreenHeader,
  SectionTitle,
  StatusPill,
  SurfaceCard,
} from '../ui/components';
import { COLORS, RADIUS, TABULAR_NUMS } from '../ui/theme';
import { toUserFriendlyStorageError, toUserFriendlySyncError } from '../ui/userFriendlyErrors';
import {
  ALLERGEN_LABELS_VI,
  computeBmiSummary,
  CONDITION_LABELS_VI,
} from './medicalCatalog';
import { ProfileEditorModal } from './ProfileEditorModal';

const HEALTH_GOAL_LABELS: Record<string, string> = {
  'sodium-demo-portion': 'Hạn chế muối (Natri)',
  'sodium-demo-yellow': 'Lưu ý lượng muối',
  'sodium-no-target': 'Theo dõi Natri (tham khảo)',
  'missing-gi': 'Theo dõi đường huyết',
  'sugar-watch': 'Hạn chế đường',
  'ckd-potassium': 'Bảo vệ thận (Kali)',
  'gout-purine': 'Kiểm soát Gout',
};

function getAvatarText(p: FamilyProfileSnapshot): string {
  if (p.avatar_label) {
    return p.avatar_label.slice(0, 4);
  }
  const clean = p.display_name.replace(/[()]/g, ' ').trim();
  return clean.split(/\s+/)[0]?.slice(0, 3) || 'H';
}

function formatProfileSubtitle(p: FamilyProfileSnapshot): string {
  const parts: string[] = [];
  if (p.role_label) parts.push(p.role_label);
  const ctx = p.clinical_context;
  if (typeof ctx?.age_years === 'number') parts.push(`${ctx.age_years} tuổi`);
  if (ctx?.sex === 'male') parts.push('Nam');
  if (ctx?.sex === 'female') parts.push('Nữ');
  if (ctx?.pregnancy === true) parts.push('Mang thai');
  const bmi = computeBmiSummary(ctx?.height_cm, ctx?.weight_kg, ctx?.age_years);
  if (bmi) {
    parts.push(`BMI ${bmi.bmiFormatted} (${bmi.categoryLabel})`);
  } else if (ctx?.weight_kg) {
    parts.push(`${ctx.weight_kg} kg`);
  }
  if (parts.length > 0) return parts.join(' · ');
  const count =
    (p.allergen_ids?.length ?? 0) +
    (p.custom_allergens?.length ?? 0) +
    (p.condition_ids?.filter((c) => c !== 'food_allergy').length ?? 0);
  return count > 0 ? `${count} yếu tố đang theo dõi` : 'Chưa cài đặt chi tiết y tế';
}

export function ProfilesScreen() {
  const insets = useSafeAreaInsets();
  const [profiles, setProfiles] = useState<FamilyProfileSnapshot[]>([]);
  const [unlockError, setUnlockError] = useState<string | null>(null);
  const [modalVisible, setModalVisible] = useState(false);
  const [editingProfile, setEditingProfile] = useState<FamilyProfileSnapshot | null>(null);

  const outboxAdapter = useMemo(() => new ExpoSqliteSyncOutboxAdapter(), []);
  const syncEngine = useMemo(() => new SyncEngine({ outbox: outboxAdapter }), [outboxAdapter]);
  const [conflicts, setConflicts] = useState<DecryptedConflictBranch[]>([]);
  const [resolvingProfile, setResolvingProfile] = useState<FamilyProfileSnapshot | null>(null);
  const [resolveBusy, setResolveBusy] = useState(false);
  const [resolveError, setResolveError] = useState<string | null>(null);

  const loadProfiles = useCallback(async () => {
    try {
      const list = await ModuleRegistry.profiles.listProfiles();
      setProfiles(list);
      setUnlockError(null);
      const vault = await outboxAdapter.getVaultSyncState();
      if (vault?.account_id && vault.account_id !== 'local-default-account') {
        try {
          const loadedConflicts = await syncEngine.listConflicts(vault.account_id);
          setConflicts(loadedConflicts);
        } catch {
          setConflicts([]);
        }
      } else {
        setConflicts([]);
      }
    } catch (err) {
      setProfiles([]);
      setUnlockError(toUserFriendlyStorageError(err));
    }
  }, [outboxAdapter, syncEngine]);

  useEffect(() => {
    void loadProfiles();
    const unsubscribe = ModuleRegistry.profiles.subscribe?.(() => {
      void loadProfiles();
    });
    return () => {
      unsubscribe?.();
    };
  }, [loadProfiles]);

  const openCreateModal = () => {
    setEditingProfile(null);
    setModalVisible(true);
  };

  const openEditModal = (p: FamilyProfileSnapshot) => {
    setEditingProfile(p);
    setModalVisible(true);
  };

  const handleDelete = (p: FamilyProfileSnapshot) => {
    const message = `Xóa hồ sơ "${p.display_name}" khỏi máy này?`;
    if (Platform.OS === 'web' && typeof globalThis.confirm === 'function') {
      if (globalThis.confirm(message)) {
        void ModuleRegistry.profiles.deleteProfile?.(p.id);
      }
      return;
    }
    Alert.alert('Xóa hồ sơ thành viên', message, [
      { text: 'Hủy', style: 'cancel' },
      {
        text: 'Xóa',
        style: 'destructive',
        onPress: () => {
          void ModuleRegistry.profiles.deleteProfile?.(p.id);
        },
      },
    ]);
  };

  const handleResolveConflict = async (mode: 'head' | 'branch' | 'merge') => {
    if (!resolvingProfile) return;
    setResolveBusy(true);
    setResolveError(null);
    try {
      const [vault, keys, tokens] = await Promise.all([
        outboxAdapter.getVaultSyncState(),
        getOrCreateDeviceIdentityKeys(),
        loadOidcTokens(),
      ]);
      const accountId = vault?.account_id;
      if (!accountId || accountId === 'local-default-account') {
        setResolvingProfile(null);
        return;
      }

      const profileConflicts = conflicts.filter((c) => c.profile_id === resolvingProfile.id);
      if (profileConflicts.length === 0) {
        setResolvingProfile(null);
        return;
      }

      const latestBranch = profileConflicts[profileConflicts.length - 1];
      const headBase: SyncedSnapshotBase = {
        display_name: resolvingProfile.display_name,
        avatar_label: resolvingProfile.avatar_label,
        role_label: resolvingProfile.role_label,
        allergen_ids: resolvingProfile.allergen_ids,
        custom_allergens: resolvingProfile.custom_allergens,
        condition_ids: resolvingProfile.condition_ids,
        clinical_context: resolvingProfile.clinical_context,
        personal_targets: resolvingProfile.personal_targets,
        rules: resolvingProfile.rules,
        portion: resolvingProfile.portion,
      };

      let resolvedSnapshot: SyncedSnapshotBase = headBase;
      let kind: 'put' | 'delete' = 'put';

      if (mode === 'branch') {
        if (latestBranch.branch.kind === 'delete') {
          kind = 'delete';
        } else if (latestBranch.branch.branch_snapshot) {
          resolvedSnapshot = latestBranch.branch.branch_snapshot;
        }
      } else if (mode === 'merge' && latestBranch.branch.branch_snapshot) {
        resolvedSnapshot = mergeConflictingSnapshots({
          head: headBase,
          branch: latestBranch.branch.branch_snapshot,
          base: latestBranch.branch.base_snapshot,
        });
      }

      await syncEngine.resolveProfileConflict({
        accountId,
        deviceId: keys.deviceId,
        profileId: resolvingProfile.id,
        resolvedSnapshot,
        kind,
      });

      setResolvingProfile(null);
      sqliteProfileModule.notifyExternalChange();
      await loadProfiles();
      if (tokens && !isTokenExpired(tokens)) {
        // Best-effort notice only; full sync happens in Settings or automatically when online
      }
    } catch (err) {
      setResolveError(toUserFriendlySyncError(err));
    } finally {
      setResolveBusy(false);
    }
  };

  return (
    <View style={styles.root}>
      <ScreenHeader
        title="Gia đình"
        subtitle="Hồ sơ dị ứng & dinh dưỡng của từng người thân"
      />

      <ScrollView
        style={styles.scroll}
        contentContainerStyle={styles.content}
        showsVerticalScrollIndicator={false}
      >
        <View style={styles.heroCard}>
          <View style={styles.heroTop}>
            <View style={styles.heroIconWrap}>
              <Ionicons name="home" size={24} color="#CCFBF1" />
            </View>
            <View style={{ flex: 1 }}>
              <Text style={styles.heroTitle}>Gia đình của bạn</Text>
              <Text style={styles.heroSubtitle}>
                {profiles.length === 0
                  ? 'Chưa có thành viên nào được theo dõi'
                  : `${profiles.length} thành viên đang được theo dõi`}
              </Text>
            </View>
            {ModuleRegistry.profiles.createProfile ? (
              <Pressable
                style={({ pressed }) => [styles.addBtn, pressed && { opacity: 0.88 }]}
                onPress={openCreateModal}
                accessibilityRole="button"
                accessibilityLabel="Thêm thành viên gia đình"
              >
                <Ionicons name="add" size={18} color={COLORS.primaryDeep} importantForAccessibility="no" accessible={false} />
                <Text style={styles.addBtnText}>Thêm</Text>
              </Pressable>
            ) : null}
          </View>

          <View style={styles.heroBadgeRow}>
            <View style={styles.heroBadge}>
              <Ionicons name="lock-closed" size={13} color="#99F6E4" />
              <Text style={styles.heroBadgeText}>Lưu riêng tư trên máy</Text>
            </View>
            <View style={styles.heroBadge}>
              <Ionicons name="shield-checkmark-outline" size={13} color="#99F6E4" />
              <Text style={styles.heroBadgeText}>Kiểm tra độc lập từng người</Text>
            </View>
          </View>
        </View>

        {unlockError ? (
          <SurfaceCard style={styles.errorCard}>
            <View style={styles.errorHeader}>
              <Ionicons name="shield-outline" size={18} color={COLORS.dangerText} />
              <Text style={styles.errorTitle}>Không thể tải hồ sơ gia đình</Text>
            </View>
            <Text style={styles.errorBody}>{unlockError}</Text>
          </SurfaceCard>
        ) : null}

        {profiles.length === 0 ? (
          <EmptyStateCard
            icon="people-outline"
            title="Chưa có thành viên gia đình nào"
            description="Thêm hồ sơ cho từng người thân để ứng dụng tự động kiểm tra dị ứng và dinh dưỡng phù hợp khi bạn quét thực phẩm."
            actionLabel={ModuleRegistry.profiles.createProfile ? 'Tạo hồ sơ thành viên đầu tiên' : undefined}
            onAction={ModuleRegistry.profiles.createProfile ? openCreateModal : undefined}
          />
        ) : (
          <>
            <SectionTitle
              icon="people-outline"
              title="Thành viên trong gia đình"
              rightText={`${profiles.length} người`}
            />

            {profiles.map((p) => {
              const initial = getAvatarText(p);
              const nutritionGoals = p.rules.filter((r) => !r.startsWith('declared-'));
              const allergenIds = p.allergen_ids ?? [];
              const customAllergens = p.custom_allergens ?? [];
              const conditions = (p.condition_ids ?? []).filter((c) => c !== 'food_allergy');
              const targetCount = p.personal_targets?.length ?? 0;
              const hasAnyRule =
                allergenIds.length > 0 ||
                customAllergens.length > 0 ||
                conditions.length > 0 ||
                nutritionGoals.length > 0 ||
                targetCount > 0;
              const profileConflicts = conflicts.filter((c) => c.profile_id === p.id);
              const hasConflict = Boolean(p.conflicting_fields?.length) || profileConflicts.length > 0;

              return (
                <SurfaceCard key={p.id} style={styles.profileCard}>
                  <View style={styles.profileTop}>
                    <View style={styles.avatar}>
                      <Text style={styles.avatarText}>{initial}</Text>
                    </View>

                    <View style={{ flex: 1, gap: 2 }}>
                      <Text style={styles.profileName}>{p.display_name}</Text>
                      <Text style={styles.profileSubtitle}>{formatProfileSubtitle(p)}</Text>
                    </View>

                    <StatusPill
                      compact
                      icon={hasAnyRule ? 'checkmark-circle' : 'ellipse-outline'}
                      label={hasAnyRule ? 'Đang bật' : 'Chưa cài'}
                      bg={hasAnyRule ? COLORS.primarySoft : COLORS.neutralBg}
                      border={hasAnyRule ? '#BCE3DC' : COLORS.neutralBorder}
                      textColor={hasAnyRule ? COLORS.primaryDark : COLORS.neutralText}
                    />
                  </View>

                  <View style={styles.chipWrap}>
                    {allergenIds.map((alg) => (
                      <View key={alg} style={styles.allergenChip}>
                        <Ionicons name="warning-outline" size={14} color={COLORS.dangerText} />
                        <Text style={styles.allergenChipText}>
                          Dị ứng: {ALLERGEN_LABELS_VI[alg] ?? alg}
                        </Text>
                      </View>
                    ))}

                    {customAllergens.map((alg) => (
                      <View key={`custom-${alg}`} style={styles.allergenChip}>
                        <Ionicons name="warning-outline" size={14} color={COLORS.dangerText} />
                        <Text style={styles.allergenChipText}>Dị ứng: {alg}</Text>
                      </View>
                    ))}

                    {conditions.map((condId) => (
                      <View key={condId} style={styles.ruleChip}>
                        <Ionicons name="medkit-outline" size={14} color={COLORS.primaryDark} />
                        <Text style={styles.ruleChipText}>
                          {CONDITION_LABELS_VI[condId] ?? condId}
                        </Text>
                      </View>
                    ))}

                    {conditions.length === 0 &&
                      nutritionGoals.map((r) => (
                        <View key={r} style={styles.ruleChip}>
                          <Ionicons name="shield-outline" size={14} color={COLORS.primaryDark} />
                          <Text style={styles.ruleChipText}>{HEALTH_GOAL_LABELS[r] ?? r}</Text>
                        </View>
                      ))}

                    {!hasAnyRule ? (
                      <View style={styles.emptyRuleChip}>
                        <Ionicons name="information-circle-outline" size={14} color={COLORS.textMuted} />
                        <Text style={styles.emptyRuleText}>Chưa khai báo dị ứng hay bệnh lý</Text>
                      </View>
                    ) : null}
                  </View>

                  <View style={styles.portionRow}>
                    <Ionicons name="analytics-outline" size={15} color={COLORS.textMuted} />
                    <Text style={[styles.portionText, TABULAR_NUMS, { flex: 1 }]}>
                      {targetCount > 0
                        ? `Đang đặt ${targetCount} mục tiêu dinh dưỡng cá nhân`
                        : p.portion
                          ? `Khẩu phần quen dùng: ${p.portion.amount} ${p.portion.unit}`
                          : 'Chưa đặt ngưỡng số cá nhân (dùng theo nhãn)'}
                    </Text>

                    {ModuleRegistry.profiles.updateProfile ? (
                      <Pressable
                        style={({ pressed }) => [styles.actionIconBtn, pressed && { opacity: 0.82 }]}
                        onPress={() => openEditModal(p)}
                        hitSlop={{ top: 6, bottom: 6, left: 4, right: 4 }}
                        accessibilityRole="button"
                        accessibilityLabel={`Sửa hồ sơ ${p.display_name}`}
                      >
                        <Ionicons name="create-outline" size={16} color={COLORS.primaryDark} importantForAccessibility="no" accessible={false} />
                        <Text style={styles.actionBtnText}>Sửa</Text>
                      </Pressable>
                    ) : null}

                    {ModuleRegistry.profiles.deleteProfile ? (
                      <Pressable
                        style={({ pressed }) => [styles.deleteIconBtn, pressed && { opacity: 0.82 }]}
                        onPress={() => handleDelete(p)}
                        hitSlop={{ top: 6, bottom: 6, left: 6, right: 6 }}
                        accessibilityRole="button"
                        accessibilityLabel={`Xóa hồ sơ ${p.display_name}`}
                      >
                        <Ionicons name="trash-outline" size={17} color={COLORS.dangerText} importantForAccessibility="no" accessible={false} />
                      </Pressable>
                    ) : null}
                  </View>

                  {hasConflict ? (
                    <View style={styles.conflictBanner}>
                      <View style={{ flex: 1, gap: 3 }}>
                        <Text style={styles.conflictBannerTitle}>
                          Hồ sơ có thay đổi từ máy khác chưa xác nhận
                        </Text>
                        <Text style={styles.conflictBannerSub}>
                          Mục khác biệt:{' '}
                          {(p.conflicting_fields && p.conflicting_fields.length > 0
                            ? p.conflicting_fields
                            : (['allergen_ids'] as const)
                          )
                            .map((f) => CONFLICT_FIELD_LABELS_VI[f])
                            .join(', ')}
                        </Text>
                      </View>
                      <Pressable
                        style={({ pressed }) => [
                          styles.conflictResolveBtn,
                          pressed && { opacity: 0.84 },
                        ]}
                        onPress={() => {
                          setResolveError(null);
                          setResolvingProfile(p);
                        }}
                        accessibilityRole="button"
                        accessibilityLabel={`Chọn bản đúng cho ${p.display_name}`}
                      >
                        <Text style={styles.conflictResolveBtnText}>Chọn bản đúng</Text>
                      </Pressable>
                    </View>
                  ) : null}
                </SurfaceCard>
              );
            })}
          </>
        )}
      </ScrollView>

      {/* 4-Step Medical Profile Editor Modal (mounted only while open) */}
      {modalVisible ? (
        <ProfileEditorModal
          visible={modalVisible}
          editingProfile={editingProfile}
          onClose={() => setModalVisible(false)}
          onSaved={() => void loadProfiles()}
        />
      ) : null}

      {/* Consumer-Friendly Sync Conflict Resolution Modal */}
      <Modal
        visible={resolvingProfile !== null}
        transparent
        animationType="slide"
        onRequestClose={() => {
          if (!resolveBusy) setResolvingProfile(null);
        }}
      >
        <View style={styles.modalBackdrop}>
          <View style={[styles.modalCard, { paddingBottom: Math.max(insets.bottom, 20) }]}>
            <ScrollView showsVerticalScrollIndicator={false} contentContainerStyle={{ gap: 10 }}>
              <Text style={styles.modalTitle}>
                Chọn thông tin đúng cho {resolvingProfile?.display_name}
              </Text>
              <Text style={styles.kvLabel}>
                Hồ sơ này vừa được chỉnh sửa trên hai điện thoại khác nhau. Hãy chọn phiên bản bạn
                muốn giữ lại:
              </Text>

              {resolveError ? (
                <View style={styles.formErrorBox} accessibilityRole="alert">
                  <Text style={styles.formErrorText}>{resolveError}</Text>
                </View>
              ) : null}

              {resolvingProfile
                ? conflicts
                    .filter((c) => c.profile_id === resolvingProfile.id)
                    .map((c) => (
                      <View key={c.conflict_op} style={styles.compareBox}>
                        <Text style={styles.deviceIdSub}>
                          Mục khác biệt:{' '}
                          {c.branch.conflicting_fields
                            .map((f) => CONFLICT_FIELD_LABELS_VI[f])
                            .join(', ') || 'Thông tin hồ sơ'}
                        </Text>
                        <Text style={styles.compareLine}>
                          • Trên điện thoại này: {resolvingProfile.display_name} · Dị ứng:{' '}
                          {resolvingProfile.allergen_ids?.length
                            ? resolvingProfile.allergen_ids
                                .map((a) => ALLERGEN_LABELS_VI[a] ?? a)
                                .join(', ')
                            : 'Không'}
                        </Text>
                        <Text style={styles.compareLine}>
                          • Trên điện thoại kia:{' '}
                          {c.branch.kind === 'delete'
                            ? 'Điện thoại kia đã xóa hồ sơ này'
                            : `${c.branch.branch_snapshot?.display_name ?? 'Thành viên'} · Dị ứng: ${
                                c.branch.branch_snapshot?.allergen_ids?.length
                                  ? c.branch.branch_snapshot.allergen_ids
                                      .map((a) => ALLERGEN_LABELS_VI[a] ?? a)
                                      .join(', ')
                                  : 'Không'
                              }`}
                        </Text>
                      </View>
                    ))
                : null}

              <Pressable
                style={({ pressed }) => [
                  styles.authBtn,
                  styles.authBtnPrimary,
                  resolveBusy && { opacity: 0.65 },
                  pressed && !resolveBusy && { opacity: 0.88 },
                ]}
                disabled={resolveBusy}
                onPress={() => void handleResolveConflict('merge')}
                accessibilityRole="button"
                accessibilityLabel="Gộp cả hai thay đổi"
                accessibilityState={{ disabled: resolveBusy, busy: resolveBusy }}
              >
                <Text style={styles.authBtnText}>Gộp cả hai thay đổi (Khuyên dùng)</Text>
              </Pressable>
              <Pressable
                style={({ pressed }) => [
                  styles.authBtn,
                  styles.authBtnSecondary,
                  resolveBusy && { opacity: 0.65 },
                  pressed && !resolveBusy && { opacity: 0.85 },
                ]}
                disabled={resolveBusy}
                onPress={() => void handleResolveConflict('head')}
                accessibilityRole="button"
                accessibilityLabel="Giữ bản trên máy này"
                accessibilityState={{ disabled: resolveBusy }}
              >
                <Text style={[styles.authBtnText, { color: COLORS.text }]}>
                  Giữ bản trên máy này
                </Text>
              </Pressable>
              <Pressable
                style={({ pressed }) => [
                  styles.authBtn,
                  styles.authBtnSecondary,
                  resolveBusy && { opacity: 0.65 },
                  pressed && !resolveBusy && { opacity: 0.85 },
                ]}
                disabled={resolveBusy}
                onPress={() => void handleResolveConflict('branch')}
                accessibilityRole="button"
                accessibilityLabel="Dùng bản từ máy kia"
                accessibilityState={{ disabled: resolveBusy }}
              >
                <Text style={[styles.authBtnText, { color: COLORS.text }]}>
                  Dùng bản từ máy kia
                </Text>
              </Pressable>
              <Pressable
                style={({ pressed }) => [
                  styles.cancelBtn,
                  resolveBusy && { opacity: 0.65 },
                  pressed && !resolveBusy && { opacity: 0.82 },
                ]}
                disabled={resolveBusy}
                onPress={() => setResolvingProfile(null)}
                accessibilityRole="button"
                accessibilityLabel="Đóng hộp thoại chọn bản đúng"
                accessibilityState={{ disabled: resolveBusy }}
              >
                <Text style={styles.cancelBtnText}>Đóng</Text>
              </Pressable>
            </ScrollView>
          </View>
        </View>
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: COLORS.canvas },
  scroll: { flex: 1 },
  content: { padding: 16, gap: 16, paddingBottom: 28 },

  heroCard: {
    backgroundColor: COLORS.primaryDeep,
    borderRadius: RADIUS.xl,
    padding: 18,
    gap: 14,
  },
  heroTop: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  heroIconWrap: {
    width: 48,
    height: 48,
    borderRadius: 15,
    backgroundColor: 'rgba(255,255,255,0.14)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  heroTitle: { fontSize: 19, fontWeight: '800', color: '#FFFFFF' },
  heroSubtitle: { fontSize: 13.5, color: '#CCFBF1', marginTop: 2 },
  addBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    minHeight: 44,
    gap: 4,
    backgroundColor: '#FFFFFF',
    borderRadius: RADIUS.pill,
    paddingHorizontal: 14,
    paddingVertical: 8,
  },
  addBtnText: { fontSize: 13, fontWeight: '800', color: COLORS.primaryDeep },
  heroBadgeRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  heroBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    backgroundColor: 'rgba(255,255,255,0.12)',
    borderRadius: RADIUS.pill,
    paddingHorizontal: 11,
    paddingVertical: 5,
  },
  heroBadgeText: { fontSize: 12, fontWeight: '700', color: '#E6FFFA' },

  errorCard: {
    backgroundColor: COLORS.dangerBg,
    borderColor: COLORS.dangerBorder,
    gap: 6,
  },
  errorHeader: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  errorTitle: { fontSize: 14.5, fontWeight: '800', color: COLORS.dangerText },
  errorBody: { fontSize: 13, color: COLORS.dangerText, lineHeight: 19 },

  profileCard: { gap: 12 },
  profileTop: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  avatar: {
    width: 46,
    height: 46,
    borderRadius: 23,
    backgroundColor: COLORS.primarySoft,
    borderWidth: 1,
    borderColor: '#BCE3DC',
    alignItems: 'center',
    justifyContent: 'center',
  },
  avatarText: { fontSize: 13.5, fontWeight: '800', color: COLORS.primaryDark },
  profileName: { fontSize: 17, fontWeight: '800', color: COLORS.text },
  profileSubtitle: { fontSize: 13, color: COLORS.textMuted, fontWeight: '500' },

  chipWrap: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  ruleChip: {
    flexDirection: 'row',
    alignItems: 'center',
    maxWidth: '100%',
    gap: 6,
    backgroundColor: COLORS.primarySoft,
    borderWidth: 1,
    borderColor: '#BCE3DC',
    borderRadius: RADIUS.pill,
    paddingHorizontal: 11,
    paddingVertical: 6,
  },
  ruleChipText: { flexShrink: 1, fontSize: 13, fontWeight: '700', color: COLORS.primaryDark },
  emptyRuleChip: {
    flexDirection: 'row',
    alignItems: 'center',
    maxWidth: '100%',
    gap: 6,
    backgroundColor: COLORS.neutralBg,
    borderWidth: 1,
    borderColor: COLORS.neutralBorder,
    borderRadius: RADIUS.pill,
    paddingHorizontal: 11,
    paddingVertical: 6,
  },
  emptyRuleText: { flexShrink: 1, fontSize: 13, fontWeight: '600', color: COLORS.textMuted },
  allergenChip: {
    flexDirection: 'row',
    alignItems: 'center',
    maxWidth: '100%',
    gap: 6,
    backgroundColor: COLORS.dangerBg,
    borderWidth: 1,
    borderColor: COLORS.dangerBorder,
    borderRadius: RADIUS.pill,
    paddingHorizontal: 11,
    paddingVertical: 6,
  },
  allergenChipText: { flexShrink: 1, fontSize: 13, fontWeight: '700', color: COLORS.dangerText },

  portionRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 7,
    borderTopWidth: 1,
    borderTopColor: COLORS.border,
    paddingTop: 10,
  },
  portionText: { fontSize: 13.5, color: COLORS.textSecondary, fontWeight: '600' },
  actionIconBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    minHeight: 44,
    gap: 5,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: RADIUS.pill,
    backgroundColor: COLORS.primarySoft,
  },
  actionBtnText: { fontSize: 13, fontWeight: '700', color: COLORS.primaryDark },
  deleteIconBtn: {
    minWidth: 44,
    minHeight: 44,
    alignItems: 'center',
    justifyContent: 'center',
    padding: 8,
    borderRadius: RADIUS.pill,
    backgroundColor: COLORS.dangerBg,
  },

  kvLabel: { fontSize: 14, color: COLORS.textSecondary, fontWeight: '500', lineHeight: 20 },

  modalBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(15, 23, 42, 0.5)',
    justifyContent: 'flex-end',
  },
  modalCard: {
    backgroundColor: '#FFFFFF',
    borderTopLeftRadius: RADIUS.xl,
    borderTopRightRadius: RADIUS.xl,
    padding: 20,
    gap: 10,
    maxHeight: '88%',
  },
  modalTitle: { fontSize: 18, fontWeight: '800', color: COLORS.text, marginBottom: 4 },
  formErrorBox: {
    backgroundColor: COLORS.dangerBg,
    borderWidth: 1,
    borderColor: COLORS.dangerBorder,
    borderRadius: RADIUS.md,
    paddingHorizontal: 12,
    paddingVertical: 8,
  },
  formErrorText: { fontSize: 13, fontWeight: '700', color: COLORS.dangerText },
  cancelBtn: {
    flex: 1,
    minHeight: 46,
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 12,
    borderRadius: RADIUS.md,
    backgroundColor: COLORS.neutralBg,
  },
  cancelBtnText: { fontSize: 14.5, fontWeight: '700', color: COLORS.textSecondary },
  authBtn: {
    minHeight: 48,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    paddingVertical: 12,
    paddingHorizontal: 14,
    borderRadius: RADIUS.lg,
  },
  authBtnPrimary: { backgroundColor: COLORS.primaryDeep },
  authBtnSecondary: {
    backgroundColor: COLORS.neutralBg,
    borderWidth: 1,
    borderColor: COLORS.neutralBorder,
  },
  authBtnText: { fontSize: 14, fontWeight: '700', color: '#FFFFFF' },
  compareBox: {
    gap: 6,
    padding: 12,
    borderRadius: RADIUS.md,
    backgroundColor: COLORS.subtleSurface,
    borderWidth: 1,
    borderColor: COLORS.border,
  },
  compareLine: { fontSize: 13.5, color: COLORS.text, lineHeight: 20 },
  deviceIdSub: { fontSize: 12, fontWeight: '700', color: COLORS.textMuted },
  conflictBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    padding: 10,
    borderRadius: RADIUS.md,
    backgroundColor: COLORS.warningBg,
    borderWidth: 1,
    borderColor: COLORS.warningBorder,
  },
  conflictBannerTitle: { fontSize: 13, fontWeight: '800', color: COLORS.warningText },
  conflictBannerSub: { fontSize: 12, color: COLORS.warningText },
  conflictResolveBtn: {
    minHeight: 44,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: RADIUS.pill,
    backgroundColor: '#FFFFFF',
    borderWidth: 1,
    borderColor: COLORS.warningBorder,
    alignItems: 'center',
    justifyContent: 'center',
  },
  conflictResolveBtnText: { fontSize: 12.5, fontWeight: '800', color: COLORS.warningText },
});
