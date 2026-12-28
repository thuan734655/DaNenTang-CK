import * as FileSystem from 'expo-file-system/legacy';

import { OcrTempImageManager, TempFileSystemBackend } from './ocrTempStorage';

class ExpoTempFileSystemBackend implements TempFileSystemBackend {
  async ensureDir(dirPath: string): Promise<void> {
    const info = await FileSystem.getInfoAsync(dirPath);
    if (!info.exists) {
      await FileSystem.makeDirectoryAsync(dirPath, { intermediates: true });
    }
  }

  async listEntries(dirPath: string): Promise<string[]> {
    const info = await FileSystem.getInfoAsync(dirPath);
    if (!info.exists || !info.isDirectory) {
      return [];
    }
    return FileSystem.readDirectoryAsync(dirPath);
  }

  async copyFile(fromUri: string, toUri: string): Promise<void> {
    await FileSystem.copyAsync({ from: fromUri, to: toUri });
  }

  async deletePath(targetPath: string): Promise<void> {
    await FileSystem.deleteAsync(targetPath, { idempotent: true });
  }

  async readJson<T>(filePath: string): Promise<T | null> {
    try {
      const info = await FileSystem.getInfoAsync(filePath);
      if (!info.exists) return null;
      const raw = await FileSystem.readAsStringAsync(filePath);
      return JSON.parse(raw) as T;
    } catch {
      return null;
    }
  }

  async writeJson(filePath: string, data: unknown): Promise<void> {
    await FileSystem.writeAsStringAsync(filePath, JSON.stringify(data));
  }

  async exists(targetPath: string): Promise<boolean> {
    const info = await FileSystem.getInfoAsync(targetPath);
    return info.exists;
  }
}

const privateRoot =
  FileSystem.cacheDirectory ?? FileSystem.documentDirectory ?? 'file:///tmp/';

export const defaultOcrTempManager = new OcrTempImageManager({
  privateRootDir: privateRoot,
  fs: new ExpoTempFileSystemBackend(),
});
