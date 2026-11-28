# LiberaCast — immagine Docker
#   docker compose up -d        (vedi docker-compose.yml)
#   oppure: docker build -t liberacast . && docker run -p 8080:8080 -p 1935:1935 -v ./data:/app/data liberacast
FROM node:22-bookworm-slim

# FFmpeg dai repository Debian (include libx264 e AAC). ca-certificates serve per le uscite RTMPS.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg ca-certificates \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app
ENV NODE_ENV=production

# Dipendenze prima del codice, così la cache dei layer sopravvive alle modifiche ai sorgenti.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY src ./src
COPY public ./public

# Gira come utente non privilegiato "node" (uid 1000, già presente nell'immagine ufficiale).
RUN mkdir -p /app/data && chown -R node:node /app/data
USER node

# 8080 = dashboard, API, overlay, link pubblici ai media · 1935 = ingest RTMP (OBS)
EXPOSE 8080 1935

# Database, chiave di cifratura (.secret), libreria media e registrazioni.
VOLUME /app/data

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/api/auth/status').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"

CMD ["node", "src/server.js"]
