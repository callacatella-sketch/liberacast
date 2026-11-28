# Scelte di progetto

Perché LiberaCast è fatto così.


## 1 Un processo FFmpeg per ogni destinazione

L'ingest RTMP è gestito da `node-media-server`; ogni destinazione è un processo FFmpeg indipendente che legge il flusso dall'ingest locale (`rtmp://127.0.0.1:1935/live/<chiave>`) e lo spinge verso la piattaforma. Anche registrazione e anteprima HLS sono processi separati dello stesso tipo.

Perché non un solo FFmpeg con il muxer `tee`:

- **Isolamento.** Se una piattaforma rifiuta la chiave o cade, muore solo il suo processo; le altre uscite non se ne accorgono. Con un processo unico, l'errore di un'uscita può fermare tutte le altre, o va ignorato senza poterla riconnettere.
- **Riconnessione indipendente.** Ogni uscita riparte da sola con backoff esponenziale (2, 4, 8, 16, poi 30 secondi); il contatore si azzera dopo un minuto di trasmissione stabile.
- **Qualità diversa per destinazione.** In modalità *copia* FFmpeg non decodifica nulla (CPU quasi a zero); se serve, una singola destinazione può essere ricodificata (libx264 `veryfast`/`zerolatency`) con risoluzione, bitrate e fps propri, o ritagliata in 9:16, senza pesare sulle altre.
- **Modifiche a caldo.** Accendere, spegnere o modificare una destinazione durante la diretta riavvia solo quel processo.
- **Telemetria semplice.** Stato e bitrate di ogni uscita arrivano da `-progress pipe:1` del suo processo.

Costi accettati: ogni processo apre una propria connessione all'ingest locale (sul loopback, trascurabile) e occupa un po' di memoria. Il costo vero è un altro e vale per qualsiasi multistream self-hosted: **ogni destinazione consuma la tua banda in upload**. Tre destinazioni a 6 Mbit/s richiedono circa 18 Mbit/s in uscita dal server; per molte destinazioni da una connessione domestica conviene un VPS.

Sicurezza: l'ingest accetta solo chiavi valide e rifiuta la riproduzione del flusso grezzo a chiunque non sia sulla macchina stessa, quindi solo i processi di LiberaCast possono leggerlo.

## 2 Database in un file JSON

Tutti i dati stanno in `data/db.json`, gestito da un piccolo store in `src/db.js` (`list`, `get`, `find`, `insert`, `update`, `remove`).

- **Zero dipendenze native.** Driver come `better-sqlite3` richiedono binari precompilati o un compilatore, il primo ostacolo per chi installa su Windows. Il modulo integrato `node:sqlite` non è ancora stabile in tutte le versioni di Node supportate.
- **La scala è piccola.** Un'istanza personale gestisce al massimo migliaia di record (destinazioni, post, media, sessioni): tenerli in memoria e riscriverli è immediato.
- **Scritture sicure.** I salvataggi sono raggruppati (150 ms) e atomici: si scrive un file temporaneo e lo si rinomina, così un crash non lascia un JSON a metà. Alla chiusura (SIGINT/SIGTERM) i dati vengono scritti subito.
- **Backup banale e dati leggibili.** Si copia la cartella `data/`. I campi sensibili sono cifrati uno per uno (`enc:v1:…`, AES-256-GCM), quindi il file si può ispezionare senza esporre segreti.

Limiti noti: un solo processo per volta (niente scalabilità orizzontale), il file viene riscritto per intero a ogni salvataggio, la cronologia cresce senza potatura. L'interfaccia dello store è volutamente minima, così potrà passare a SQLite senza toccare il resto del codice quando servirà.

## 3 OAuth con le app del proprietario dell'istanza

YouTube, TikTok, X e LinkedIn si collegano via OAuth usando **l'app sviluppatore che tu registri** sulla piattaforma (Client ID e Client Secret in Impostazioni → App OAuth; URL di reindirizzamento `PUBLIC_URL/oauth/<provider>/callback`). Instagram, Facebook, Threads, Bluesky, Mastodon, Telegram e Discord usano token o credenziali incollati.

Perché:

- **Nessun intermediario.** I token passano direttamente dalla piattaforma al tuo server e restano cifrati lì. Un SaaS come Upload-Post, per funzionare, deve custodire i token di tutti i suoi clienti.
- **Un progetto open source non può distribuire un client secret.** Un'app condivisa da migliaia di istanze diventerebbe un unico punto di rottura: quote API condivise, revisioni a carico di chi mantiene il progetto, revoca di un'app che lascerebbe tutti senza servizio.
- **Quote tue.** Ogni istanza consuma le quote API del proprio progetto sviluppatore.
- **Token incollati per Meta & co.** Per pubblicare sui *propri* account Meta basta un token generato dal proprio account sviluppatore (per esempio con Graph API Explorer), senza costruire un flusso OAuth che richiederebbe la revisione dell'app. Bluesky usa una password per app, Mastodon un token dell'istanza, Telegram un bot, Discord un webhook.

Il prezzo da pagare è la **configurazione iniziale** e i **limiti delle app non verificate**, che la dashboard spiega nelle schede di aiuto:

- TikTok: finché l'app non supera l'audit, i post diretti sono visibili solo a te (SELF_ONLY); in alternativa la modalità "Bozza" invia il video all'inbox dell'app TikTok.
- YouTube: i progetti Google non verificati caricano i video come privati finché non superi l'audit dell'API.
- X: il piano gratuito dell'API ha limiti mensili di post.
- LinkedIn: per le Pagine aziendali serve anche la Community Management API.
- Instagram (immagini) e Threads (foto e video) scaricano i file dal tuo server, quindi l'istanza deve essere raggiungibile da Internet; i Reel di Instagram usano invece l'upload resumable e funzionano anche senza URL pubblico.

## 4 Altre scelte

- **Server-Sent Events** per tutto il tempo reale della dashboard (stato della diretta, avanzamento dei post, chat, registro): sono unidirezionali, si riconnettono da soli e passano bene attraverso i proxy. Il **WebSocket** è usato solo dove serve un flusso binario verso il server: lo Studio.
- **Studio senza WebRTC.** Il browser compone camera, schermo e grafiche su un `<canvas>`, li registra con `MediaRecorder` (WebM) e li invia via WebSocket; FFmpeg li codifica in H.264/AAC e li pubblica nell'ingest locale. Niente STUN/TURN e lo stesso percorso di OBS, al prezzo di una latenza maggiore e di una qualità che dipende dall'encoder del browser.
- **Upload & Stream dentro l'ingest.** Il video programmato viene pubblicato nell'ingest locale come farebbe OBS (con `-re`, in copia se è già H.264 + AAC/MP3, altrimenti ricodificato), così eredita destinazioni, registrazione e anteprima. Le repliche ricorrenti (`repeat`: giornaliera o settimanale) creano la programmazione successiva quando quella in corso finisce.
- **Registrazione in `.mkv`, poi `.mp4`.** Il Matroska sopravvive a un'interruzione brusca; a fine diretta viene convertito senza ricodifica in `.mp4` con `faststart`, pronto per il web e per i social.
- **Anteprima HLS in copia**: nessun costo di CPU aggiuntivo.
- **Dashboard in JavaScript vanilla, senza build**: chiunque può modificarla con un editor di testo.
- **Interfaccia in italiano**: il pubblico iniziale è italiano; l'inglese è in roadmap.
