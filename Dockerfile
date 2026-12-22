# Dominó Clássico — servidor online compartilhado (celular + PC + iPhone)
# Build a partir da RAIZ do projeto:  docker build -t domino-classico .
# É este o Dockerfile que está no GitHub do Rafael (repo Domino-Classico)
# e que o Railway usa no deploy automático. NÃO adicionar VOLUME (o
# Railway rejeita), nem HEALTHCHECK, nem "USER node": o volume montado
# em /dados exige root para o servidor conseguir escrever nele.
# A porta de verdade vem da variável PORT que o Railway injeta (porta
# alvo 8080 no domínio); o ENV PORT abaixo é só o padrão local.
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
EXPOSE 3000
CMD ["node", "servidor/servidor.js"]
