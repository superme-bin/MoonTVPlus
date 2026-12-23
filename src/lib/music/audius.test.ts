/** @jest-environment node */
import { audiusRequest, audiusStream } from './audius';

const originalFetch = global.fetch;
const request = jest.fn();

beforeEach(() => {
  global.fetch = request;
  request.mockReset();
});
afterEach(() => {
  global.fetch = originalFetch;
});

const track = {
  id: 'mY42',
  user: { name: 'Singer' },
  title: 'Track',
  duration: 137,
  artwork: { '480x480': 'https://example.com/art.jpg' },
};
const ok = (data: unknown) => ({ ok: true, json: async () => ({ data }) });

it('returns only publicly streamable tracks and preserves the ID and duration', async () => {
  request.mockResolvedValueOnce(
    ok([
      track,
      { ...track, is_stream_gated: true },
      { ...track, is_unlisted: true },
      { ...track, access: { stream: false } },
      { ...track, is_available: false },
    ])
  );
  const result = await audiusRequest(
    '/api/music/search?name=rain%26wind&page=2&limit=20',
    {
      headers: { 'x-user-token': 'fixture' },
    }
  );
  expect(result).toEqual([
    expect.objectContaining({
      id: 'au_mY42',
      songmid: 'mY42',
      source: 'au',
      interval: '2:17',
    }),
  ]);
  const [url, options] = request.mock.calls[0];
  expect(url.origin).toBe('https://api.audius.co');
  expect(url.searchParams.get('query')).toBe('rain&wind');
  expect(url.searchParams.get('offset')).toBe('20');
  expect(options.headers).toEqual({ Accept: 'application/json' });
});

it('rejects arbitrary URLs, malformed identifiers and unknown endpoints before fetch', async () => {
  for (const path of [
    'https://example.com/api/music/search?name=x',
    '/api/music/artistSongs?id=..%2Ffoo',
    '/api/admin',
  ]) {
    await expect(audiusRequest(path, {})).rejects.toThrow();
  }
  expect(() => audiusStream('id#fragment')).toThrow();
  expect(request).not.toHaveBeenCalled();
});

it('resolves direct streaming even if no synchronized lyric is available', async () => {
  request.mockResolvedValueOnce({ ok: false, status: 404 });
  await expect(
    audiusRequest('/api/music/lyric?name=Track&singer=Singer', {})
  ).resolves.toEqual({ lyric: '' });
  await expect(
    audiusRequest('/api/music/url', {
      body: JSON.stringify({ songInfo: { songmid: 'mY42' } }),
    })
  ).resolves.toEqual({
    url: 'https://api.audius.co/v1/tracks/mY42/stream?app_name=MoonTVPlus',
    type: 'stream',
  });
  expect(request).toHaveBeenCalledTimes(1);
});

it('keeps source selection and music-only changes independent of the video configuration', () => {
  const saved = {
    Enabled: false,
    BaseUrl: 'https://lx.example.org',
    Token: 'fixture',
  };
  const prior = process.env.NEXT_PUBLIC_MUSIC_CATALOG;
  try {
    process.env.NEXT_PUBLIC_MUSIC_CATALOG = 'audius';
    jest.isolateModules(() => {
      const { musicSettings } = require('./catalog');
      expect(musicSettings(saved)).toMatchObject({
        Enabled: true,
        ProxyEnabled: false,
        Token: '',
      });
      expect(musicSettings({ ...saved, AudiusEnabled: false }).Enabled).toBe(
        false
      );
    });
    delete process.env.NEXT_PUBLIC_MUSIC_CATALOG;
    jest.isolateModules(() =>
      expect(require('./catalog').musicSettings(saved)).toBe(saved)
    );
    expect(saved.Token).toBe('fixture');
  } finally {
    if (prior === undefined) delete process.env.NEXT_PUBLIC_MUSIC_CATALOG;
    else process.env.NEXT_PUBLIC_MUSIC_CATALOG = prior;
  }
});

it('retries a transient failure only once and honors rate limits', async () => {
  request
    .mockRejectedValueOnce(new Error('timeout'))
    .mockResolvedValueOnce(ok([track]));
  await expect(
    audiusRequest('/api/music/search?name=song', {})
  ).resolves.toHaveLength(1);
  expect(request).toHaveBeenCalledTimes(2);
  request.mockResolvedValueOnce({ ok: false, status: 429 });
  await expect(
    audiusRequest('/api/music/search?name=song', {})
  ).rejects.toThrow('429');
  expect(request).toHaveBeenCalledTimes(3);
});
