const { TestEnvironment } = require('jest-environment-node');

/**
 * Jest node environment that shares the host realm's typed-array constructors so
 * onnxruntime-node (native addon) accepts tensors created inside tests.
 */
class HostTypedArrayEnvironment extends TestEnvironment {
  constructor(config, context) {
    super(config, context);
    for (const name of [
      'Float32Array',
      'Float64Array',
      'Int32Array',
      'Uint8Array',
      'Uint8ClampedArray',
      'Int8Array',
      'Uint16Array',
      'Int16Array',
      'Uint32Array',
      'BigInt64Array',
      'BigUint64Array',
      'ArrayBuffer',
    ]) {
      this.global[name] = globalThis[name];
    }
  }
}

module.exports = HostTypedArrayEnvironment;
