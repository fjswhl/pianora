import assets from './assetSources.json';

// Keep existing object keys immutable. Future releases get new keys and ETags.
export const pianoFlowRelease = {
  model: assets.model,
  tokenizer: () => import('../../public/models/pianoflow_tokenizer_meta.json'),
};
export type TranscriberVariant = 'small' | 'medium';

export const transcriberRelease = {
  model: assets.transcriber,
  meta: () => import('../../public/models/muscriptor_small_q4_meta.json'),
};
export const transcriberReleases = {
  small: transcriberRelease,
  medium: {
    model: assets.transcriberMedium,
    meta: () => import('../../public/models/muscriptor_medium_q4_meta.json'),
  },
} as const;
export const soundfonts = { abbey: assets.abbey, nice: assets.nice, fazioli: assets.fazioli, gm: assets.gm };

export function releaseUrl(asset: { path: string; revision: string }): string {
  const origin = import.meta.env.VITE_R2_PUBLIC_ORIGIN || location.origin;
  const url = new URL(asset.path, origin);
  url.searchParams.set('rev', asset.revision);
  return url.href;
}
