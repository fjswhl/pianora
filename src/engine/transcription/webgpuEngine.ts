/// <reference types="@webgpu/types" />
/**
 * High-throughput Batched Q4_32 Pure-WGSL WebGPU Engine for MuScriptor-small.
 *
 * Key optimizations for integrated & mobile GPUs:
 * - Q4_32 weight quantization (~58 MB total) -> ~4x smaller than FP16, ~2x less VRAM traffic than Q8.
 * - Multi-chunk batched decoding (B = 4 on mobile / B = 8 on desktop):
 *   reads weights ONCE per step for B audio chunks simultaneously, amortizing
 *   both VRAM bandwidth AND per-dispatch GPU barriers by Bx!
 * - Fused `write_kv_and_attn_decode` with ZERO barriers inside the Q·K loop.
 * - 8-step GPU chaining per submit -> up to 64 tokens per single queue.submit + readback!
 */

const f32ScratchBuf = new ArrayBuffer(4);
const f32Scratch = new Float32Array(f32ScratchBuf);
const f32ScratchU32 = new Uint32Array(f32ScratchBuf);

function float16ToFloat32(u16: Uint16Array): Float32Array {
  const out = new Float32Array(u16.length);
  for (let i = 0; i < u16.length; i++) {
    const h = u16[i];
    const sign = (h & 0x8000) << 16;
    let exp = (h >> 10) & 0x1f;
    let frac = h & 0x03ff;
    let bits: number;
    if (exp === 0) {
      if (frac === 0) {
        bits = sign;
      } else {
        exp = 1;
        while ((frac & 0x0400) === 0) { frac <<= 1; exp--; }
        frac &= 0x03ff;
        bits = sign | ((exp + (127 - 15)) << 23) | (frac << 13);
      }
    } else if (exp === 31) {
      bits = sign | 0x7f800000 | (frac << 13);
    } else {
      bits = sign | ((exp + (127 - 15)) << 23) | (frac << 13);
    }
    f32ScratchU32[0] = bits;
    out[i] = f32Scratch[0];
  }
  return out;
}

export const MAX_SEQ = 1024;    // 504 prefill + up to 520 generated tokens per 5s chunk
export const MAX_PREFILL = 560;
export const DECODE_CHAIN = 8;
const UNIFORM_STRIDE = 256;
const N_FFT = 2048;
const HALF_FFT = 1024;
const N_FREQS = 1025;
const HOP_LENGTH = 160;
const N_MELS = 512;
const N_FRAMES = 501;
const EPS = 1e-6;

export interface WgpuQ4Meta {
  model: string;
  dim: number;
  num_layers: number;
  num_heads: number;
  head_dim: number;
  ffn_dim: number;
  card: number;
  initial_token_id: number;
  eos_token_id: number;
  total_bytes: number;
  global_bytes: number;
  layers: Array<{ start: number; bytes: number }>;
  tensors: Record<string, { offset: number; bytes: number; shape: number[]; dtype: string }>;
}

// ---------------------------------------------------------------------------
// Fast 2048-point Radix-2 FFT
// ---------------------------------------------------------------------------

const BIT_REV = new Uint16Array(N_FFT);
{
  let j = 0;
  for (let i = 0; i < N_FFT; i++) {
    BIT_REV[i] = j;
    let bit = N_FFT >> 1;
    while (j & bit) { j ^= bit; bit >>= 1; }
    j |= bit;
  }
}
const COS_TABLE = new Float32Array(HALF_FFT);
const SIN_TABLE = new Float32Array(HALF_FFT);
for (let i = 0; i < HALF_FFT; i++) {
  const angle = (-2 * Math.PI * i) / N_FFT;
  COS_TABLE[i] = Math.cos(angle);
  SIN_TABLE[i] = Math.sin(angle);
}

function fft2048(re: Float32Array, im: Float32Array): void {
  for (let i = 0; i < N_FFT; i++) {
    const j = BIT_REV[i];
    if (i < j) {
      const tr = re[i]; re[i] = re[j]; re[j] = tr;
      const ti = im[i]; im[i] = im[j]; im[j] = ti;
    }
  }
  for (let len = 2; len <= N_FFT; len <<= 1) {
    const half = len >> 1;
    const step = N_FFT / len;
    for (let i = 0; i < N_FFT; i += len) {
      for (let k = 0; k < half; k++) {
        const twIdx = k * step;
        const wr = COS_TABLE[twIdx];
        const wi = SIN_TABLE[twIdx];
        const uIdx = i + k;
        const vIdx = uIdx + half;
        const vr = re[vIdx] * wr - im[vIdx] * wi;
        const vi = re[vIdx] * wi + im[vIdx] * wr;
        re[vIdx] = re[uIdx] - vr;
        im[vIdx] = im[uIdx] - vi;
        re[uIdx] += vr;
        im[uIdx] += vi;
      }
    }
  }
}

// ---------------------------------------------------------------------------
// WGSL Shaders (100% core WGSL 1.0)
// ---------------------------------------------------------------------------

const WGSL_COMMON = /* wgsl */ `
struct StepParams {
  pos: u32,          // current sequence start position
  t_q: u32,          // query length (1 for decode, seqLen for prefill)
  batch: u32,        // active batch size (1..8) for decode, or kv_slot index for prefill
  row_offset: u32,   // row offset (e.g. seqLen - 1 for prefill final norm)
  tok_read: u32,     // step slot to read token from (offset = tok_read * batch + b)
  tok_write: u32,    // step slot to write token to  (offset = tok_write * batch + b)
  _pad0: u32,
  _pad1: u32,
};

struct MatParams {
  M: u32,            // batch size (decode) or seqLen (prefill)
  N: u32,            // output dim
  K: u32,            // input dim
  out_row_offset: u32,
};

fn erf_approx(x: f32) -> f32 {
  let sign = select(-1.0, 1.0, x >= 0.0);
  let ax = abs(x);
  let t = 1.0 / (1.0 + 0.3275911 * ax);
  let y = 1.0 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * exp(-ax * ax);
  return sign * y;
}

fn gelu_exact(x: f32) -> f32 {
  return 0.5 * x * (1.0 + erf_approx(x * 0.7071067811865475));
}
`;

function buildEmbedPosWgsl(dim: number): string {
  const half = dim / 2;
  const halfM1 = (half - 1).toFixed(1);
  return /* wgsl */ `
${WGSL_COMMON}

@group(0) @binding(0) var<uniform> sp: StepParams;
@group(1) @binding(0) var<storage, read> tok_emb: array<u32>; // [1394, HALF_DIM] f16x2
@group(1) @binding(1) var<storage, read> tokens: array<u32>;
@group(1) @binding(2) var<storage, read_write> out_x: array<f32>;

@compute @workgroup_size(256)
fn embed_next_token_batch(
  @builtin(global_invocation_id) gid: vec3<u32>,
  @builtin(workgroup_id) wid: vec3<u32>,
) {
  let half_d = gid.x;
  let b = wid.y;
  if (half_d >= ${half}u || b >= sp.batch) { return; }

  let tok = tokens[sp.tok_read * sp.batch + b];
  let p = f32(sp.pos);
  let v = unpack2x16float(tok_emb[tok * ${half}u + half_d]);

  let d0 = half_d * 2u;
  let d1 = d0 + 1u;
  let pe0 = select(sin(p / pow(10000.0, f32(d0 - ${half}u) / ${halfM1})), cos(p / pow(10000.0, f32(d0) / ${halfM1})), d0 < ${half}u);
  let pe1 = select(sin(p / pow(10000.0, f32(d1 - ${half}u) / ${halfM1})), cos(p / pow(10000.0, f32(d1) / ${halfM1})), d1 < ${half}u);

  let base_out = b * ${dim}u;
  out_x[base_out + d0] = v.x + pe0;
  out_x[base_out + d1] = v.y + pe1;
}

@compute @workgroup_size(256)
fn add_pos_prefill(
  @builtin(global_invocation_id) gid: vec3<u32>,
  @builtin(workgroup_id) wid: vec3<u32>,
) {
  let row = wid.y;
  let d = gid.x;
  if (d >= ${dim}u || row >= sp.t_q) { return; }
  let p = f32(sp.pos + row);
  let pe = select(sin(p / pow(10000.0, f32(d - ${half}u) / ${halfM1})), cos(p / pow(10000.0, f32(d) / ${halfM1})), d < ${half}u);
  out_x[row * ${dim}u + d] += pe;
}
`;
}

function buildLayerNormWgsl(dim: number): string {
  return /* wgsl */ `
${WGSL_COMMON}

@group(0) @binding(0) var<uniform> sp: StepParams;
@group(1) @binding(0) var<storage, read> x_in: array<f32>;
@group(1) @binding(1) var<storage, read> w: array<f32>;
@group(1) @binding(2) var<storage, read> b: array<f32>;
@group(1) @binding(3) var<storage, read_write> y_out: array<f32>;

var<workgroup> sh_sum: array<f32, 256>;
var<workgroup> sh_sq: array<f32, 256>;

@compute @workgroup_size(256)
fn layer_norm(
  @builtin(local_invocation_id) lid: vec3<u32>,
  @builtin(workgroup_id) wid: vec3<u32>,
) {
  let tid = lid.x;
  let in_row = wid.x + sp.row_offset;
  let out_row = wid.x;
  let in_base = in_row * ${dim}u;
  let out_base = out_row * ${dim}u;

  var s_val = 0.0;
  for (var i = tid; i < ${dim}u; i += 256u) {
    s_val += x_in[in_base + i];
  }
  sh_sum[tid] = s_val;
  workgroupBarrier();

  for (var s = 128u; s > 0u; s >>= 1u) {
    if (tid < s) { sh_sum[tid] += sh_sum[tid + s]; }
    workgroupBarrier();
  }
  let mean = sh_sum[0] / ${dim}.0;

  var sq_val = 0.0;
  for (var i = tid; i < ${dim}u; i += 256u) {
    let d = x_in[in_base + i] - mean;
    sq_val += d * d;
  }
  sh_sq[tid] = sq_val;
  workgroupBarrier();

  for (var s = 128u; s > 0u; s >>= 1u) {
    if (tid < s) { sh_sq[tid] += sh_sq[tid + s]; }
    workgroupBarrier();
  }
  let inv_std = inverseSqrt(sh_sq[0] / ${dim}.0 + 1e-5);

  for (var i = tid; i < ${dim}u; i += 256u) {
    y_out[out_base + i] = (x_in[in_base + i] - mean) * inv_std * w[i] + b[i];
  }
}
`;
}

// ZERO-SPILL Batched Q4_32 Decode GEMV (B <= 4):
// Uses 4 explicit scalar accumulators + vec4<f32> shared reduction — NEVER indexes a
// local array with a runtime loop variable, guaranteeing 100% GPU register residency!
const WGSL_GEMV_Q4_BATCH = /* wgsl */ `
${WGSL_COMMON}

@group(0) @binding(0) var<uniform> mp: MatParams; // M = batch (1..4), N, K
@group(1) @binding(0) var<storage, read> x_in: array<vec4<f32>>;
@group(1) @binding(1) var<storage, read> w_q: array<u32>; // [N, K/8] q4x8
@group(1) @binding(2) var<storage, read> w_s: array<u32>; // [N, K/64] f16x2
@group(1) @binding(3) var<storage, read_write> y_out: array<f32>;

var<workgroup> sh_acc: array<vec4<f32>, 64>;

fn run_batch4_row(row: u32, tid: u32) -> vec4<f32> {
  let B = mp.M;
  let k4 = mp.K >> 2u; // vec4 stride per batch item
  let k8 = mp.K >> 3u;
  let k64 = mp.K >> 6u;
  let q_base = row * k8;
  let s_base = row * k64;

  var a0 = 0.0;
  var a1 = 0.0;
  var a2 = 0.0;
  var a3 = 0.0;

  let b1 = select(0u, k4, B > 1u);
  let b2 = select(0u, 2u * k4, B > 2u);
  let b3 = select(0u, 3u * k4, B > 3u);

  for (var u = tid; u < k8; u += 64u) {
    let blk = u >> 2u;
    let spair = unpack2x16float(w_s[s_base + (blk >> 1u)]);
    let scale = select(spair.x, spair.y, (blk & 1u) != 0u);
    let q = w_q[q_base + u];

    let lo = (vec4<f32>(
      f32(q & 15u), f32((q >> 4u) & 15u), f32((q >> 8u) & 15u), f32((q >> 12u) & 15u)
    ) - vec4<f32>(8.0)) * scale;
    let hi = (vec4<f32>(
      f32((q >> 16u) & 15u), f32((q >> 20u) & 15u), f32((q >> 24u) & 15u), f32((q >> 28u) & 15u)
    ) - vec4<f32>(8.0)) * scale;

    let v = u << 1u; // 2 vec4s per u32
    a0 += dot(lo, x_in[v]) + dot(hi, x_in[v + 1u]);
    if (B > 1u) { let v1 = b1 + v; a1 += dot(lo, x_in[v1]) + dot(hi, x_in[v1 + 1u]); }
    if (B > 2u) { let v2 = b2 + v; a2 += dot(lo, x_in[v2]) + dot(hi, x_in[v2 + 1u]); }
    if (B > 3u) { let v3 = b3 + v; a3 += dot(lo, x_in[v3]) + dot(hi, x_in[v3 + 1u]); }
  }

  sh_acc[tid] = vec4<f32>(a0, a1, a2, a3);
  workgroupBarrier();
  for (var s = 32u; s > 0u; s >>= 1u) {
    if (tid < s) { sh_acc[tid] += sh_acc[tid + s]; }
    workgroupBarrier();
  }
  return sh_acc[0];
}

@compute @workgroup_size(64)
fn gemv_q4_write(@builtin(local_invocation_id) lid: vec3<u32>, @builtin(workgroup_id) wid: vec3<u32>) {
  let row = wid.x;
  if (row >= mp.N) { return; }
  let v = run_batch4_row(row, lid.x);
  if (lid.x == 0u) {
    y_out[row] = v.x;
    if (mp.M > 1u) { y_out[mp.N + row] = v.y; }
    if (mp.M > 2u) { y_out[2u * mp.N + row] = v.z; }
    if (mp.M > 3u) { y_out[3u * mp.N + row] = v.w; }
  }
}

@compute @workgroup_size(64)
fn gemv_q4_add(@builtin(local_invocation_id) lid: vec3<u32>, @builtin(workgroup_id) wid: vec3<u32>) {
  let row = wid.x;
  if (row >= mp.N) { return; }
  let v = run_batch4_row(row, lid.x);
  if (lid.x == 0u) {
    y_out[row] += v.x;
    if (mp.M > 1u) { y_out[mp.N + row] += v.y; }
    if (mp.M > 2u) { y_out[2u * mp.N + row] += v.z; }
    if (mp.M > 3u) { y_out[3u * mp.N + row] += v.w; }
  }
}

@compute @workgroup_size(64)
fn gemv_q4_gelu(@builtin(local_invocation_id) lid: vec3<u32>, @builtin(workgroup_id) wid: vec3<u32>) {
  let row = wid.x;
  if (row >= mp.N) { return; }
  let v = run_batch4_row(row, lid.x);
  if (lid.x == 0u) {
    y_out[row] = gelu_exact(v.x);
    if (mp.M > 1u) { y_out[mp.N + row] = gelu_exact(v.y); }
    if (mp.M > 2u) { y_out[2u * mp.N + row] = gelu_exact(v.z); }
    if (mp.M > 3u) { y_out[3u * mp.N + row] = gelu_exact(v.w); }
  }
}
`;

// ZERO-SPILL Batched Q8_64 GEMV for lm_head (B <= 4)
const WGSL_GEMV_Q8_BATCH = /* wgsl */ `
${WGSL_COMMON}

@group(0) @binding(0) var<uniform> mp: MatParams;
@group(1) @binding(0) var<storage, read> x_in: array<f32>;
@group(1) @binding(1) var<storage, read> w_q: array<u32>;
@group(1) @binding(2) var<storage, read> w_s: array<f32>;
@group(1) @binding(3) var<storage, read_write> y_out: array<f32>;

var<workgroup> sh_acc: array<vec4<f32>, 64>;

@compute @workgroup_size(64)
fn gemv_q8_write(@builtin(local_invocation_id) lid: vec3<u32>, @builtin(workgroup_id) wid: vec3<u32>) {
  let row = wid.x;
  if (row >= mp.N) { return; }
  let tid = lid.x;
  let B = mp.M;
  let K = mp.K;
  let k4 = K >> 2u;
  let k64 = K >> 6u;
  let q_base = row * k4;
  let s_base = row * k64;

  var a0 = 0.0; var a1 = 0.0; var a2 = 0.0; var a3 = 0.0;
  let b1 = select(0u, K, B > 1u);
  let b2 = select(0u, 2u * K, B > 2u);
  let b3 = select(0u, 3u * K, B > 3u);

  for (var u = tid; u < k4; u += 64u) {
    let blk = u >> 4u;
    let w4 = unpack4x8snorm(w_q[q_base + u]) * w_s[s_base + blk];
    let k = u << 2u;
    a0 += dot(w4, vec4<f32>(x_in[k], x_in[k + 1u], x_in[k + 2u], x_in[k + 3u]));
    if (B > 1u) { let k1 = b1 + k; a1 += dot(w4, vec4<f32>(x_in[k1], x_in[k1 + 1u], x_in[k1 + 2u], x_in[k1 + 3u])); }
    if (B > 2u) { let k2 = b2 + k; a2 += dot(w4, vec4<f32>(x_in[k2], x_in[k2 + 1u], x_in[k2 + 2u], x_in[k2 + 3u])); }
    if (B > 3u) { let k3 = b3 + k; a3 += dot(w4, vec4<f32>(x_in[k3], x_in[k3 + 1u], x_in[k3 + 2u], x_in[k3 + 3u])); }
  }
  sh_acc[tid] = vec4<f32>(a0, a1, a2, a3);
  workgroupBarrier();
  for (var s = 32u; s > 0u; s >>= 1u) {
    if (tid < s) { sh_acc[tid] += sh_acc[tid + s]; }
    workgroupBarrier();
  }
  if (tid == 0u) {
    let v = sh_acc[0];
    y_out[row] = v.x;
    if (B > 1u) { y_out[mp.N + row] = v.y; }
    if (B > 2u) { y_out[2u * mp.N + row] = v.z; }
    if (B > 3u) { y_out[3u * mp.N + row] = v.w; }
  }
}
`;

// Register-blocked 32x32 output tile Prefill Q4_32 GEMM (16x16 workgroup -> 2x2 outputs/thread = 2x less smem traffic!)
const WGSL_GEMM_Q4 = /* wgsl */ `
${WGSL_COMMON}

@group(0) @binding(0) var<uniform> mp: MatParams;
@group(1) @binding(0) var<storage, read> x_in: array<f32>;
@group(1) @binding(1) var<storage, read> w_q: array<u32>;
@group(1) @binding(2) var<storage, read> w_s: array<u32>;
@group(1) @binding(3) var<storage, read_write> y_out: array<f32>;

// Tile: 32 rows of X x 32 cols of W, K-tile = 32 (= 1 Q4_32 block = 8 vec4s!)
var<workgroup> tileA: array<vec4<f32>, 256>; // [32 rows, 8 vec4s] = 4 KB
var<workgroup> tileB: array<vec4<f32>, 256>; // [32 cols, 8 vec4s] = 4 KB

fn compute_tile_2x2(lx: u32, ly: u32, wx: u32, wy: u32) -> vec4<f32> {
  let k8 = mp.K >> 3u;
  let k64 = mp.K >> 6u;
  let k32 = mp.K >> 5u;

  let base_row = wy * 32u;
  let base_col = wx * 32u;
  let tid = ly * 16u + lx; // 0..255
  let load_r = tid >> 3u;  // 0..31 (row/col inside 32-tile)
  let load_k = tid & 7u;   // 0..7  (vec4 index inside 32-K tile)

  var c00 = 0.0; var c01 = 0.0;
  var c10 = 0.0; var c11 = 0.0;

  for (var blk = 0u; blk < k32; blk++) {
    // Load X[base_row + load_r, blk*32 + load_k*4 .. +3]
    let xr = base_row + load_r;
    if (xr < mp.M) {
      let idx = xr * mp.K + (blk << 5u) + (load_k << 2u);
      tileA[tid] = vec4<f32>(x_in[idx], x_in[idx + 1u], x_in[idx + 2u], x_in[idx + 3u]);
    } else {
      tileA[tid] = vec4<f32>(0.0);
    }

    // Half the threads (load_k < 4) unpack 1 u32 = 8 Q4 weights -> 2 vec4s into tileB!
    if (load_k < 4u) {
      let wc = base_col + load_r;
      if (wc < mp.N) {
        let spair = unpack2x16float(w_s[wc * k64 + (blk >> 1u)]);
        let scale = select(spair.x, spair.y, (blk & 1u) != 0u);
        let q = w_q[wc * k8 + (blk << 2u) + load_k];
        let b_off = load_r * 8u + (load_k << 1u);
        tileB[b_off] = (vec4<f32>(
          f32(q & 15u), f32((q >> 4u) & 15u), f32((q >> 8u) & 15u), f32((q >> 12u) & 15u)
        ) - vec4<f32>(8.0)) * scale;
        tileB[b_off + 1u] = (vec4<f32>(
          f32((q >> 16u) & 15u), f32((q >> 20u) & 15u), f32((q >> 24u) & 15u), f32((q >> 28u) & 15u)
        ) - vec4<f32>(8.0)) * scale;
      } else {
        let b_off = load_r * 8u + (load_k << 1u);
        tileB[b_off] = vec4<f32>(0.0);
        tileB[b_off + 1u] = vec4<f32>(0.0);
      }
    }

    workgroupBarrier();
    let a0_base = (ly << 1u) * 8u;
    let a1_base = a0_base + 8u;
    let b0_base = (lx << 1u) * 8u;
    let b1_base = b0_base + 8u;
    for (var i = 0u; i < 8u; i++) {
      let a0 = tileA[a0_base + i];
      let a1 = tileA[a1_base + i];
      let b0 = tileB[b0_base + i];
      let b1 = tileB[b1_base + i];
      c00 += dot(a0, b0);
      c01 += dot(a0, b1);
      c10 += dot(a1, b0);
      c11 += dot(a1, b1);
    }
    workgroupBarrier();
  }
  return vec4<f32>(c00, c01, c10, c11);
}

@compute @workgroup_size(16, 16)
fn gemm_q4_write(@builtin(local_invocation_id) lid: vec3<u32>, @builtin(workgroup_id) wid: vec3<u32>) {
  let c = compute_tile_2x2(lid.x, lid.y, wid.x, wid.y);
  let r0 = wid.y * 32u + (lid.y << 1u); let c0 = wid.x * 32u + (lid.x << 1u);
  if (r0 < mp.M && c0 < mp.N)           { y_out[(r0 + mp.out_row_offset) * mp.N + c0] = c.x; }
  if (r0 < mp.M && c0 + 1u < mp.N)      { y_out[(r0 + mp.out_row_offset) * mp.N + c0 + 1u] = c.y; }
  if (r0 + 1u < mp.M && c0 < mp.N)      { y_out[(r0 + 1u + mp.out_row_offset) * mp.N + c0] = c.z; }
  if (r0 + 1u < mp.M && c0 + 1u < mp.N) { y_out[(r0 + 1u + mp.out_row_offset) * mp.N + c0 + 1u] = c.w; }
}

@compute @workgroup_size(16, 16)
fn gemm_q4_add(@builtin(local_invocation_id) lid: vec3<u32>, @builtin(workgroup_id) wid: vec3<u32>) {
  let c = compute_tile_2x2(lid.x, lid.y, wid.x, wid.y);
  let r0 = wid.y * 32u + (lid.y << 1u); let c0 = wid.x * 32u + (lid.x << 1u);
  if (r0 < mp.M && c0 < mp.N)           { y_out[(r0 + mp.out_row_offset) * mp.N + c0] += c.x; }
  if (r0 < mp.M && c0 + 1u < mp.N)      { y_out[(r0 + mp.out_row_offset) * mp.N + c0 + 1u] += c.y; }
  if (r0 + 1u < mp.M && c0 < mp.N)      { y_out[(r0 + 1u + mp.out_row_offset) * mp.N + c0] += c.z; }
  if (r0 + 1u < mp.M && c0 + 1u < mp.N) { y_out[(r0 + 1u + mp.out_row_offset) * mp.N + c0 + 1u] += c.w; }
}

@compute @workgroup_size(16, 16)
fn gemm_q4_gelu(@builtin(local_invocation_id) lid: vec3<u32>, @builtin(workgroup_id) wid: vec3<u32>) {
  let c = compute_tile_2x2(lid.x, lid.y, wid.x, wid.y);
  let r0 = wid.y * 32u + (lid.y << 1u); let c0 = wid.x * 32u + (lid.x << 1u);
  if (r0 < mp.M && c0 < mp.N)           { y_out[(r0 + mp.out_row_offset) * mp.N + c0] = gelu_exact(c.x); }
  if (r0 < mp.M && c0 + 1u < mp.N)      { y_out[(r0 + mp.out_row_offset) * mp.N + c0 + 1u] = gelu_exact(c.y); }
  if (r0 + 1u < mp.M && c0 < mp.N)      { y_out[(r0 + 1u + mp.out_row_offset) * mp.N + c0] = gelu_exact(c.z); }
  if (r0 + 1u < mp.M && c0 + 1u < mp.N) { y_out[(r0 + 1u + mp.out_row_offset) * mp.N + c0 + 1u] = gelu_exact(c.w); }
}
`;

// Prefill Q8_64 GEMM for mel_proj ([500, 512] @ [768, 512]^T)
const WGSL_GEMM_Q8 = /* wgsl */ `
${WGSL_COMMON}

@group(0) @binding(0) var<uniform> mp: MatParams;
@group(1) @binding(0) var<storage, read> x_in: array<f32>;
@group(1) @binding(1) var<storage, read> w_q: array<u32>;
@group(1) @binding(2) var<storage, read> w_s: array<f32>;
@group(1) @binding(3) var<storage, read_write> y_out: array<f32>;

var<workgroup> tileA: array<vec4<f32>, 256>;
var<workgroup> tileB: array<vec4<f32>, 256>;

@compute @workgroup_size(16, 16)
fn gemm_q8_write(@builtin(local_invocation_id) lid: vec3<u32>, @builtin(global_invocation_id) gid: vec3<u32>) {
  let lx = lid.x; let ly = lid.y;
  let row = gid.y; let col = gid.x;
  let k4 = mp.K >> 2u; let k64 = mp.K >> 6u;
  var acc = 0.0;
  for (var blk = 0u; blk < k64; blk++) {
    if (row < mp.M) {
      let base = row * mp.K + (blk << 6u) + (lx << 2u);
      tileA[ly * 16u + lx] = vec4<f32>(x_in[base], x_in[base + 1u], x_in[base + 2u], x_in[base + 3u]);
    } else { tileA[ly * 16u + lx] = vec4<f32>(0.0); }
    let col_load = (col - lx) + ly;
    if (col_load < mp.N) {
      tileB[ly * 16u + lx] = unpack4x8snorm(w_q[col_load * k4 + (blk << 4u) + lx]) * w_s[col_load * k64 + blk];
    } else { tileB[ly * 16u + lx] = vec4<f32>(0.0); }
    workgroupBarrier();
    for (var i = 0u; i < 16u; i++) { acc += dot(tileA[ly * 16u + i], tileB[lx * 16u + i]); }
    workgroupBarrier();
  }
  if (row < mp.M && col < mp.N) { y_out[(row + mp.out_row_offset) * mp.N + col] = acc; }
}
`;

const WGSL_ADD_BIAS_MASK = /* wgsl */ `
struct BiasParams { M: u32, N: u32, out_row_offset: u32, zero_row: u32 };
@group(0) @binding(0) var<uniform> bp: BiasParams;
@group(1) @binding(0) var<storage, read> bias: array<f32>;
@group(1) @binding(1) var<storage, read_write> y: array<f32>;

@compute @workgroup_size(256)
fn add_bias_and_zero(@builtin(global_invocation_id) gid: vec3<u32>, @builtin(workgroup_id) wid: vec3<u32>) {
  let col = gid.x; let row = wid.y;
  if (col >= bp.N || row > bp.zero_row) { return; }
  let idx = (bp.out_row_offset + row) * bp.N + col;
  y[idx] = select(y[idx] + bias[col], 0.0, row == bp.zero_row);
}
`;

// Barrier-free-loop Causal KV Attention (parameterized for small/medium!)
function buildKvAttnWgsl(dim: number, numHeads: number): string {
  const qkvDim = dim * 3;
  const vOff = dim * 2;
  return /* wgsl */ `
${WGSL_COMMON}

const NUM_HEADS: u32 = ${numHeads}u;
const HEAD_DIM: u32 = 64u;
const HEAD_DIM_HALF: u32 = 32u;
const MAX_SEQ_LEN: u32 = 1024u;

@group(0) @binding(0) var<uniform> sp: StepParams;
@group(1) @binding(0) var<storage, read> qkv: array<f32>;
@group(1) @binding(1) var<storage, read_write> kv_cache: array<u32>;
@group(1) @binding(2) var<storage, read_write> attn_out: array<f32>;

fn kv_base_for(slot: u32, is_v: u32, h: u32) -> u32 {
  return (((slot * 2u + is_v) * NUM_HEADS + h) * MAX_SEQ_LEN) * HEAD_DIM_HALF;
}

@compute @workgroup_size(32)
fn write_kv_prefill(@builtin(local_invocation_id) lid: vec3<u32>, @builtin(workgroup_id) wid: vec3<u32>) {
  let p = lid.x; let h = wid.x; let t = wid.y;
  if (t >= sp.t_q || h >= NUM_HEADS) { return; }
  let slot = sp.batch;
  let d0 = p << 1u;
  let qkv_base = t * ${qkvDim}u;
  let k_off = qkv_base + ${dim}u + h * HEAD_DIM + d0;
  let v_off = qkv_base + ${vOff}u + h * HEAD_DIM + d0;
  let dst_pos = sp.pos + t;
  kv_cache[kv_base_for(slot, 0u, h) + dst_pos * HEAD_DIM_HALF + p] = pack2x16float(vec2<f32>(qkv[k_off], qkv[k_off + 1u]));
  kv_cache[kv_base_for(slot, 1u, h) + dst_pos * HEAD_DIM_HALF + p] = pack2x16float(vec2<f32>(qkv[v_off], qkv[v_off + 1u]));
}

var<workgroup> q_sh: array<f32, 64>;
var<workgroup> scores: array<f32, 1024>;
var<workgroup> red: array<f32, 128>;
var<workgroup> v_acc_sh: array<f32, 256>;

fn run_attn(tid: u32, slot: u32, h: u32, q_row: u32, k_len: u32) {
  let k_head_base = kv_base_for(slot, 0u, h);
  let v_head_base = kv_base_for(slot, 1u, h);

  var local_max = -1e30;
  for (var t = tid; t < k_len; t += 128u) {
    let kb = k_head_base + t * HEAD_DIM_HALF;
    var s = 0.0;
    for (var p = 0u; p < 32u; p++) {
      let kv2 = unpack2x16float(kv_cache[kb + p]);
      let d0 = p << 1u;
      s += q_sh[d0] * kv2.x + q_sh[d0 + 1u] * kv2.y;
    }
    s *= 0.125;
    scores[t] = s;
    local_max = max(local_max, s);
  }
  red[tid] = local_max;
  workgroupBarrier();
  for (var stride = 64u; stride > 0u; stride >>= 1u) {
    if (tid < stride) { red[tid] = max(red[tid], red[tid + stride]); }
    workgroupBarrier();
  }
  let g_max = red[0];

  var local_sum = 0.0;
  for (var t = tid; t < k_len; t += 128u) {
    let e = exp(scores[t] - g_max);
    scores[t] = e;
    local_sum += e;
  }
  red[tid] = local_sum;
  workgroupBarrier();
  for (var stride = 64u; stride > 0u; stride >>= 1u) {
    if (tid < stride) { red[tid] += red[tid + stride]; }
    workgroupBarrier();
  }
  let inv_sum = 1.0 / red[0];
  for (var t = tid; t < k_len; t += 128u) {
    scores[t] *= inv_sum;
  }
  workgroupBarrier();

  let grp = tid >> 5u;
  let p = tid & 31u;
  var acc0 = 0.0;
  var acc1 = 0.0;
  for (var t = grp; t < k_len; t += 4u) {
    let prob = scores[t];
    let vv2 = unpack2x16float(kv_cache[v_head_base + t * HEAD_DIM_HALF + p]);
    acc0 += prob * vv2.x;
    acc1 += prob * vv2.y;
  }
  let sh_off = grp * 64u + (p << 1u);
  v_acc_sh[sh_off] = acc0;
  v_acc_sh[sh_off + 1u] = acc1;
  workgroupBarrier();

  if (tid < 64u) {
    attn_out[q_row * ${dim}u + h * HEAD_DIM + tid] =
      v_acc_sh[tid] + v_acc_sh[64u + tid] + v_acc_sh[128u + tid] + v_acc_sh[192u + tid];
  }
}

@compute @workgroup_size(128)
fn attn_prefill(@builtin(local_invocation_id) lid: vec3<u32>, @builtin(workgroup_id) wid: vec3<u32>) {
  let tid = lid.x; let h = wid.x; let q_row = wid.y;
  if (h >= NUM_HEADS || q_row >= sp.t_q) { return; }
  if (tid < 64u) { q_sh[tid] = qkv[q_row * ${qkvDim}u + h * HEAD_DIM + tid]; }
  workgroupBarrier();
  run_attn(tid, sp.batch, h, q_row, sp.pos + q_row + 1u);
}

@compute @workgroup_size(128)
fn kv_attn_decode_batch(@builtin(local_invocation_id) lid: vec3<u32>, @builtin(workgroup_id) wid: vec3<u32>) {
  let tid = lid.x; let h = wid.x; let b = wid.y;
  if (h >= NUM_HEADS || b >= sp.batch) { return; }

  let qkv_base = b * ${qkvDim}u;
  if (tid < 64u) {
    q_sh[tid] = qkv[qkv_base + h * HEAD_DIM + tid];
  }
  if (tid < 32u) {
    let d0 = tid << 1u;
    let k_off = qkv_base + ${dim}u + h * HEAD_DIM + d0;
    let v_off = qkv_base + ${vOff}u + h * HEAD_DIM + d0;
    kv_cache[kv_base_for(b, 0u, h) + sp.pos * HEAD_DIM_HALF + tid] = pack2x16float(vec2<f32>(qkv[k_off], qkv[k_off + 1u]));
    kv_cache[kv_base_for(b, 1u, h) + sp.pos * HEAD_DIM_HALF + tid] = pack2x16float(vec2<f32>(qkv[v_off], qkv[v_off + 1u]));
  }
  workgroupBarrier();
  run_attn(tid, b, h, b, sp.pos + 1u);
}
`;
}

const WGSL_ARGMAX = /* wgsl */ `
${WGSL_COMMON}

@group(0) @binding(0) var<uniform> sp: StepParams;
@group(1) @binding(0) var<storage, read> logits: array<f32>;
@group(1) @binding(1) var<storage, read> forbidden: array<u32>;
@group(1) @binding(2) var<storage, read_write> tokens: array<u32>;

var<workgroup> best_val: array<f32, 256>;
var<workgroup> best_idx: array<u32, 256>;

@compute @workgroup_size(256)
fn argmax_batch(@builtin(local_invocation_id) lid: vec3<u32>, @builtin(workgroup_id) wid: vec3<u32>) {
  let tid = lid.x;
  let b = wid.x;
  let is_prefill = sp.t_q > 1u;
  let logit_base = select(b * 1393u, 0u, is_prefill);

  var mv = -1e30;
  var mi = 0u;
  for (var i = tid; i < 1393u; i += 256u) {
    if (forbidden[i] == 0u) {
      let v = logits[logit_base + i];
      if (v > mv) { mv = v; mi = i; }
    }
  }
  best_val[tid] = mv;
  best_idx[tid] = mi;
  workgroupBarrier();
  for (var s = 128u; s > 0u; s >>= 1u) {
    if (tid < s) {
      if (best_val[tid + s] > best_val[tid] || (best_val[tid + s] == best_val[tid] && best_idx[tid + s] < best_idx[tid])) {
        best_val[tid] = best_val[tid + s];
        best_idx[tid] = best_idx[tid + s];
      }
    }
    workgroupBarrier();
  }
  if (tid == 0u) {
    let dst = select(sp.tok_write * sp.batch + b, 0u, is_prefill);
    tokens[dst] = best_idx[0];
  }
}
`;

// ---------------------------------------------------------------------------
// Batched Q4 WebGPU Engine
// ---------------------------------------------------------------------------

interface LayerBindings {
  norm1BG: GPUBindGroup;
  qkvBG: GPUBindGroup;
  kvAttnBG: GPUBindGroup;
  outProjBG: GPUBindGroup;
  norm2BG: GPUBindGroup;
  ffn1BG: GPUBindGroup;
  ffn2BG: GPUBindGroup;
}

export class MuScriptorWebGPU {
  private device: GPUDevice;
  readonly meta: WgpuQ4Meta;
  readonly adapterName: string;
  readonly maxBatch: number;
  readonly decodeChain: number;
  readonly isConstrainedGpu: boolean;
  private isDestroyed = false;
  private onDeviceLostCb?: (reason: string) => void;

  private hann: Float32Array;
  private melFbSparse: Array<{ bins: Uint16Array; weights: Float32Array }>;
  private instEmb: Float32Array;
  private dsEmb: Float32Array;
  private tokEmbF32: Float32Array;

  private padded = new Float32Array(80000 + 2 * HALF_FFT);
  private fftRe = new Float32Array(N_FFT);
  private fftIm = new Float32Array(N_FFT);
  private mag = new Float32Array(N_FREQS);
  private logMel = new Float32Array(500 * N_MELS);

  private bufMel: GPUBuffer;
  private bufX: GPUBuffer;
  private bufNorm: GPUBuffer;
  private bufQKV: GPUBuffer;
  private bufAttn: GPUBuffer;
  private bufFFN: GPUBuffer;
  private bufLogits: GPUBuffer;
  private bufForbidden: GPUBuffer;
  private bufTokens: GPUBuffer;
  private bufReadback: GPUBuffer;

  private bufStepParams: GPUBuffer;
  private stepParamsCpu = new Uint32Array((DECODE_CHAIN * UNIFORM_STRIDE) / 4);
  private bufStepPrefill: GPUBuffer;
  private bufStepFinalNorm: GPUBuffer;

  private mpDecodeQkv: GPUBuffer;
  private mpDecodeOut: GPUBuffer;
  private mpDecodeFfn1: GPUBuffer;
  private mpDecodeFfn2: GPUBuffer;
  private mpDecodeLmHead: GPUBuffer;
  private mpPrefillQkv: GPUBuffer;
  private mpPrefillOut: GPUBuffer;
  private mpPrefillFfn1: GPUBuffer;
  private mpPrefillFfn2: GPUBuffer;
  private mpMelProj: GPUBuffer;
  private bpMelBias: GPUBuffer;

  private plEmbedNextBatch: GPUComputePipeline;
  private plAddPosPrefill: GPUComputePipeline;
  private plLayerNorm: GPUComputePipeline;
  private plGemvQ4Write: GPUComputePipeline;
  private plGemvQ4Add: GPUComputePipeline;
  private plGemvQ4Gelu: GPUComputePipeline;
  private plGemvQ8Write: GPUComputePipeline;
  private plGemmQ4Write: GPUComputePipeline;
  private plGemmQ4Add: GPUComputePipeline;
  private plGemmQ4Gelu: GPUComputePipeline;
  private plGemmQ8Write: GPUComputePipeline;
  private plAddBiasZero: GPUComputePipeline;
  private plWriteKvPrefill: GPUComputePipeline;
  private plAttnPrefill: GPUComputePipeline;
  private plKvAttnDecodeBatch: GPUComputePipeline;
  private plArgmaxBatch: GPUComputePipeline;

  private bgStepDynamic: GPUBindGroup;
  private bgStepPrefill: GPUBindGroup;
  private bgStepFinalNorm: GPUBindGroup;
  private bgEmbed: GPUBindGroup;
  private bgOutNorm: GPUBindGroup;
  private bgLmHead: GPUBindGroup;
  private bgArgmax: GPUBindGroup;
  private bgMelProjMat: GPUBindGroup;
  private bgMelProjData: GPUBindGroup;
  private bgMelBiasParams: GPUBindGroup;
  private bgMelBiasData: GPUBindGroup;

  private bgMpDecodeQkv: GPUBindGroup;
  private bgMpDecodeOut: GPUBindGroup;
  private bgMpDecodeFfn1: GPUBindGroup;
  private bgMpDecodeFfn2: GPUBindGroup;
  private bgMpDecodeLmHead: GPUBindGroup;
  private bgMpPrefillQkv: GPUBindGroup;
  private bgMpPrefillOut: GPUBindGroup;
  private bgMpPrefillFfn1: GPUBindGroup;
  private bgMpPrefillFfn2: GPUBindGroup;

  private layerBindings: LayerBindings[] = [];

  static async create(
    meta: WgpuQ4Meta,
    weightsBuf: ArrayBuffer,
    options: { onDeviceLost?: (reason: string) => void } = {},
  ): Promise<MuScriptorWebGPU> {
    if (typeof navigator === "undefined" || !("gpu" in navigator)) {
      throw new Error("当前浏览器不支持 WebGPU，请升级至新版 Chrome / Safari 或改用桌面端浏览器。");
    }

    // Try high-performance first, then fall back to default adapter (needed on some mobile GPUs)
    let adapter = await navigator.gpu.requestAdapter({ powerPreference: "high-performance" }).catch(() => null);
    if (!adapter) {
      adapter = await navigator.gpu.requestAdapter().catch(() => null);
    }
    if (!adapter) {
      throw new Error("无法获取 WebGPU 显卡设备，请检查浏览器硬件加速或稍后重试。");
    }

    const info = (adapter as unknown as {
      info?: { vendor?: string; architecture?: string; device?: string; description?: string };
    }).info;
    const adapterName =
      [info?.vendor, info?.device, info?.description, info?.architecture].filter(Boolean).join(" / ") ||
      "WebGPU";

    // Detect mobile / memory-constrained devices broadly (UA, deviceMemory, or tight WebGPU limits)
    const ua = typeof navigator !== "undefined" ? navigator.userAgent : "";
    const devMem =
      typeof navigator !== "undefined"
        ? (navigator as Navigator & { deviceMemory?: number }).deviceMemory
        : undefined;
    const isMobileUa = /Mobi|Android|iPhone|iPad|iPod|HarmonyOS|Mobile/i.test(ua);
    const isLowMem = typeof devMem === "number" && devMem > 0 && devMem <= 6;
    const isTightGpuLimit =
      adapter.limits.maxBufferSize <= 256 * 1024 * 1024 ||
      adapter.limits.maxStorageBufferBindingSize <= 128 * 1024 * 1024;
    const isConstrainedGpu = isMobileUa || isLowMem || isTightGpuLimit;

    // Always use B=1 (sequential chunks with prelude_forcing, matching official MuScriptor's
    // highest-accuracy default):
    // 1. Enables teacher-forced tie prologues on every 5s boundary so instruments and held notes
    //    never randomly drop out or go blank mid-song.
    // 2. Cuts KV cache VRAM by 4x (Small: 42 MB, Medium: 96 MB), preventing mobile WebGPU OOM!
    const isMedium = meta.num_layers >= 20;
    const maxBatch = 1;
    const decodeChain = isConstrainedGpu && isMedium ? 4 : DECODE_CHAIN;

    let lastErr: unknown = null;

    {
      // Largest single buffer is <= 9 MB (far below WebGPU spec default 128 MiB / 256 MiB),
      // so calling requestDevice() without unnecessary requiredLimits avoids mobile driver rejections.
      let device: GPUDevice;
      try {
        device = await adapter.requestDevice();
      } catch (reqErr) {
        throw reqErr instanceof Error
          ? reqErr
          : new Error("WebGPU 设备初始化失败，请检查浏览器硬件加速或改用 Small 模型。");
      }

      device.pushErrorScope("out-of-memory");
      device.pushErrorScope("validation");

      let instance: MuScriptorWebGPU | null = null;
      let syncErr: unknown = null;
      try {
        instance = new MuScriptorWebGPU(
          device,
          meta,
          weightsBuf,
          adapterName,
          maxBatch,
          decodeChain,
          isConstrainedGpu,
          options.onDeviceLost,
        );
      } catch (err) {
        syncErr = err;
      }

      const validationErr = await device.popErrorScope().catch(() => null);
      const oomErr = await device.popErrorScope().catch(() => null);

      if (!syncErr && !validationErr && !oomErr && instance) {
        return instance;
      }

      try {
        instance?.destroy();
        if (!instance) device.destroy();
      } catch {
        // Ignore teardown errors
      }

      if (oomErr) {
        lastErr = new Error(
          isMedium
            ? `显存不足，无法初始化 Medium 模型（${oomErr.message || "Out of memory"}），建议切换回「快速标准 (Small · 推荐)」。`
            : `显存不足（${oomErr.message || "Out of memory"}），请关闭其他标签页后重试。`,
        );
        throw lastErr;
      }
      if (validationErr) {
        lastErr = new Error(
          `WebGPU 初始化校验失败：${validationErr.message || "validation error"}` +
            (isMedium ? "（移动端建议改用 Small 模型）" : ""),
        );
        throw lastErr;
      }
      throw syncErr instanceof Error
        ? syncErr
        : new Error("WebGPU 引擎初始化失败，请切换回「快速标准 (Small · 推荐)」重试。");
    }
  }

  private constructor(
    device: GPUDevice,
    meta: WgpuQ4Meta,
    weightsBuf: ArrayBuffer,
    adapterName: string,
    maxBatch: number,
    decodeChain: number,
    isConstrainedGpu: boolean,
    onDeviceLost?: (reason: string) => void,
  ) {
    this.device = device;
    this.meta = meta;
    this.adapterName = adapterName;
    this.maxBatch = maxBatch;
    this.decodeChain = decodeChain;
    this.isConstrainedGpu = isConstrainedGpu;
    this.onDeviceLostCb = onDeviceLost;

    void device.lost.then((info) => {
      if (this.isDestroyed) return;
      this.isDestroyed = true;
      this.onDeviceLostCb?.(info?.message || info?.reason || "GPU device lost");
    });

    const getSlice = (name: string) => meta.tensors[name];
    const hannT = getSlice("hann");
    this.hann = new Float32Array(weightsBuf.slice(hannT.offset, hannT.offset + hannT.bytes));

    const melFbT = getSlice("mel_fb");
    const melFbDense = float16ToFloat32(new Uint16Array(weightsBuf, melFbT.offset, melFbT.bytes / 2));
    this.melFbSparse = new Array(N_MELS);
    for (let m = 0; m < N_MELS; m++) {
      const bins: number[] = [];
      const weights: number[] = [];
      for (let f = 0; f < N_FREQS; f++) {
        const w = melFbDense[f * N_MELS + m];
        if (w !== 0) { bins.push(f); weights.push(w); }
      }
      this.melFbSparse[m] = { bins: new Uint16Array(bins), weights: new Float32Array(weights) };
    }

    const instT = getSlice("inst_emb");
    this.instEmb = new Float32Array(weightsBuf.slice(instT.offset, instT.offset + instT.bytes));
    const dsT = getSlice("ds_emb");
    this.dsEmb = new Float32Array(weightsBuf.slice(dsT.offset, dsT.offset + dsT.bytes));
    const tokT = getSlice("tok_emb");
    this.tokEmbF32 = float16ToFloat32(new Uint16Array(weightsBuf, tokT.offset, tokT.bytes / 2));

    // Upload read-only weight buffers via mappedAtCreation: true to avoid the 168 MB
    // queue.writeBuffer staging-buffer peak memory spike on mobile GPUs.
    const createStaticStorage = (byteOffset: number, byteLength: number): GPUBuffer => {
      const alignedSize = (byteLength + 3) & ~3;
      const b = device.createBuffer({
        size: alignedSize,
        usage: GPUBufferUsage.STORAGE,
        mappedAtCreation: true,
      });
      new Uint8Array(b.getMappedRange(), 0, byteLength).set(
        new Uint8Array(weightsBuf, byteOffset, byteLength),
      );
      b.unmap();
      return b;
    };

    const globalBuf = createStaticStorage(0, meta.global_bytes);
    const layerBufs: GPUBuffer[] = meta.layers.map((lr) => createStaticStorage(lr.start, lr.bytes));

    // KV cache: [maxBatch, 2, 12, 1024, 32] u32 (25.16 MB/layer for B=8, 12.58 MB/layer for B=4)
    const kvBytesPerLayer = maxBatch * 2 * meta.num_heads * MAX_SEQ * (meta.head_dim / 2) * 4;
    const kvBufs: GPUBuffer[] = Array.from({ length: meta.num_layers }, () =>
      device.createBuffer({ size: kvBytesPerLayer, usage: GPUBufferUsage.STORAGE }),
    );

    const mkStorage = (bytes: number, extra = 0) =>
      device.createBuffer({ size: bytes, usage: GPUBufferUsage.STORAGE | extra });

    const dim = meta.dim;
    const ffnDim = meta.ffn_dim;
    this.bufMel = mkStorage(500 * N_MELS * 4, GPUBufferUsage.COPY_DST);
    this.bufX = mkStorage(MAX_PREFILL * dim * 4, GPUBufferUsage.COPY_DST);
    this.bufNorm = mkStorage(MAX_PREFILL * dim * 4);
    this.bufQKV = mkStorage(MAX_PREFILL * (3 * dim) * 4);
    this.bufAttn = mkStorage(MAX_PREFILL * dim * 4);
    this.bufFFN = mkStorage(MAX_PREFILL * ffnDim * 4);
    this.bufLogits = mkStorage(maxBatch * 1393 * 4);
    this.bufForbidden = mkStorage(1393 * 4, GPUBufferUsage.COPY_DST);
    this.bufTokens = mkStorage((DECODE_CHAIN + 1) * maxBatch * 4, GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC);
    this.bufReadback = device.createBuffer({
      size: DECODE_CHAIN * maxBatch * 4,
      usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
    });

    const mkUniform = (bytes: number, init?: Uint32Array) => {
      const b = device.createBuffer({ size: bytes, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
      if (init) device.queue.writeBuffer(b, 0, init.buffer, init.byteOffset, init.byteLength);
      return b;
    };

    this.bufStepParams = mkUniform(DECODE_CHAIN * UNIFORM_STRIDE);
    this.bufStepPrefill = mkUniform(32);
    this.bufStepFinalNorm = mkUniform(32);

    this.mpDecodeQkv = mkUniform(16);
    this.mpDecodeOut = mkUniform(16);
    this.mpDecodeFfn1 = mkUniform(16);
    this.mpDecodeFfn2 = mkUniform(16);
    this.mpDecodeLmHead = mkUniform(16);
    this.mpPrefillQkv = mkUniform(16);
    this.mpPrefillOut = mkUniform(16);
    this.mpPrefillFfn1 = mkUniform(16);
    this.mpPrefillFfn2 = mkUniform(16);
    this.mpMelProj = mkUniform(16);
    this.bpMelBias = mkUniform(16);

    const bglStepDyn = device.createBindGroupLayout({
      entries: [{ binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform", hasDynamicOffset: true } }],
    });
    const bglUStatic = device.createBindGroupLayout({
      entries: [{ binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } }],
    });
    const bglEmbed = device.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } },
      ],
    });
    const bgl4 = (rw3 = true) =>
      device.createBindGroupLayout({
        entries: [
          { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
          { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
          { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
          { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: rw3 ? "storage" : "read-only-storage" } },
        ],
      });
    const bglNorm = bgl4(true);
    const bglMat = bgl4(true);
    const bglBias = device.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } },
      ],
    });
    const bglKv = device.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } },
      ],
    });

    const mkPl = (mod: GPUShaderModule, entryPoint: string, bgls: GPUBindGroupLayout[]) =>
      device.createComputePipeline({
        layout: device.createPipelineLayout({ bindGroupLayouts: bgls }),
        compute: { module: mod, entryPoint },
      });

    const modEmbed = device.createShaderModule({ code: buildEmbedPosWgsl(dim) });
    this.plEmbedNextBatch = mkPl(modEmbed, "embed_next_token_batch", [bglStepDyn, bglEmbed]);
    this.plAddPosPrefill = mkPl(modEmbed, "add_pos_prefill", [bglStepDyn, bglEmbed]);

    this.plLayerNorm = mkPl(device.createShaderModule({ code: buildLayerNormWgsl(dim) }), "layer_norm", [bglStepDyn, bglNorm]);

    const modGemvQ4 = device.createShaderModule({ code: WGSL_GEMV_Q4_BATCH });
    this.plGemvQ4Write = mkPl(modGemvQ4, "gemv_q4_write", [bglUStatic, bglMat]);
    this.plGemvQ4Add = mkPl(modGemvQ4, "gemv_q4_add", [bglUStatic, bglMat]);
    this.plGemvQ4Gelu = mkPl(modGemvQ4, "gemv_q4_gelu", [bglUStatic, bglMat]);

    this.plGemvQ8Write = mkPl(device.createShaderModule({ code: WGSL_GEMV_Q8_BATCH }), "gemv_q8_write", [bglUStatic, bglMat]);

    const modGemmQ4 = device.createShaderModule({ code: WGSL_GEMM_Q4 });
    this.plGemmQ4Write = mkPl(modGemmQ4, "gemm_q4_write", [bglUStatic, bglMat]);
    this.plGemmQ4Add = mkPl(modGemmQ4, "gemm_q4_add", [bglUStatic, bglMat]);
    this.plGemmQ4Gelu = mkPl(modGemmQ4, "gemm_q4_gelu", [bglUStatic, bglMat]);

    this.plGemmQ8Write = mkPl(device.createShaderModule({ code: WGSL_GEMM_Q8 }), "gemm_q8_write", [bglUStatic, bglMat]);
    this.plAddBiasZero = mkPl(device.createShaderModule({ code: WGSL_ADD_BIAS_MASK }), "add_bias_and_zero", [bglUStatic, bglBias]);

    const modKv = device.createShaderModule({ code: buildKvAttnWgsl(dim, meta.num_heads) });
    this.plWriteKvPrefill = mkPl(modKv, "write_kv_prefill", [bglStepDyn, bglKv]);
    this.plAttnPrefill = mkPl(modKv, "attn_prefill", [bglStepDyn, bglKv]);
    this.plKvAttnDecodeBatch = mkPl(modKv, "kv_attn_decode_batch", [bglStepDyn, bglKv]);

    this.plArgmaxBatch = mkPl(device.createShaderModule({ code: WGSL_ARGMAX }), "argmax_batch", [bglStepDyn, bglEmbed]);

    this.bgStepDynamic = device.createBindGroup({ layout: bglStepDyn, entries: [{ binding: 0, resource: { buffer: this.bufStepParams, offset: 0, size: 32 } }] });
    this.bgStepPrefill = device.createBindGroup({ layout: bglStepDyn, entries: [{ binding: 0, resource: { buffer: this.bufStepPrefill, offset: 0, size: 32 } }] });
    this.bgStepFinalNorm = device.createBindGroup({ layout: bglStepDyn, entries: [{ binding: 0, resource: { buffer: this.bufStepFinalNorm, offset: 0, size: 32 } }] });

    const mkU = (b: GPUBuffer) => device.createBindGroup({ layout: bglUStatic, entries: [{ binding: 0, resource: { buffer: b } }] });
    this.bgMpDecodeQkv = mkU(this.mpDecodeQkv);
    this.bgMpDecodeOut = mkU(this.mpDecodeOut);
    this.bgMpDecodeFfn1 = mkU(this.mpDecodeFfn1);
    this.bgMpDecodeFfn2 = mkU(this.mpDecodeFfn2);
    this.bgMpDecodeLmHead = mkU(this.mpDecodeLmHead);
    this.bgMpPrefillQkv = mkU(this.mpPrefillQkv);
    this.bgMpPrefillOut = mkU(this.mpPrefillOut);
    this.bgMpPrefillFfn1 = mkU(this.mpPrefillFfn1);
    this.bgMpPrefillFfn2 = mkU(this.mpPrefillFfn2);
    this.bgMelProjMat = mkU(this.mpMelProj);
    this.bgMelBiasParams = mkU(this.bpMelBias);

    const gEntry = (name: string) => {
      const t = meta.tensors[name];
      return { buffer: globalBuf, offset: t.offset, size: t.bytes };
    };

    this.bgEmbed = device.createBindGroup({
      layout: bglEmbed,
      entries: [
        { binding: 0, resource: gEntry("tok_emb") },
        { binding: 1, resource: { buffer: this.bufTokens } },
        { binding: 2, resource: { buffer: this.bufX } },
      ],
    });
    this.bgOutNorm = device.createBindGroup({
      layout: bglNorm,
      entries: [
        { binding: 0, resource: { buffer: this.bufX } },
        { binding: 1, resource: gEntry("out_norm.w") },
        { binding: 2, resource: gEntry("out_norm.b") },
        { binding: 3, resource: { buffer: this.bufNorm } },
      ],
    });
    this.bgLmHead = device.createBindGroup({
      layout: bglMat,
      entries: [
        { binding: 0, resource: { buffer: this.bufNorm } },
        { binding: 1, resource: gEntry("lm_head.q") },
        { binding: 2, resource: gEntry("lm_head.s") },
        { binding: 3, resource: { buffer: this.bufLogits } },
      ],
    });
    this.bgArgmax = device.createBindGroup({
      layout: bglEmbed,
      entries: [
        { binding: 0, resource: { buffer: this.bufLogits } },
        { binding: 1, resource: { buffer: this.bufForbidden } },
        { binding: 2, resource: { buffer: this.bufTokens } },
      ],
    });
    this.bgMelProjData = device.createBindGroup({
      layout: bglMat,
      entries: [
        { binding: 0, resource: { buffer: this.bufMel } },
        { binding: 1, resource: gEntry("mel_proj.q") },
        { binding: 2, resource: gEntry("mel_proj.s") },
        { binding: 3, resource: { buffer: this.bufX } },
      ],
    });
    this.bgMelBiasData = device.createBindGroup({
      layout: bglBias,
      entries: [
        { binding: 0, resource: gEntry("mel_proj.b") },
        { binding: 1, resource: { buffer: this.bufX } },
      ],
    });

    for (let i = 0; i < meta.num_layers; i++) {
      const lb = layerBufs[i];
      const baseOff = meta.layers[i].start;
      const lEntry = (name: string) => {
        const t = meta.tensors[name];
        return { buffer: lb, offset: t.offset - baseOff, size: t.bytes };
      };
      this.layerBindings.push({
        norm1BG: device.createBindGroup({
          layout: bglNorm,
          entries: [
            { binding: 0, resource: { buffer: this.bufX } },
            { binding: 1, resource: lEntry(`L${i}.norm1.w`) },
            { binding: 2, resource: lEntry(`L${i}.norm1.b`) },
            { binding: 3, resource: { buffer: this.bufNorm } },
          ],
        }),
        qkvBG: device.createBindGroup({
          layout: bglMat,
          entries: [
            { binding: 0, resource: { buffer: this.bufNorm } },
            { binding: 1, resource: lEntry(`L${i}.qkv.q`) },
            { binding: 2, resource: lEntry(`L${i}.qkv.s`) },
            { binding: 3, resource: { buffer: this.bufQKV } },
          ],
        }),
        kvAttnBG: device.createBindGroup({
          layout: bglKv,
          entries: [
            { binding: 0, resource: { buffer: this.bufQKV } },
            { binding: 1, resource: { buffer: kvBufs[i] } },
            { binding: 2, resource: { buffer: this.bufAttn } },
          ],
        }),
        outProjBG: device.createBindGroup({
          layout: bglMat,
          entries: [
            { binding: 0, resource: { buffer: this.bufAttn } },
            { binding: 1, resource: lEntry(`L${i}.out_proj.q`) },
            { binding: 2, resource: lEntry(`L${i}.out_proj.s`) },
            { binding: 3, resource: { buffer: this.bufX } },
          ],
        }),
        norm2BG: device.createBindGroup({
          layout: bglNorm,
          entries: [
            { binding: 0, resource: { buffer: this.bufX } },
            { binding: 1, resource: lEntry(`L${i}.norm2.w`) },
            { binding: 2, resource: lEntry(`L${i}.norm2.b`) },
            { binding: 3, resource: { buffer: this.bufNorm } },
          ],
        }),
        ffn1BG: device.createBindGroup({
          layout: bglMat,
          entries: [
            { binding: 0, resource: { buffer: this.bufNorm } },
            { binding: 1, resource: lEntry(`L${i}.ffn1.q`) },
            { binding: 2, resource: lEntry(`L${i}.ffn1.s`) },
            { binding: 3, resource: { buffer: this.bufFFN } },
          ],
        }),
        ffn2BG: device.createBindGroup({
          layout: bglMat,
          entries: [
            { binding: 0, resource: { buffer: this.bufFFN } },
            { binding: 1, resource: lEntry(`L${i}.ffn2.q`) },
            { binding: 2, resource: lEntry(`L${i}.ffn2.s`) },
            { binding: 3, resource: { buffer: this.bufX } },
          ],
        }),
      });
    }
  }

  setForbiddenMask(forbidden: Set<number>): void {
    const mask = new Uint32Array(1393);
    for (const id of forbidden) {
      if (id >= 0 && id < 1393) mask[id] = 1;
    }
    this.device.queue.writeBuffer(this.bufForbidden, 0, mask);
  }

  destroy(): void {
    this.isDestroyed = true;
    this.device.destroy();
  }

  private computeLogMel500(chunk80k: Float32Array): Float32Array {
    const T = chunk80k.length;
    const padded = this.padded;
    for (let i = 0; i < HALF_FFT; i++) padded[i] = chunk80k[HALF_FFT - i];
    padded.set(chunk80k, HALF_FFT);
    for (let i = 0; i < HALF_FFT; i++) padded[HALF_FFT + T + i] = chunk80k[T - 2 - i];

    const re = this.fftRe; const im = this.fftIm; const mag = this.mag;
    const hann = this.hann; const melFb = this.melFbSparse; const out = this.logMel;

    for (let t = 0; t < 500; t++) {
      const start = t * HOP_LENGTH;
      for (let n = 0; n < N_FFT; n++) { re[n] = padded[start + n] * hann[n]; im[n] = 0; }
      fft2048(re, im);
      for (let f = 0; f < N_FREQS; f++) mag[f] = Math.hypot(re[f], im[f]);
      const row = t * N_MELS;
      for (let m = 0; m < N_MELS; m++) {
        const filt = melFb[m];
        const bins = filt.bins; const weights = filt.weights;
        let acc = 0;
        for (let k = 0; k < bins.length; k++) acc += mag[bins[k]] * weights[k];
        out[row + m] = Math.log(acc + EPS);
      }
    }
    return out;
  }

  /** Prefill one 5s chunk into KV cache slot `kvSlot` (0..maxBatch-1) and return its first token. */
  async prefillChunk(
    chunk80k: Float32Array,
    instGroupIds: number[],
    promptTokens: number[],
    kvSlot: number,
  ): Promise<{ firstToken: number; nextPos: number }> {
    const device = this.device;
    const dim = this.meta.dim;
    const instIds = instGroupIds.length > 0 ? instGroupIds : [-1];
    const prefixRows = 1 + instIds.length;
    const melStartRow = prefixRows;
    const promptStartRow = prefixRows + N_FRAMES;
    const seqLen = promptStartRow + promptTokens.length;

    const logMel = this.computeLogMel500(chunk80k);
    device.queue.writeBuffer(this.bufMel, 0, logMel.buffer, logMel.byteOffset, logMel.byteLength);

    const prefixBuf = new Float32Array(prefixRows * dim);
    prefixBuf.set(this.dsEmb, 0);
    for (let i = 0; i < instIds.length; i++) {
      const idx = instIds[i] + 2;
      prefixBuf.set(this.instEmb.subarray(idx * dim, (idx + 1) * dim), (1 + i) * dim);
    }
    device.queue.writeBuffer(this.bufX, 0, prefixBuf);

    const promptBuf = new Float32Array(promptTokens.length * dim);
    for (let i = 0; i < promptTokens.length; i++) {
      const tok = promptTokens[i];
      promptBuf.set(this.tokEmbF32.subarray(tok * dim, (tok + 1) * dim), i * dim);
    }
    device.queue.writeBuffer(this.bufX, promptStartRow * dim * 4, promptBuf);

    const qkvDim = dim * 3;
    const ffnDim = this.meta.ffn_dim;
    const numHeads = this.meta.num_heads;
    device.queue.writeBuffer(this.mpMelProj, 0, new Uint32Array([500, dim, 512, melStartRow]));
    device.queue.writeBuffer(this.bpMelBias, 0, new Uint32Array([500, dim, melStartRow, 500]));
    device.queue.writeBuffer(this.bufStepPrefill, 0, new Uint32Array([0, seqLen, kvSlot, 0, 0, 0, 0, 0]));
    device.queue.writeBuffer(this.bufStepFinalNorm, 0, new Uint32Array([0, seqLen, 1, seqLen - 1, 0, 0, 0, 0]));

    device.queue.writeBuffer(this.mpPrefillQkv, 0, new Uint32Array([seqLen, qkvDim, dim, 0]));
    device.queue.writeBuffer(this.mpPrefillOut, 0, new Uint32Array([seqLen, dim, dim, 0]));
    device.queue.writeBuffer(this.mpPrefillFfn1, 0, new Uint32Array([seqLen, ffnDim, dim, 0]));
    device.queue.writeBuffer(this.mpPrefillFfn2, 0, new Uint32Array([seqLen, dim, ffnDim, 0]));
    device.queue.writeBuffer(this.mpDecodeLmHead, 0, new Uint32Array([1, 1393, dim, 0]));

    let enc = device.createCommandEncoder();
    let pass = enc.beginComputePass();

    pass.setPipeline(this.plGemmQ8Write);
    pass.setBindGroup(0, this.bgMelProjMat);
    pass.setBindGroup(1, this.bgMelProjData);
    pass.dispatchWorkgroups(Math.ceil(dim / 16), Math.ceil(500 / 16));

    pass.setPipeline(this.plAddBiasZero);
    pass.setBindGroup(0, this.bgMelBiasParams);
    pass.setBindGroup(1, this.bgMelBiasData);
    pass.dispatchWorkgroups(Math.ceil(dim / 256), 501);

    pass.setPipeline(this.plAddPosPrefill);
    pass.setBindGroup(0, this.bgStepPrefill, [0]);
    pass.setBindGroup(1, this.bgEmbed);
    pass.dispatchWorkgroups(Math.ceil(dim / 256), seqLen);

    const wgM = Math.ceil(seqLen / 32);
    // On mobile/constrained GPUs with deep models (24-layer Medium), split prefill into
    // small command buffers every 4 layers to prevent OS GPU watchdog (TDR) context kills.
    const layersPerSubmit = this.isConstrainedGpu && this.meta.num_layers >= 20 ? 4 : this.meta.num_layers;
    for (let i = 0; i < this.meta.num_layers; i++) {
      const lb = this.layerBindings[i];
      pass.setPipeline(this.plLayerNorm); pass.setBindGroup(0, this.bgStepPrefill, [0]); pass.setBindGroup(1, lb.norm1BG); pass.dispatchWorkgroups(seqLen);
      pass.setPipeline(this.plGemmQ4Write); pass.setBindGroup(0, this.bgMpPrefillQkv); pass.setBindGroup(1, lb.qkvBG); pass.dispatchWorkgroups(Math.ceil(qkvDim / 32), wgM);
      pass.setPipeline(this.plWriteKvPrefill); pass.setBindGroup(0, this.bgStepPrefill, [0]); pass.setBindGroup(1, lb.kvAttnBG); pass.dispatchWorkgroups(numHeads, seqLen);
      pass.setPipeline(this.plAttnPrefill); pass.setBindGroup(0, this.bgStepPrefill, [0]); pass.setBindGroup(1, lb.kvAttnBG); pass.dispatchWorkgroups(numHeads, seqLen);
      pass.setPipeline(this.plGemmQ4Add); pass.setBindGroup(0, this.bgMpPrefillOut); pass.setBindGroup(1, lb.outProjBG); pass.dispatchWorkgroups(Math.ceil(dim / 32), wgM);
      pass.setPipeline(this.plLayerNorm); pass.setBindGroup(0, this.bgStepPrefill, [0]); pass.setBindGroup(1, lb.norm2BG); pass.dispatchWorkgroups(seqLen);
      pass.setPipeline(this.plGemmQ4Gelu); pass.setBindGroup(0, this.bgMpPrefillFfn1); pass.setBindGroup(1, lb.ffn1BG); pass.dispatchWorkgroups(Math.ceil(ffnDim / 32), wgM);
      pass.setPipeline(this.plGemmQ4Add); pass.setBindGroup(0, this.bgMpPrefillFfn2); pass.setBindGroup(1, lb.ffn2BG); pass.dispatchWorkgroups(Math.ceil(dim / 32), wgM);

      if ((i + 1) % layersPerSubmit === 0 && i + 1 < this.meta.num_layers) {
        pass.end();
        device.queue.submit([enc.finish()]);
        enc = device.createCommandEncoder();
        pass = enc.beginComputePass();
      }
    }

    pass.setPipeline(this.plLayerNorm); pass.setBindGroup(0, this.bgStepFinalNorm, [0]); pass.setBindGroup(1, this.bgOutNorm); pass.dispatchWorkgroups(1);
    pass.setPipeline(this.plGemvQ8Write); pass.setBindGroup(0, this.bgMpDecodeLmHead); pass.setBindGroup(1, this.bgLmHead); pass.dispatchWorkgroups(1393);
    pass.setPipeline(this.plArgmaxBatch); pass.setBindGroup(0, this.bgStepFinalNorm, [0]); pass.setBindGroup(1, this.bgArgmax); pass.dispatchWorkgroups(1);

    pass.end();
    enc.copyBufferToBuffer(this.bufTokens, 0, this.bufReadback, 0, 4);
    device.queue.submit([enc.finish()]);

    await this.bufReadback.mapAsync(GPUMapMode.READ, 0, 4);
    const firstToken = new Uint32Array(this.bufReadback.getMappedRange(0, 4))[0];
    this.bufReadback.unmap();
    return { firstToken, nextPos: seqLen };
  }

  /**
   * Run `steps` (1..DECODE_CHAIN) chained decode steps across `batchSize` chunks simultaneously!
   * Returns flat Uint32Array of shape [steps, batchSize].
   */
  async decodeBatchChained(
    seedTokens: Uint32Array, // length = batchSize
    startPos: number,
    steps: number,
    batchSize: number,
  ): Promise<Uint32Array> {
    const n = Math.min(steps, this.decodeChain);
    const B = batchSize;
    const device = this.device;

    const dim = this.meta.dim;
    const qkvDim = dim * 3;
    const ffnDim = this.meta.ffn_dim;
    const numHeads = this.meta.num_heads;
    const halfWg = Math.ceil(dim / 2 / 256);

    device.queue.writeBuffer(this.bufTokens, 0, seedTokens.buffer, seedTokens.byteOffset, B * 4);
    device.queue.writeBuffer(this.mpDecodeQkv, 0, new Uint32Array([B, qkvDim, dim, 0]));
    device.queue.writeBuffer(this.mpDecodeOut, 0, new Uint32Array([B, dim, dim, 0]));
    device.queue.writeBuffer(this.mpDecodeFfn1, 0, new Uint32Array([B, ffnDim, dim, 0]));
    device.queue.writeBuffer(this.mpDecodeFfn2, 0, new Uint32Array([B, dim, ffnDim, 0]));
    device.queue.writeBuffer(this.mpDecodeLmHead, 0, new Uint32Array([B, 1393, dim, 0]));

    const u32 = this.stepParamsCpu;
    for (let s = 0; s < n; s++) {
      const base = (s * UNIFORM_STRIDE) >> 2;
      u32[base + 0] = startPos + s;
      u32[base + 1] = 1; // t_q = 1 (decode)
      u32[base + 2] = B; // batch size
      u32[base + 3] = 0; // row_offset
      u32[base + 4] = s; // tok_read
      u32[base + 5] = s + 1; // tok_write
    }
    device.queue.writeBuffer(this.bufStepParams, 0, u32.buffer, 0, n * UNIFORM_STRIDE);

    const enc = device.createCommandEncoder();
    const pass = enc.beginComputePass();

    for (let s = 0; s < n; s++) {
      const dynOff = s * UNIFORM_STRIDE;

      pass.setPipeline(this.plEmbedNextBatch);
      pass.setBindGroup(0, this.bgStepDynamic, [dynOff]);
      pass.setBindGroup(1, this.bgEmbed);
      pass.dispatchWorkgroups(halfWg, B);

      for (let i = 0; i < this.meta.num_layers; i++) {
        const lb = this.layerBindings[i];

        pass.setPipeline(this.plLayerNorm); pass.setBindGroup(0, this.bgStepDynamic, [dynOff]); pass.setBindGroup(1, lb.norm1BG); pass.dispatchWorkgroups(B);
        pass.setPipeline(this.plGemvQ4Write); pass.setBindGroup(0, this.bgMpDecodeQkv); pass.setBindGroup(1, lb.qkvBG); pass.dispatchWorkgroups(qkvDim);
        pass.setPipeline(this.plKvAttnDecodeBatch); pass.setBindGroup(0, this.bgStepDynamic, [dynOff]); pass.setBindGroup(1, lb.kvAttnBG); pass.dispatchWorkgroups(numHeads, B);
        pass.setPipeline(this.plGemvQ4Add); pass.setBindGroup(0, this.bgMpDecodeOut); pass.setBindGroup(1, lb.outProjBG); pass.dispatchWorkgroups(dim);
        pass.setPipeline(this.plLayerNorm); pass.setBindGroup(0, this.bgStepDynamic, [dynOff]); pass.setBindGroup(1, lb.norm2BG); pass.dispatchWorkgroups(B);
        pass.setPipeline(this.plGemvQ4Gelu); pass.setBindGroup(0, this.bgMpDecodeFfn1); pass.setBindGroup(1, lb.ffn1BG); pass.dispatchWorkgroups(ffnDim);
        pass.setPipeline(this.plGemvQ4Add); pass.setBindGroup(0, this.bgMpDecodeFfn2); pass.setBindGroup(1, lb.ffn2BG); pass.dispatchWorkgroups(dim);
      }

      pass.setPipeline(this.plLayerNorm); pass.setBindGroup(0, this.bgStepDynamic, [dynOff]); pass.setBindGroup(1, this.bgOutNorm); pass.dispatchWorkgroups(B);
      pass.setPipeline(this.plGemvQ8Write); pass.setBindGroup(0, this.bgMpDecodeLmHead); pass.setBindGroup(1, this.bgLmHead); pass.dispatchWorkgroups(1393);
      pass.setPipeline(this.plArgmaxBatch); pass.setBindGroup(0, this.bgStepDynamic, [dynOff]); pass.setBindGroup(1, this.bgArgmax); pass.dispatchWorkgroups(B);
    }

    pass.end();
    const outBytes = n * B * 4;
    enc.copyBufferToBuffer(this.bufTokens, B * 4, this.bufReadback, 0, outBytes);
    device.queue.submit([enc.finish()]);

    await this.bufReadback.mapAsync(GPUMapMode.READ, 0, outBytes);
    const out = new Uint32Array(this.bufReadback.getMappedRange(0, outBytes)).slice();
    this.bufReadback.unmap();
    return out;
  }
}
