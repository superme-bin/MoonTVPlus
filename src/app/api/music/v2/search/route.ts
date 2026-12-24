import { NextRequest, NextResponse } from 'next/server';

import { audiusEnabled } from '@/lib/music/catalog';
import { searchNetease } from '@/lib/music/netease';
import { getMusicV2Config, isMusicSource, lxGetJson, LxServerSong, normalizeLxSong } from '@/lib/music-v2';
import { badRequest, internalError } from '@/lib/music-v2-api';

export const runtime = 'nodejs';

export async function GET(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url);
    const q = searchParams.get('q')?.trim() || '';
    const source = searchParams.get('source') || (audiusEnabled ? 'au' : 'kw');
    const type = searchParams.get('type') || 'song';
    const page = Number(searchParams.get('page') || '1');
    const limit = Number(searchParams.get('limit') || '20');

    if (!q) return badRequest('缺少搜索关键词');
    if (audiusEnabled && source === 'wy') {
      if (type !== 'song' || q.length > 400) return badRequest('请输入歌名、歌手或歌曲编号');
      if (!(await getMusicV2Config()).enabled) return badRequest('音乐功能未开启');
      const songs = page === 1 ? await searchNetease(q) : [];
      return NextResponse.json({
        success: true,
        data: { list: songs.map(normalizeLxSong), type, page, limit: songs.length, hasMore: false },
      }, { headers: { 'Cache-Control': 'private, max-age=60' } });
    }
    if (!isMusicSource(source)) return badRequest('不支持的音源');
    if (!['song', 'singer', 'album'].includes(type)) return badRequest('不支持的搜索类型');
    if ((type === 'singer' || type === 'album') && source !== 'wy' && source !== 'tx' && source !== 'au') {
      return badRequest('当前音源不支持歌手/专辑搜索');
    }

    const list = await lxGetJson<any[]>(`/api/music/search?name=${encodeURIComponent(q)}&source=${source}&type=${type}&page=${page}&limit=${limit}`, 'none');

    return NextResponse.json(
      {
        success: true,
        data: {
          list: type === 'song' ? (list as LxServerSong[]).map(normalizeLxSong) : list,
          type,
          page,
          limit,
          hasMore: Array.isArray(list) && list.length >= limit,
        },
      },
      {
        headers: {
          'Cache-Control': audiusEnabled ? 'private, max-age=60' : 'public, max-age=3600, s-maxage=3600, stale-while-revalidate=3600',
        },
      }
    );
  } catch (error) {
    return internalError('搜索歌曲失败', (error as Error).message);
  }
}
