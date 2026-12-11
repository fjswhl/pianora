"""Export MuScriptor-small into ultra-compact Q4_32 (~58 MB) binary weights for
our batched pure-WGSL WebGPU engine.

Transformer layer linear weights use symmetric Q4_32 (group_size=32, 8 nibbles per u32,
f16x2 scales pre-divided by 7.0). Small global matrices (mel_proj, lm_head) keep Q8_64
for exact logit/mel precision.
"""

from __future__ import annotations

import json
import time
from pathlib import Path

import numpy as np
import torch

from muscriptor.tokenizer.mt3 import MT3_FULL_PLUS_GROUP_NAMES
from muscriptor.transcription_model import TranscriptionModel

OUT_DIR = Path(__file__).resolve().parent.parent / "web" / "public" / "models" / "muscriptor-small-q4"


def quantize_q4_32(w: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """Quantize [N, K] float32 (K % 64 == 0) into:
      - q_u32: [N, K // 8] uint32 (8 unsigned nibbles [1..15] = int4[-7..7] + 8, LSB first)
      - s_u32: [N, K // 64] uint32 (pairs of float16 scales pre-divided by 7.0, unpacked via unpack2x16float)
    """
    assert w.ndim == 2
    N, K = w.shape
    assert K % 64 == 0, f"K={K} must be divisible by 64"
    blocks = w.reshape(N, K // 32, 32)
    max_abs = np.max(np.abs(blocks), axis=-1)  # [N, K//32]
    safe = np.where(max_abs > 1e-12, max_abs, 1.0)
    q_i8 = np.clip(np.round((blocks / safe[..., None]) * 7.0), -7, 7).astype(np.int32)
    nibbles = (q_i8 + 8).astype(np.uint32).reshape(N, K // 8, 8)  # [N, K//8, 8] in [1..15]

    q_u32 = (
        nibbles[:, :, 0]
        | (nibbles[:, :, 1] << 4)
        | (nibbles[:, :, 2] << 8)
        | (nibbles[:, :, 3] << 12)
        | (nibbles[:, :, 4] << 16)
        | (nibbles[:, :, 5] << 20)
        | (nibbles[:, :, 6] << 24)
        | (nibbles[:, :, 7] << 28)
    ).astype(np.uint32)

    # Pre-divide scale by 7.0 so WGSL only does (nibble - 8.0) * scale!
    scales_f16 = (max_abs / 7.0).astype(np.float16)  # [N, K//32]
    s_u32 = np.ascontiguousarray(scales_f16).view(np.uint32).reshape(N, K // 64)
    return q_u32, s_u32


def quantize_q8_64(w: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    N, K = w.shape
    assert K % 64 == 0
    blocks = w.reshape(N, K // 64, 64)
    scales = np.max(np.abs(blocks), axis=-1)
    safe = np.where(scales > 1e-12, scales, 1.0)
    q_i8 = np.clip(np.round((blocks / safe[..., None]) * 127.0), -127, 127).astype(np.int8)
    q_u32 = np.ascontiguousarray(q_i8).reshape(N, K // 4, 4).view(np.uint32).reshape(N, K // 4)
    return q_u32, scales.astype(np.float32)


def export_q4():
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    t0 = time.perf_counter()
    print("Loading MuScriptor-small (PyTorch FP32)...")
    tm = TranscriptionModel.load_model("small", device="cpu", dtype="float32")
    lm = tm._model.eval()
    mel_cond = lm.condition_provider.conditioners["self_wav"]
    inst_cond = lm.condition_provider.conditioners["instrument_group"]
    ds_cond = lm.condition_provider.conditioners["dataset_name"]

    buf = bytearray()
    entries: dict[str, dict] = {}

    def add_tensor(name: str, arr: np.ndarray, dtype_tag: str):
        arr = np.ascontiguousarray(arr)
        while len(buf) % 256 != 0:
            buf.append(0)
        offset = len(buf)
        raw = arr.tobytes()
        buf.extend(raw)
        entries[name] = {
            "offset": offset,
            "bytes": len(raw),
            "shape": list(arr.shape),
            "dtype": dtype_tag,
        }

    def add_q4(prefix: str, tensor: torch.Tensor):
        w = tensor.detach().cpu().numpy().astype(np.float32)
        q_u32, s_u32 = quantize_q4_32(w)
        add_tensor(f"{prefix}.q", q_u32, "q4x8")
        add_tensor(f"{prefix}.s", s_u32, "f16x2")

    def add_q8(prefix: str, tensor: torch.Tensor):
        w = tensor.detach().cpu().numpy().astype(np.float32)
        q_u32, scales = quantize_q8_64(w)
        add_tensor(f"{prefix}.q", q_u32, "q8x4")
        add_tensor(f"{prefix}.s", scales, "f32")

    # Global tables
    hann = mel_cond.mel_spec_transform.spectrogram.window.detach().cpu().numpy().astype(np.float32)
    mel_fb = mel_cond.mel_spec_transform.mel_scale.fb.detach().cpu().numpy().astype(np.float16)
    inst_emb = inst_cond.embed.weight[:40].detach().cpu().numpy().astype(np.float32)
    ds_emb = ds_cond.embed.weight[1:2].detach().cpu().numpy().astype(np.float32)
    tok_emb = lm.emb.weight.detach().cpu().numpy().astype(np.float16)

    add_tensor("hann", hann, "f32")
    add_tensor("mel_fb", mel_fb, "f16")
    add_tensor("inst_emb", inst_emb, "f32")
    add_tensor("ds_emb", ds_emb, "f32")
    add_tensor("tok_emb", np.ascontiguousarray(tok_emb).view(np.uint32).reshape(tok_emb.shape[0], tok_emb.shape[1] // 2), "f16x2")

    # Keep small boundary projections in Q8_64 (only ~1.5 MB total)
    add_q8("mel_proj", mel_cond.output_proj.weight)
    add_tensor("mel_proj.b", mel_cond.output_proj.bias.detach().cpu().numpy().astype(np.float32), "f32")
    add_tensor("out_norm.w", lm.out_norm.weight.detach().cpu().numpy().astype(np.float32), "f32")
    add_tensor("out_norm.b", lm.out_norm.bias.detach().cpu().numpy().astype(np.float32), "f32")
    add_q8("lm_head", lm.linear.weight[:1393])

    # All 14 Transformer layers in Q4_32!
    layer_ranges = []
    for i, layer in enumerate(lm.transformer.layers):
        while len(buf) % 256 != 0:
            buf.append(0)
        layer_start = len(buf)
        add_tensor(f"L{i}.norm1.w", layer.norm1.weight.detach().cpu().numpy().astype(np.float32), "f32")
        add_tensor(f"L{i}.norm1.b", layer.norm1.bias.detach().cpu().numpy().astype(np.float32), "f32")
        add_q4(f"L{i}.qkv", layer.self_attn.in_proj_weight)
        add_q4(f"L{i}.out_proj", layer.self_attn.out_proj.weight)
        add_tensor(f"L{i}.norm2.w", layer.norm2.weight.detach().cpu().numpy().astype(np.float32), "f32")
        add_tensor(f"L{i}.norm2.b", layer.norm2.bias.detach().cpu().numpy().astype(np.float32), "f32")
        add_q4(f"L{i}.ffn1", layer.linear1.weight)
        add_q4(f"L{i}.ffn2", layer.linear2.weight)
        while len(buf) % 256 != 0:
            buf.append(0)
        layer_end = len(buf)
        layer_ranges.append({"start": layer_start, "bytes": layer_end - layer_start})

    meta = {
        "model": "muscriptor-small-q4",
        "quant": "q4_32",
        "group_size": 32,
        "dim": int(lm.dim),
        "num_layers": len(lm.transformer.layers),
        "num_heads": int(lm.transformer.layers[0].self_attn.num_heads),
        "head_dim": int(lm.dim // lm.transformer.layers[0].self_attn.num_heads),
        "ffn_dim": int(lm.transformer.layers[0].linear1.weight.shape[0]),
        "card": 1393,
        "initial_token_id": int(lm.initial_token_id),
        "eos_token_id": int(tm._tokenizer.eos_id),
        "total_bytes": len(buf),
        "global_bytes": layer_ranges[0]["start"],
        "layers": layer_ranges,
        "tensors": entries,
        "instruments": MT3_FULL_PLUS_GROUP_NAMES,
    }

    (OUT_DIR / "weights_q4.bin").write_bytes(bytes(buf))
    (OUT_DIR / "meta.json").write_text(json.dumps(meta, indent=2), encoding="utf-8")
    print(f"Exported weights_q4.bin: {len(buf)/(1024*1024):.2f} MB in {time.perf_counter()-t0:.2f}s")


if __name__ == "__main__":
    export_q4()
