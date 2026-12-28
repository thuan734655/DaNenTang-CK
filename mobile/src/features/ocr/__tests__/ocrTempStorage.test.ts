import {
  MemoryTempFileSystemBackend,
  OcrTempImageManager,
} from '../../../storage/ocrTempStorage';

describe('SCAN-03 Part 1 — App-Private Temp OCR Image Storage & Crash Sweep', () => {
  test('stages captures inside app-private directory and removes unboxed source copies', async () => {
    let clockMs = 1_700_000_000_000;
    const fs = new MemoryTempFileSystemBackend();
    fs.seedExternalFile('file:///camera_raw/img1.jpg');
    fs.seedExternalFile('file:///camera_raw/img1_thumb.jpg');

    const manager = new OcrTempImageManager({
      privateRootDir: 'file:///app_private_cache',
      fs,
      nowMs: () => clockMs,
    });

    const staged = await manager.stageCapture({
      scanId: 'scan-001',
      imageId: 'region-nutrition',
      sourceUri: 'file:///camera_raw/img1.jpg',
      thumbnailUri: 'file:///camera_raw/img1_thumb.jpg',
      deleteSourceAfterCopy: true,
    });

    expect(staged.privateImageUri).toBe(
      'file:///app_private_cache/nutriguard_ocr_tmp/scan-001/region-nutrition.jpg',
    );
    expect(staged.privateThumbnailUri).toBe(
      'file:///app_private_cache/nutriguard_ocr_tmp/scan-001/region-nutrition_thumb.jpg',
    );
    expect(await fs.exists('file:///camera_raw/img1.jpg')).toBe(false);
    expect(await fs.exists(staged.privateImageUri)).toBe(true);
    expect(await manager.listActiveSessions()).toEqual(['scan-001']);

    // Cleanup on scan session end removes all temp files for that session
    const removed = await manager.cleanupScanSession('scan-001');
    expect(removed).toBe(true);
    expect(await fs.exists(staged.privateImageUri)).toBe(false);
    expect(await manager.listActiveSessions()).toEqual([]);
  });

  test('sweepCrashOrphans removes crashed sessions on startup while preserving an active session', async () => {
    let clockMs = 1_700_000_000_000;
    const fs = new MemoryTempFileSystemBackend();
    const manager = new OcrTempImageManager({
      privateRootDir: 'file:///app_private_cache',
      fs,
      nowMs: () => clockMs,
    });

    await manager.stageCapture({
      scanId: 'crashed-old-1',
      imageId: 'img-a',
      sourceUri: 'file:///tmp/a.jpg',
    });
    clockMs += 5000;
    await manager.stageCapture({
      scanId: 'crashed-old-2',
      imageId: 'img-b',
      sourceUri: 'file:///tmp/b.jpg',
    });
    clockMs += 5000;
    await manager.stageCapture({
      scanId: 'active-now',
      imageId: 'img-c',
      sourceUri: 'file:///tmp/c.jpg',
    });

    const sweep = await manager.sweepCrashOrphans({ activeScanId: 'active-now' });
    expect(sweep.deletedDirs).toBe(2);
    expect(sweep.sweptSessions.sort()).toEqual(['crashed-old-1', 'crashed-old-2']);
    expect(sweep.remainingSessions).toEqual(['active-now']);
  });

  test('rejects unsafe path traversal segments in scanId or imageId', async () => {
    const fs = new MemoryTempFileSystemBackend();
    const manager = new OcrTempImageManager({
      privateRootDir: 'file:///app_private_cache',
      fs,
    });

    await expect(
      manager.stageCapture({
        scanId: '../escape',
        imageId: 'img',
        sourceUri: 'file:///tmp/x.jpg',
      }),
    ).rejects.toThrow(/unsafe path segment/i);

    await expect(
      manager.cleanupScanSession('foo/bar'),
    ).rejects.toThrow(/unsafe path segment/i);
  });
});
