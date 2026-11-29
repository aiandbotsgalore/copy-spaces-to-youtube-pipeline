import { describe, expect, it } from 'vitest';
import { AvatarRenderInputError, normalizeAvatarRenderRequest } from '../../server/avatarRender';

describe('avatar render request contract', () => {
  it('preserves every rig control and validates bounds at the API boundary', () => {
    const request = normalizeAvatarRenderRequest({
      personaId: 'angela',
      cropFraming: 'close-up',
      aspectRatio: '9-16',
      lipSyncTightness: 80,
      headSwayAmplitude: 0,
      microExpressionScale: 65,
      renderQuality: 'draft',
    });

    expect(request).toMatchObject({
      personaId: 'angela',
      cropFraming: 'close-up',
      aspectRatio: '9-16',
      lipSyncTightness: 80,
      headSwayAmplitude: 0,
      microExpressionScale: 65,
      renderQuality: 'draft',
    });
  });

  it('rejects out-of-range slider values instead of silently clamping', () => {
    expect(() => normalizeAvatarRenderRequest({ lipSyncTightness: 101 })).toThrow(AvatarRenderInputError);
    expect(() => normalizeAvatarRenderRequest({ headSwayAmplitude: -1 })).toThrow(AvatarRenderInputError);
    expect(() => normalizeAvatarRenderRequest({ microExpressionScale: 101 })).toThrow(AvatarRenderInputError);
  });

  it('rejects unsupported enum values instead of silently selecting a default', () => {
    expect(() => normalizeAvatarRenderRequest({ cropFraming: 'orbit' })).toThrow(AvatarRenderInputError);
    expect(() => normalizeAvatarRenderRequest({ renderQuality: '4k' })).toThrow(AvatarRenderInputError);
  });
});
