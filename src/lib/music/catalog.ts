import type { AdminConfig } from '@/lib/admin.types';

// The Cloudflare deploy helper exports wrangler [vars] during the Next build.
// This is an opt-in for this deployment. Upstream builds retain the LX client.
export const audiusEnabled = process.env.NEXT_PUBLIC_MUSIC_CATALOG === 'audius';
export const audiusRoot = 'https://api.audius.co/v1';

export function musicSettings(saved: AdminConfig['MusicConfig']) {
  if (!audiusEnabled) return saved;
  // Read-only default. Keep the user’s LX settings intact for rollback.
  return {
    Enabled: saved?.AudiusEnabled ?? true,
    BaseUrl: audiusRoot,
    ProxyEnabled: false,
    Token: '',
  };
}
