"""
Export SyMuPe/PianoFlow-base core TupleTransformer to FP32 ONNX (`public/models/pianoflow_score_context_fp32.onnx`)
and dump exact tokenizer quantization tables (`public/models/pianoflow_tokenizer_meta.json`).

Requirements:
    pip install symupe torch onnx onnxruntime numba
"""
import argparse
import json
import sys
import types
from pathlib import Path

# Compatibility shim for Windows (symupe imports Unix-only `resource` inside parangonar)
if "resource" not in sys.modules:
    dummy = types.ModuleType("resource")
    dummy.RLIMIT_AS = 0
    dummy.getrlimit = lambda *a, **kw: (0, 0)
    dummy.setrlimit = lambda *a, **kw: None
    sys.modules["resource"] = dummy

import numpy as np
import onnxruntime as ort
import torch
import torch.nn as nn
import torch.nn.functional as F
from symupe import AutoGenerator
from symupe.modules.transformer.attend import Attend
from symupe.modules.transformer.embeddings import DiscreteContinuousEmbedding
from symupe.modules.transformer.normalization import AdaptiveLayerNorm, LayerNorm


def patch_modules_for_onnx(root: nn.Module):
    """Make LayerNorm, AdaptiveLayerNorm, Attend, and DiscreteContinuousEmbedding ONNX dynamic-shape safe."""
    for m in root.modules():
        if isinstance(m, LayerNorm):
            def _ln_fwd(x, _m=m):
                return F.layer_norm(x, (_m.dim,), _m.weight, _m.bias, eps=_m.eps)
            m.forward = _ln_fwd
        elif isinstance(m, AdaptiveLayerNorm):
            def _aln_fwd(x, condition, _m=m):
                if condition.ndim == 2:
                    condition = condition.unsqueeze(1)
                w = _m.weight(condition)
                b = _m.bias(condition) if _m.bias is not None else 0.0
                return w * F.layer_norm(x, (_m.dim,), None, None, eps=_m.eps) + b
            m.forward = _aln_fwd
        elif isinstance(m, Attend):
            m.efficient = False
        elif isinstance(m, DiscreteContinuousEmbedding):
            tw = m.token_weight.detach().clone() if m.has_discrete else None

            def _emb_fwd(tokens=None, values=None, _m=m, _tw=tw):
                token_emb = F.embedding(tokens, _tw, _m.padding_idx) if _m.has_discrete else 0.0
                if not _m.continuous or values is None:
                    return token_emb
                v_emb = _m.value_layer(values.reshape(-1, 1)).reshape(
                    tokens.shape[0], tokens.shape[1], _m.embedding_dim
                )
                if _m.activation is not None:
                    v_emb = _m.activation(v_emb)
                if _m.num_first_discrete > 0:
                    keep = (tokens >= _m.num_first_discrete).unsqueeze(-1).to(v_emb.dtype)
                    v_emb = v_emb * keep
                return token_emb + v_emb

            m.forward = _emb_fwd


class PianoFlowStepONNX(nn.Module):
    def __init__(self, core_model: nn.Module):
        super().__init__()
        self.core = core_model

    def forward(
        self,
        tokens: torch.Tensor,
        values: torch.Tensor,
        vectors: torch.Tensor,
        time_steps: torch.Tensor,
        mask: torch.Tensor,
        score_tokens: torch.Tensor,
        score_values: torch.Tensor,
    ) -> torch.Tensor:
        out = self.core(
            tokens=tokens,
            values=values,
            vectors=vectors,
            time_steps=time_steps,
            mask=mask,
            score_tokens=score_tokens,
            score_values=score_values,
        )
        return out.values.float()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--checkpoint", default="SyMuPe/PianoFlow-base")
    args = parser.parse_args()
    out_dir = Path(__file__).resolve().parent.parent / "public" / "models"
    out_dir.mkdir(parents=True, exist_ok=True)

    print("Loading SyMuPe/PianoFlow-base on CPU for ONNX export...")
    gen = AutoGenerator.from_pretrained(args.checkpoint, device="cpu")
    gen.model.eval()
    cfm = gen.model.transformer
    core = cfm.model
    core.eval()
    patch_modules_for_onnx(core)

    wrapper = PianoFlowStepONNX(core).eval()

    # Pre-warm rotary caches up to L=300 before tracing
    with torch.no_grad():
        _ = wrapper(
            torch.ones((1, 300, 8), dtype=torch.int64),
            torch.zeros((1, 300, 8), dtype=torch.float32),
            torch.zeros((1, 300, 4), dtype=torch.float32),
            torch.tensor([0.5], dtype=torch.float32),
            torch.ones((1, 300), dtype=torch.bool),
            torch.full((1, 300, 2), 9, dtype=torch.int64),
            torch.zeros((1, 300, 2), dtype=torch.float32),
        )

    torch.manual_seed(0)
    B, L = 1, 64
    tokens = torch.ones((B, L, 8), dtype=torch.int64)
    tokens[0, 0, :] = 2
    tokens[0, 1:, 0] = 60
    tokens[0, 1:, 1] = 10
    tokens[0, 1:, 2] = 10
    tokens[0, 1:, 3] = 20
    values = torch.full((B, L, 8), -101.0, dtype=torch.float32)
    values[0, 0, :] = -102.0
    values[0, 1:, 0] = 60.0 / 127.0
    values[0, 1:, 1] = 0.0
    values[0, 1:, 2] = 0.25
    values[0, 1:, 3] = 0.5
    vectors = torch.randn((B, L, 4), dtype=torch.float32)
    time_steps = torch.tensor([0.35], dtype=torch.float32)
    mask = torch.ones((B, L), dtype=torch.bool)

    score_tokens = torch.full((B, L, 2), 64, dtype=torch.int64)
    score_values = torch.zeros((B, L, 2), dtype=torch.float32)
    score_values[..., 0] = 0.5
    score_tokens[:, 0] = 2
    score_values[:, 0] = -102.0
    inputs = {
        "tokens": tokens,
        "values": values,
        "vectors": vectors,
        "time_steps": time_steps,
        "mask": mask,
        "score_tokens": score_tokens,
        "score_values": score_values,
    }

    onnx_fp32 = out_dir / "pianoflow_score_context_fp32.onnx"
    print(f"Exporting FP32 ONNX -> {onnx_fp32}")
    torch.onnx.export(
        wrapper,
        tuple(inputs.values()),
        str(onnx_fp32),
        export_params=True,
        opset_version=17,
        do_constant_folding=True,
        input_names=list(inputs),
        output_names=["u_t"],
        dynamic_axes={
            **{name: {0: "batch", 1: "seq_len"} for name in inputs if name != "time_steps"},
            "time_steps": {0: "batch"},
            "u_t": {0: "batch", 1: "seq_len"},
        },
        dynamo=False,
    )

    sess = ort.InferenceSession(str(onnx_fp32), providers=["CPUExecutionProvider"])

    def verify(feed):
        with torch.no_grad():
            expected = wrapper(**feed).numpy()
        actual = sess.run(["u_t"], {name: tensor.numpy() for name, tensor in feed.items()})[0]
        np.testing.assert_allclose(actual, expected, atol=1e-4, rtol=1e-5)
        return actual

    baseline = verify(inputs)
    for column, delta in enumerate([0.3, -0.5]):
        changed = score_values.clone()
        changed[:, 1:, column] += delta
        assert np.max(np.abs(verify({**inputs, "score_values": changed}) - baseline)) > 1e-3

    tok = gen.tokenizer
    norm_vals = tok.token_values(normalize=True)
    raw_vals = tok.token_values(normalize=False)
    score_types = list(gen.used_score_token_types)
    assert score_types == ["Velocity", "Tempo"], score_types
    tok_meta = {
        "score_tempo_reference": float(tok.denormalize_values(np.zeros(1), token_type="Tempo")[0]),
        "token_types": cfm.token_types,
        "value_keys": cfm.value_keys,
        "value_indices": cfm.value_indices,
        "value_mean": [float(x) for x in cfm.value_mean.tolist()],
        "value_std": [float(x) for x in cfm.value_std.tolist()],
        "sigma": float(cfm.sigma),
        "special_tokens": tok.special_tokens_dict,
        "special_tokens_value": -100.0,
        "max_num_pos_per_beat": int(getattr(tok.config, "max_num_pos_per_beat", 24)),
        "pitch_range": list(getattr(tok.config, "pitch_range", [21, 108])),
        "token_values_norm": {k: [float(x) for x in norm_vals[k].tolist()] for k in dict.fromkeys([*cfm.token_types, *score_types])},
        "token_values_raw": {k: [float(x) for x in raw_vals[k].tolist()] for k in dict.fromkeys([*cfm.token_types, *score_types])},
    }
    meta_path = out_dir / "pianoflow_tokenizer_meta.json"
    meta_path.write_text(json.dumps(tok_meta, ensure_ascii=False), encoding="utf-8")
    print(f"Wrote tokenizer metadata -> {meta_path} ({meta_path.stat().st_size / 1e3:.1f} KB)")


if __name__ == "__main__":
    main()
