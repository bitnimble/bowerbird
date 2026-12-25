import { statfsSync } from 'node:fs';
import { readPhotoAnalysis } from '../analysis/photo_analysis_store';
import type { CompositeWant, Job, JobTarget } from '../../../schemas/jobs';
import type {
  CompositeJob,
  ProcessingStarted,
  RenditionJob,
  RenditionTarget,
} from '../workers/processing_types';

// The job as the native side reads it.
//
// In a module of its own because two workers build it now - the one that writes renditions and the
// one that prepares a picture for a client to grade - and the mapping is the place a field gets
// forgotten. Structurally what the worker already had, which is not a coincidence: the shape was
// always a description of the work, and only the handles made it look like a sequence of calls.
//
// The analysis blobs are read *here*, in the worker, rather than passed in: they are 5kB a
// photograph, and a path's worth of nothing crosses `postMessage` instead.

export function toCommand(
  job: RenditionJob,
  onAnalysis?: (cache: ProcessingStarted['analysisCache']) => void,
): Job {
  const photoAnalysis = job.remeasure ? undefined : readPhotoAnalysis(job.dataPath, job.photoId);
  onAnalysis?.(job.remeasure ? 'refresh' : photoAnalysis == null ? 'missing' : 'supplied');
  return {
    rawFilePath: job.rawFilePath,
    cameraMatch: job.cameraMatch,
    preserveSourceOrientation: job.preserveSourceOrientation,
    header: job.header,
    photoAnalysis,
    denoiseLuminance: job.denoiseLuminance,
    denoiseColour: job.denoiseColour,
    denoiser: job.denoiser,
    highlightRecovery: job.highlightRecovery,
    halfSize: job.halfSize,
    measure: job.measure,
    progressId: job.progressId,
    dust: job.dust,
    repairs: job.repairs,
    reflection: job.reflection,
    sharpen: job.sharpen,
    defringe: job.defringe,
    exposure: job.exposure,
    adjust: job.adjust,
    geometry: job.geometry,
    grade: {
      referenceWhiteNits: job.grade.referenceWhiteNits,
      whiteQuantile: job.grade.whiteQuantile,
    },
    targets: job.targets.map(toTarget),
  };
}

function toTarget(target: RenditionTarget): JobTarget {
  return {
    rendition: target.rendition,
    // The two vocabularies for one decision. `hdr` is the library's - where the rendition
    // is stored and what the viewer asks for - and the render only wants to know which
    // transfer to leave the pixels in, since that is the whole of what its dynamic range
    // reaches (§10.3).
    output: target.hdr ? ('pq' as const) : ('srgb' as const),
    outputPath: target.outputPath,
    size: target.size,
    source: target.source,
    sdrQuantizer: target.sdrQuantizer,
    hdrQuantizer: target.hdrQuantizer,
    preset: target.preset,
    stillFullChroma: target.stillFullChroma,
    sdrFullChroma: target.sdrFullChroma,
    intent: target.intent,
    describeOnly: target.describeOnly,
  };
}

/**
 * A panorama's, which is a rendition job with the sources on it instead of one path.
 *
 * The settings that describe the picture - the denoise, the sharpen, the grade, the geometry the
 * align framed it with - are the composite's and travel unchanged; the analyses are read here, per
 * source, for `toCommand`'s reason.
 *
 * **And the composite's own, which is the expensive one.** A panorama's levels and colour are
 * measured over every source stacked, so a render or a prepare handed the last one's answer stacks
 * nothing: without this every open of a composite pays for the whole set again.
 */
export function toCompositeCommand(job: CompositeJob): Job {
  return {
    // The far side ignores it for a panorama and the struct wants a string.
    rawFilePath: job.sources[0]?.rawFilePath ?? '',
    cameraMatch: job.cameraMatch,
    photoAnalysis: readPhotoAnalysis(job.dataPath, job.photoId),
    denoiseLuminance: job.denoiseLuminance,
    denoiseColour: job.denoiseColour,
    denoiser: job.denoiser,
    highlightRecovery: job.highlightRecovery,
    dust: job.dust,
    repairs: job.repairs,
    sharpen: job.sharpen,
    defringe: job.defringe,
    exposure: job.exposure,
    adjust: job.adjust,
    geometry: job.geometry,
    grade: job.grade,
    targets: job.targets.map(toTarget),
    progressId: job.progressId,
    scratchDir: job.dataPath,
    scratchBytes: spareBytes(job.dataPath),
    composite: {
      ...wantOf(job),
      sources: job.sources.map((source) => ({
        photoId: source.photoId,
        rawFilePath: source.rawFilePath,
        previewPath: source.previewPath,
        photoAnalysis: [...(readPhotoAnalysis(job.dataPath, source.photoId) ?? [])],
      })),
    },
  };
}

/** Half of what is free where `dir` is, since the catalogue is usually on the same disk. */
function spareBytes(dir: string): number | undefined {
  try {
    const { bavail, bsize } = statfsSync(dir);
    return Math.floor((bavail * bsize) / 2);
  } catch {
    return undefined;
  }
}

function wantOf(job: CompositeJob): CompositeWant {
  switch (job.want) {
    case 'align':
      return { want: job.want, shape: job.shape };
    case 'analyse':
      return { want: job.want, volumePath: job.volumePath };
    case 'render':
      return { want: job.want, recipe: job.recipe };
    case 'seams':
      return { want: job.want, recipe: job.recipe, volumePath: job.volumePath, picks: job.picks };
  }
}
