// Generic OAuth2 (authorization code + optional PKCE) using the developer apps the
// instance owner registers on each platform. No middleman: tokens stay on your server.
import crypto from 'node:crypto';
import { config } from '../config.js';
import { db } from '../db.js';
import { decrypt, encrypt, randomToken } from '../security.js';
import { http } from './util.js';

export const OAUTH_APPS = {
  google: {
    label: 'Google (YouTube)',
    console: 'https://console.cloud.google.com/apis/credentials',
    authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: 'https://oauth2.googleapis.com/token',
    scopes: ['https://www.googleapis.com/auth/youtube.upload', 'https://www.googleapis.com/auth/youtube.force-ssl'],
    pkce: true,
    extra: { access_type: 'offline', prompt: 'consent', include_granted_scopes: 'true' },
  },
  tiktok: {
    label: 'TikTok',
    console: 'https://developers.tiktok.com/apps',
    authorizeUrl: 'https://www.tiktok.com/v2/auth/authorize/',
    tokenUrl: 'https://open.tiktokapis.com/v2/oauth/token/',
    scopes: ['user.info.basic', 'video.publish', 'video.upload'],
    scopeSep: ',',
    clientParam: 'client_key',
    // Desktop flow (redirect on localhost): PKCE is mandatory and TikTok wants the challenge HEX-encoded.
    pkce: 'hex',
  },
  x: {
    label: 'X (Twitter)',
    console: 'https://developer.x.com/en/portal/dashboard',
    authorizeUrl: 'https://x.com/i/oauth2/authorize',
    tokenUrl: 'https://api.x.com/2/oauth2/token',
    scopes: ['tweet.read', 'tweet.write', 'users.read', 'media.write', 'offline.access'],
    pkce: true,
    basicAuth: true,
  },
  linkedin: {
    label: 'LinkedIn',
    console: 'https://www.linkedin.com/developers/apps',
    authorizeUrl: 'https://www.linkedin.com/oauth/v2/authorization',
    tokenUrl: 'https://www.linkedin.com/oauth/v2/accessToken',
    scopes: ['openid', 'profile', 'w_member_social'],
  },
};

export const baseUrl = () => (db.settings.publicUrl || config.publicUrl || `http://localhost:${config.port}`).replace(/\/+$/, '');
export const redirectUri = (provider) => `${baseUrl()}/oauth/${provider}/callback`;

const pending = new Map(); // state -> { provider, profileId, verifier, at }

export function appCreds(appId) {
  const c = db.settings.oauth?.[appId] || {};
  return { clientId: c.clientId, clientSecret: decrypt(c.clientSecret) };
}

export function buildAuthorizeUrl(provider, appId, profileId) {
  const app = OAUTH_APPS[appId];
  const { clientId } = appCreds(appId);
  if (!clientId) throw new Error(`Configura prima l'app OAuth ${app.label} in Impostazioni`);
  const state = randomToken(16);
  const entry = { provider, appId, profileId, at: Date.now() };
  const params = {
    [app.clientParam || 'client_id']: clientId,
    redirect_uri: redirectUri(provider),
    response_type: 'code',
    scope: app.scopes.join(app.scopeSep || ' '),
    state,
    ...app.extra,
  };
  if (app.pkce) {
    entry.verifier = randomToken(48);
    params.code_challenge = crypto.createHash('sha256').update(entry.verifier).digest(app.pkce === 'hex' ? 'hex' : 'base64url');
    params.code_challenge_method = 'S256';
  }
  pending.set(state, entry);
  for (const [k, v] of pending) if (Date.now() - v.at > 15 * 60 * 1000) pending.delete(k);
  return `${app.authorizeUrl}?${new URLSearchParams(params)}`;
}

export function takePending(state) {
  const e = pending.get(state);
  pending.delete(state);
  return e;
}

async function tokenRequest(appId, body) {
  const app = OAUTH_APPS[appId];
  const { clientId, clientSecret } = appCreds(appId);
  const headers = { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' };
  const params = { ...body, [app.clientParam || 'client_id']: clientId };
  if (app.basicAuth) headers.Authorization = `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}`;
  else params.client_secret = clientSecret;
  const { json } = await http(app.tokenUrl, { method: 'POST', headers, body: new URLSearchParams(params) });
  const t = json.data?.access_token ? json.data : json; // some APIs nest under data
  // Some token endpoints (e.g. TikTok) can report errors in the JSON body as { error, error_description }.
  if (!t.access_token) throw new Error(`OAuth ${app.label}: ${json.error_description || json.error?.message || json.error || 'nessun access token ricevuto'}`);
  return {
    access_token: t.access_token,
    refresh_token: t.refresh_token,
    expires_at: t.expires_in ? Date.now() + Number(t.expires_in) * 1000 : null,
    scope: t.scope,
    open_id: t.open_id,
  };
}

export function exchangeCode(entry, code) {
  return tokenRequest(entry.appId, {
    grant_type: 'authorization_code', code, redirect_uri: redirectUri(entry.provider),
    ...(entry.verifier ? { code_verifier: entry.verifier } : {}),
  });
}

// Returns a valid access token for an account, refreshing it when needed.
export async function getAccessToken(account) {
  if (account.auth !== 'oauth') return decrypt(account.credentials)?.accessToken;
  const tokens = decrypt(account.tokens) || {};
  if (tokens.expires_at && tokens.expires_at - 60000 < Date.now()) {
    if (!tokens.refresh_token) throw new Error('Token scaduto: ricollega l\'account');
    const fresh = await tokenRequest(account.oauthApp, { grant_type: 'refresh_token', refresh_token: tokens.refresh_token });
    const merged = { ...tokens, ...fresh, refresh_token: fresh.refresh_token || tokens.refresh_token };
    db.update('accounts', account.id, { tokens: encrypt(merged) });
    return merged.access_token;
  }
  return tokens.access_token;
}
