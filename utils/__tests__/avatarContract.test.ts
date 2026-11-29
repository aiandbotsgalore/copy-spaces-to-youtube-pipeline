import { describe, it, expect } from 'vitest';
import {
  AvatarRenderRequestSchema,
  AvatarJobResponseSchema,
  AvatarAssetsResponseSchema,
  AvatarRenderHistoryResponseSchema,
} from '../contracts/avatarRender';

describe('AvatarRenderRequestSchema', () => {
  it('parses empty object with restrained default values', () => {
    const parsed = AvatarRenderRequestSchema.parse({});
    expect(parsed.personaId).toBe('logan');
    expect(parsed.aspectRatio).toBe('16-9');
    expect(parsed.cropFraming).toBe('standard');
    expect(parsed.lipSyncTightness).toBe(40);
    expect(parsed.headSwayAmplitude).toBe(15);
    expect(parsed.microExpressionScale).toBe(25);
    expect(parsed.engine).toBe('modal');
    expect(parsed.renderQuality).toBe('standard');
  });

  it('accepts valid full payload from AvatarStudio.tsx', () => {
    const payload = {
      engine: 'vast',
      renderQuality: 'draft',
      personaId: 'logan',
      personaName: 'Logan',
      avatarUrl: '/avatars/logan.jpg',
      audioUrl: '/speaker_samples/Logan/master_reference.wav',
      durationSec: 15.5,
      aspectRatio: '9-16',
      cropFraming: 'close-up',
      lipSyncTightness: 65,
      headSwayAmplitude: 30,
      microExpressionScale: 45,
    };
    const parsed = AvatarRenderRequestSchema.parse(payload);
    expect(parsed.aspectRatio).toBe('9-16');
    expect(parsed.cropFraming).toBe('close-up');
    expect(parsed.renderQuality).toBe('draft');
    expect(parsed.durationSec).toBe(15.5);
  });

  it('rejects out-of-range slider values', () => {
    expect(() => AvatarRenderRequestSchema.parse({ lipSyncTightness: 120 })).toThrow();
    expect(() => AvatarRenderRequestSchema.parse({ lipSyncTightness: -10 })).toThrow();
    expect(() => AvatarRenderRequestSchema.parse({ microExpressionScale: 150 })).toThrow();
    expect(() => AvatarRenderRequestSchema.parse({ headSwayAmplitude: -1 })).toThrow();
  });

  it('rejects invalid enum values', () => {
    expect(() => AvatarRenderRequestSchema.parse({ aspectRatio: '4:3' })).toThrow();
    expect(() => AvatarRenderRequestSchema.parse({ cropFraming: 'aerial' })).toThrow();
    expect(() => AvatarRenderRequestSchema.parse({ renderQuality: 'ultra' })).toThrow();
  });
});

describe('AvatarJobResponseSchema', () => {
  it('accepts valid MP4 response', () => {
    const response = {
      ok: true,
      jobId: 'job_avatar_12345',
      videoUrl: '/output/episodes/job_avatar_12345.mp4',
      resolution: '1920x1080',
      fps: 25,
      durationSec: 15.0,
      renderMode: 'Vast.ai JoyVASA + LivePortrait (RTX GPU)',
      elapsedSec: 14.2,
    };
    const parsed = AvatarJobResponseSchema.parse(response);
    expect(parsed.ok).toBe(true);
    expect(parsed.videoUrl).toBe('/output/episodes/job_avatar_12345.mp4');
    expect(parsed.fps).toBe(25);
  });

  it('rejects non-MP4 video container formats', () => {
    expect(() =>
      AvatarJobResponseSchema.parse({
        ok: true,
        jobId: 'job_avatar_alpha_999',
        videoUrl: '/output/episodes/job_avatar_alpha_999.webm',
        resolution: '1080x1080',
        fps: 25,
      })
    ).toThrow();
    expect(() =>
      AvatarJobResponseSchema.parse({
        ok: true,
        jobId: 'job_avatar_bad',
        videoUrl: '/output/episodes/job_avatar_bad.avi',
        resolution: '1920x1080',
        fps: 25,
      })
    ).toThrow();
  });
});

describe('AvatarAssetsResponseSchema & AvatarRenderHistoryResponseSchema', () => {
  it('validates disk assets and MP4 render history payloads', () => {
    const assets = AvatarAssetsResponseSchema.parse({
      ok: true,
      portraits: [
        { id: 'logan', name: 'Logan', avatarUrl: '/avatars/logan.jpg', fileSizeBytes: 51200 },
      ],
      audioFiles: [
        {
          id: 'sample-logan',
          name: 'Logan — master_reference.wav',
          category: 'sample',
          speaker: 'Logan',
          url: '/speaker_samples/Logan/master_reference.wav',
          durationSec: 15.2,
          fileSizeBytes: 120400,
        },
      ],
    });
    expect(assets.portraits).toHaveLength(1);
    expect(assets.audioFiles[0].category).toBe('sample');

    const history = AvatarRenderHistoryResponseSchema.parse({
      ok: true,
      renders: [
        {
          jobId: 'job_avatar_12345',
          videoUrl: '/output/episodes/job_avatar_12345.mp4',
          resolution: '1920x1080',
          fps: 25,
          durationSec: 15.0,
          renderMode: 'Vast.ai JoyVASA + LivePortrait',
          createdAt: '2026-11-24T12:00:00.000Z',
          fileSizeBytes: 2400000,
          personaName: 'Logan',
        },
      ],
    });
    expect(history.renders[0].jobId).toBe('job_avatar_12345');
  });
});
