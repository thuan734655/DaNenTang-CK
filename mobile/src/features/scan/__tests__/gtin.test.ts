import {
  computeGs1CheckDigit,
  expandUpcEToUpcA,
  isValidGs1CheckDigit,
  normalizeBarcode,
} from '../gtin';

describe('GS1 barcode normalization (§10 contract)', () => {
  test('normalizes demo EAN-13 codes as strings into 14-digit GTIN-14', () => {
    const res = normalizeBarcode({ rawData: '2000000000015', rawType: 'ean13' });
    expect(res.valid).toBe(true);
    expect(res.gtin14).toBe('02000000000015');
    expect(res.normalizedSymbology).toBe('ean13');
  });

  test('normalizes verified Vietnam EAN-13 (Fami 8934563184148)', () => {
    const res = normalizeBarcode({ rawData: '8934563184148', rawType: 'ean13' });
    expect(res.valid).toBe(true);
    expect(res.gtin14).toBe('08934563184148');
  });

  test('validates and pads EAN-8', () => {
    const body = '9638507';
    const ean8 = `${body}${computeGs1CheckDigit(body)}`;
    const res = normalizeBarcode({ rawData: ean8, rawType: 'ean8' });
    expect(res.valid).toBe(true);
    expect(res.gtin14).toBe(`000000${ean8}`);
  });

  test('expands UPC-E across all 4 GS1 expansion patterns before padding to GTIN-14', () => {
    const buildUpcE = (sys: string, d15: string, d6: string) => {
      let body11: string;
      if ('012'.includes(d6)) {
        body11 = `${sys}${d15.slice(0, 2)}${d6}0000${d15.slice(2, 5)}`;
      } else if (d6 === '3') {
        body11 = `${sys}${d15.slice(0, 3)}00000${d15.slice(3, 5)}`;
      } else if (d6 === '4') {
        body11 = `${sys}${d15.slice(0, 4)}00000${d15.slice(4, 5)}`;
      } else {
        body11 = `${sys}${d15}0000${d6}`;
      }
      const check = computeGs1CheckDigit(body11);
      return { upcE: `${sys}${d15}${d6}${check}`, expectedUpcA: `${body11}${check}` };
    };

    const vectors = [
      buildUpcE('0', '12345', '0'),
      buildUpcE('0', '12345', '3'),
      buildUpcE('0', '12345', '4'),
      buildUpcE('1', '42526', '5'),
    ];

    for (const v of vectors) {
      expect(expandUpcEToUpcA(v.upcE)).toBe(v.expectedUpcA);
      const res = normalizeBarcode({ rawData: v.upcE, rawType: 'upc_e' });
      expect(res.valid).toBe(true);
      expect(res.expandedUpcA).toBe(v.expectedUpcA);
      expect(res.gtin14).toBe(`00${v.expectedUpcA}`);
    }
  });

  test('rejects invalid check digit and non-digit codes without producing GTIN-14', () => {
    const badCheck = normalizeBarcode({ rawData: '2000000000016', rawType: 'ean13' });
    expect(badCheck.valid).toBe(false);
    expect(badCheck.errorCode).toBe('INVALID_CHECKSUM');
    expect(badCheck.gtin14).toBeNull();

    const nonDigit = normalizeBarcode({ rawData: '200000000001A', rawType: 'manual' });
    expect(nonDigit.valid).toBe(false);
    expect(nonDigit.errorCode).toBe('NON_DIGIT_CHARACTERS');
    expect(isValidGs1CheckDigit('2000000000016')).toBe(false);
  });

  test('flags manual 8-digit code when symbology is unspecified', () => {
    const body = '9638507';
    const ean8 = `${body}${computeGs1CheckDigit(body)}`;
    const ambiguous = normalizeBarcode({ rawData: ean8, rawType: 'manual' });
    expect(ambiguous.valid).toBe(false);
    expect(ambiguous.ambiguousSymbology).toBe(true);
    expect(ambiguous.errorCode).toBe('AMBIGUOUS_8_DIGIT_MANUAL');

    const resolved = normalizeBarcode({
      rawData: ean8,
      rawType: 'manual',
      explicit8DigitSymbology: 'ean8',
    });
    expect(resolved.valid).toBe(true);
    expect(resolved.gtin14).toBe(`000000${ean8}`);
  });

  test('produces identical GTIN-14 for 12-digit UPC-A and iOS 13-digit EAN-13 representation', () => {
    const upcABody = '03600029145';
    const upcA = `${upcABody}${computeGs1CheckDigit(upcABody)}`;
    const iosEan13 = `0${upcA}`;

    const androidScan = normalizeBarcode({ rawData: upcA, rawType: 'upc_a' });
    const iosScan = normalizeBarcode({ rawData: iosEan13, rawType: 'org.gs1.EAN-13' });

    expect(androidScan.valid).toBe(true);
    expect(iosScan.valid).toBe(true);
    expect(androidScan.gtin14).toBe(`00${upcA}`);
    expect(iosScan.gtin14).toBe(androidScan.gtin14);
  });

  test('disambiguates dual-valid 8-digit code ("01234565") into distinct GTIN-14 strings by symbology', () => {
    const asEan8 = normalizeBarcode({
      rawData: '01234565',
      rawType: 'ean8',
    });
    const asUpcE = normalizeBarcode({
      rawData: '01234565',
      rawType: 'upc_e',
    });

    expect(asEan8.valid).toBe(true);
    expect(asUpcE.valid).toBe(true);
    expect(asEan8.gtin14).toBe('00000001234565');
    expect(asUpcE.expandedUpcA).toBe('012345000065');
    expect(asUpcE.gtin14).toBe('00012345000065');
    expect(asUpcE.gtin14).not.toBe(asEan8.gtin14);
  });

  test('expands canonical GS1 UPC-E vector 04252614 -> 00042100005264 and rejects system digit > 1', () => {
    const canonical = normalizeBarcode({ rawData: '04252614', rawType: 'upc_e' });
    expect(canonical.valid).toBe(true);
    expect(canonical.expandedUpcA).toBe('042100005264');
    expect(canonical.gtin14).toBe('00042100005264');

    const badSystem = normalizeBarcode({ rawData: '24252614', rawType: 'upc_e' });
    expect(badSystem.valid).toBe(false);
    expect(badSystem.errorCode).toBe('INVALID_UPCE_SYSTEM_DIGIT');
  });

  test('preserves leading zeroes as ASCII string and validates GTIN-14 directly', () => {
    const gtin14Res = normalizeBarcode({ rawData: '00042100005264', rawType: 'gtin14' });
    expect(gtin14Res.valid).toBe(true);
    expect(gtin14Res.normalizedSymbology).toBe('gtin14');
    expect(gtin14Res.gtin14).toBe('00042100005264');
    expect(typeof gtin14Res.gtin14).toBe('string');
  });
});
