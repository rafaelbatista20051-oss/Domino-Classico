# Dominó Clássico — servidor online compartilhado (celular + PC + iPhone)
# Build a partir da RAIZ do projeto:  docker build -t domino-classico .
FROM node:24-alpine
WORKDIR /app
ENV NODE_ENV=production
ENV DATA_DIR=/dados
ENV PORT=3000
COPY servidor/package.json servidor/package-lock.json ./servidor/
RUN cd servidor && npm ci --omit=dev
COPY servidor/servidor.js ./servidor/
COPY web ./web
RUN mkdir -p /dados/fotos && chown -R node:node /dados /app
USER node
VOLUME ["/dados"]
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
  CMD wget -qO- http://127.0.0.1:${PORT}/saude || exit 1
CMD ["node", "servidor/servidor.js"]
