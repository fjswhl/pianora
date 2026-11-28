import type * as Ort from 'onnxruntime-web/wasm';
import wasmUrl from 'onnxruntime-web/ort-wasm-simd-threaded.wasm?url';
import { ortWasmPath, packedAsset, unpackAsset } from '../assetPacks';
import graphs from './graphs.json';
import type { Backend, LocalModel, Progress } from './types';

// Each worker owns one backend. Construct tensors with the same ORT build as its sessions.
let ort: typeof Ort;

export class ModelPackError extends Error {}

export const float = (data: Float32Array | number[], dims: number[]) =>
  new ort.Tensor('float32', data instanceof Float32Array ? data : Float32Array.from(data), dims);
export const ints = (data: number[], dims: number[]) =>
  new ort.Tensor('int64', BigInt64Array.from(data, BigInt), dims);
export const values = (t: Ort.Tensor) => t.data as Float32Array;
export type Tensor = Ort.Tensor;
export type Feeds = Record<string, Tensor>;

export function generator(seed: number) {
  let state = seed | 0;
  const uniform = () => {
    state = (state + 0x6d2b79f5) | 0;
    let x = Math.imul(state ^ (state >>> 15), 1 | state);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
  return {
    uniform,
    normal: () => Math.sqrt(-2 * Math.log(1 - uniform())) * Math.cos(2 * Math.PI * uniform()),
  };
}

export async function loadGraphs(model: LocalModel, backend: Backend, progress: Progress) {
  ort = backend === 'WebGPU' ? await import('onnxruntime-web') : await import('onnxruntime-web/wasm');
  ort.env.wasm.numThreads = 1;
  const binaryPath = backend === 'WebGPU' ? ortWasmPath : wasmUrl;
  ort.env.wasm.wasmPaths = { wasm: new URL(binaryPath, location.origin).href };
  const runtimePack = backend === 'WebGPU' && packedAsset(ortWasmPath);
  if (runtimePack) ort.env.wasm.wasmBinary = await unpackAsset(runtimePack);
  const sessions = new Map<string, Ort.InferenceSession>();
  const selected = Object.entries(graphs).filter(([name]) => name.startsWith(model + '-'));
  const total = selected.reduce((s, [, g]) => s + g.size, 0);
  let loaded = 0;
  for (const [name, pack] of selected) {
    const bytes = await unpackAsset({ path: '/performance-packs/' + name, pack }, (done) =>
      progress(loaded + done, total, true),
    ).catch(error => {
      throw new ModelPackError(error instanceof Error ? error.message : String(error));
    });
    const session = await ort.InferenceSession.create(bytes, { executionProviders: [backend.toLowerCase()] });
    sessions.set(name.slice(model.length + 1), session);
    loaded += pack.size;
  }
  ort.env.wasm.wasmBinary = undefined;
  return (name: string, feeds: Feeds) => sessions.get(name)!.run(feeds);
}
export type Run = Awaited<ReturnType<typeof loadGraphs>>;

export async function watchGpuDevice(onLoss: () => void) {
  const device = await ort.env.webgpu.device as { lost: Promise<unknown> } | undefined;
  if (!device) throw new Error('WebGPU device unavailable');
  void device.lost.then(onLoss);
}
