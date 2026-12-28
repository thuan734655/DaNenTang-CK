import {
  DailyConfirmationEntry,
  FamilyClinicalContext,
  FamilyProfileSnapshot,
  PersonalTargetRule,
} from '../app/contracts';
import demoEvaluationRaw from '../fixtures/demoEvaluation.json';
import familyProfilesRaw from '../fixtures/familyProfiles.json';

export interface CreateProfileInput {
  id?: string;
  display_name: string;
  avatar_label?: string;
  role_label?: string;
  allergen_ids?: string[];
  custom_allergens?: string[];
  condition_ids?: string[];
  clinical_context?: FamilyClinicalContext;
  personal_targets?: PersonalTargetRule[];
  rules: string[];
  portion?: {
    amount: string;
    unit: string;
  };
}

export interface UpdateProfileInput {
  display_name?: string;
  avatar_label?: string;
  role_label?: string;
  allergen_ids?: string[];
  custom_allergens?: string[];
  condition_ids?: string[];
  clinical_context?: FamilyClinicalContext | null;
  personal_targets?: PersonalTargetRule[];
  rules?: string[];
  portion?: {
    amount: string;
    unit: string;
  } | null;
}

export interface DailyConfirmationInput {
  entry_id?: string;
  /** ISO-8601 local calendar date YYYY-MM-DD (defaults to today in timezone) */
  local_date?: string;
  /** IANA timezone or UTC offset (defaults to device timezone or Asia/Ho_Chi_Minh) */
  timezone?: string;
  metric: string;
  amount: string;
  unit: string;
  scope?: 'day' | 'meal' | 'serving';
  includes_current_portion?: boolean;
  note?: string;
}

export interface ProfileModuleContract {
  readonly owner: 'ID-02';
  readonly isFixture: boolean;
  listProfiles(): Promise<FamilyProfileSnapshot[]>;
  getProfile?(profileId: string): Promise<FamilyProfileSnapshot | null>;
  createProfile?(input: CreateProfileInput): Promise<FamilyProfileSnapshot>;
  updateProfile?(profileId: string, patch: UpdateProfileInput): Promise<FamilyProfileSnapshot>;
  deleteProfile?(profileId: string): Promise<void>;
  addDailyConfirmation?(
    profileId: string,
    input: DailyConfirmationInput,
  ): Promise<DailyConfirmationEntry>;
  listDailyConfirmations?(
    profileId: string,
    localDate?: string,
  ): Promise<DailyConfirmationEntry[]>;
  getEvaluationSnapshots?(options?: { localDate?: string }): Promise<FamilyProfileSnapshot[]>;
  resetDefaultFamily?(): Promise<FamilyProfileSnapshot[]>;
  subscribe?(listener: () => void): () => void;
}

const fixtureHousehold = demoEvaluationRaw.households[0];

export const fixtureFamilyMembers: FamilyProfileSnapshot[] = familyProfilesRaw.profiles.map((p) => ({
  id: p.id,
  display_name: p.display_name,
  avatar_label: p.avatar_label,
  role_label: p.role_label,
  allergen_ids: 'allergen_ids' in p ? [...(p.allergen_ids ?? [])] : undefined,
  rules: [...p.rules],
  portion: 'portion' in p ? { ...p.portion } : undefined,
  local_version: p.local_version ?? 1,
  source: 'fixture',
}));

export const fixtureProfileModule: ProfileModuleContract = {
  owner: 'ID-02',
  isFixture: true,
  async listProfiles(): Promise<FamilyProfileSnapshot[]> {
    return fixtureHousehold.profiles.map((p) => ({
      id: p.id,
      display_name: p.display_name,
      allergen_ids: 'allergen_ids' in p ? p.allergen_ids : undefined,
      rules: [...p.rules],
      portion: 'portion' in p ? p.portion : undefined,
      local_version: 1,
      source: 'fixture',
    }));
  },
};
