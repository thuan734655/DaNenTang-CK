export interface TempFileSystemBackend {
  ensureDir(dirPath: string): Promise<void>;
  listEntries(dirPath: string): Promise<string[]>;
  copyFile(fromUri: string, toUri: string): Promise<void>;
  deletePath(path: string): Promise<void>;
  readJson<T>(filePath: string): Promise<T | null>;
  writeJson(filePath: string, data: unknown): Promise<void>;
  exists(path: string): Promise<boolean>;
}

export interface StagedOcrImage {
  scanId: string;
  imageId: string;
  privateImageUri: string;
  privateThumbnailUri: string | null;
  stagedAt: number;
}

export interface TempSessionManifest {
  scanId: string;
  createdAt: number;
  updatedAt: number;
  images: StagedOcrImage[];
}

export interface CrashSweepResult {
  sweptSessions: string[];
  deletedDirs: number;
  remainingSessions: string[];
}

function normalizePath(p: string): string {
  return p.replace(/\\/g, '/').replace(/\/+$/, '');
}

function assertSafeSegment(segment: string, label: string): string {
  const trimmed = segment.trim();
  if (!trimmed || trimmed.includes('/') || trimmed.includes('\\') || trimmed.includes('..')) {
    throw new Error(`Invalid ${label}: unsafe path segment "${segment}"`);
  }
  return trimmed;
}

export class MemoryTempFileSystemBackend implements TempFileSystemBackend {
  private readonly dirs = new Set<string>(['memory://cache']);
  private readonly files = new Map<string, string>();

  seedExternalFile(uri: string, content = 'fake-image-bytes'): void {
    this.files.set(normalizePath(uri), content);
  }

  async ensureDir(dirPath: string): Promise<void> {
    this.dirs.add(normalizePath(dirPath));
  }

  async listEntries(dirPath: string): Promise<string[]> {
    const prefix = `${normalizePath(dirPath)}/`;
    const names = new Set<string>();

    for (const d of this.dirs) {
      if (d.startsWith(prefix)) {
        const rest = d.slice(prefix.length);
        const top = rest.split('/')[0];
        if (top) names.add(top);
      }
    }
    for (const f of this.files.keys()) {
      if (f.startsWith(prefix)) {
        const rest = f.slice(prefix.length);
        const top = rest.split('/')[0];
        if (top) names.add(top);
      }
    }
    return Array.from(names);
  }

  async copyFile(fromUri: string, toUri: string): Promise<void> {
    const src = normalizePath(fromUri);
    const dst = normalizePath(toUri);
    const content = this.files.get(src) ?? `copied:${src}`;
    this.files.set(dst, content);
  }

  async deletePath(targetPath: string): Promise<void> {
    const norm = normalizePath(targetPath);
    const prefix = `${norm}/`;
    for (const d of Array.from(this.dirs)) {
      if (d === norm || d.startsWith(prefix)) {
        this.dirs.delete(d);
      }
    }
    for (const f of Array.from(this.files.keys())) {
      if (f === norm || f.startsWith(prefix)) {
        this.files.delete(f);
      }
    }
  }

  async readJson<T>(filePath: string): Promise<T | null> {
    const raw = this.files.get(normalizePath(filePath));
    if (!raw) return null;
    try {
      return JSON.parse(raw) as T;
    } catch {
      return null;
    }
  }

  async writeJson(filePath: string, data: unknown): Promise<void> {
    this.files.set(normalizePath(filePath), JSON.stringify(data));
  }

  async exists(path: string): Promise<boolean> {
    const norm = normalizePath(path);
    return this.dirs.has(norm) || this.files.has(norm);
  }
}

/**
 * Manages temporary captured label photos and thumbnails strictly inside the app-private
 * sandbox directory (`{privateRoot}/nutriguard_ocr_tmp/{scanId}/`). Never exposes captures
 * to the public media gallery and removes them on turn completion or crash recovery.
 */
export class OcrTempImageManager {
  readonly baseDir: string;
  private readonly fs: TempFileSystemBackend;
  private readonly nowMs: () => number;

  constructor(options: {
    privateRootDir: string;
    fs: TempFileSystemBackend;
    nowMs?: () => number;
  }) {
    this.baseDir = `${normalizePath(options.privateRootDir)}/nutriguard_ocr_tmp`;
    this.fs = options.fs;
    this.nowMs = options.nowMs ?? (() => Date.now());
  }

  private sessionDir(scanId: string): string {
    const safeScan = assertSafeSegment(scanId, 'scanId');
    return `${this.baseDir}/${safeScan}`;
  }

  async stageCapture(params: {
    scanId: string;
    imageId: string;
    sourceUri: string;
    thumbnailUri?: string;
    deleteSourceAfterCopy?: boolean;
  }): Promise<StagedOcrImage> {
    const safeScan = assertSafeSegment(params.scanId, 'scanId');
    const safeImg = assertSafeSegment(params.imageId, 'imageId');
    const dir = this.sessionDir(safeScan);
    await this.fs.ensureDir(this.baseDir);
    await this.fs.ensureDir(dir);

    const privateImageUri = `${dir}/${safeImg}.jpg`;
    await this.fs.copyFile(params.sourceUri, privateImageUri);

    let privateThumbnailUri: string | null = null;
    if (params.thumbnailUri) {
      privateThumbnailUri = `${dir}/${safeImg}_thumb.jpg`;
      await this.fs.copyFile(params.thumbnailUri, privateThumbnailUri);
    }

    if (params.deleteSourceAfterCopy) {
      await this.fs.deletePath(params.sourceUri);
      if (params.thumbnailUri) {
        await this.fs.deletePath(params.thumbnailUri);
      }
    }

    const now = this.nowMs();
    const manifestPath = `${dir}/session.json`;
    const existing =
      (await this.fs.readJson<TempSessionManifest>(manifestPath)) ?? {
        scanId: safeScan,
        createdAt: now,
        updatedAt: now,
        images: [],
      };

    const entry: StagedOcrImage = {
      scanId: safeScan,
      imageId: safeImg,
      privateImageUri,
      privateThumbnailUri,
      stagedAt: now,
    };

    const updated: TempSessionManifest = {
      ...existing,
      updatedAt: now,
      images: [...existing.images.filter((i) => i.imageId !== safeImg), entry],
    };
    await this.fs.writeJson(manifestPath, updated);
    return entry;
  }

  async cleanupScanSession(scanId: string): Promise<boolean> {
    const dir = this.sessionDir(scanId);
    const existed = await this.fs.exists(dir);
    if (existed) {
      await this.fs.deletePath(dir);
    }
    return existed;
  }

  async listActiveSessions(): Promise<string[]> {
    const exists = await this.fs.exists(this.baseDir);
    if (!exists) return [];
    return this.fs.listEntries(this.baseDir);
  }

  async sweepCrashOrphans(options?: {
    activeScanId?: string | null;
    maxAgeMs?: number;
  }): Promise<CrashSweepResult> {
    const exists = await this.fs.exists(this.baseDir);
    if (!exists) {
      return { sweptSessions: [], deletedDirs: 0, remainingSessions: [] };
    }

    const entries = await this.fs.listEntries(this.baseDir);
    const activeScanId = options?.activeScanId ?? null;
    const maxAgeMs = options?.maxAgeMs;
    const now = this.nowMs();

    const sweptSessions: string[] = [];
    const remainingSessions: string[] = [];

    for (const entryName of entries) {
      if (activeScanId && entryName === activeScanId) {
        remainingSessions.push(entryName);
        continue;
      }

      const dir = `${this.baseDir}/${entryName}`;
      if (typeof maxAgeMs === 'number') {
        const manifest = await this.fs.readJson<TempSessionManifest>(`${dir}/session.json`);
        if (manifest && now - manifest.updatedAt <= maxAgeMs) {
          remainingSessions.push(entryName);
          continue;
        }
      }

      await this.fs.deletePath(dir);
      sweptSessions.push(entryName);
    }

    return {
      sweptSessions,
      deletedDirs: sweptSessions.length,
      remainingSessions,
    };
  }
}
