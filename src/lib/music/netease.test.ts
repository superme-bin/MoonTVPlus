/** @jest-environment node */
import {
  neteaseId,
  neteaseLyric,
  neteaseMedia,
  searchNetease,
} from './netease';

const originalFetch = global.fetch;
const request = jest.fn();
beforeEach(() => {
  global.fetch = request;
  request.mockReset();
});
afterEach(() => {
  global.fetch = originalFetch;
});
const reply = (value: unknown) => ({ ok: true, json: async () => value });
function testHeaders(values: Record<string, string>) {
  const h = new Map(
    Object.entries(values).map(([name, value]) => [name.toLowerCase(), value])
  );
  return { get: (name: string) => h.get(name.toLowerCase()) ?? null };
}
const redirect = (dest: string) => ({
  status: 302,
  headers: testHeaders({ location: dest }),
});
const track = {
  name: '钢琴曲',
  artists: [{ name: '甲' }, { name: '乙' }],
  duration: 123456,
  id: 139774,
  album: { name: '钢琴' },
};

it('maps suggestions to independent NetEase IDs and encodes search input', async () => {
  request.mockResolvedValueOnce(
    reply({ code: 200, result: { songs: [track] } })
  );
  const [song] = await searchNetease('钢琴&test');
  expect(song).toMatchObject({
    id: 'wy_139774',
    songmid: '139774',
    source: 'wy',
    singer: '甲 / 乙',
    interval: '2:03',
  });
  expect(request.mock.calls[0][1].redirect).toBe('manual');
  expect(new URL(request.mock.calls[0][0]).searchParams.get('s')).toBe(
    '钢琴&test'
  );
});
it('accepts a song number or official song link without fetching a supplied host', async () => {
  for (const s of [
    '139774',
    'https://music.163.com/#/song?id=139774&userid=1',
    'https://music.163.com/song?id=139774',
    'https://y.music.163.com/m/song/139774/',
  ])
    expect(neteaseId(s)).toBe('139774');
  expect(neteaseId('https://example.org/song?id=139774')).toBeUndefined();
  request.mockResolvedValueOnce(reply({ code: 200, songs: [track] }));
  expect(await searchNetease('139774')).toHaveLength(1);
  expect(new URL(request.mock.calls[0][0]).pathname).toBe('/api/song/detail');
});
it('resolves only public, HTTPS, playable CDN links', async () => {
  request
    .mockResolvedValueOnce(redirect('http://m1.music.126.net/file.mp3'))
    .mockResolvedValueOnce({
      ok: true,
      headers: testHeaders({
        'Content-Type': 'audio/mpeg',
        'Access-Control-Allow-Origin': '*',
      }),
    });
  await expect(neteaseMedia('139774')).resolves.toBe(
    'https://m1.music.126.net/file.mp3'
  );
  expect(request.mock.calls[1][1].redirect).toBe('manual');
  expect(request.mock.calls[1][1].headers.Range).toBe('bytes=0-1023');
});
it('falls back for restricted tracks without following the redirect or accepting custom locations', async () => {
  for (const location of [
    'https://music.163.com/song?id=186016',
    'https://m1.music.126.net.example.org/x',
    'https://a@music.126.net/song',
    'file:///x',
  ]) {
    request.mockResolvedValueOnce(redirect(location));
    expect(await neteaseMedia('186016')).toBeNull();
  }
  expect(await neteaseMedia('1/../abc')).toBeNull();
  expect(request).toHaveBeenCalledTimes(4);
});
it('rejects HTML responses and tolerates missing lyrics', async () => {
  request
    .mockResolvedValueOnce(redirect('https://m1.music.126.net/file.mp3'))
    .mockResolvedValueOnce({
      ok: true,
      headers: testHeaders({ 'content-type': 'text/html' }),
    });
  expect(await neteaseMedia('12345')).toBeNull();
  request.mockRejectedValueOnce(new Error('offline'));
  expect(await neteaseLyric('12345')).toEqual({ lyric: '', tlyric: '' });
});
