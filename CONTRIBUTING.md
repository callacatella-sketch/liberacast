# Contribuire a LiberaCast

Grazie! LiberaCast esiste per chi non può pagare abbonamenti da centinaia di euro al mese: ogni segnalazione, test su un account reale o pull request aiuta direttamente quelle persone.

## Principi del progetto

- **Poche dipendenze.** Oggi sono tre (`node-media-server`, `ws`, `busboy`). Prima di aggiungerne una, chiediti se bastano Node.js (22 o superiore: offre già `fetch`, `WebSocket`, `FormData`, `Blob`) e FFmpeg. Niente dipendenze native: `npm install` deve funzionare su Windows senza compilatori.
- **Nessun passo di build.** Il backend è Node.js con moduli ES; la dashboard è JavaScript vanilla servito così com'è da `public/`.
- **Solo API ufficiali.** Niente scraping, automazione del browser o API non documentate: rischiano il ban degli account degli utenti.
- **Nessun tracciamento.** Nessuna telemetria e nessuno script di terze parti oltre a quelli strettamente necessari (oggi solo hls.js per l'anteprima live).
- **I segreti restano cifrati.** Chiavi stream, token e password vanno salvati con `encrypt()` di `src/security.js` e mai restituiti dalle API (vedi `sanitizeAccount()`).
- **Interfaccia in italiano**, codice e commenti in inglese. I messaggi d'errore mostrati all'utente sono in italiano e devono dire cosa fare.

## Ambiente di sviluppo

```bash
npm install
npm run dev      # node --watch: riavvia il server a ogni modifica
npm run check    # controllo sintattico rapido
npm run selftest # test end-to-end del motore live (vedi sotto)
```

Serve FFmpeg nel PATH (oppure `FFMPEG_PATH` nel `.env`, vedi `.env.example`).

**Test end-to-end.** `npm run selftest` (`scripts/selftest.mjs`) avvia un'istanza usa e getta sulle porte 18080 (HTTP) e 19350 (RTMP) con una cartella dati temporanea, crea due finte piattaforme (listener RTMP di FFmpeg), pubblica un segnale di prova 1080p come farebbe OBS e verifica che: una chiave sbagliata venga rifiutata, entrambe le destinazioni vadano in onda, la piattaforma A riceva il 1080p in copia e la B un 720p ricodificato, la registrazione finisca in libreria e la sessione venga scritta nella cronologia. Se `ffmpeg` non è nel PATH, imposta la variabile d'ambiente `FFMPEG_PATH` prima di lanciarlo. Esegui il selftest prima di ogni PR che tocca `src/media/` o le rotte delle dirette.

Per provare a mano il multistreaming senza toccare account veri puoi usare come destinazione un server RTMP locale qualsiasi (per esempio una seconda copia di LiberaCast su porte diverse) con il preset "RTMP / RTMPS / SRT personalizzato".

Stile: 2 spazi, apici singoli, punto e virgola, funzioni piccole. Segui lo stile del file che stai modificando.

## Segnalare un bug

Indica sistema operativo, versione di Node (`node -v`) e di FFmpeg (`ffmpeg -version`, prima riga), cosa ti aspettavi e cosa è successo. Allega le righe pertinenti del **Registro** (Impostazioni → Registro) dopo aver **cancellato chiavi stream, token e URL privati**.

Per i connettori social è preziosissimo sapere *con quale tipo di account e di app* hai provato (es. "Instagram Creator, app Meta in modalità sviluppo, Login con Facebook").

## Come aggiungere un connettore social

Un connettore è un file in `src/social/providers/<id>.js` che esporta un oggetto. Dashboard (pagina Account e Crea post) e API lo usano automaticamente tramite `GET /api/providers`: non serve toccare il frontend.

```js
// src/social/providers/esempio.js — Docs: <link alla documentazione ufficiale>
import { bearer, fileBlob, firstOf, httpJson, truncate } from '../util.js';

export default {
  id: 'esempio',                 // usato in URL, DB e nel campo platforms[] dell'API
  name: 'Esempio',
  color: '#123456',
  supports: { video: true, image: true, text: true },  // cosa accetta la piattaforma
  limits: { caption: 500 },      // il composer mostra il contatore; tu tronca comunque con truncate()
  help: 'Dove trovare token/ID, in italiano, passo per passo.',

  // A) Credenziali incollate dall'utente (token, password per app, webhook...):
  fields: [
    { key: 'accessToken', label: 'Access token', secret: true },
    { key: 'server', label: 'Server', default: 'https://api.esempio.org' },
    // anche { type: 'select', choices: [['valore', 'Etichetta'], ...] }
  ],
  // B) ...oppure OAuth con l'app dello sviluppatore: oauth: 'nomeApp' (vedi sotto) al posto di fields.

  // Opzioni per singolo post, mostrate nel composer (tipi: select, checkbox, text).
  options: [
    { key: 'visibility', label: 'Visibilità', type: 'select', default: 'public', choices: [['public', 'Pubblico']] },
  ],

  // Verifica le credenziali e restituisce l'identità dell'account.
  // ctx = { creds } per i connettori manuali, { token } per quelli OAuth.
  async profile({ creds }) {
    const me = await httpJson(`${creds.server}/me`, { headers: bearer(creds.accessToken) });
    return { remoteId: me.id, name: me.name, handle: me.username, avatar: me.avatar, meta: {} };
  },

  // Pubblica. Lancia un Error con un messaggio chiaro in caso di problemi:
  // viene mostrato in Cronologia e il post può essere ripetuto con "Riprova falliti".
  //
  // ctx contiene: account, post, target, media, options (predefiniti + scelte dell'utente),
  // creds (manuale) o token (OAuth, già rinnovato), caption e title (già con gli override
  // per questo account), firstComment, publicUrl(item) -> URL pubblico del file o null.
  // media[i] = { id, type: 'video'|'image'|..., file, size, mime, width, height, duration, title }
  async publish({ creds, media, caption, options }) {
    const fd = new FormData();
    fd.append('text', truncate(caption, 500));
    fd.append('visibility', options.visibility);
    const video = firstOf(media, 'video');
    if (video) fd.append('file', await fileBlob(video), video.file); // readChunk() per upload a pezzi
    const r = await httpJson(`${creds.server}/posts`, { method: 'POST', headers: bearer(creds.accessToken), body: fd });
    return { remoteId: r.id, url: r.url };  // facoltativo: note, testo mostrato in Cronologia
  },
};
```

Poi:

1. **Registralo** importandolo in `src/social/index.js` e aggiungendolo all'array `PROVIDERS`.
2. **Badge** (facoltativo): aggiungi sigla e colore nella mappa `PF` di `public/js/core.js`, altrimenti compare "?".
3. **Se usa OAuth**:
   - aggiungi l'app in `OAUTH_APPS` di `src/social/oauth.js` (`label`, `console`, `authorizeUrl`, `tokenUrl`, `scopes`; se servono: `pkce: true`, `scopeSep`, `clientParam`, `basicAuth: true`, `extra` per parametri aggiuntivi);
   - aggiungi la stessa chiave in `DEFAULT_SETTINGS.oauth` di `src/db.js` (`{ clientId: '', clientSecret: '' }`): le impostazioni accettano solo app presenti lì;
   - l'URL di reindirizzamento da registrare sulla piattaforma è `PUBLIC_URL/oauth/<id>/callback` e viene mostrato in Impostazioni → App OAuth. Il refresh dei token è gestito da `getAccessToken()`.
4. **Usa gli helper di `src/social/util.js`**: `http`/`httpJson` trasformano le risposte d'errore di quasi tutte le API in messaggi leggibili; `poll()` attende le elaborazioni asincrone (con timeout); `truncate()` taglia rispettando emoji e caratteri composti; `graphVer()` restituisce la versione della Graph API Meta configurata.
5. **Provalo davvero** con un account reale e scrivi nella PR cosa hai verificato (testo, immagine, video, primo commento, errori). Se la piattaforma richiede una revisione dell'app per pubblicare in pubblico, spiegalo nel testo `help`.

## Come aggiungere un preset di piattaforma live

I preset delle destinazioni di multistreaming sono in `src/media/platforms.js`:

```js
{ id: 'nuovapiattaforma', name: 'Nuova Piattaforma', color: '#00aaff',
  url: 'rtmp://ingest.nuovapiattaforma.tv/live',   // '' se l'URL cambia per account o per evento
  alt: ['rtmps://ingest.nuovapiattaforma.tv:443/live'], // facoltativo: server alternativi
  hint: 'Dove trovare URL e chiave, in italiano.' },
```

- L'URL finale è `url + '/' + chiave` (le barre finali vengono normalizzate). Gli URL `srt://` vengono usati così come sono, con muxer MPEG-TS: la chiave/streamid va dentro l'URL.
- Aggiungi il preset **prima** di `custom`, che deve restare l'ultimo (è il ripiego di `platformById()`).
- Aggiungi il badge nella mappa `PF` di `public/js/core.js`.
- Verifica URL e porta sulla documentazione ufficiale della piattaforma e, se puoi, con una diretta di prova.

## Pull request

- Una modifica per PR, con descrizione di cosa hai provato e come.
- Niente segreti, chiavi o file di `data/` nei commit.
- Contribuendo accetti che il tuo codice sia distribuito con licenza **AGPL-3.0-or-later**, come il resto del progetto.
