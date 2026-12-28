const path = require('node:path');
const { getDefaultConfig } = require('expo/metro-config');
const config = getDefaultConfig(__dirname);
const mobile = path.resolve(__dirname, '..');
config.watchFolders = [mobile];
config.resolver.assetExts.push('onnx', 'sql');
config.resolver.resolveRequest = (context, name, platform) => {
  if (name === 'onnxruntime-react-native') {
    return { type: 'sourceFile', filePath: path.join(__dirname, 'unsupported-ocr.js') };
  }
  // Resolve packages imported by shared app code against SDK 58.
  if (!name.startsWith('.') && !path.isAbsolute(name) &&
      !context.originModulePath.startsWith(__dirname + path.sep)) {
    context = { ...context, originModulePath: path.join(__dirname, 'index.ts') };
  }
  return context.resolveRequest(context, name, platform);
};
module.exports = config;
