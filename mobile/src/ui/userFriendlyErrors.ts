/**
 * Centralized error-to-consumer-message mapper.
 * Ensures internal stack details, URLs, library names, and protocol codes
 * never leak to everyday users.
 */

function extractErrorMeta(err: unknown): {
  raw: string;
  status?: number;
  reasonCode?: string;
} {
  if (!err || typeof err !== 'object') {
    return { raw: typeof err === 'string' ? err : '' };
  }
  const obj = err as Record<string, unknown>;
  const raw = typeof obj.message === 'string' ? obj.message : '';
  const status = typeof obj.status === 'number' ? obj.status : undefined;
  const reasonCode = typeof obj.reasonCode === 'string' ? obj.reasonCode : undefined;
  return { raw, status, reasonCode };
}

export function toUserFriendlyAuthError(err: unknown): string {
  const { raw } = extractErrorMeta(err);
  const lower = raw.toLowerCase();
  if (lower.includes('cancel') || lower.includes('dismiss') || lower.includes('hủy')) {
    return 'Bạn đã hủy đăng nhập.';
  }
  return 'Không thể đăng nhập lúc này. Vui lòng kiểm tra kết nối mạng và thử lại.';
}

export function toUserFriendlySyncError(err: unknown): string {
  const { raw, status, reasonCode } = extractErrorMeta(err);
  const lower = raw.toLowerCase();

  if (status === 403 || reasonCode === 'device_forbidden' || lower.includes('thu hồi') || lower.includes('revoked')) {
    return 'Điện thoại này đã bị ngắt kết nối khỏi tài khoản gia đình.';
  }

  if (
    err instanceof SyntaxError ||
    lower.includes('json') ||
    lower.includes('unexpected token') ||
    lower.includes('fingerprint') ||
    lower.includes('vân tay') ||
    lower.includes('không tìm thấy thiết bị') ||
    lower.includes('mã liên kết')
  ) {
    return 'Mã liên kết không đúng hoặc đã hết hạn. Vui lòng tạo lại mã mới.';
  }

  if (
    lower.includes('network') ||
    lower.includes('fetch') ||
    lower.includes('timeout') ||
    lower.includes('abort') ||
    lower.includes('connection') ||
    lower.includes('econnrefused') ||
    lower.includes('mạng')
  ) {
    return 'Chưa thể đồng bộ vì không có kết nối mạng. Thay đổi của bạn vẫn được giữ an toàn trên máy.';
  }

  return 'Chưa thể đồng bộ lúc này. Vui lòng thử lại sau.';
}

export function toUserFriendlyStorageError(_err: unknown): string {
  return 'Không thể đọc dữ liệu hồ sơ trên máy lúc này. Vui lòng khởi động lại ứng dụng.';
}

export function toUserFriendlyOcrError(_err: unknown): string {
  return 'Không thể đọc ảnh vừa chụp. Hãy giữ chắc tay và chụp lại ở nơi đủ sáng.';
}
