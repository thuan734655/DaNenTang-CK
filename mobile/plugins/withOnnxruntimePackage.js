const { createRunOncePlugin, withMainApplication } = require('expo/config-plugins');

const IMPORT_LINE = 'import ai.onnxruntime.reactnative.OnnxruntimePackage';
const ADD_LINE = 'add(OnnxruntimePackage())';

const withOnnxruntimePackage = (config) => {
  return withMainApplication(config, (modConfig) => {
    let contents = modConfig.modResults.contents;

    if (!contents.includes(IMPORT_LINE)) {
      contents = contents.replace(
        'import android.app.Application',
        `import android.app.Application\n${IMPORT_LINE}`,
      );
    }

    if (!contents.includes(ADD_LINE)) {
      contents = contents.replace(
        'PackageList(this).packages.apply {',
        `PackageList(this).packages.apply {\n              ${ADD_LINE}`,
      );
    }

    modConfig.modResults.contents = contents;
    return modConfig;
  });
};

module.exports = createRunOncePlugin(
  withOnnxruntimePackage,
  'with-onnxruntime-package',
  '1.0.0',
);
