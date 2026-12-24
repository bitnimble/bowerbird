import type { Denoiser } from './photo_edits';

/** The denoiser that runs: the upscaler takes only a Bayer mosaic, and GALOSH denoises the rest. */
export function denoiserFor(requested: Denoiser, upscalable: boolean): Denoiser {
  return requested === 'upscaler' && !upscalable ? 'galosh' : requested;
}
