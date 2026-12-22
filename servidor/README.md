# Servidor online do Dominó Clássico — um só para todo mundo

Este é o servidor que o Rafael pediu: **quem joga pelo celular entra
na mesma sala de quem joga pelo PC** (e iPhone/PWA), todos com o
mesmo cadastro, foto, perfil e ranking. É um servidor único — não
existe "online do celular" e "online do PC" separados.

## O que ele faz

- **Cadastro e login** com senha guardada só em hash (scrypt) e
  sessão por token (guardado como hash, validade de 90 dias).
- **Foto do jogador**: upload até 2 MB, só JPEG/PNG/WebP de verdade
  (confere o conteúdo), metadados EXIF/localização removidos,
  foto antiga apagada ao trocar e junto na exclusão da conta.
- **Perfil** com partidas, vitórias, derrotas, lambretas, bordas
  colecionadas e histórico de temporadas.
- **Ranking com divisões estilo LP** (Bronze 3 → … → Mestre 1, cada
  divisão de 0 a 100 pontos; vitória +25, lambreta +35, derrota −15),
  aba Melhores do Mestre, ranking geral, filtro por elo e sua posição.
- **Temporadas de 6 meses**: no fim, cada jogador recebe para sempre
  a borda do elo final (divisão final registrada), o elo reseta e as
  5 primeiras partidas são de colocação (base de 30% dos pontos
  finais; +40/+55/−15). Estatísticas gerais nunca resetam.
- **Procurar partida (fila)**: botão grande no jogo; o servidor
  junta 4 jogadores e a partida começa sozinha, sem código, com
  **duplas equilibradas pelos pontos** (1º+4º contra 2º+3º). A
  tela de procura mostra 1/4, 2/4…, tempo de espera e cancelar;
  quem cancela ou cai sai da fila sem travar os outros. **Regra
  de elo:** só cai junto quem está no mesmo elo ou no vizinho
  (Bronze com Bronze/Prata, Prata com Bronze/Prata/Ouro, Ouro com
  Prata/Ouro/Platina, Platina com Ouro/Platina/Diamante, Diamante
  com Platina/Diamante/Mestre, Mestre com Diamante/Mestre); sem
  gente compatível, continua esperando. Sala por código com
  amigos não tem restrição de elo. A partida
  **só forma com 4 humanos**: se demorar, espera até juntar os 4
  ou cancelar — **nada de computador completando** partida online
  procurada. Vale para o ranking como qualquer partida online.
- **Salas por código, duplas 2x2**, com o servidor validando TODAS as
  regras: pedra maior sai na primeira rodada, proibido fechar
  (travar) de propósito, sem passar tendo pedra, regra das
  5 buchas mostrando a mão para todos e redistribuindo, conversa da
  dupla vencedora sobre quem sai (sinaliza bom/ruim sem revelar
  pedras, primeira confirmação vale, prazo de 20s, padrão quem
  bateu), pontuação brasileira (simples 1; duas pontas, bucha e
  cruzada 2; fechamento natural 1) e lambreta.
- **Reconexão**: se a internet de alguém cair no meio da partida, o
  lugar fica guardado e o jogo reconecta sozinho com o código da sala.
- **Exclusão de conta** dentro do jogo (apaga conta, foto, bordas e
  histórico), como as lojas exigem.
- Serve o próprio jogo em `/`: abrir o endereço do servidor no
  navegador do PC já abre o Dominó conectado neste servidor.

O motor de regras é **o mesmo do cliente** (lido de
`../web/index.html` na subida): regra mudou no jogo, muda no
servidor junto, sem divergência.

## Como rodar no seu computador (teste)

Precisa do Node.js 22.5 ou mais novo (recomendado: 24).

```bash
cd servidor
npm install
npm start
# Dominó Clássico — servidor online compartilhado
# Ouvindo em http://0.0.0.0:3000
```

Aí, no jogo (celular ou PC), toque em **"Servidor online —
endereço"** na tela inicial e cole o endereço:

- No mesmo PC: `http://localhost:3000`
- No celular, na mesma rede Wi-Fi: `http://IP-DO-PC:3000`
  (descubra o IP do PC nas configurações de rede dele)

Use **o mesmo endereço em todos os aparelhos**. Crie sua conta,
crie uma sala, passe o código para os outros 3 e joguem — celular
e PC misturados na mesma mesa.

Testes automatizados (4 clientes, 2 "celular" + 2 "PC", partida
completa, foto, ranking, reconexão, fila de procura com duplas
equilibradas/cancelamento/queda/espera sem computador e exclusão
de conta):

```bash
node ../tools/teste-servidor.js
```

## Variáveis de ambiente

| Variável | Padrão | Para que serve |
|---|---|---|
| `PORT` | `3000` | Porta HTTP/WebSocket (a hospedagem costuma definir) |
| `HOST` | `0.0.0.0` | Interface de escuta |
| `DATA_DIR` | `servidor/dados` | Onde ficam o banco SQLite e as fotos. **Na hospedagem, aponte para o volume/disco persistente** (ex.: `/dados`) |
| `PUBLIC_URL` | — | Endereço público (ex.: `https://domino.exemplo.com`), usado nas URLs das fotos. No Render é detectado sozinho |
| `TEMPORADA_INICIO` | primeira subida | Data ISO do início da temporada 1. Normalmente não precisa mexer |
| `ESCOLHA_PRAZO_SEGUNDOS` | `20` | Prazo da conversa de quem sai |
| `SESSAO_DIAS` | `90` | Validade do login |
| `PAUSA_RODADA_MS` / `PAUSA_PARTIDA_MS` / `PAUSA_CINCO_BUCHAS_MS` | 6000/9000/5000 | Pausas entre rodadas/partida e da prova das 5 buchas |
| `DOMINO_SEED` | — | Semente do embaralho, **só para testes**. Não use em produção |

## Banco de dados

SQLite (arquivo `domino.db` dentro de `DATA_DIR`, via `node:sqlite`,
sem serviço externo) + fotos como arquivos em `DATA_DIR/fotos/`.
Simples de hospedar e de fazer backup: basta copiar a pasta
`DATA_DIR`. Se um dia o jogo crescer muito, a troca natural é
Postgres + armazenamento de objetos para as fotos — as tabelas são
pequenas (`usuarios`, `sessoes`, `bordas`, `historico`, `meta`) e a
migração é direta. Rode **uma instância só** do servidor (as salas
vivem na memória do processo).

## Colocar no ar (hospedagem)

O projeto já vem com `Dockerfile` na raiz e configurações prontas
(`render.yaml`, `railway.json`, `fly.toml`). Em todas as opções o
caminho é o mesmo:

1. Você cria a conta na hospedagem **no seu nome** (ninguém deve
   criar por você).
2. Conecta o código do projeto (upload do ZIP ou repositório Git).
3. Cria um **volume/disco persistente** e aponta `DATA_DIR` para ele
   (sem isso, contas e ranking somem a cada reinício).
4. A hospedagem te dá um endereço `https://...`. Cole esse endereço
   no jogo em **"Servidor online — endereço"** — o mesmo no celular
   e no PC — ou peça para deixar ele fixo no jogo
   (`SERVIDOR_PADRAO` em `web/index.html`) e recompilar.

Opções pesquisadas em 22/12/2026 (preços em dólar, podem mudar —
confira na página de cada uma antes de assinar):

- **Railway** (railway.com) — a mais simples para começar. Plano
  Hobby **US$ 5/mês** (viram crédito de uso), volume de até 5 GB
  (US$ 0,15/GB-mês), serviço sempre ligado. Tem plano grátis com
  US$ 5 de uso/mês e volume de 0,5 GB, mas o serviço dorme quando
  fica ocioso. Passos: criar projeto → "Deploy from GitHub repo" ou
  upload → adicionar **Volume** montado em `/dados` → variável
  `DATA_DIR=/dados` → gerar domínio público em Settings → Networking.
- **Render** (render.com) — o `render.yaml` da raiz já configura
  tudo (plano **starter US$ 7/mês** + disco de 1 GB por
  US$ 0,25/mês). O plano grátis **não serve** para valer: sem disco
  persistente (perde contas/ranking) e dorme após 15 min ocioso —
  só para testar. Passos: New → Blueprint → conectar o repositório.
- **Fly.io** (fly.io) — a mais barata sempre ligada: máquina
  `shared-cpu-1x` com 512 MB por cerca de **US$ 3,69/mês** na região
  mais barata (São Paulo pode custar um pouco mais) + volume
  US$ 0,15/GB-mês. Exige instalar a ferramenta `flyctl` e rodar
  `fly launch` / `fly volumes create dados_domino --size 1` /
  `fly deploy` na raiz do projeto (o `fly.toml` já está pronto;
  troque o nome do app). Precisa de cartão cadastrado.

Recomendação para começar: **Railway Hobby (US$ 5/mês)** pela
simplicidade, ou **Fly.io (~US$ 4/mês)** pelo menor custo. Nos dois
casos, um servidor pequeno aguenta folgado as salas dos amigos e o
começo do jogo nas lojas.

## Segurança

- Senhas só em hash scrypt com sal; tokens de sessão guardados como
  hash e com validade.
- Todas as jogadas são validadas no servidor (vez, encaixe, regra
  do fechamento, passe só sem pedra, conversa de quem sai só da
  dupla vencedora). As mãos dos outros jogadores nunca são enviadas
  — a única exceção é a prova das 5 buchas, como a regra manda.
- Foto: limite de 2 MB, tipo conferido pelo conteúdo, EXIF removido.
  Foto de perfil é conteúdo visível para outros jogadores: se o jogo
  crescer, prever denúncia/moderação.
- Nenhum segredo no código. A chave de assinatura do Android
  (`private/`) nunca vai para o servidor (está no `.dockerignore`).
- Faça backup da pasta `DATA_DIR` de tempos em tempos (é onde moram
  contas, ranking e fotos).
