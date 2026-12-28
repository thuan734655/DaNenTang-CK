import { Asset } from 'expo-asset';
import * as FileSystem from 'expo-file-system/legacy';

import goldenFixture from '../../../assets/models/smoke_input_oat_original.json';
import { OnnxProbeResult } from '../../app/contracts';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const smokeModelAssetModule = require('../../../assets/models/smoke_grayscale_norm.onnx');

async function resolveLocalOnnxPath(): Promise<string> {
  const asset = Asset.fromModule(smokeModelAssetModule);
  await asset.downloadAsync();
  const sourceUri = asset.localUri || asset.uri;
  if (!sourceUri) {
    throw new Error('Could not resolve smoke_grayscale_norm.onnx asset URI.');
  }

  const baseDir = FileSystem.documentDirectory ?? FileSystem.cacheDirectory;
  if (!baseDir) {
    return sourceUri.replace(/^file:\/\//, '');
  }

  const targetUri = `${baseDir}${goldenFixture.model_file}`;
  const info = await FileSystem.getInfoAsync(targetUri);
  if (!info.exists) {
    await FileSystem.copyAsync({
      from: sourceUri,
      to: targetUri,
    });
  }

  return targetUri.replace(/^file:\/\//, '');
}

export async function runOnnxSmokeProbe(): Promise<OnnxProbeResult> {
  const startedAt = Date.now();
  let initMs = 0;
  try {
    const modelPath = await resolveLocalOnnxPath();
    const ort = await import('onnxruntime-react-native');

    const initStart = Date.now();
    const session = await ort.InferenceSession.create(modelPath);
    initMs = Date.now() - initStart;

    const inputArray = Float32Array.from(goldenFixture.input_data);
    const inputTensor = new ort.Tensor('float32', inputArray, goldenFixture.input_shape);

    const inferStart = Date.now();
    const outputs = await session.run({ [goldenFixture.input_name]: inputTensor });
    const inferenceMs = Date.now() - inferStart;

    const meanOut = outputs.mean_luma;
    const rawData = meanOut?.data as Float32Array | undefined;
    const outputMeanLuma = rawData && rawData.length > 0 ? Number(rawData[0]) : null;
    const maxAbsError =
      outputMeanLuma !== null
        ? Math.abs(outputMeanLuma - goldenFixture.expected_mean_luma)
        : null;

    let supportedBackends: string[] | undefined;
    try {
      if (typeof ort.listSupportedBackends === 'function') {
        supportedBackends = ort.listSupportedBackends().map((b) => b.name);
      }
    } catch {
      supportedBackends = undefined;
    }

    await session.release?.();

    const ok =
      outputMeanLuma !== null &&
      maxAbsError !== null &&
      maxAbsError < 1e-4;

    return {
      ok,
      runtimePackage: 'onnxruntime-react-native',
      modelFile: goldenFixture.model_file,
      modelSha256: goldenFixture.model_sha256,
      initMs,
      inferenceMs,
      outputMeanLuma,
      expectedMeanLuma: goldenFixture.expected_mean_luma,
      maxAbsError,
      supportedBackends,
    };
  } catch (error) {
    return {
      ok: false,
      runtimePackage: 'onnxruntime-react-native',
      modelFile: goldenFixture.model_file,
      modelSha256: goldenFixture.model_sha256,
      initMs,
      inferenceMs: Date.now() - startedAt - initMs,
      outputMeanLuma: null,
      expectedMeanLuma: goldenFixture.expected_mean_luma,
      maxAbsError: null,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
