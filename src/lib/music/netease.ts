import type { LxServerSong } from '@/lib/music-v2';

// Public catalog only. No accounts, tokens or user-supplied fetch locations.
const origin = 'https://music.163.com';
const numeric = /^[1-9]\d{0,15}$/;
type Track = {
  id: number;
  name: string;
  artists?: { name: string }[];
  duration?: number;
  album?: { name: string; picUrl?: string };
};
type SearchResult = {
  code?: number;
  result?: { songs?: Track[] };
  songs?: Track[];
};
type Lyrics = { lrc?: { lyric?: string }; tlyric?: { lyric?: string } };

export function neteaseId(value: string): string | undefined {
  if (numeric.test(value) && value.length >= 5) return value;
  const match =
    /^(?:https?:\/\/)?(?:music|y\.music)\.163\.com\/(?:#\/)?(?:m\/)?song(?:\/|\?)(.*)$/i.exec(
      value
    );
  if (!match) return;
  const id =
    new URLSearchParams(match[1].replace(/^\?/, '')).get('id') ||
    match[1].split(/[/?#]/)[0];
  return numeric.test(id) ? id : undefined;
}

async function catalog<T>(
  path: string,
  params: Record<string, string>,
  timeout = 6000
): Promise<T> {
  const response = await fetch(
    origin + path + '?' + new URLSearchParams(params),
    {
      headers: { Accept: 'application/json' },
      cache: 'no-store',
      redirect: 'manual',
      signal: AbortSignal.timeout(timeout),
    }
  );
  if (!response.ok) throw new Error('网易云音乐暂不可用');
  return response.json() as Promise<T>;
}

export async function searchNetease(q: string): Promise<LxServerSong[]> {
  const id = neteaseId(q);
  const payload = id
    ? await catalog<SearchResult>('/api/song/detail', {
        id,
        ids: '[' + id + ']',
      })
    : await catalog<SearchResult>('/api/search/suggest/web', {
        s: q.slice(0, 120),
      });
  if (payload.code !== 200) throw new Error('网易云音乐搜索暂不可用');
  const tracks = id ? payload.songs : payload.result?.songs;
  if (!Array.isArray(tracks)) return [];
  return tracks
    .filter((track) => numeric.test(String(track.id)) && !!track.name)
    .slice(0, 20)
    .map((track) => {
      const seconds = Math.max(0, Math.floor((track.duration || 0) / 1000));
      const cover = track.album?.picUrl || '';
      return {
        id: 'wy_' + track.id,
        songmid: String(track.id),
        source: 'wy',
        name: track.name,
        singer:
          track.artists
            ?.map((a) => a.name)
            .filter(Boolean)
            .join(' / ') || '未知歌手',
        albumName: track.album?.name,
        img: /^https?:\/\/[a-z0-9-]+\.music\.126\.net\//i.test(cover)
          ? cover.replace(/^http:/, 'https:')
          : undefined,
        interval: seconds
          ? Math.floor(seconds / 60) +
            ':' +
            String(seconds % 60).padStart(2, '0')
          : undefined,
      };
    });
}

export async function neteaseLyric(id: string) {
  if (!numeric.test(id)) return { lyric: '', tlyric: '' };
  try {
    const data = await catalog<Lyrics>(
      '/api/song/lyric',
      { id, lv: '1', tv: '1' },
      2100
    );
    return {
      lyric: data.lrc?.lyric?.slice(0, 64000) || '',
      tlyric: data.tlyric?.lyric?.slice(0, 64000) || '',
    };
  } catch {
    return { lyric: '', tlyric: '' };
  }
}

// Check only the public external player redirect. A song-page redirect,
// unavailable CDN or missing CORS support means playback stays on NetEase.
export async function neteaseMedia(id: string): Promise<string | null> {
  if (!numeric.test(id)) return null;
  try {
    const response = await fetch(
      origin + '/song/media/outer/url?id=' + id + '.mp3',
      {
        redirect: 'manual',
        cache: 'no-store',
        signal: AbortSignal.timeout(5000),
      }
    );
    await response.body?.cancel();
    const location = response.headers.get('location');
    if (!location || ![301, 302, 303, 307, 308].includes(response.status))
      return null;
    const url = new URL(location, origin);
    if (
      !/^https?:$/.test(url.protocol) ||
      !/^[a-z0-9-]+\.music\.126\.net$/i.test(url.hostname) ||
      url.username ||
      url.password ||
      url.port
    )
      return null;
    url.protocol = 'https:';
    const probe = await fetch(url, {
      headers: { Range: 'bytes=0-1023' },
      redirect: 'manual',
      cache: 'no-store',
      signal: AbortSignal.timeout(4500),
    });
    await probe.body?.cancel();
    if (
      !probe.ok ||
      !/^audio\//i.test(probe.headers.get('content-type') || '') ||
      probe.headers.get('access-control-allow-origin') !== '*'
    )
      return null;
    return url.toString();
  } catch {
    return null;
  }
}
