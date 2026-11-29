import { z } from 'zod';

/**
 * Domain-invariant contract for SpacePipe Studio Avatar Engine requests.
 * Strictly aligned with real JoyVASA + LivePortrait parameters.
 */
export const AvatarRenderRequestSchema = z.object({
  personaId: z.preprocess(v => (typeof v === 'string' && v.trim() ? v.trim() : 'logan'), z.string().min(1)),
  personaName: z.preprocess(v => (typeof v === 'string' && v.trim() ? v.trim() : undefined), z.string().optional()),
  avatarUrl: z.preprocess(v => (typeof v === 'string' && v.trim() ? v.trim() : undefined), z.string().optional()),
  avatarImagePath: z.preprocess(v => (typeof v === 'string' && v.trim() ? v.trim() : undefined), z.string().optional()),
  avatarBase64: z.preprocess(v => (typeof v === 'string' && v.trim() ? v.trim() : undefined), z.string().optional()),
  audioUrl: z.preprocess(v => (typeof v === 'string' && v.trim() ? v.trim() : undefined), z.string().optional()),
  audioPath: z.preprocess(v => (typeof v === 'string' && v.trim() ? v.trim() : undefined), z.string().optional()),
  audioBase64: z.preprocess(v => (typeof v === 'string' && v.trim() ? v.trim() : undefined), z.string().optional()),
  durationSec: z.preprocess(
    v => (v !== undefined && v !== null && v !== '' && Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : undefined),
    z.number().positive().optional()
  ),
  aspectRatio: z.enum(['16-9', '9-16', '1-1']).default('16-9'),
  cropFraming: z.enum(['wide', 'standard', 'close-up']).default('standard'),
  lipSyncTightness: z.preprocess(
    v => (v !== undefined && v !== null && v !== '' ? Number(v) : undefined),
    z.number().min(0).max(100).default(40)
  ),
  headSwayAmplitude: z.preprocess(
    v => (v !== undefined && v !== null && v !== '' ? Number(v) : undefined),
    z.number().min(0).max(100).default(15)
  ),
  microExpressionScale: z.preprocess(
    v => (v !== undefined && v !== null && v !== '' ? Number(v) : undefined),
    z.number().min(0).max(100).default(25)
  ),
  engine: z.enum(['modal', 'vast', 'local']).default('modal'),
  renderQuality: z.enum(['standard', 'draft']).default('standard'),
});

export const AvatarJobResponseSchema = z.object({
  ok: z.boolean(),
  jobId: z.string().min(1),
  videoUrl: z.string().regex(/\.mp4$/i, { message: 'videoUrl must be an MP4 video file' }),
  metadataUrl: z.string().optional(),
  resolution: z.string().default('1920x1080'),
  fps: z.number().default(25),
  durationSec: z.number().nullable().optional(),
  renderMode: z.string().default('Vast.ai JoyVASA + LivePortrait'),
  elapsedSec: z.number().optional(),
  createdAt: z.string().optional(),
  warning: z.string().optional(),
  appliedParameters: AvatarRenderRequestSchema.optional(),
});

export const AvatarPortraitAssetSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  avatarUrl: z.string().min(1),
  fileSizeBytes: z.number().nonnegative(),
});

export const AvatarAudioAssetSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  category: z.enum(['vox', 'sample', 'upload']),
  speaker: z.string().optional(),
  url: z.string().min(1),
  durationSec: z.number().positive(),
  fileSizeBytes: z.number().nonnegative(),
});

export const AvatarAssetsResponseSchema = z.object({
  ok: z.boolean(),
  portraits: z.array(AvatarPortraitAssetSchema),
  audioFiles: z.array(AvatarAudioAssetSchema),
});

export const AvatarRenderRecordSchema = z.object({
  jobId: z.string().min(1),
  videoUrl: z.string().regex(/\.mp4$/i),
  resolution: z.string(),
  fps: z.number(),
  durationSec: z.number().nullable(),
  renderMode: z.string(),
  elapsedSec: z.number().optional(),
  createdAt: z.string(),
  fileSizeBytes: z.number().nonnegative(),
  personaName: z.string().optional(),
});

export const AvatarRenderHistoryResponseSchema = z.object({
  ok: z.boolean(),
  renders: z.array(AvatarRenderRecordSchema),
});

export type AvatarRenderRequest = z.infer<typeof AvatarRenderRequestSchema>;
export type AvatarJobResponse = z.infer<typeof AvatarJobResponseSchema>;
export type AvatarPortraitAsset = z.infer<typeof AvatarPortraitAssetSchema>;
export type AvatarAudioAsset = z.infer<typeof AvatarAudioAssetSchema>;
export type AvatarRenderRecord = z.infer<typeof AvatarRenderRecordSchema>;
