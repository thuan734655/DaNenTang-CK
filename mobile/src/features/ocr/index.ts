import { OnnxProbeResult } from '../../app/contracts';
import { defaultOcrTempManager } from '../../storage/ocrTempStorageFs';
import { OcrTempImageManager } from '../../storage/ocrTempStorage';
import { ManifestFixtureOcrAdapter } from './manifestAdapter';
import { runOcrPipeline } from './ocrPipeline';
import { OcrCaptureInput, OcrRunResult } from './ocrTypes';
import {
  OCR_MODEL_VERSION,
  OfflineOcrProbeResult,
  OnDeviceOcrOutcome,
  runOfflineOcrProbe,
  runOnDeviceOcr,
} from './onnxOcrEngine';
import { runOnnxSmokeProbe } from './onnxProbe';

export interface OcrModuleContract {
  readonly status: 'smoke_probe_only' | 'ready';
  readonly modelVersion: string;
  readonly tempStorage: OcrTempImageManager;
  runSmokeProbe(): Promise<OnnxProbeResult>;
  /** Real offline OCR (YOLOv8n regions + PP-OCRv4 det/rec) returning only the contract result. */
  runOcr(capture: OcrCaptureInput): Promise<OcrRunResult>;
  /** Same as runOcr but also returns timings and debug info for the UI / diagnostics. */
  runOnDevice: typeof runOnDeviceOcr;
  /** Bundled-fixture TC-05 / TC-16 probe executed fully offline on the device. */
  runOfflineProbe(): Promise<OfflineOcrProbeResult>;
}

export const defaultOcrModule: OcrModuleContract = {
  status: 'ready',
  modelVersion: OCR_MODEL_VERSION,
  tempStorage: defaultOcrTempManager,
  runSmokeProbe: runOnnxSmokeProbe,
  runOcr: async (capture: OcrCaptureInput) => (await runOnDeviceOcr(capture)).result,
  runOnDevice: runOnDeviceOcr,
  runOfflineProbe: runOfflineOcrProbe,
};

export { runOnnxSmokeProbe, runOcrPipeline, ManifestFixtureOcrAdapter, runOnDeviceOcr, runOfflineOcrProbe };
export type { OfflineOcrProbeResult, OnDeviceOcrOutcome };
export * from './ocrTypes';
export * from './ocrThresholds';
export * from './ocrMetrics';
export * from './labelNormalizer';
export * from './reconciliation';
export * from './capturePlanner';
