import fs from 'node:fs';
import path from 'node:path';

jest.mock('react-native', () => ({
  Platform: {
    OS: 'android',
    select: (obj: Record<string, unknown>) => obj.android ?? obj.default ?? {},
  },
}));

import {
  formatEvidenceRefListVi,
  formatFriendlySyncState,
  formatProvenanceVi,
} from '../formatters';
import {
  toUserFriendlyAuthError,
  toUserFriendlyOcrError,
  toUserFriendlyStorageError,
  toUserFriendlySyncError,
} from '../userFriendlyErrors';

const FORBIDDEN_TECHNICAL_TOKENS = [
  'SCAN-01',
  'ID-01',
  'ID-03',
  'TC-12',
  'TC-16',
  'Keycloak',
  'PKCE',
  'OIDC Client',
  'AES-256-GCM',
  'SecureStore',
  'Module Registry',
  'PRAGMA',
  'YOLOv8n',
  'PP-OCRv4',
  'hũ bạn chụp',
  'tombstone',
  'Chi tiết kỹ thuật & mã truy vết',
  'Ở bản đầy đủ',
  'Kiểm tra & nhận khóa bọc',
  'Push / Pull',
  'xoay Epoch',
  'base rev',
  'Kho dữ liệu mẫu NutriGuard',
];

function extractUiStrings(src: string): string {
  const noComments = src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/.*$/gm, '')
    .replace(/^import[\s\S]*?from\s+['"][^'"]+['"];?/gm, '');

  const collected: string[] = [];
  const stringLiteralRe = /'([^'\\]*(?:\\.[^'\\]*)*)'|"([^"\\]*(?:\\.[^"\\]*)*)"|`([^`\\]*(?:\\.[^`\\]*)*)`/g;
  let m: RegExpExecArray | null;
  while ((m = stringLiteralRe.exec(noComments)) !== null) {
    collected.push(m[1] ?? m[2] ?? m[3] ?? '');
  }
  const jsxTextRe = />([^<>{}]+)</g;
  while ((m = jsxTextRe.exec(noComments)) !== null) {
    const trimmed = m[1].trim();
    if (trimmed) collected.push(trimmed);
  }
  return collected.join('\n');
}

describe('userFriendlyErrors', () => {
  it('never leaks raw auth or OIDC details', () => {
    const msg = toUserFriendlyAuthError(
      new Error('Keycloak OIDC PKCE failed at http://10.0.2.2:8080/realms/nutriguard-dev'),
    );
    expect(msg).not.toMatch(/Keycloak|OIDC|PKCE|http:\/\/|8080/i);
    expect(msg).toContain('Không thể đăng nhập');

    expect(toUserFriendlyAuthError({ message: 'User cancelled' })).toBe('Bạn đã hủy đăng nhập.');
  });

  it('maps sync errors without leaking Epoch, Cursor, UUID, or JSON errors', () => {
    const revoked = toUserFriendlySyncError({ status: 403, reasonCode: 'device_forbidden' });
    expect(revoked).toContain('ngắt kết nối');
    expect(revoked).not.toMatch(/403|forbidden|Epoch|UUID/i);

    const badCode = toUserFriendlySyncError(new SyntaxError('Unexpected token in JSON'));
    expect(badCode).toContain('Mã liên kết không đúng');
    expect(badCode).not.toMatch(/JSON|SyntaxError/i);

    const offline = toUserFriendlySyncError(new Error('Network request failed'));
    expect(offline).toContain('không có kết nối mạng');
    expect(offline).not.toMatch(/Network request failed/i);
  });

  it('maps storage and OCR errors safely without SQLite/ONNX internals', () => {
    const storageMsg = toUserFriendlyStorageError(
      new Error('SQLite PRAGMA user_version mismatch on table vault'),
    );
    expect(storageMsg).not.toMatch(/SQLite|PRAGMA|vault/i);

    const ocrMsg = toUserFriendlyOcrError(
      new Error('ONNXRuntime session failed on YOLOv8n tensor shape'),
    );
    expect(ocrMsg).not.toMatch(/ONNX|YOLO|tensor/i);
  });
});

describe('consumer-friendly formatters', () => {
  it('normalizes provenance and evidence refs without dev labels', () => {
    expect(formatProvenanceVi('synthetic-demo-v1')).toBe('Dữ liệu NutriGuard đã kiểm duyệt');
    expect(formatProvenanceVi('verified-vn/fami')).toBe('Dữ liệu NutriGuard đã kiểm duyệt');
    expect(formatProvenanceVi('ocr_image:123')).toBe('Từ ảnh nhãn bạn vừa chụp');
    expect(formatProvenanceVi('internal-unknown-slug')).toBe('Dữ liệu sản phẩm NutriGuard');

    expect(formatEvidenceRefListVi(['ocr:abc', 'verified-vn:1'])).toBe(
      'Ảnh nhãn bạn vừa chụp · Dữ liệu NutriGuard đã kiểm duyệt',
    );
  });

  it('maps sync device states to natural Vietnamese', () => {
    expect(formatFriendlySyncState('trusted')).toEqual({
      label: 'Đã kết nối đồng bộ',
      tone: 'success',
    });
    expect(formatFriendlySyncState('pending').label).toBe('Chờ xác nhận từ máy chính');
    expect(formatFriendlySyncState('revoked').label).toBe('Đã ngắt kết nối');
    expect(formatFriendlySyncState('unregistered').label).toBe('Chưa bật đồng bộ');
  });
});

describe('consumer UI static sanitization guard', () => {
  const mobileSrcRoot = path.resolve(__dirname, '../..');
  const consumerFiles = [
    'app/AppNavigator.tsx',
    'features/scan/ScanScreen.tsx',
    'features/results/ResultsScreen.tsx',
    'profile/ProfilesScreen.tsx',
    'profile/ProfileEditorModal.tsx',
    'features/settings/SettingsScreen.tsx',
    'features/ocr/OcrCaptureModal.tsx',
    'features/ocr/ManualLabelEntryModal.tsx',
  ];

  it.each(consumerFiles)('%s contains zero forbidden internal/dev strings', (relPath) => {
    const absPath = path.join(mobileSrcRoot, relPath);
    const uiStrings = extractUiStrings(fs.readFileSync(absPath, 'utf8'));
    for (const token of FORBIDDEN_TECHNICAL_TOKENS) {
      expect(uiStrings).not.toContain(token);
    }
  });
});
