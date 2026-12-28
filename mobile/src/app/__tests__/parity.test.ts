import crypto from 'crypto';
import fs from 'fs';
import path from 'path';

import { DEVICE_SCHEMA_STATEMENTS } from '../../storage/sqliteSchema';

const MOBILE_ROOT = path.resolve(__dirname, '../../..');
const REPO_ROOT = path.resolve(MOBILE_ROOT, '..');

describe('Repository parity checks (fixtures, SQLite DDL, ONNX asset, contracts)', () => {
  test('bundled demo fixtures match datasets/demo/*.json', () => {
    const repoCatalog = fs.readFileSync(
      path.join(REPO_ROOT, 'datasets/demo/catalog.json'),
      'utf-8',
    );
    const mobileCatalog = fs.readFileSync(
      path.join(MOBILE_ROOT, 'src/fixtures/demoCatalog.json'),
      'utf-8',
    );
    expect(JSON.parse(mobileCatalog)).toEqual(JSON.parse(repoCatalog));

    const repoEval = fs.readFileSync(
      path.join(REPO_ROOT, 'datasets/demo/evaluation.json'),
      'utf-8',
    );
    const mobileEval = fs.readFileSync(
      path.join(MOBILE_ROOT, 'src/fixtures/demoEvaluation.json'),
      'utf-8',
    );
    expect(JSON.parse(mobileEval)).toEqual(JSON.parse(repoEval));

    const repoVerifiedCatalog = fs.readFileSync(
      path.join(REPO_ROOT, 'datasets/verified-vn/catalog.json'),
      'utf-8',
    );
    const mobileVerifiedCatalog = fs.readFileSync(
      path.join(MOBILE_ROOT, 'src/fixtures/verifiedVnCatalog.json'),
      'utf-8',
    );
    expect(JSON.parse(mobileVerifiedCatalog)).toEqual(JSON.parse(repoVerifiedCatalog));

    const repoVerifiedSources = fs.readFileSync(
      path.join(REPO_ROOT, 'datasets/verified-vn/sources.json'),
      'utf-8',
    );
    const mobileVerifiedSources = fs.readFileSync(
      path.join(MOBILE_ROOT, 'src/fixtures/verifiedVnSources.json'),
      'utf-8',
    );
    expect(JSON.parse(mobileVerifiedSources)).toEqual(JSON.parse(repoVerifiedSources));

    const repoMedicalAllergens = fs.readFileSync(
      path.join(REPO_ROOT, 'datasets/medical/allergens.json'),
      'utf-8',
    );
    const mobileMedicalAllergens = fs.readFileSync(
      path.join(MOBILE_ROOT, 'src/fixtures/medicalAllergens.json'),
      'utf-8',
    );
    expect(JSON.parse(mobileMedicalAllergens)).toEqual(JSON.parse(repoMedicalAllergens));

    const repoRagChunks = fs.readFileSync(
      path.join(REPO_ROOT, 'datasets/demo/rag/chunks.json'),
      'utf-8',
    );
    const mobileRagChunks = fs.readFileSync(
      path.join(MOBILE_ROOT, 'src/fixtures/ragChunks.json'),
      'utf-8',
    );
    expect(JSON.parse(mobileRagChunks)).toEqual(JSON.parse(repoRagChunks));
  });

  test('SQLite schema in sqliteSchema.ts includes all tables/triggers from 001_device.sql', () => {
    const sqlText = fs.readFileSync(
      path.join(REPO_ROOT, 'database/sqlite/001_device.sql'),
      'utf-8',
    );
    const combined = DEVICE_SCHEMA_STATEMENTS.join('\n');

    const expectedTables = [
      'vault',
      'lookup_cache',
      'knowledge_package',
      'active_package',
      'profile',
      'outbox',
      'conflict',
      'daily_confirmation',
      'scan',
      'scan_result',
      'ocr_region',
    ];
    for (const tbl of expectedTables) {
      expect(sqlText).toContain(`CREATE TABLE ${tbl}`);
      expect(combined).toContain(`CREATE TABLE IF NOT EXISTS ${tbl}`);
    }

    for (const trig of ['activate_live_package', 'switch_live_package', 'withdraw_active']) {
      expect(sqlText).toContain(`CREATE TRIGGER ${trig}`);
      expect(combined).toContain(`CREATE TRIGGER IF NOT EXISTS ${trig}`);
    }
    expect(combined).toContain('CREATE INDEX IF NOT EXISTS send_queue');
  });

  test('ONNX smoke model SHA-256 and tensor shape match golden JSON', () => {
    const onnxBytes = fs.readFileSync(
      path.join(MOBILE_ROOT, 'assets/models/smoke_grayscale_norm.onnx'),
    );
    const actualSha = crypto.createHash('sha256').update(onnxBytes).digest('hex');
    const golden = JSON.parse(
      fs.readFileSync(
        path.join(MOBILE_ROOT, 'assets/models/smoke_input_oat_original.json'),
        'utf-8',
      ),
    );
    expect(actualSha).toBe(golden.model_sha256);
    expect(golden.input_shape).toEqual([1, 3, 32, 32]);
    expect(golden.input_data).toHaveLength(1 * 3 * 32 * 32);
  });

  test('all docs/contracts/*.sample.json files parse cleanly', () => {
    const contractsDir = path.join(REPO_ROOT, 'docs/contracts');
    // CAT-02 also stores raw API responses here. Only contract samples carry contract_version.
    const files = fs.readdirSync(contractsDir).filter((f) => f.endsWith('.sample.json'));
    expect(files.length).toBeGreaterThanOrEqual(5);
    for (const f of files) {
      const parsed = JSON.parse(fs.readFileSync(path.join(contractsDir, f), 'utf-8'));
      expect(parsed.contract_version).toBe('v1');
    }
  });

  test('OCR ONNX model manifest SHA-256, byte sizes, samples, and license notices match disk', () => {
    const modelsDir = path.join(MOBILE_ROOT, 'assets/models');
    const samplesDir = path.join(MOBILE_ROOT, 'assets/ocr_samples');
    const manifest = JSON.parse(
      fs.readFileSync(path.join(modelsDir, 'ocr_models_manifest.json'), 'utf-8'),
    ) as {
      files: Record<string, { size_bytes: number; sha256: string }>;
      samples: Record<string, { size_bytes: number; sha256: string }>;
      licenses_note: string;
    };

    expect(manifest.licenses_note).toContain('AGPL-3.0');
    expect(manifest.licenses_note).toContain('Apache-2.0');

    for (const [fileName, meta] of Object.entries(manifest.files)) {
      const bytes = fs.readFileSync(path.join(modelsDir, fileName));
      expect(bytes.length).toBe(meta.size_bytes);
      const actualSha = crypto.createHash('sha256').update(bytes).digest('hex');
      expect(actualSha).toBe(meta.sha256);
    }

    for (const [sampleName, meta] of Object.entries(manifest.samples)) {
      const bytes = fs.readFileSync(path.join(samplesDir, sampleName));
      expect(bytes.length).toBe(meta.size_bytes);
      const actualSha = crypto.createHash('sha256').update(bytes).digest('hex');
      expect(actualSha).toBe(meta.sha256);
    }
  });
});
