import { describe, it, expect } from 'vitest';
import { isHlsUrl, attachAudioSource } from '../hlsPlayer';

describe('hlsPlayer utility', () => {
  it('correctly detects HLS playlist URLs', () => {
    expect(isHlsUrl('https://cdn.example.com/stream/space.m3u8')).toBe(true);
    expect(isHlsUrl('https://cdn.example.com/stream/space.m3u8?token=xyz')).toBe(true);
    expect(isHlsUrl('https://pub-r2.dev/clip.mp3')).toBe(false);
    expect(isHlsUrl('')).toBe(false);
    expect(isHlsUrl(null)).toBe(false);
  });

  it('handles standard MP3 URLs by directly assigning audio element src', () => {
    const mockAudio = {
      src: '',
      canPlayType: () => '',
    } as unknown as HTMLAudioElement;

    const res = attachAudioSource(mockAudio, 'https://pub-r2.dev/audio.mp3');
    expect(res.isHls).toBe(false);
    expect(mockAudio.src).toBe('https://pub-r2.dev/audio.mp3');
  });

  it('detaches source cleanly via removeAttribute and load on destroy without leaving stale src', () => {
    const calls: string[] = [];
    const mockAudio = {
      src: 'https://pub-r2.dev/audio.mp3',
      canPlayType: () => '',
      pause: () => calls.push('pause'),
      removeAttribute: (attr: string) => {
        calls.push(`removeAttribute:${attr}`);
        if (attr === 'src') mockAudio.src = '';
      },
      load: () => calls.push('load'),
    } as unknown as HTMLAudioElement & { pause: () => void; removeAttribute: (a: string) => void; load: () => void };

    const res = attachAudioSource(mockAudio, 'https://pub-r2.dev/audio.mp3');
    res.destroy();
    expect(calls).toEqual(['pause', 'removeAttribute:src', 'load']);
    expect(mockAudio.src).toBe('');
  });
});
