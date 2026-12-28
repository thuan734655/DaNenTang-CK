"""Generate deterministic offline ONNX smoke model and golden tensor from oat-original.png."""

from __future__ import annotations

import hashlib
import json
from pathlib import Path

import numpy as np
import onnx
import onnxruntime as ort
from onnx import TensorProto, helper, numpy_helper
from PIL import Image

REPO_ROOT = Path(__file__).resolve().parents[2]
MODELS_DIR = REPO_ROOT / "mobile" / "assets" / "models"
SOURCE_IMAGE = REPO_ROOT / "datasets" / "demo" / "barcodes" / "oat-original.png"
ONNX_PATH = MODELS_DIR / "smoke_grayscale_norm.onnx"
GOLDEN_JSON_PATH = MODELS_DIR / "smoke_input_oat_original.json"


def build_smoke_model() -> onnx.ModelProto:
    weights = np.array([[[[0.299]], [[0.587]], [[0.114]]]], dtype=np.float32)
    axes_channel = np.array([1], dtype=np.int64)
    shape_scalar_1d = np.array([1], dtype=np.int64)

    w_init = numpy_helper.from_array(weights, name="luma_weights")
    axes_c_init = numpy_helper.from_array(axes_channel, name="axes_channel")
    shape_1d_init = numpy_helper.from_array(shape_scalar_1d, name="shape_1d")

    mul_node = helper.make_node(
        "Mul",
        inputs=["input", "luma_weights"],
        outputs=["weighted_rgb"],
    )
    sum_node = helper.make_node(
        "ReduceSum",
        inputs=["weighted_rgb", "axes_channel"],
        outputs=["gray"],
        keepdims=1,
    )
    mean_node = helper.make_node(
        "ReduceMean",
        inputs=["gray"],
        outputs=["mean_luma_0d"],
        axes=[0, 1, 2, 3],
        keepdims=0,
    )
    reshape_node = helper.make_node(
        "Reshape",
        inputs=["mean_luma_0d", "shape_1d"],
        outputs=["mean_luma"],
    )

    input_tensor = helper.make_tensor_value_info("input", TensorProto.FLOAT, [1, 3, 32, 32])
    gray_tensor = helper.make_tensor_value_info("gray", TensorProto.FLOAT, [1, 1, 32, 32])
    mean_tensor = helper.make_tensor_value_info("mean_luma", TensorProto.FLOAT, [1])

    graph = helper.make_graph(
        nodes=[mul_node, sum_node, mean_node, reshape_node],
        name="NutriGuardSmokeGrayscaleNorm",
        inputs=[input_tensor],
        outputs=[gray_tensor, mean_tensor],
        initializer=[w_init, axes_c_init, shape_1d_init],
    )

    model = helper.make_model(
        graph,
        producer_name="nutriguard-scan01",
        opset_imports=[helper.make_opsetid("", 17)],
    )
    model.ir_version = 9
    onnx.checker.check_model(model)
    return model


def extract_oat_original_tensor() -> np.ndarray:
    if not SOURCE_IMAGE.is_file():
        raise FileNotFoundError(f"Missing source barcode image: {SOURCE_IMAGE}")
    img = Image.open(SOURCE_IMAGE).convert("RGB").resize((32, 32), Image.Resampling.BILINEAR)
    arr = np.asarray(img, dtype=np.float32) / 255.0
    # HWC -> NCHW [1, 3, 32, 32]
    chw = np.transpose(arr, (2, 0, 1))
    return np.expand_dims(chw, axis=0).astype(np.float32)


def main() -> None:
    MODELS_DIR.mkdir(parents=True, exist_ok=True)
    model = build_smoke_model()
    onnx.save(model, ONNX_PATH)

    model_sha256 = hashlib.sha256(ONNX_PATH.read_bytes()).hexdigest()
    input_tensor = extract_oat_original_tensor()

    # Round input data to 6 decimals first, then compute golden output from exact JSON input
    rounded_list = [round(float(x), 6) for x in input_tensor.reshape(-1)]
    exact_input = np.array(rounded_list, dtype=np.float32).reshape(1, 3, 32, 32)

    session = ort.InferenceSession(str(ONNX_PATH), providers=["CPUExecutionProvider"])
    gray_out, mean_out = session.run(["gray", "mean_luma"], {"input": exact_input})

    golden = {
        "model_file": "smoke_grayscale_norm.onnx",
        "model_sha256": model_sha256,
        "opset_version": 17,
        "ir_version": 9,
        "source_image": "datasets/demo/barcodes/oat-original.png",
        "input_name": "input",
        "input_shape": [1, 3, 32, 32],
        "input_data": rounded_list,
        "expected_mean_luma": round(float(mean_out[0]), 6),
        "expected_gray_first5": [round(float(x), 6) for x in gray_out.reshape(-1)[:5]],
        "python_onnxruntime_version": ort.__version__,
    }
    GOLDEN_JSON_PATH.write_text(json.dumps(golden, indent=2) + "\n", encoding="utf-8")

    print(f"Saved {ONNX_PATH} ({ONNX_PATH.stat().st_size} bytes, sha256={model_sha256})")
    print(f"Saved {GOLDEN_JSON_PATH} ({GOLDEN_JSON_PATH.stat().st_size} bytes)")
    print(f"expected_mean_luma={golden['expected_mean_luma']}, expected_gray_first5={golden['expected_gray_first5']}")


if __name__ == "__main__":
    main()
