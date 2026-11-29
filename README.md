# LiberaCast

**Multistreaming e pubblicazione multi-piattaforma, gratis e open source.**
Un'alternativa self-hosted a Restream + Upload-Post per chi crea contenuti e non può permettersi abbonamenti da centinaia di euro al mese.

Trasmetti da OBS (o dal browser) a YouTube, Twitch, Kick, Facebook, TikTok e a qualsiasi server RTMP contemporaneamente; registra le dirette, ricavane clip verticali e pubblicale su 12 social con un clic o via API. Tutto gira su un tuo computer o VPS, e i tuoi token restano lì.

- Licenza **AGPL-3.0-or-later** · Node.js 22+ e FFmpeg · solo 3 dipendenze npm · interfaccia in italiano
- English summary at the end of this file → [English](#english)

---

## Indice

- [Perché esiste](#perché-esiste)
- [Funzioni](#funzioni)
- [Confronto con Restream e Upload-Post](#confronto-con-restream-e-upload-post)
- [Avvio rapido](#avvio-rapido): [Windows](#windows) · [Linux](#linux) · [Docker](#docker)
- [Configurare OBS](#configurare-obs)
- [Collegare i social](#collegare-i-social)
- [Accesso da Internet: PUBLIC_URL, reverse proxy, tunnel](#accesso-da-internet-public_url-reverse-proxy-tunnel)
- [Porte](#porte)
- [Sicurezza e backup](#sicurezza-e-backup)
- [API](#api)
- [Architettura](#architettura) · [Struttura del progetto](#struttura-del-progetto) · [Test](#test)
- [Roadmap](#roadmap) · [Limitazioni note](#limitazioni-note) · [Contribuire](#contribuire) · [Licenza](#licenza)

---

## Perché esiste

Restream e Upload-Post sono ottimi servizi, ma costano: Restream Business parte da **$239 al mese** e Clips (+$59) o Upload & Stream (+$79) sono add-on a parte; Upload-Post va da 10 upload al mese gratis a **€378 al mese** per 225 profili. I piani di base, inoltre, limitano il numero di canali attivi contemporaneamente.

Il lavoro tecnico di fondo (ricopiare un flusso RTMP verso più server, chiamare le API ufficiali dei social) è alla portata di FFmpeg e di un piccolo server Node.js. LiberaCast lo mette insieme in un'unica dashboard, senza limiti artificiali, senza tracciamento e senza intermediari. Il prezzo da pagare: l'hardware, la banda in upload e un po' di configurazione iniziale (soprattutto per collegare i social).

Le scelte di progetto sono spiegate in [docs/DESIGN.md](docs/DESIGN.md).

**Stato (v0.1.0).** Il motore live è stato verificato in locale su Windows 11 con Node 26 e FFmpeg 9.1: ingest 1080p verso due piattaforme RTMP di prova (una in copia a 1080p, una ricodificata a 720p), registrazione in libreria, cronologia, chiave sbagliata rifiutata, anteprima live e destinazioni accese/spente dalla dashboard. Lo stesso scenario è automatizzato in `npm run selftest`. Provati su account reali il 28 novembre 2026: diretta da OBS verso Twitch, YouTube e Steam insieme; Storia Instagram pubblicata; video caricato su YouTube; video inviato come bozza a TikTok. Gli altri connettori non sono ancora stati provati su account reali: segnalaci cosa funziona e cosa no.

---

## Funzioni

### Live

- **Ingest RTMP** sulla porta 1935: in OBS (o in qualsiasi encoder RTMP) usi `rtmp://<host>:1935/live` più la chiave stream.
- **Destinazioni illimitate**, con preset per YouTube, Twitch, Kick, Facebook Live, Instagram Live, TikTok LIVE, X, LinkedIn Live, Steam, Rumble, Trovo, DLive, Owncast, PeerTube, più qualsiasi server **RTMP, RTMPS o SRT** personalizzato.
- **Un processo FFmpeg per destinazione**: se una piattaforma cade, le altre non se ne accorgono.
- **Qualità per destinazione**: *Originale* (copia senza ricodifica, CPU quasi a zero), *Ricodifica* con risoluzione, bitrate e fps propri, oppure *Verticale 9:16* con ritaglio centrale.
- **Accendi e spegni le destinazioni durante la diretta**, senza toccare le altre.
- **Riconnessione automatica** di ogni uscita, con attesa crescente fino a 30 secondi.
- **Protezione dalle disconnessioni**: se l'encoder cade, la sessione resta aperta per un periodo di grazia (30 s predefiniti, regolabile) e le uscite si riagganciano da sole quando il segnale torna.
- **Più ingest in contemporanea**, ognuno con chiave, destinazioni e impostazioni proprie (per esempio un canale gaming e uno per un cliente).
- **Registrazione automatica** di ogni diretta nella libreria (`.mkv` durante la diretta, poi `.mp4`).
- **Anteprima live** nella dashboard (HLS), con bitrate, codec e risoluzione dell'ingest e stato/bitrate di ogni destinazione.
- **Fotocamera del telefono come webcam (LiberaCast Cam)**: il telefono diventa una webcam per OBS e per lo Studio, via **Wi-Fi** (WebRTC, bassa latenza) o con il **cavo USB** (Android, tramite `adb`). Niente app da installare, fino a 4K, fotocamera frontale/posteriore, microfono, torcia e zoom comandabili dal PC, **sfondo rimosso o sfocato senza green screen** (qualsiasi GPU), nessuna filigrana. Vedi [la guida](#fotocamera-del-telefono-come-webcam).
- **Studio nel browser**: camera, condivisione schermo, microfono, quattro layout (camera, schermo, schermo + camera, affiancati), titolo e banner in sovrimpressione; uscita a 720p o 1080p. Nessun programma da installare.
- **Chat unificata**: Twitch (lettura anonima, senza chiavi) e YouTube (tramite l'account Google collegato, con risposta dalla dashboard). Si avvia da sola quando vai in diretta. **Overlay per OBS** su `/overlay/chat`.
- **Video programmati** (Upload & Stream): un video della libreria va in diretta da solo all'orario scelto su tutte le destinazioni dell'ingest, anche in loop e con **replica giornaliera o settimanale** (comodo per i `[REPLAY]` fissi).
- **Cronologia delle dirette**: durata, destinazioni raggiunte, errori e numero di interruzioni.

### Pubblicazione

- **Composer multi-post** verso 12 connettori, tutti tramite API ufficiali: YouTube, TikTok, Instagram, Pagine Facebook, Threads, X, LinkedIn, Bluesky, Mastodon, Telegram, Discord e un **Webhook** generico.
- **Testo e titolo per singolo account**, oltre a quelli globali; contatori di caratteri per piattaforma con accorciamento automatico.
- **Opzioni per piattaforma**: visibilità, categoria e tag di YouTube; pubblicazione diretta o bozza, privacy, commenti/duetti/stitch di TikTok; Reel o Storia su Instagram; Reel su Facebook; visibilità e pubblicazione come Pagina su LinkedIn; visibilità su Mastodon.
- **Primo commento** automatico su YouTube, Instagram, Facebook, Threads e X (ottimo per i link).
- **Quando pubblicare**: subito, a una data e ora, **in coda** nel prossimo slot libero (slot orari e fuso orario in Impostazioni) o come bozza.
- **Calendario** con post, dirette e video programmati.
- **Cronologia** con l'esito e il link per ogni piattaforma, e il pulsante **Riprova falliti** che ripete solo quelle andate male.
- **Profili** (brand o clienti) per raggruppare gli account, senza limiti.

### Contenuti

- **Libreria** con caricamenti (fino a 8 GB per file), registrazioni delle dirette e clip, con miniature e download.
- **Editor di clip**: scegli inizio e fine e il formato: *Originale*, *Verticale 9:16* (ritaglio centrale) o *Verticale con sfondo* (video intero su sfondo sfocato). I formati verticali escono in 1080×1920, pronti per Shorts, Reels e TikTok.
- **Dalla libreria al post** con un clic ("Pubblica").

### Automazione

- **API REST** con chiavi API: tutto ciò che fa la dashboard si può automatizzare.
- **`POST /api/v1/upload`** in stile Upload-Post: un'unica richiesta multipart con file, testo e `platforms[]`.
- **Eventi in tempo reale** (Server-Sent Events) su `/api/events`.
- **Connettore Webhook** con firma HMAC-SHA256 per n8n, Make, Zapier, Node-RED o codice tuo.

---

## Confronto con Restream e Upload-Post

Dati raccolti il 28 novembre 2026 dalle pagine pubbliche dei due servizi (prezzi e funzioni cambiano spesso: ricontrollali sui siti ufficiali). "—" = non osservato o fuori ambito; "n.d." = non verificato.

### Funzioni

| | Restream | Upload-Post | LiberaCast |
|---|---|---|---|
| Multistreaming | ~45+ piattaforme; canali attivi limitati dal piano | — | illimitato: 14 preset + qualsiasi RTMP/RTMPS/SRT |
| Protocolli di ingest | RTMP, RTMPS, SRT, WHIP (beta) | — | RTMP |
| Più sorgenti in contemporanea | Business Plus (su preventivo) | — | sì |
| Protezione dalle disconnessioni | Business Plus (su preventivo) | — | sì (periodo di grazia, senza immagine di riempimento) |
| Studio nel browser | sì | — | sì |
| Chat unificata | sì | — | Twitch + YouTube, con overlay per OBS |
| Registrazioni | sì | — | sì, automatiche in libreria |
| Clip | add-on $59/mese (250 clip) | API di editing FFmpeg | incluse (taglio, 9:16) |
| Upload & Stream | add-on $79/mese (libreria da 4 ore) | — | incluso, con loop e repliche |
| Pubblicazione multi-social | — | TikTok, Instagram, LinkedIn, YouTube, Facebook, X, Reddit, Threads, Pinterest, Bluesky, Discord, Telegram (+ WhatsApp, Google Business) | YouTube, TikTok, Instagram, Facebook, Threads, X, LinkedIn, Bluesky, Mastodon, Telegram, Discord, Webhook |
| Profili brand/clienti | — | da 1 a 225 secondo il piano | illimitati |
| Override per piattaforma, primo commento, coda a slot, calendario | — | sì | sì |
| API e automazioni | n.d. | API, n8n, Make, Zapier, Airtable, MCP | API REST, webhook per n8n/Make/Zapier |
| Analisi, inbox DM, white label | analisi | sì | no (codice aperto: puoi rinominarlo rispettando l'AGPL) |
| Tracciamento di terze parti | Segment, Intercom, Datadog RUM, pixel pubblicitari | n.d. | nessuno |
| Dove stanno i tuoi token | sui loro server | sui loro server | sul tuo server, cifrati |

### Costi

| | Restream | Upload-Post | LiberaCast |
|---|---|---|---|
| Piani | Business **$239/mese**; Business Plus su preventivo | Free (1 profilo, 10 upload/mese) · Basic €19 (5 profili) · Professional €42 (25) · Advanced €126 (75) · Business €378 (225) al mese | **€0** |
| Add-on | Webinar +$99 · Clips +$59 · Upload & Stream +$79 · Slack Live +$99 al mese | link su X +€18/mese | nessuno |
| Esempio | Business + Clips + Upload & Stream = **$377/mese** | 5 profili = **€19/mese** | **€0** |
| Cosa paghi davvero | l'abbonamento | l'abbonamento | computer o VPS, elettricità, banda in upload |

---

## Avvio rapido

**Requisiti:** Node.js **22 o superiore** e **FFmpeg** (con `ffprobe` e `libx264`, presenti nelle build comuni). Dopo l'avvio apri <http://localhost:8080>.

### Windows

**Il modo più semplice.**

1. Installa Node.js e FFmpeg da PowerShell o dal Prompt dei comandi, poi **chiudi e riapri** il terminale perché il PATH venga aggiornato:
   ```powershell
   winget install OpenJS.NodeJS.LTS
   winget install Gyan.FFmpeg
   ```
2. Scarica il progetto (ZIP dalla pagina del repository oppure `git clone`) ed estrailo.
3. Fai **doppio clic su `avvia-windows.cmd`**: controlla che Node sia installato, al primo avvio installa le dipendenze (`npm install --omit=dev`), apre <http://localhost:8080> nel browser e avvia il server. Per fermarlo chiudi la finestra.

**A mano**, dalla cartella del progetto:

```powershell
npm install
npm start
```

Al primo avvio Windows può chiedere di consentire a Node.js l'accesso alla rete: consentilo sulle reti private se OBS gira su un altro PC.

Se FFmpeg non viene trovato (in Impostazioni, accanto a "Percorso FFmpeg", compare "Rilevato: NON TROVATO"), indica il percorso completo di `ffmpeg.exe` in **Impostazioni → Percorso FFmpeg** oppure in `.env` con `FFMPEG_PATH` (vedi [.env.example](.env.example)).

**Avvio automatico in background.** Per tenere LiberaCast sempre acceso (post programmati, script che usano l'API) fallo partire da solo, senza finestre, a ogni accesso a Windows. Dalla cartella del progetto, in PowerShell o nel Prompt dei comandi, senza diritti di amministratore:

```powershell
# installa e avvia subito
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\windows-autostart.ps1 -Install
# ferma e rimuove
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\windows-autostart.ps1 -Uninstall
```

- Crea l'attività pianificata **LiberaCast** del tuo utente: parte all'accesso, viene riavviata se si chiude o va in crash (con un controllo ogni 5 minuti), non ha limiti di durata, gira anche a batteria e solo mentre sei connesso (nessuna password salvata).
- L'output del server viene aggiunto a `data\liberacast.log` (o nella cartella di `DATA_DIR`). Con `-Status` vedi se è in esecuzione, se la dashboard risponde e le ultime righe del registro.
- Dopo un aggiornamento, una modifica a `.env` o se sposti la cartella, riesegui `-Install`: riavvia LiberaCast con i file nuovi. Per fermarlo usa `-Uninstall`: se lo termini dall'Utilità di pianificazione riparte entro 5 minuti.
- Se LiberaCast è già aperto a mano (ad esempio con `avvia-windows.cmd`), l'avvio automatico aspetta e subentra appena lo chiudi.
- I post programmati partono solo se il PC è acceso: controlla che non vada in sospensione (Impostazioni → Sistema → Alimentazione).

### Linux

Esempio per Debian/Ubuntu:

```bash
sudo apt install ffmpeg
# Node.js 22+: pacchetti ufficiali da nodejs.org, NodeSource oppure "nvm install 22"
git clone https://github.com/callacatella-sketch/liberacast.git liberacast
cd liberacast
npm install --omit=dev
npm start
```

Per tenerlo sempre acceso puoi usare systemd (adatta utente, cartella e percorso di `node`, che trovi con `which node`):

```ini
# /etc/systemd/system/liberacast.service
[Unit]
Description=LiberaCast
After=network-online.target
Wants=network-online.target

[Service]
User=liberacast
WorkingDirectory=/opt/liberacast
ExecStart=/usr/bin/node src/server.js
Restart=on-failure

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl enable --now liberacast
journalctl -u liberacast -f
```

Su macOS dovrebbe bastare `brew install node ffmpeg` e poi gli stessi comandi, ma non è ancora stato provato.

### Docker

Serve Docker con Compose v2.24 o superiore.

```bash
git clone https://github.com/callacatella-sketch/liberacast.git liberacast
cd liberacast
mkdir -p data
sudo chown 1000:1000 data      # solo Linux: il container gira come utente non privilegiato (uid 1000)
cp .env.example .env           # facoltativo
docker compose up -d
docker compose logs -f
```

- L'immagine (`node:22-bookworm-slim`) include FFmpeg dai repository Debian.
- Tutti i dati stanno in `./data` sul tuo disco (montato in `/app/data`).
- Per aggiornare: `git pull && docker compose up -d --build`.
- Porte e percorsi interni sono fissati in `docker-compose.yml`; per cambiare le porte esterne modifica la sezione `ports` (es. `"9000:8080"`).
- Se sposti in Docker una cartella `data/` creata su Windows, svuota **Impostazioni → Percorso FFmpeg** se lì c'era un percorso Windows.

### Primo accesso

Alla prima apertura la dashboard chiede di **scegliere la password di amministrazione** (almeno 8 caratteri). Chi apre per primo la pagina la imposta: fallo subito, prima di rendere l'istanza raggiungibile da Internet. La password si cambia poi in **Impostazioni → Password**.

---

## Configurare OBS

1. In LiberaCast apri **Diretta e destinazioni** e copia **Server** e **Chiave stream** (inizia con `lc_`).
2. In OBS: **Impostazioni → Stream → Servizio: Personalizzato**.
   - **Server**: `rtmp://localhost:1935/live` se OBS gira sullo stesso PC, altrimenti `rtmp://<IP-del-server>:1935/live`.
   - **Chiave stream**: quella copiata dalla dashboard.
3. **Uscita**: in modalità *Originale* il tuo segnale arriva invariato a tutte le destinazioni, quindi scegli impostazioni che vanno bene ovunque: video H.264, audio AAC, **intervallo fotogrammi chiave 2 s**, bitrate costante (CBR) e non oltre circa 6000 kbps se trasmetti anche su Twitch. Se una piattaforma vuole una qualità diversa, imposta *Ricodifica* solo su quella destinazione.
4. In **Diretta e destinazioni → Aggiungi** scegli la piattaforma, incolla chiave (e URL, quando la piattaforma ne usa uno personale) e scegli la qualità in uscita. Ogni preset spiega dove trovare i dati.
5. Avvia lo streaming in OBS: la dashboard mostra LIVE, l'anteprima e lo stato di ogni destinazione.

Altri suggerimenti:

- **Chat in OBS**: in **Chat unificata** copia il link dell'overlay e aggiungilo in OBS come **Sorgente browser**. Il link contiene un token: se lo condividi per errore, rigeneralo.
- **Più ingest**: con **Nuovo ingest** ottieni una seconda chiave con destinazioni proprie, utilizzabile in contemporanea.
- **Disconnessioni**: il periodo di grazia si imposta per ogni ingest (0 = chiudi subito la diretta). Nello stesso pannello si attivano o disattivano registrazione e anteprima, e si rigenera la chiave.
- **Studio nel browser** al posto di OBS: funziona su **Chrome, Edge o Firefox**, da `http://localhost` o da un indirizzo **HTTPS** (i browser bloccano camera e schermo sulle pagine `http://` remote). Alcuni browser integrati in altre applicazioni bloccano l'accesso alla camera: in quel caso apri la dashboard in un browser normale. Per giochi o scene complesse OBS resta la scelta migliore.

---

## Fotocamera del telefono come webcam

LiberaCast Cam trasforma il telefono in una webcam, gratis, come fanno app a pagamento tipo DroidCam o Camo. Si attiva dalla pagina **Fotocamera telefono** della dashboard.

**Via Wi-Fi** (Android e iPhone): telefono e PC sulla stessa rete; inquadri il codice QR e il telefono apre la pagina della fotocamera nel browser. Il video arriva al PC con WebRTC, direttamente e con poca latenza. LiberaCast apre sulla rete locale una porta HTTPS (predefinita **8443**, `CAM_PORT`) che serve **solo** la pagina della fotocamera, protetta da un codice; la dashboard resta privata. Il certificato HTTPS è generato dal tuo LiberaCast: la prima volta il telefono avvisa che non è verificato, tocca **Avanzate → Procedi**.

**Via cavo USB** (Android, consigliato con un Wi-Fi lento): serve `adb`, lo strumento gratuito di Google (`winget install Google.PlatformTools` su Windows, `brew install android-platform-tools` su macOS, `sudo apt install adb` su Linux). Sul telefono attiva **Opzioni sviluppatore → Debug USB** e collega il cavo: LiberaCast apre da solo il tunnel (`adb reverse`) e con **Apri sul telefono** avvia la pagina della fotocamera. Il video viaggia nel cavo, senza Wi-Fi e senza avvisi di certificato.

**Modalità nativa USB** (Android, fino a 60 fps): dalla pagina, accanto al telefono collegato col cavo, premi **⚡ Modalità nativa**. LiberaCast copia sul telefono un piccolo programma (`vendor/liberacast-cam/liberacast-cam.jar`, sorgente in `android/cam-server`) e lo avvia con `adb`, come fa scrcpy: niente da installare, niente browser. Usa direttamente la fotocamera e il codificatore H.264 del telefono: meno ritardo, telefono meno caldo e, dove il sensore lo permette, 60 fps veri (sui telefoni che offrono ai programmi solo 30 fps «normali», LiberaCast usa la modalità ad alta velocità del sensore a 120 fps e ne invia 60: serve una stanza ben illuminata, perché ogni fotogramma riceve meno luce). La pagina nel browser del telefono cede la fotocamera e la riprende quando fermi la modalità nativa. OBS, dashboard e Studio la ricevono come sempre (decodifica WebCodecs).

**In OBS**: aggiungi una sorgente **Browser** con il link mostrato nella pagina (larghezza 1920, altezza 1080; spunta «Controlla l'audio tramite OBS» se usi il microfono del telefono). **Nello Studio**: scegli «📱 Telefono (LiberaCast Cam)» come camera.

**Sfondo rimosso (green screen senza green screen)**: nella pagina scegli «Sfondo: Rimosso» e il link per OBS mostra solo te, su sfondo trasparente (oppure «Sfocato», o un'immagine con `bg=image&bgimg=<indirizzo>`). Usa il modello open source MediaPipe Selfie Segmentation di Google e poi lavora tutto sulla scheda video del PC (WebGL2), con qualsiasi GPU, anche senza RTX: il contorno viene rifinito con un filtro bilaterale guidato dall'immagine a piena risoluzione (segue capelli e spalle invece dei «quadretti» della maschera) e stabilizzato nel tempo in base al movimento (niente tremolio quando sei fermo, nessuna scia quando ti muovi). Circa 5 ms per fotogramma su una GTX 1660 Ti; il telefono non fa lavoro in più. Con «Segui la persona» l'inquadratura si stringe da sola su di te. Con «Mezzo busto» ti inquadra dalla testa a metà petto, con il bordo inferiore sfumato.

**Qualità «Massima» (sperimentale)**: usa [Robust Video Matting](https://github.com/PeterL1n/RobustVideoMatting) (licenza GPL-3.0) con ONNX Runtime Web su WebGPU: invece di indovinare «persona sì/no» calcola la trasparenza pixel per pixel (capelli compresi) e, essendo ricorrente, è stabile da un fotogramma all'altro. LiberaCast scarica il modello la prima volta dalla pagina ufficiale (15 MB, più 7,5 MB della versione a mezza precisione per le schede video) e ne verifica l'impronta SHA-256. Parte con il motore veloce e passa a quello massimo solo se la scheda video regge (circa 30 ms per fotogramma su una GTX 1660 Ti). Il browser interno di OBS oggi non ha WebGPU: per questo, **con la modalità nativa USB la maschera la calcola LiberaCast stesso** (sotto).

**Ritaglio calcolato sul PC (modalità nativa USB)**: quando una sorgente con lo sfondo rimosso guarda un telefono in modalità nativa, LiberaCast decodifica il video con FFmpeg, lo raddrizza e calcola la maschera con Robust Video Matting sulla scheda video tramite ONNX Runtime e DirectML (qualsiasi scheda DirectX 12 su Windows: NVIDIA, AMD, Intel; sugli altri sistemi usa il processore). Ogni maschera viaggia con il numero del suo fotogramma e OBS li abbina uno a uno, quindi contorno e immagine coincidono anche nei movimenti veloci; Funziona dentro OBS senza WebGPU e non pesa sul browser. Il modello gira in un thread separato che sovrappone il lavoro del processore a quello della scheda video, in mezza precisione sulle schede DirectML: su una GTX 1660 Ti, anche con OBS aperto, **ogni fotogramma di un video a 60 fps ha la sua maschera** (circa 12 ms l'una, pronta circa 20 ms dopo il fotogramma); sui portatili con due schede video LiberaCast sceglie da sola la più veloce. Se la scheda video è occupata (un gioco pesante) e qualche fotogramma resta senza maschera, la sorgente fonde le due più vicine. I fotogrammi passano subito alla scheda video e aspettano lì la loro maschera. Sui capelli la sorgente stabilizza la maschera dove l'immagine è ferma e la segue subito dove c'è movimento: sulla clip di prova lo sfarfallio dei bordi fermi cala dell'80% senza alcun ritardo sui bordi in movimento. La sorgente per OBS si ricarica da sola quando LiberaCast viene aggiornato.

**Orizzontale da un telefono di lato**: i telefoni girano l'immagine con lo schermo e quasi sempre la rotazione automatica è spenta. Metti il telefono di lato e premi **Ruota** (sul telefono o dalla dashboard): LiberaCast gira l'immagine sul telefono prima di inviarla, e OBS riceve 1920×1080 dritto.

Dal PC puoi cambiare fotocamera, qualità (720p, 1080p, 4K) e fluidità (30/60 fps), accendere torcia e microfono, regolare lo zoom e oscurare lo schermo del telefono per risparmiare batteria. Tieni la pagina aperta sul telefono, collega il caricabatterie nelle dirette lunghe e attiva «Non disturbare».

## Collegare i social

Vai in **Account social → Collega una piattaforma**: ogni scheda contiene le istruzioni passo passo. I connettori usano solo le API ufficiali.

- **OAuth (YouTube, TikTok, X, LinkedIn)**: usi la **tua** app sviluppatore sulla piattaforma. In **Impostazioni → App OAuth** trovi l'**URL di reindirizzamento** da registrare nella console della piattaforma (`<PUBLIC_URL>/oauth/<provider>/callback`, per esempio `https://live.tuodominio.it/oauth/youtube/callback`); incolla Client ID e Client Secret, salva, poi collega l'account. Alcune piattaforme accettano `http://localhost` come reindirizzamento, altre (TikTok, per esempio) richiedono HTTPS: in quel caso serve un [URL pubblico](#accesso-da-internet-public_url-reverse-proxy-tunnel). Apri la dashboard **dallo stesso indirizzo** registrato come reindirizzamento, altrimenti al ritorno dalla piattaforma il browser non risulta autenticato.
- **Token o credenziali incollati** per tutti gli altri.

| Piattaforma | Collegamento | Cosa serve | Da sapere |
|---|---|---|---|
| YouTube | OAuth (app Google) | progetto Google Cloud con YouTube Data API v3 e client OAuth "Applicazione web" | solo video; con un'app Google non verificata vedrai un avviso al collegamento (massimo 100 utenti); abilita anche la chat YouTube |
| TikTok | OAuth (app TikTok) | app su developers.tiktok.com con Login Kit e Content Posting API | solo video; il pannello TikTok del composer segue le regole di TikTok (nickname dell'account, privacy da scegliere senza valore predefinito, commenti/Duetti/Stitch spenti finché non li attivi, contenuto commerciale, Music Usage Confirmation); finché TikTok non verifica la tua app la pubblicazione diretta funziona solo con account privato e visibilità "Solo io"; le automazioni via API inviano allora il video come **bozza** nell'app TikTok |
| X | OAuth 2.0 | progetto su developer.x.com, "User authentication" OAuth 2.0 come Web App (Confidential) | il piano gratuito dell'API ha limiti mensili di post; 280 caratteri |
| LinkedIn | OAuth | app su linkedin.com/developers con "Sign In with LinkedIn using OpenID Connect" e "Share on LinkedIn" | per le Pagine aziendali serve anche la Community Management API |
| Instagram | token | account professionale (Business o Creator), app Meta con `instagram_content_publish`, Instagram User ID e token a lunga durata | Reel e Storie si caricano direttamente; le **immagini** richiedono l'URL pubblico; non accetta post di solo testo |
| Facebook (Pagina) | token | ID della Pagina e Page Access Token con `pages_manage_posts` e `pages_read_engagement` | video, Reel, foto e testo |
| Threads | token | app Meta con accesso all'API Threads (`threads_basic`, `threads_content_publish`), User ID e token | **foto e video** richiedono l'URL pubblico |
| Bluesky | handle + password per app | una password per app creata nelle impostazioni (mai quella principale) | 300 caratteri; fino a 4 immagini o un video |
| Mastodon | istanza + token | app in Preferenze → Sviluppo con `write:statuses` e `write:media` | testo accorciato a 500 caratteri |
| Telegram | bot | bot creato con @BotFather, amministratore del canale | file fino a 50 MB |
| Discord | webhook | URL del webhook del canale | allegati fino a 10 MB |
| Webhook | URL (+ segreto) | l'endpoint di n8n, Make, Zapier o tuo | POST JSON con testo, opzioni e media; con un segreto l'header `X-LiberaCast-Signature` contiene l'HMAC-SHA256 del body; i link ai media ci sono solo con URL pubblico |

Alcuni token incollati scadono: se un post fallisce per un errore di autenticazione, rigenera il token e ricollega l'account (o usa **Verifica** nella pagina Account).

---

## Accesso da Internet: PUBLIC_URL, reverse proxy, tunnel

In locale non serve nulla. L'**URL pubblico** serve quando:

- una piattaforma OAuth richiede un reindirizzamento HTTPS, o vuoi collegare account da fuori casa;
- pubblichi **immagini su Instagram** o **foto/video su Threads**: le loro API scaricano il file dal tuo server tramite un link con token non indovinabile (`/m/<token>/<file>`);
- vuoi che il connettore Webhook riceva i link ai media.

Impostalo in **Impostazioni → Generale → URL pubblico** (consigliato) oppure con `PUBLIC_URL` nel `.env`, senza "/" finale. Gli indirizzi `localhost`, `127.0.0.1`, `10.x`, `192.168.x` e `.local` non vengono usati per i link ai media, perché le piattaforme non potrebbero raggiungerli.

### Reverse proxy con Caddy (HTTPS automatico)

```caddyfile
live.tuodominio.it {
	reverse_proxy 127.0.0.1:8080
}
```

Caddy ottiene il certificato da solo e gestisce senza configurazioni aggiuntive WebSocket (Studio), eventi in tempo reale e caricamenti grandi. Poi nel `.env`:

```ini
PUBLIC_URL=https://live.tuodominio.it
SECURE_COOKIES=1
# facoltativo: la porta 8080 resta accessibile solo da Caddy
HOST=127.0.0.1
```

Con Docker lascia `HOST` com'è e pubblica la porta solo in locale: `"127.0.0.1:8080:8080"` in `docker-compose.yml`.

Con nginx servono `proxy_buffering off` per `/api/events`, gli header di upgrade per `/ws/studio` e un `client_max_body_size` adeguato ai tuoi video.

**L'RTMP non passa dal proxy HTTP**: se OBS trasmette da fuori rete, apri o inoltra la porta TCP 1935 sul router o sul firewall del server.

### Tunnel Cloudflare (senza aprire porte)

Se non puoi aprire porte o non hai un IP pubblico, `cloudflared` espone la dashboard su HTTPS:

```bash
cloudflared tunnel --url http://localhost:8080
```

- I "quick tunnel" `*.trycloudflare.com` cambiano indirizzo a ogni avvio (rompendo gli URL di reindirizzamento OAuth) e non supportano i Server-Sent Events usati dalla dashboard: per un uso stabile crea un **tunnel con nome** sul tuo dominio.
- Il tunnel trasporta HTTP, non RTMP: tieni OBS sulla stessa rete locale (`rtmp://<IP-locale>:1935/live`).
- Il piano gratuito Cloudflare limita le singole richieste a 100 MB: carica i video grandi dalla rete locale.
- Con il tunnel attivo imposta `SECURE_COOKIES=1` e usa sempre l'indirizzo HTTPS.

---

## Porte

| Porta | Protocollo | Uso | Variabile |
|---|---|---|---|
| 8080 | HTTP (TCP) | dashboard, API REST, eventi in tempo reale, WebSocket dello Studio, overlay chat, link pubblici ai media | `PORT` |
| 1935 | RTMP (TCP) | ingest da OBS e altri encoder | `RTMP_PORT` |

`HOST` limita l'interfaccia del server HTTP; l'ingest RTMP ascolta sempre su tutte le interfacce, ma accetta solo chiavi valide.

---

## Sicurezza e backup

- **Password**: un solo amministratore per istanza; password salvata con scrypt. Dopo 5 tentativi sbagliati lo stesso IP deve attendere un minuto.
- **Sessione**: cookie `HttpOnly`, `SameSite=Lax`, valido 30 giorni. Dietro HTTPS imposta `SECURE_COOKIES=1`.
- **Chiavi API**: create in **API e automazioni**, mostrate **una sola volta**, salvate solo come hash SHA-256, revocabili in qualsiasi momento. Una chiave ha **gli stessi poteri dell'amministratore**: una per ogni integrazione, così puoi revocarle singolarmente.
- **Segreti cifrati**: chiavi stream (ingest e destinazioni), token OAuth, client secret e credenziali incollate sono cifrati con **AES-256-GCM** dentro `data/db.json`. La chiave deriva da `APP_SECRET` oppure, se non lo imposti, è generata a caso in `data/.secret`.
- **Ingest**: le chiavi sbagliate vengono rifiutate e il flusso grezzo può essere letto solo dalla macchina stessa. Se una chiave finisce in un video o in uno screenshot, **rigenerala** dalla dashboard.
- **Accessibili senza login**: solo la pagina di accesso, i link ai media con token (`/m/<token>/<file>`: chi ha il link può scaricare quel file) e l'overlay chat con il suo token (solo i messaggi della chat, token rigenerabile). Tutto il resto richiede la sessione o una chiave API.
- **Nessun tracciamento**: l'unica risorsa esterna caricata dalla dashboard è `hls.js` da cdn.jsdelivr.net per l'anteprima live.

**Backup.** Copia l'intera cartella `data/`:

| Percorso | Contenuto |
|---|---|
| `data/db.json` | impostazioni, account, destinazioni, post, cronologia (segreti cifrati) |
| `data/.secret` | chiave di cifratura (se non usi `APP_SECRET`) |
| `data/media/` | caricamenti, registrazioni, clip, miniature |
| `data/hls/`, `data/tmp/` | file temporanei, non serve salvarli |

Senza `data/.secret` (o senza lo stesso `APP_SECRET`) i segreti salvati **non sono recuperabili**: dovresti ricollegare account e destinazioni. Al contrario, un backup che contiene sia `db.json` sia `.secret` permette di leggere i tuoi token: conservalo in un posto privato e non allegare mai `db.json` alle segnalazioni di bug.

---

## API

Autenticazione con l'header `Authorization: Bearer <chiave>` (accettato anche `Apikey <chiave>`). Crea la chiave in **API e automazioni**, dove trovi anche questi esempi già compilati con il tuo indirizzo. Gli esempi sono per bash; su Windows usa Git Bash o WSL, oppure adatta le virgolette per `curl.exe`.

### Carica e pubblica in una richiesta (stile Upload-Post)

```bash
curl -X POST http://localhost:8080/api/v1/upload \
  -H "Authorization: Bearer $LIBERACAST_API_KEY" \
  -F "file=@/percorso/video.mp4" \
  -F "title=Il mio video" \
  -F "caption=Nuovo devlog! #indiedev" \
  -F "platforms[]=youtube" -F "platforms[]=tiktok" -F "platforms[]=bluesky" \
  -F "profile=Principale" \
  -F 'options={"youtube":{"privacy":"unlisted"},"tiktok":{"mode":"draft"}}' \
  -F "scheduled_at=2026-12-01T18:00:00+01:00"
```

| Campo | Significato |
|---|---|
| `file` | uno o più file (ripeti il campo) |
| `title`, `caption` (o `description`) | titolo e testo |
| `first_comment` | primo commento |
| `platforms[]` | piattaforme: `youtube`, `tiktok`, `instagram`, `facebook`, `threads`, `x`, `linkedin`, `bluesky`, `mastodon`, `telegram`, `discord`, `webhook` |
| `profile` | nome o ID del profilo; **senza profilo vengono usati tutti gli account collegati di quelle piattaforme** |
| `accounts[]` | in alternativa (o in aggiunta) ID di account specifici |
| `options` | JSON con le opzioni per piattaforma |
| `scheduled_at` | data ISO 8601; oppure `queue=true` per il prossimo slot della coda; senza nessuno dei due pubblica subito |

La risposta è il post creato: lo stato per piattaforma è in `targets[]` e si segue con `GET /api/posts/<id>`.

Sono accettati anche i nomi di campo di Upload-Post (`video`, `user`, `platform[]`, `<piattaforma>_title`, `<piattaforma>_description`, `privacyStatus` e `categoryId` per YouTube, `media_type` per Instagram, `scheduled_date`, header `Idempotency-Key`); lo stato si legge con `GET /api/uploadposts/status?request_id=<id>`.

**TikTok** segue le regole di TikTok: senza `privacy_level` (`PUBLIC_TO_EVERYONE`, `MUTUAL_FOLLOW_FRIENDS`, `FOLLOWER_OF_CREATOR`, `SELF_ONLY`) il video va nelle bozze dell'app TikTok invece di essere pubblicato; commenti, Duetti e Stitch restano spenti se non li attivi esplicitamente con `disable_comment=false`, `disable_duet=false`, `disable_stitch=false`; i contenuti commerciali si dichiarano con `brand_organic_toggle=true` (il tuo brand) o `brand_content_toggle=true` (contenuto brandizzato, non compatibile con `SELF_ONLY`).

### Post in JSON (media già in libreria)

```bash
curl -X POST http://localhost:8080/api/posts \
  -H "Authorization: Bearer $LIBERACAST_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "caption": "Testo per tutti",
    "mediaIds": ["ID_MEDIA"],
    "targets": [
      { "accountId": "ID_ACCOUNT_X", "caption": "Versione corta per X" },
      { "accountId": "ID_ACCOUNT_YOUTUBE", "title": "Titolo YouTube", "options": { "privacy": "public" } }
    ],
    "firstComment": "Link nel primo commento",
    "queue": true
  }'
```

Al posto di `"queue": true` puoi usare `"scheduledAt": "<ISO 8601>"` o `"draft": true`. Gli ID degli account sono in `GET /api/accounts`, quelli dei media in `GET /api/media`.

### Controllo della diretta

```bash
# Stato delle dirette e delle destinazioni
curl -H "Authorization: Bearer $LIBERACAST_API_KEY" http://localhost:8080/api/live

# Spegnere (o riaccendere) una destinazione durante la diretta
curl -X PATCH http://localhost:8080/api/destinations/ID_DESTINAZIONE \
  -H "Authorization: Bearer $LIBERACAST_API_KEY" -H "Content-Type: application/json" \
  -d '{"enabled":false}'

# Mandare in onda un video della libreria ogni giorno alle 18 (repeat: none | daily | weekly)
curl -X POST http://localhost:8080/api/vod \
  -H "Authorization: Bearer $LIBERACAST_API_KEY" -H "Content-Type: application/json" \
  -d '{"mediaId":"ID_VIDEO","streamId":"ID_STREAM","title":"[REPLAY] Dev stream","startAt":"2026-12-01T18:00:00+01:00","repeat":"daily"}'

# Eventi in tempo reale (stato live, avanzamento post, chat, registro)
curl -N -H "Authorization: Bearer $LIBERACAST_API_KEY" http://localhost:8080/api/events
```

### Endpoint principali

| Metodo | Percorso | Uso |
|---|---|---|
| GET | `/api/live` | stato di ingest e destinazioni |
| GET, POST, PATCH, DELETE | `/api/streams[/:id]` | ingest (chiave, registrazione, anteprima, periodo di grazia) |
| GET, POST, PATCH, DELETE | `/api/destinations[/:id]` | destinazioni live |
| GET | `/api/history/streams` | cronologia delle dirette |
| GET, POST, DELETE | `/api/vod[/:id]` | video programmati; `POST /api/vod/:id/cancel` per annullare |
| GET | `/api/media` · POST `/api/media/upload` | libreria e caricamenti (multipart) |
| POST | `/api/media/:id/clip` | clip: `start`, `end`, `mode` = `original` \| `crop916` \| `blur916` |
| GET | `/api/accounts` · `/api/profiles` · `/api/providers` | account, profili, connettori disponibili |
| GET, POST, PATCH, DELETE | `/api/posts[/:id]` | post; `POST /api/posts/:id/publish` ripete quelli falliti |
| POST | `/api/v1/upload` | upload multipart + pubblicazione |
| GET | `/api/queue/next` | prossimo slot libero della coda |
| GET | `/api/stats` | statistiche della panoramica |
| GET | `/api/events` | Server-Sent Events |

---

## Architettura

```text
  OBS / encoder ──RTMP──┐
  Studio (browser) ─WS──┤        LiberaCast: un solo processo Node.js
  Video programmati ────┤
                        ▼
              ingest RTMP :1935  (node-media-server)  rtmp://…/live/<chiave>
                        │   (il flusso grezzo è leggibile solo in locale)
                        ├──▶ ffmpeg ──▶ YouTube         ┐
                        ├──▶ ffmpeg ──▶ Twitch          │ un processo per destinazione:
                        ├──▶ ffmpeg ──▶ TikTok (9:16)   │ copia o ricodifica, riconnessione propria
                        ├──▶ ffmpeg ──▶ …               ┘
                        ├──▶ ffmpeg registratore ──▶ data/media (.mkv → .mp4) ──▶ libreria / clip
                        └──▶ ffmpeg anteprima ─────▶ data/hls ──▶ dashboard

  HTTP :8080 ── dashboard (SPA vanilla) · API REST + chiavi · SSE /api/events · overlay /overlay/chat
            └── motore post ──▶ provider (YouTube, TikTok, Instagram, …) ──▶ API ufficiali
  Chat ──────── Twitch IRC (anonimo) + YouTube Live Chat API ──▶ SSE ──▶ dashboard e overlay OBS
  Dati ──────── data/db.json (segreti cifrati AES-256-GCM) · data/.secret · data/media/
```

Perché un processo FFmpeg per destinazione, un database JSON e le app OAuth del proprietario: vedi [docs/DESIGN.md](docs/DESIGN.md).

---

## Struttura del progetto

```text
liberacast/
├── src/
│   ├── server.js          avvio, autenticazione, server HTTP e WebSocket
│   ├── routes.js          API REST e rotte OAuth
│   ├── config.js          variabili d'ambiente e file .env
│   ├── db.js              database JSON (data/db.json)
│   ├── security.js        password, sessioni firmate, cifratura AES-256-GCM
│   ├── http.js            router, JSON, cookie, file con Range, upload multipart
│   ├── events.js          eventi in tempo reale (SSE) e registro
│   ├── chat.js            chat unificata Twitch + YouTube
│   ├── media/
│   │   ├── live.js        ingest, relay FFmpeg, registrazione, anteprima, riconnessioni
│   │   ├── platforms.js   preset delle destinazioni live
│   │   ├── ffmpeg.js      gestione dei processi FFmpeg, ffprobe, miniature
│   │   ├── library.js     libreria media, registrazioni, clip
│   │   ├── studio.js      Studio nel browser: WebSocket → FFmpeg → ingest
│   │   └── vod.js         video programmati (Upload & Stream)
│   └── social/
│       ├── index.js       connettori, account, pubblicazione, coda
│       ├── oauth.js       OAuth2 + PKCE con le tue app sviluppatore
│       ├── util.js        helper condivisi dai connettori
│       └── providers/     un file per piattaforma (12)
│   └── cam/               LiberaCast Cam: hub WebRTC/USB, porta HTTPS locale, certificato, adb
├── public/                dashboard in JavaScript vanilla, nessuna build
│   ├── index.html · css/app.css · js/app.js · js/core.js · js/pages/*.js
│   ├── overlay-chat.html  overlay della chat per OBS
│   └── cam/               pagina del telefono, sorgente per OBS (view.html), client condiviso
├── scripts/selftest.mjs   test end-to-end del motore live
├── docs/DESIGN.md         scelte di progetto
├── avvia-windows.cmd      avvio con doppio clic su Windows
├── Dockerfile · docker-compose.yml · .env.example
└── data/                  creata al primo avvio, esclusa da git
```

---

## Test

```bash
npm run selftest
```

Avvia un'istanza usa e getta (porte 18080 e 19350, cartella dati temporanea), due finte piattaforme RTMP e un segnale di prova 1080p, poi verifica: chiave sbagliata rifiutata, entrambe le destinazioni in onda, 1080p in copia sulla prima e 720p ricodificato sulla seconda, registrazione in libreria e cronologia della sessione. Se `ffmpeg` non è nel PATH imposta prima la variabile d'ambiente `FFMPEG_PATH`. Non tocca la tua cartella `data/` e non contatta piattaforme reali.

---

## Roadmap

Cose che mancano e che vorremmo fare, senza date promesse:

- Ingest **SRT** e **WHIP** (oggi solo RTMP in ingresso).
- Più piattaforme nella chat unificata (**Kick** per prima) e risposta anche su Twitch.
- Connettori **Pinterest** e **Reddit**.
- **Statistiche** lette dalle piattaforme (visualizzazioni, spettatori).
- Interfaccia in **inglese** (i18n).
- **Team multiutente** con ruoli.
- Protezione dalle disconnessioni con **immagine di riempimento** (slate), per non far cadere la connessione verso le piattaforme.
- Test dei connettori social su account reali.

---

## Limitazioni note

- **Revisioni delle app**: con le app sviluppatore non verificate TikTok permette la pubblicazione diretta solo con account privato e visibilità "Solo io" finché non superi la sua revisione (le automazioni intanto inviano bozze), e Google mostra un avviso al collegamento; il piano gratuito dell'API X ha limiti mensili; per le Pagine LinkedIn serve la Community Management API.
- **Connettori non ancora collaudati** su account reali: aspettati qualche errore, e segnalalo.
- **URL pubblico obbligatorio** per le immagini su Instagram e per foto e video su Threads.
- **Banda e CPU sono tue**: ogni destinazione esce dal tuo server (tre destinazioni a 6 Mbit/s ≈ 18 Mbit/s in upload) e ogni destinazione ricodificata occupa CPU. Per molte destinazioni da una connessione domestica conviene un VPS.
- **Protezione dalle disconnessioni** senza immagine di riempimento: la sessione resta aperta e le uscite ripartono da sole, ma le piattaforme vedono un'interruzione.
- **Chat**: Twitch in sola lettura; si risponde solo su YouTube.
- **Limiti degli allegati**: Discord 10 MB, bot Telegram 50 MB.
- **Studio**: richiede HTTPS o localhost e Chrome, Edge o Firefox; latenza e qualità dipendono dall'encoder del browser.
- **Un solo amministratore**, un solo processo, database in un file JSON: pensato per un creator o un piccolo team, non per centinaia di utenti.
- **Interfaccia solo in italiano** per ora.
- L'anteprima live carica `hls.js` da cdn.jsdelivr.net: senza Internet sul PC della dashboard l'anteprima non si vede (Safari usa il lettore HLS integrato).

---

## Contribuire

Segnalazioni, test su account reali, traduzioni e pull request sono benvenuti. Leggi [CONTRIBUTING.md](CONTRIBUTING.md): spiega i principi del progetto, come lanciare il selftest, come aggiungere un connettore social e come aggiungere un preset di piattaforma live.

## Licenza

[GNU Affero General Public License v3.0 o successiva](LICENSE) (AGPL-3.0-or-later). Puoi usare, modificare e ridistribuire LiberaCast liberamente; se offri una versione modificata come servizio in rete, devi rendere disponibile il codice sorgente delle tue modifiche ai suoi utenti.

---

## English

**LiberaCast** is a free, self-hosted, open-source (AGPL-3.0-or-later) alternative to Restream (multistreaming) and Upload-Post (multi-platform posting), built for creators who cannot afford those subscriptions. It runs on Node.js 22+ and FFmpeg with only three npm dependencies. The dashboard UI is currently in Italian; an English UI is on the roadmap.

**What it does**

- **Live**: RTMP ingest on port 1935 (OBS → `rtmp://host:1935/live` + stream key); unlimited destinations (YouTube, Twitch, Kick, Facebook, Instagram, TikTok LIVE, X, LinkedIn, Steam, Rumble, Trovo, DLive, Owncast, PeerTube, any RTMP/RTMPS/SRT); one FFmpeg process per destination, either stream copy (near-zero CPU) or per-destination transcode, including vertical 9:16; toggle destinations while live; auto-reconnect with backoff; a disconnect grace period; multiple simultaneous ingests; automatic recording to the library; HLS live preview; a browser Studio (camera, screen, mic, banners); LiberaCast Cam to use a phone as a webcam over Wi-Fi (WebRTC) or USB (adb), up to 4K, no app and no watermark; unified Twitch + YouTube chat with an OBS overlay; scheduled VOD-to-live with loop and daily/weekly repeat.
- **Publishing**: one composer for 12 connectors using official APIs (YouTube, TikTok, Instagram, Facebook Pages, Threads, X, LinkedIn, Bluesky, Mastodon, Telegram, Discord, generic Webhook); per-account caption/title overrides and options; first comment; scheduling, timezone-aware queue slots, calendar; history with per-platform results and retry; profiles for brands or clients.
- **Content**: media library with recordings and a clip editor (cut, 9:16 crop or blurred-background vertical).
- **Automation**: REST API with API keys, an Upload-Post-style `POST /api/v1/upload` endpoint (multipart, `platforms[]`), Server-Sent Events, and HMAC-signed webhooks for n8n/Make/Zapier.

**Quick start**

- Windows: `winget install OpenJS.NodeJS.LTS` and `winget install Gyan.FFmpeg`, then double-click `avvia-windows.cmd` (or run `npm install && npm start`).
- Windows autostart (hidden, at every logon, restarted if it stops, output appended to `data\liberacast.log`): `powershell -NoProfile -ExecutionPolicy Bypass -File scripts\windows-autostart.ps1 -Install` (`-Status` to check, `-Uninstall` to stop and remove).
- Linux: install FFmpeg and Node.js 22+, then `npm install --omit=dev && npm start`.
- Docker: `mkdir -p data` (on Linux also `sudo chown 1000:1000 data`), then `docker compose up -d`.
- Open <http://localhost:8080> and choose the admin password on first run.

**Good to know**

- YouTube, TikTok, X and LinkedIn connect through **your own** developer apps (redirect URI: `PUBLIC_URL/oauth/<provider>/callback`); the other connectors use pasted tokens or credentials. Tokens never leave your server and are stored encrypted (AES-256-GCM).
- Unverified apps have platform restrictions: until TikTok audits your app, Direct Post works only for private TikTok accounts with "Only me" visibility (API automations then send the video to the TikTok inbox as a draft), and the free X API tier has monthly limits.
- Instagram images and Threads media require a publicly reachable `PUBLIC_URL`.
- The live engine is covered by `npm run selftest`. Tested on real accounts: OBS → Twitch + YouTube + Steam, Instagram Story, YouTube upload, TikTok draft; the other connectors are not yet tested on real accounts.
- Every destination uses your own upload bandwidth.

See [CONTRIBUTING.md](CONTRIBUTING.md) to add connectors or live presets, and [docs/DESIGN.md](docs/DESIGN.md) (Italian) for the design decisions.

Website: <https://callacatella-sketch.github.io/liberacast-site/> · Privacy: <https://callacatella-sketch.github.io/liberacast-site/privacy.html>
