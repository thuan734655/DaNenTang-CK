import Decimal from 'decimal.js';

import { CatalogProductRecord } from '../../app/contracts';

export interface QuickPortionOption {
  amount: string;
  unit: 'g' | 'mL';
  label: string;
}

export interface ProductPresetOption {
  amount: string;
  unit: 'g' | 'mL';
}

function foldVi(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/Đ/g, 'D')
    .replace(/đ/g, 'd')
    .toLowerCase();
}

export function parsePackSizeForUnit(
  pack: string | undefined | null,
  targetUnit: 'g' | 'mL',
): string | null {
  if (!pack || !pack.trim()) return null;
  const normalized = pack.trim().replace(/,/g, '.');
  const match = normalized.match(/(\d+(?:\.\d+)?)\s*(kg|g|ml|l|lit|lít)\b/i);
  if (!match) return null;

  let value = new Decimal(match[1]);
  if (!value.isFinite() || value.lte(0)) return null;
  const rawUnit = match[2].toLowerCase();

  if (targetUnit === 'mL') {
    if (rawUnit === 'ml') {
      return new Decimal(value.toFixed(4)).toFixed();
    }
    if (rawUnit === 'l' || rawUnit === 'lit' || rawUnit === 'lít') {
      value = value.mul(1000);
      return new Decimal(value.toFixed(4)).toFixed();
    }
    return null;
  }

  if (rawUnit === 'g') {
    return new Decimal(value.toFixed(4)).toFixed();
  }
  if (rawUnit === 'kg') {
    value = value.mul(1000);
    return new Decimal(value.toFixed(4)).toFixed();
  }
  return null;
}

export function detectContainerNoun(product: CatalogProductRecord): string {
  const haystack = foldVi(
    `${product.variant ?? ''} ${product.pack ?? ''} ${product.name ?? ''}`,
  );
  if (/\bhop\b/.test(haystack)) return 'hộp';
  if (/\bbich\b/.test(haystack)) return 'bịch';
  if (/\bchai\b/.test(haystack)) return 'chai';
  if (/\blon\b/.test(haystack)) return 'lon';
  if (/\bgoi\b/.test(haystack)) return 'gói';
  if (/\bhu\b/.test(haystack)) return 'hũ';
  return 'phần';
}

export interface SmartDefaultPortion {
  amount: string;
  unit: 'g' | 'mL';
  labelVi: string;
}

function isConcentratedLiquidCondiment(product: CatalogProductRecord): boolean {
  if (product.measure_basis.unit !== 'mL') return false;
  const rawNa = product.nutrients.sodium_mg;
  const basisAmt = Number((product.measure_basis.amount || '100').replace(',', '.'));
  const naNum = rawNa ? Number(rawNa.replace(',', '.')) : 0;
  if (!Number.isFinite(naNum) || !Number.isFinite(basisAmt) || basisAmt <= 0) {
    return false;
  }
  const per100Ml = (naNum / basisAmt) * 100;
  if (per100Ml >= 2000) return true;
  const folded = foldVi(`${product.name ?? ''} ${product.variant ?? ''}`);
  return /\b(?:nuoc mam|xi dau|nuoc tuong|tuong ot|sot)\b/.test(folded);
}

/**
 * Picks a sensible packaging-matched serving size (`200 mL` carton, `10 mL` fish sauce,
 * `74 g` noodle pack, etc.) when a member's stored default portion unit (`g` vs `mL`)
 * differs from the product label's basis unit.
 */
export function resolveSmartDefaultPortionForProduct(
  product: CatalogProductRecord | null,
): SmartDefaultPortion | null {
  if (!product) return null;
  const basisUnit = product.measure_basis.unit;
  if (basisUnit !== 'mL' && basisUnit !== 'g') {
    return null;
  }
  const targetUnit: 'g' | 'mL' = basisUnit;

  if (targetUnit === 'mL' && isConcentratedLiquidCondiment(product)) {
    return {
      amount: '10',
      unit: 'mL',
      labelVi: '10 mL (2 thìa cà phê)',
    };
  }

  const packAmount = parsePackSizeForUnit(product.pack || product.variant, targetUnit);
  const noun = detectContainerNoun(product);
  if (packAmount) {
    const num = Number(packAmount);
    const singleServe =
      targetUnit === 'mL'
        ? Number.isFinite(num) && num > 0 && num <= 500
        : Number.isFinite(num) && num > 0 && num <= 150;
    if (singleServe) {
      return {
        amount: packAmount,
        unit: targetUnit,
        labelVi: `1 ${noun} (${packAmount.replace('.', ',')} ${targetUnit})`,
      };
    }
  }

  if (targetUnit === 'mL') {
    return { amount: '100', unit: 'mL', labelVi: '100 mL' };
  }
  return { amount: '30', unit: 'g', labelVi: '30 g' };
}

export function buildUnitMatchQuickPortions(
  product: CatalogProductRecord | null,
): QuickPortionOption[] {
  if (!product) return [];
  const basisUnit = product.measure_basis.unit;
  if (basisUnit !== 'mL' && basisUnit !== 'g') {
    return [];
  }
  const targetUnit: 'g' | 'mL' = basisUnit;
  const packAmount = parsePackSizeForUnit(
    product.pack || product.variant,
    targetUnit,
  );
  const noun = detectContainerNoun(product);
  const options: QuickPortionOption[] = [];

  if (packAmount) {
    options.push({
      amount: packAmount,
      unit: targetUnit,
      label: `Dùng 1 ${noun} (${packAmount.replace('.', ',')} ${targetUnit})`,
    });
  }

  const fallbackDefaults =
    targetUnit === 'mL' ? ['100', '200'] : ['30', '100'];

  for (const amt of fallbackDefaults) {
    if (options.length >= 2) break;
    if (options.some((o) => o.amount === amt && o.unit === targetUnit)) {
      continue;
    }
    options.push({
      amount: amt,
      unit: targetUnit,
      label: `Dùng ${amt} ${targetUnit}`,
    });
  }

  return options.slice(0, 2);
}

export function getProductAwarePresets(
  product: CatalogProductRecord | null,
  fallbackUnit: 'g' | 'mL',
): ProductPresetOption[] {
  const targetUnit: 'g' | 'mL' =
    product?.measure_basis.unit === 'mL'
      ? 'mL'
      : product?.measure_basis.unit === 'g'
        ? 'g'
        : fallbackUnit;

  const baseList = targetUnit === 'mL' ? ['100', '200', '250'] : ['15', '30', '50'];
  const packAmount = product
    ? parsePackSizeForUnit(product.pack || product.variant, targetUnit)
    : null;

  let amounts = [...baseList];
  if (packAmount) {
    const num = Number(packAmount);
    const shouldInclude =
      targetUnit === 'mL'
        ? Number.isFinite(num) && num > 0 && num <= 500
        : Number.isFinite(num) && num > 0 && num <= 100;
    if (shouldInclude && !amounts.includes(packAmount)) {
      amounts = [packAmount, ...baseList].slice(0, 3);
    }
  }

  return amounts.map((amount) => ({ amount, unit: targetUnit }));
}
