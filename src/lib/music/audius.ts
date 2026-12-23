import { audiusRoot } from './catalog';

type ImageSet = { '480x480'?: string; '150x150'?: string };
type User = {
  id: string;
  name: string;
  album_count?: number;
  profile_picture?: ImageSet;
};
type PublicItem = {
  id: string;
  user: User;
  artwork?: ImageSet;
  is_stream_gated?: boolean;
  is_streamable?: boolean;
  is_available?: boolean;
  is_unlisted?: boolean;
  access?: { stream?: boolean };
};
type Track = PublicItem & { title: string; duration: number; genre?: string };
type Collection = PublicItem & {
  playlist_name: string;
  track_count: number;
  total_play_count?: number;
};
type Params = Record<string, string | number>;
type SongInfo = {
  songmid?: string;
  id?: string;
  name?: string;
  singer?: string;
  interval?: string;
};

const boards = [
  ['week', '本周热门', 'week', ''],
  ['month', '本月热门', 'month', ''],
  ['allTime', '历年热门', 'allTime', ''],
  ['electronic', '电子音乐', 'week', 'Electronic'],
  ['hiphop', '嘻哈', 'week', 'Hip-Hop/Rap'],
  ['pop', '流行', 'week', 'Pop'],
  ['rock', '摇滚', 'week', 'Rock'],
  ['ambient', '氛围音乐', 'week', 'Ambient'],
  ['classical', '古典', 'week', 'Classical'],
  ['jazz', '爵士', 'week', 'Jazz'],
  ['house', '浩室', 'week', 'House'],
  ['acoustic', '原声', 'week', 'Acoustic'],
];
const genres = new Map(
  boards.slice(3).map(([, name, , genre]) => [name, genre])
);

function identifier(raw: unknown): string {
  if (typeof raw !== 'string' || !/^[a-zA-Z0-9]{2,32}$/.test(raw)) {
    throw new Error('无效的 Audius 编号');
  }
  return raw;
}

function numberIn(raw: string | null, fallback: number, max: number) {
  const n = Number(raw);
  return Number.isSafeInteger(n) && n > 0 ? Math.min(n, max) : fallback;
}

function artwork(image?: ImageSet) {
  const url = image?.['480x480'] || image?.['150x150'];
  return url?.startsWith('https://') ? url : undefined;
}

function available(item: PublicItem) {
  return (
    !item.is_unlisted &&
    !item.is_stream_gated &&
    item.access?.stream !== false &&
    item.is_streamable !== false &&
    item.is_available !== false &&
    /^[a-zA-Z0-9]{2,32}$/.test(item.id) &&
    !!item.user?.name
  );
}

function songs(items: Track[]) {
  return items.filter(available).map((track) => {
    const seconds = Math.max(0, Math.floor(track.duration || 0));
    return {
      id: 'au_' + identifier(track.id),
      songmid: track.id,
      source: 'au',
      name: track.title.trim(),
      singer: track.user.name,
      img: artwork(track.artwork),
      interval:
        Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0'),
    };
  });
}

function collection(item: Collection) {
  return {
    id: item.id,
    name: item.playlist_name,
    author: item.user.name,
    total: item.track_count,
    img: artwork(item.artwork),
    source: 'au',
    play_count: item.total_play_count,
  };
}

// Only public API endpoints are built here. Never forward request cookies,
// authorization headers, LX tokens, or arbitrary URLs supplied by a client.
async function read<T>(path: string, params: Params = {}): Promise<T[]> {
  const url = new URL(audiusRoot + '/' + path);
  url.searchParams.set('app_name', 'MoonTVPlus');
  for (const [key, value] of Object.entries(params))
    url.searchParams.set(key, String(value));
  // One bounded retry for a transient catalog outage. Never retry access
  // denials, missing songs or rate limits.
  const load = () =>
    fetch(url, {
      signal: AbortSignal.timeout(8000),
      headers: { Accept: 'application/json' },
      cache: 'no-store',
    });
  let response = await load().catch(() => null);
  if (!response || response.status >= 500) {
    await response?.body?.cancel();
    response = await load();
  }
  if (!response.ok)
    throw new Error('Audius 暂不可用 (' + response.status + ')');
  const result = (await response.json()) as { data?: T[] };
  if (!Array.isArray(result.data)) throw new Error('Audius 返回格式异常');
  return result.data;
}

async function lyrics(name: string, artist: string, interval: string) {
  const empty = { lyric: '' };
  if (!name || !artist) return empty;
  const params = new URLSearchParams({
    artist_name: artist.slice(0, 150),
    track_name: name.slice(0, 180),
  });
  const time = /^(\d{1,3}):(\d\d)$/.exec(interval);
  if (time)
    params.set('duration', String(Number(time[1]) * 60 + Number(time[2])));
  try {
    const response = await fetch('https://lrclib.net/api/get?' + params, {
      headers: {
        'User-Agent':
          'MoonTVPlus/227.2.0 (https://github.com/mtvpls/MoonTVPlus)',
      },
      signal: AbortSignal.timeout(2000),
      cache: 'no-store',
    });
    if (!response.ok) return empty;
    const data = (await response.json()) as { syncedLyrics?: string };
    return { lyric: data.syncedLyrics?.slice(0, 64000) || '' };
  } catch {
    return empty;
  }
}

export function audiusStream(id: string) {
  return (
    audiusRoot + '/tracks/' + identifier(id) + '/stream?app_name=MoonTVPlus'
  );
}

// Return the same small response shapes used by the MoonTVPlus V2 routes.
export async function audiusRequest(
  path: string,
  init: RequestInit
): Promise<unknown> {
  const url = new URL(path, 'https://music.invalid');
  if (url.origin !== 'https://music.invalid')
    throw new Error('不支持的音乐地址');
  const query = url.searchParams;
  const get = (key: string) => query.get(key) || '';
  const page = numberIn(get('page'), 1, 100);
  const limit = numberIn(get('limit'), 20, 40);
  const offset = (page - 1) * limit;
  const song: SongInfo =
    typeof init.body === 'string' ? JSON.parse(init.body)?.songInfo || {} : {};
  switch (url.pathname) {
    case '/api/music/search': {
      const search = { query: get('name').trim().slice(0, 128), limit, offset };
      if (!search.query) return [];
      if (get('type') === 'singer') {
        return (await read<User>('users/search', search)).map((user) => ({
          id: user.id,
          name: user.name,
          albumSize: user.album_count,
          picUrl: artwork(user.profile_picture),
          source: 'au',
        }));
      }
      // The third search tab renders Audius collections (albums or playlists).
      if (get('type') === 'album') {
        return (await read<Collection>('playlists/search', search))
          .filter(available)
          .map((item) => ({
            id: item.id,
            name: item.playlist_name,
            artistName: item.user.name,
            picUrl: artwork(item.artwork),
            size: item.track_count,
            source: 'au',
          }));
      }
      return songs(await read<Track>('tracks/search', search));
    }
    case '/api/music/leaderboard/boards':
      return boards.map(([id, name]) => ({ id, name }));
    case '/api/music/leaderboard/list': {
      const board = boards.find(([id]) => id === get('bangid'));
      if (!board) throw new Error('未知榜单');
      const [, , time, genre] = board;
      return songs(
        await read<Track>('tracks/trending', {
          time,
          ...(genre ? { genre } : {}),
          limit: 40,
          offset: (page - 1) * 40,
        })
      );
    }
    case '/api/music/hotSearch':
      return songs(
        await read<Track>('tracks/trending', { time: 'week', limit: 24 })
      ).slice(0, 12);
    case '/api/music/songList/tags':
      return { hotTag: Array.from(genres, ([name, id]) => ({ id, name })) };
    case '/api/music/songList/list': {
      const genre = genres.get(get('tagId'));
      const items = genre
        ? await read<Collection>('playlists/search', {
            query: genre,
            limit,
            offset,
          })
        : await read<Collection>('playlists/trending', {
            time: get('sortId') === 'new' ? 'month' : 'week',
            limit,
            offset,
          });
      const list = items.filter(available).map(collection);
      return {
        list,
        limit,
        total: offset + items.length + (items.length === limit ? 1 : 0),
      };
    }
    case '/api/music/songList/detail':
    case '/api/music/albumSongs': {
      const id = identifier(get('id'));
      const list = songs(await read<Track>('playlists/' + id + '/tracks'));
      return { list, total: list.length, page: 1, limit: list.length };
    }
    case '/api/music/artistSongs':
      return songs(
        await read<Track>('users/' + identifier(get('id')) + '/tracks', {
          limit: 40,
        })
      );
    case '/api/music/url':
      return {
        url: audiusStream(
          song.songmid || String(song.id || '').replace(/^au_/, '')
        ),
        type: 'stream',
      };
    case '/api/music/lyric':
      return lyrics(
        get('name') || song.name || '',
        get('singer') || song.singer || '',
        get('interval') || song.interval || ''
      );
    default:
      throw new Error('未支持的音乐接口');
  }
}
