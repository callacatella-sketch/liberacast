// TikTok Content Posting API: Direct Post, or upload to the creator's TikTok inbox as a draft.
// Docs: https://developers.tiktok.com/doc/content-posting-api-get-started
// UX rules: https://developers.tiktok.com/doc/content-sharing-guidelines (enforced here and in the composer):
//  - fresh creator_info before posting: nickname shown, posting caps respected, max video duration checked;
//  - privacy chosen by the user among privacy_level_options, with no default;
//  - comments / Duet / Stitch off unless the user turns them on, and never on when the creator disabled them;
//  - commercial content disclosure ("Your brand" / "Branded content"); branded content cannot be private.
import { log } from '../../events.js';
import { bearer, firstOf, http, httpJson, poll, readChunk, truncate } from '../util.js';

const API = 'https://open.tiktokapis.com/v2';
const MB = 1024 * 1024;

export const PRIVACY_LABELS = {
  PUBLIC_TO_EVERYONE: 'Tutti (Everyone)',
  MUTUAL_FOLLOW_FRIENDS: 'Amici (Friends)',
  FOLLOWER_OF_CREATOR: 'Follower (Followers)',
  SELF_ONLY: 'Solo io (Only me)',
};

// Errors creator_info returns when the creator cannot post right now (guideline 1b: stop and ask to retry later).
const CANNOT_POST = {
  spam_risk_too_many_posts: 'Hai raggiunto il limite giornaliero di post di TikTok. Riprova più tardi.',
  spam_risk_user_banned_from_posting: 'TikTok non permette a questo account di pubblicare al momento. Riprova più tardi.',
  reached_active_user_cap: 'L\'app ha raggiunto il limite giornaliero di creator attivi di TikTok. Riprova più tardi.',
};

const json = (token) => bearer(token, { 'Content-Type': 'application/json; charset=UTF-8' });
const yes = (v) => v === true || v === 'true' || v === 'on' || v === 1 || v === '1';

// TikTok counts the title limit in UTF-16 units (emoji count double): cut on whole characters to stay within it.
const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
function fitUtf16(text = '', max = 2200) {
  if (text.length <= max) return text;
  let out = '';
  for (const { segment } of graphemes.segment(text)) {
    if (out.length + segment.length > max - 1) break;
    out += segment;
  }
  return `${out}…`;
}

// Latest creator info, normalized for the composer. Never throws for "cannot post now": returns canPost=false.
export async function creatorInfo(token) {
  try {
    const r = await httpJson(`${API}/post/publish/creator_info/query/`, { method: 'POST', headers: json(token) });
    const d = r.data || {};
    return {
      canPost: true,
      nickname: d.creator_nickname || '',
      username: d.creator_username || '',
      avatar: d.creator_avatar_url || null,
      privacyOptions: d.privacy_level_options || [],
      commentDisabled: !!d.comment_disabled,
      duetDisabled: !!d.duet_disabled,
      stitchDisabled: !!d.stitch_disabled,
      maxDuration: d.max_video_post_duration_sec || null,
    };
  } catch (e) {
    const code = e.body?.error?.code;
    if (CANNOT_POST[code]) return { canPost: false, reason: CANNOT_POST[code], code };
    throw e;
  }
}

// Validates the user's choices against the guidelines and the creator's current settings.
// Returns the post_info for Direct Post. Shared by the API and the UI (the UI shows the same messages).
export function directPostInfo(info, options, { caption, duration }) {
  if (!info.canPost) throw new Error(info.reason);
  if (info.maxDuration && duration && duration > info.maxDuration + 0.5) {
    throw new Error(`Il video dura ${Math.round(duration)} s: questo account TikTok accetta video fino a ${info.maxDuration} s.`);
  }
  const privacy = options.privacy || '';
  if (!privacy) throw new Error('Scegli chi può vedere il video su TikTok (privacy): non c\'è un valore predefinito.');
  if (!info.privacyOptions.length) throw new Error('TikTok non ha indicato le opzioni di privacy disponibili per questo account: riprova più tardi.');
  if (!info.privacyOptions.includes(privacy)) {
    throw new Error(`Privacy "${PRIVACY_LABELS[privacy] || privacy}" non disponibile per questo account TikTok. `
      + `Scegli tra: ${info.privacyOptions.map((p) => PRIVACY_LABELS[p] || p).join(', ')}.`);
  }
  const commercial = yes(options.commercial);
  const yourBrand = commercial && yes(options.yourBrand);
  const branded = commercial && yes(options.brandedContent);
  if (commercial && !yourBrand && !branded) {
    throw new Error('Contenuto commerciale attivo: indica se promuovi te stesso ("Il tuo brand"), terzi ("Contenuto brandizzato") o entrambi.');
  }
  if (branded && privacy === 'SELF_ONLY') throw new Error('La visibilità dei contenuti brandizzati non può essere "Solo io".');
  return {
    title: fitUtf16(caption, 2200),
    privacy_level: privacy,
    disable_comment: info.commentDisabled || !yes(options.allowComments),
    disable_duet: info.duetDisabled || !yes(options.allowDuet),
    disable_stitch: info.stitchDisabled || !yes(options.allowStitch),
    brand_organic_toggle: yourBrand,
    brand_content_toggle: branded,
  };
}

export default {
  id: 'tiktok',
  name: 'TikTok',
  color: '#ff0050',
  oauth: 'tiktok',
  supports: { video: true, image: false, text: false },
  limits: { caption: 2200 },
  customOptions: true, // the composer draws its own TikTok panel (see public/js/pages/compose.js)
  help: 'Crea un\'app su developers.tiktok.com con "Login Kit" e "Content Posting API". Finché TikTok non verifica la tua app, '
    + 'la pubblicazione diretta funziona solo con account privato e visibilità "Solo io"; le automazioni via API inviano '
    + 'allora il video come bozza nell\'app TikTok.',
  // Defaults follow TikTok's rules: no privacy preselected, every interaction off, commercial content off.
  options: [
    { key: 'mode', label: 'Modalità', type: 'select', default: 'direct',
      choices: [['direct', 'Pubblica direttamente'], ['draft', 'Invia come bozza (inbox TikTok)']] },
    { key: 'privacy', label: 'Chi può vedere il video', type: 'select', default: '',
      choices: [['', 'Scegli…'], ...Object.entries(PRIVACY_LABELS)] },
    { key: 'allowComments', label: 'Consenti commenti', type: 'checkbox', default: false },
    { key: 'allowDuet', label: 'Consenti Duetti', type: 'checkbox', default: false },
    { key: 'allowStitch', label: 'Consenti Stitch', type: 'checkbox', default: false },
    { key: 'commercial', label: 'Contenuto commerciale', type: 'checkbox', default: false },
    { key: 'yourBrand', label: 'Il tuo brand', type: 'checkbox', default: false },
    { key: 'brandedContent', label: 'Contenuto brandizzato', type: 'checkbox', default: false },
  ],

  async profile({ token }) {
    // "username" needs the user.info.profile scope; the handle comes from creator_info (video.publish) instead.
    const r = await httpJson(`${API}/user/info/?fields=open_id,avatar_url,display_name`, { headers: bearer(token) });
    const u = r.data?.user || {};
    const ci = await creatorInfo(token).catch(() => ({}));
    return { remoteId: u.open_id, name: ci.nickname || u.display_name, handle: ci.username, avatar: u.avatar_url };
  },

  creatorInfo: ({ token }) => creatorInfo(token),

  async publish({ token, account, post, media, caption, options }) {
    const video = firstOf(media, 'video');
    if (!video) throw new Error('TikTok accetta solo video');
    const size = video.size;
    const chunkSize = size <= 64 * MB ? size : 10 * MB;
    const total = Math.max(1, Math.floor(size / chunkSize));
    const source_info = { source: 'FILE_UPLOAD', video_size: size, chunk_size: chunkSize, total_chunk_count: total };
    const headers = json(token);
    const draftInit = () => httpJson(`${API}/post/publish/inbox/video/init/`, { method: 'POST', headers, body: JSON.stringify({ source_info }) });

    let init;
    let fellBack = false;
    if (options.mode === 'draft') init = await draftInit();
    else {
      // Guideline 1: always the latest creator info right before posting.
      const info = await creatorInfo(token);
      const post_info = directPostInfo(info, options, { caption, duration: video.duration });
      try {
        init = await httpJson(`${API}/post/publish/video/init/`, { method: 'POST', headers, body: JSON.stringify({ post_info, source_info }) });
      } catch (e) {
        // Apps not yet audited by TikTok may Direct Post only to PRIVATE accounts. Automations (API posts) fall back
        // to a draft in the creator's TikTok inbox so they keep working; in the composer the creator decides.
        if (e.body?.error?.code !== 'unaudited_client_can_only_post_to_private_accounts') throw e;
        if (post?.source !== 'api') {
          throw new Error('La tua app TikTok non è ancora approvata da TikTok: finché non lo è, la pubblicazione diretta '
            + 'funziona solo con un account TikTok privato e la visibilità "Solo io". Scegli "Solo io", oppure "Invia come bozza" '
            + 'e completa la pubblicazione nell\'app TikTok.');
        }
        init = await draftInit();
        fellBack = true;
      }
    }
    const { publish_id: publishId, upload_url: uploadUrl } = init.data || {};
    if (!uploadUrl) throw new Error('TikTok non ha restituito l\'URL di upload');
    const who = account.handle ? `@${account.handle}` : account.name;
    const kind = options.mode === 'draft' || fellBack ? 'bozza (inbox)' : 'pubblicazione diretta';
    log('info', 'publish', `TikTok · ${who}: ${kind}, invio di ${(size / MB).toFixed(1)} MB in ${total} parti…`);

    for (let i = 0; i < total; i++) {
      const start = i * chunkSize;
      const end = i === total - 1 ? size - 1 : start + chunkSize - 1;
      await http(uploadUrl, {
        method: 'PUT',
        headers: { 'Content-Type': video.mime || 'video/mp4', 'Content-Range': `bytes ${start}-${end}/${size}` },
        body: await readChunk(video, start, end),
      });
    }
    log('info', 'publish', `TikTok · ${who}: video caricato, TikTok lo sta elaborando…`);

    // Guideline 5e: follow the post status so the user knows where it is.
    // The video is already on TikTok at this point: temporary errors and slow processing must never turn into a
    // failure, or a retry would upload (and post) it twice.
    let last = null;
    const result = await poll(async () => {
      let s;
      let text;
      try {
        ({ json: s, text } = await http(`${API}/post/publish/status/fetch/`, { method: 'POST', headers, body: JSON.stringify({ publish_id: publishId }) }));
      } catch (e) {
        if (!e.status || e.status === 429 || e.status >= 500) return null; // network hiccup, rate limit, TikTok error: retry
        throw e;
      }
      const st = s.data?.status;
      if (st !== last) { last = st; log('info', 'publish', `TikTok · ${who}: stato ${st}`); }
      if (st === 'FAILED') throw new Error(`TikTok: ${s.data?.fail_reason || 'pubblicazione fallita'}`);
      // publicaly_available_post_id (sic) is a list of int64: read it from the raw text to keep all digits.
      if (st === 'PUBLISH_COMPLETE' || st === 'SEND_TO_USER_INBOX') {
        return { ...s.data, postId: text.match(/"publicaly_available_post_id"\s*:\s*\[\s*"?(\d+)/)?.[1] };
      }
      return null;
    }, { every: 5000, timeout: 15 * 60 * 1000, label: 'l\'elaborazione TikTok' })
      .catch((e) => { if (/^Timeout/.test(e.message)) return { status: 'STILL_PROCESSING' }; throw e; });

    const postId = result.postId;
    const inbox = result.status === 'SEND_TO_USER_INBOX';
    return {
      remoteId: postId || publishId,
      url: postId && account.handle ? `https://www.tiktok.com/@${account.handle}/video/${postId}` : null,
      // Guideline 5d: tell the user the video may need a few minutes before it shows on the profile.
      note: result.status === 'STILL_PROCESSING'
        ? `Video inviato a TikTok, che lo sta ancora elaborando (publish_id ${publishId}): controlla il profilo o le notifiche TikTok tra qualche minuto. Non ripubblicarlo, per non crearne un doppione.`
        : inbox
        ? `${fellBack ? 'App TikTok non ancora approvata: inviato come bozza. ' : ''}Apri l'app TikTok (notifiche → bozza) e pubblica. Didascalia da incollare: ${truncate(caption, 300)}`
        : 'Pubblicato. TikTok può impiegare qualche minuto per elaborare il video e mostrarlo sul tuo profilo.',
    };
  },
};
