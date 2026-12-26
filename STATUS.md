# STATUS — Farol (Hack-mas Fly.io)

Atualizado: 2026-12-26 (sáb), ~16:55 BRT, fim do passe 6 (pronto pra publicar, esperando o dono). Tudo marcado "provado" foi conferido neste passe. O que não foi provado está escrito como pendente.

## Passe 6: pronto pra publicação (26/12, até 16:55 BRT)

**Resumo.** O que é da sessão de build está feito e conferido. **O que falta é do dono**: criar e empurrar o repositório público, aprovar e publicar o post, enviar o formulário. Nada foi postado, enviado nem empurrado.

### Já commitado no passe 6 (conferido nesta continuação, não refeito)

- Autoria: os 20 commits são `Jpdev <dev.jp.991@gmail.com>` como autor e committer; zero `Co-Authored-By`/`Signed-off-by` (`git log --all --format=...`).
- `329e13d` README de jurado; `478e52b` visão pública só-leitura (`FAROL_READONLY`); `36a49aa` `demo.mp4`.

### 1. Visão pública só-leitura: no ar, provada de fora, sem login (16:51 BRT)

URL (a mesma, byte a byte, da linha 5 do README): **https://view--farol--default--joao-pedro-teixeira-rocha.sprites.app**

| Requisição anônima (curl desta máquina) | Resposta |
|---|---|
| `GET /` | 200 `text/html`, 96 KB; 0 tags `<form>`; texto "read-only view of the control room. It has no action routes..." |
| `GET /healthz` | 200 |
| `GET /api/runs` | 200 JSON, raia LIVE |
| `GET /api/runs?source=sample` | 200, última rodada `sample-20261226T194359Z-70b9` (a do vídeo, checkpoint `v11`) |
| `POST /break`, `GET /break`, `PUT`/`DELETE`/`PATCH /break`, `POST /` | **404** todos |
| `POST /break` com `Origin` da própria URL e `Sec-Fetch-Site: same-origin` | **404** |

A página mostra as 9 rodadas: LIVE `live-20261226T173836Z-878f`, `...180408Z-6618`, `...185358Z-02d7`, `...185813Z-dccf`; SAMPLE `sample-20261226T174022Z-03d7`, `...190015Z-9178`, `...190256Z-2f56`, `...194128Z-8d28`, `...194359Z-70b9`.

Serviços (`fly sprites services list -s farol`): `http` 8080 e `view` 8081, os dois `running`, `restart always`. O `view` roda de `/home/sprite/farol-view/`. A URL privada continua fechada: `farol-b6cv7.sprites.app/api/runs` → 302, e a URL por serviço do `http` (`http--farol--...sprites.app`) `GET /api/runs` → 302, `POST /break` → 302. **Nenhum deploy neste passe**: o serviço já estava no ar, nada tocou na `guard-1630` (próxima `2026-12-26T20:15:00Z` = 17:15 BRT, `enabled`) nem na `guard-0730` (27/12 08:15).

### 2. Cópia do demo

`~/workspace/goals/hack-mas-da-fly-io-agente-pessoal-em-sprite/files/demo.mp4` existe e é idêntica à do repositório: sha256 `c86e04dc645cf5538e744b8ecedc1c5c4c5b40b18600359191cba1403c45bca2` nas duas. `ffprobe`: H.264 1280x720, 100,13 s, 6.092.922 B.

### 3 e 4. Post e formulário (rascunhos, nada enviado)

- **Formulário lido na fonte** (https://fly.io/hackmas/ → Google Form "Hackmas: submit your agent"): 10 campos, 8 obrigatórios: nome, e-mail, e-mail da conta Fly (opcional), nome do agente, "o que faz" (1-2 frases), conectores usados, link do código (repositório GitHub público), **link da demo ("tell your agent to make the url public", ou seja, a URL pública do Sprite)**, **link do post no X/Bluesky/LinkedIn/Reddit marcando @flydotio**, e "mais alguma coisa" (opcional). Prazo do formulário: "11:59 PM Pacific on January 1" = 04:59 BRT de 02/01.
- `docs/submission.md`: os 10 campos na ordem do formulário, prontos pra colar. Faltam do dono: confirmar o nome completo, o e-mail da conta Fly se for outro, e o link do post. A descrição segue a do plano v3, corrigida pro que o agente faz de fato (duas acordadas por dia, 45 min depois de cada coleta, em vez de "5 a.m.").
- `docs/social-post.md`: versão X (276 caracteres contando o link como 23, + resposta opcional de 259 com a URL ao vivo) e versão LinkedIn, ambas com @flydotio, o repositório e o vídeo **anexado como vídeo nativo** (a página diz que vídeo dá "bonus points"). Nenhuma afirmação de reparo em produção.

### 5. Higiene pré-publicação

- `.gitignore`: já cobria `node_modules/`, `data/`, `*.log`, `.env`, `.env.*`, `.sprite`, `MISSAO-FAROL.md`. Acrescentei `farol.env`, `*.pem`, `*.key`, `*.p12`. `git status --ignored`: só `.sprite`, `MISSAO-FAROL.md`, `data/`, `node_modules/` ignorados; nenhum deles está ou esteve no histórico.
- **Varredura de segredos** (sem gitleaks/trufflehog nesta máquina; regex de chaves `sk-`, `sk-or-v1-`, `pcsk_`, `ghp_`, `github_pat_`, `AKIA`, `xox*`, `AIza`, JWT, `PRIVATE KEY`, `Bearer`, `FlyV1`, `fm1_/fm2_`, `token=...`, hex de 40+), na árvore e em todas as linhas adicionadas do histórico inteiro (`git log --all -p`, menos `package-lock.json` e `demo.mp4`): **só 2 achados, os dois falsos de teste**: `sk-local-test-key-123456` (`test/scorer.test.ts:71`) e `redirect-test-token-9876` (`test/admin.integration.test.ts:67`). Nenhum arquivo `.env`/chave/`data/` jamais commitado; o único env no histórico é `ops/farol.env.example`, só com comentários e `<connection_id>`.
- **Pessoal × trabalho**: nenhuma menção ao e-mail ou aos projetos do trabalho na árvore nem no histórico. Os ids das conexões (README/STATUS) não são segredo: o gateway só atende de dentro do Sprite.
- **Decisão do dono antes do push**: a linha do passe 5 neste STATUS cita pelo nome o outro índice do projeto Pinecone (aquele que o Farol não tocou) e está no histórico. Se esse projeto for do trabalho, o nome não deveria ir pra um repositório público: dá pra tirar da árvore agora, mas tirar do histórico exige reescrever o histórico de novo. Não mexi.
- `LICENSE` (MIT) criado: o README e o `package.json` já declaravam MIT, mas o arquivo não existia.

### 6. Suíte

`npm run check` local (16:53 BRT): typecheck + **121 testes, 121 passam**, 0 falham, 0 pulados. Bate com o "121 tests" do README.

### O que falta, e é do dono (nada disso a sessão faz sozinha)

1. **Criar o repositório público e empurrar.** `https://github.com/Joao-Pedro-AI-Visionary/farol` → 404 às 16:53 BRT (a conta existe, 200). O repo local não tem remoto. O README, o post e o formulário apontam pra essa URL.
2. Decidir sobre o nome do índice citado no histórico (acima) **antes** do push.
3. Vetar ou confirmar o nome "Farol" (plano v3); aprovar e publicar o post com o `demo.mp4` anexado.
4. Enviar o formulário uma vez (até 31/12 pelo alvo interno).
5. Depois das 17:15: conferir a `guard-1630` (`trigger: automation`, deadline 17:45, os três `connector`, áudio, pasta no Box). Ela vai aparecer sozinha na visão pública.

## Passe 5: pernas reais dos conectores (26/12, 15:40 a 16:10 BRT)

**Resumo.** Os quatro conectores estão em uso de verdade a partir do Sprite: memória no **Pinecone**, arquivo no **Box**, brief em áudio no **Deepgram** e leitura da fila pela **API admin do Horizon via Custom API**. Os substitutos locais ficaram só como fallback explícito, e cada rodada registra e mostra o caminho que tomou. Release no ar: **`62bc2f4982df`**, deploy terminado às **16:32 BRT**, antes da `guard-1630` das 17:15.

### Conexões (fatos de `fly sprites connectors list`/`find --json`, 26/12 ~15:45 BRT)

| Conector | Id da conexão | Upstream | Uso no Farol |
|---|---|---|---|
| Custom API "Horizon Admin" | `VDM4xn3_uL92fET5ffwBXw` | `horizon-api-bzpg.onrender.com`, header `Bearer` | `HORIZON_ADMIN_GATEWAY_URL`: fila por `GET /api/pipeline/pending-scores` (e `POST /api/items/{id}/score` no reparo) |
| Pinecone | `G09uCYQxh8iX7urCGmON6A` | `api.pinecone.io` | memória: `/embed` + índice `farol` |
| Box (OAuth, `root_readwrite`) | `vaGTSp9fPVsE3Fk_U-d9eA` | `api.box.com` | arquivo: `Farol/<LIVE\|SAMPLE>/<dia>/<run-id>/` |
| Deepgram | `JEO6rpj1kLtA26hIXhgViw` | `api.deepgram.com` | brief em áudio, `POST /v2/speak` |

As URLs do gateway estão em `/home/sprite/farol.env` (backup do anterior ao lado, `farol.env.bak-*`). **Nenhum segredo** no env, no código, nos logs ou nos commits: o gateway anexa as credenciais fora do Sprite, e o `sprite-install.sh` continua recusando qualquer `*TOKEN*`/`*API_KEY*`/`*SECRET*` no env.

### Os dois pontos de roteamento (resolvidos, com evidência, sondados de dentro do Sprite)

1. **Host do índice do Pinecone**: o gateway roteia o plano de dados **pelo nome do índice**, `<gateway>/indexes/<nome>/...`. Prova: o `usage_snippet` do conector mostra `/indexes/your-index/vectors/fetch`, e de dentro do Sprite `POST <gateway>/indexes/farol/describe_index_stats` → 200 `{"dimension":1024,...}`, depois upsert, query e fetch reais (abaixo). A inferência (`POST <gateway>/embed`, `llama-text-embed-v2`) → 200 com 1024 valores. A config agora deriva `FAROL_PINECONE_INDEX_URL` = `<gateway>/indexes/<FAROL_PINECONE_INDEX>` (ainda dá pra sobrescrever).
2. **Host de upload do Box**: o gateway serve os uploads em **`<gateway>/upload/files/content`** (o `usage_snippet` do conector diz isso, e foi provado: 5 uploads por rodada → 201 com ids de arquivo). A config agora usa `<gateway>/upload` como padrão.

**Índice criado neste passe**: `farol` (denso, 1024 dimensões, cosseno, serverless aws us-east-1, tag `project=farol`), via `POST <gateway>/indexes` → 201. **Atenção, Jp:** o projeto Pinecone ligado ao conector já tinha **outro índice, `chefe-jp`** (512 dimensões, `text-embedding-3-small`). O Farol **não leu nem escreveu nada nele**; só listou os índices (`GET /indexes`). Confirme que esse projeto Pinecone é da sua conta pessoal (regra pessoal × trabalho). Se for do trabalho, o certo é criar uma chave num projeto pessoal, trocar a conexão no painel e apagar o índice `farol` de lá.

**Fora do escopo do gateway Deepgram**: `GET /v1/models` → 403 `{"error":"endpoint is not supported by the Deepgram connector"}`. `POST /v1/speak` (Aura-2) e `POST /v2/speak` (Flux) → 200.

### Caminho por rodada: conector ou substituto, sem esconder

- Cada rodada começa com **uma sonda por perna** (`probe()`): Pinecone `POST /indexes/farol/describe_index_stats` (confere também a dimensão 1024), Box `GET /2.0/folders/<raiz>?fields=id`. Respondeu → conector. Não respondeu → **essa rodada** vai pro substituto local rotulado, com o motivo (`fallback, Pinecone gateway did not answer the probe: ...`). A rodada seguinte sonda de novo. Sem mistura no meio da rodada (os vetores do Pinecone e do substituto não são comparáveis).
- O resultado fica em `run.connectors` (perna, serviço, `connector`/`standin`/`off`, backend, motivo, ms da sonda), numa entrada `connectors` do log de decisão, e na sala de controle em **"Connector paths this run"**, em cada rodada. Rodadas antigas dizem "Connector paths: not recorded (run from before build step 5)".
- A lista de pendências da sala de controle agora sai da config de verdade (admin via gateway, escrita LIVE desligada, sem pontuador LLM, Pinecone, Box, Deepgram).

### Rodadas LIVE e SAMPLE reais deste passe (de dentro do Sprite)

| Rodada | Resultado | Memória | Arquivo (Box) | Áudio |
|---|---|---|---|---|
| `live-20261226T185358Z-02d7` (15:53 BRT, manual) | `saudavel` R3, `healthy`, fila lida por **admin via gateway** (0 pendentes), 7 req. ao Horizon, 19 aos conectores, 146 s | Pinecone (sonda 20,2 s: 1º `describe_index_stats` → **502**, o retry passou) | pasta `451454511648`, 5 arquivos | 89,2 s, 134 palavras (budget 150, antes da calibragem) |
| `live-20261226T185813Z-dccf` (15:58, manual) | `healthy` R3, 107 s | Pinecone (sonda 157 ms). **Dedupe lido de volta**: as 5 histórias da rodada anterior puladas, `where: memory`, similaridade 1; brief com 5 histórias novas de 31 | 5 arquivos | 53,5 s, 87 palavras (budget 90) |
| `sample-20261226T190015Z-9178` (16:00, quebre agora `scoring`) | **`repaired`** R5: checkpoint do Sprite **`v6`** + snapshot do `state/`, 14 itens pontuados no simulador, verificado | Pinecone (sonda 20,2 s, mesmo 502 no 1º acesso); recall 0 (1º incidente SAMPLE no índice) | 5 arquivos | 49,6 s, 83 palavras |
| `sample-20261226T190256Z-2f56` (16:02, quebre agora `scoring`) | **`repaired`** R5, checkpoint **`v7`** | **Recall semântico real**: achou o incidente anterior com similaridade **0,962** (limiar 0,75), 1 recorrência em 7 dias (recorrente só a partir de 2) | 5 arquivos | sim |

Zero `followupErrors` nas quatro. Cada rodada arquiva `brief.md`, `incident-report.md`, `decision-log.jsonl`, `run.json` e `brief-audio.wav`.

**Leitura de volta, direto pelo gateway (fora do Farol):**
- Pinecone `describe_index_stats` → `farol-live-stories: 5 vetores` (depois da 1ª rodada); `vectors/fetch?ids=story-2351` → 1024 valores + metadados (`item_id 2351`, `run_id live-20261226T185358Z-02d7`, título, nota 8, url).
- Box `GET /2.0/folders/451454511648/items` → `brief-audio.wav 4281644`, `brief.md 1958`, `decision-log.jsonl 3426`, `incident-report.md 1429`, `run.json 7673`; `GET /2.0/files/2681154906146/content` devolveu o `brief.md` ("# Farol brief, 2026-12-26 ... LIVE data ...").
- Sala de controle (de dentro do Sprite, `127.0.0.1:8080`): 4 rodadas com a tabela de caminhos (Pinecone, Box e Deepgram `connector`), player de áudio por rodada, e `GET /api/runs/live-20261226T185813Z-dccf/audio` → 200 `audio/wav` 2.569.004 B.

### Brief em áudio (Deepgram)

- `src/voice/voice.ts`: **o roteiro é montado por código** a partir do brief confiante (abertura com o resultado da rodada, histórias na ordem do brief, a melhor primeiro, até o orçamento de palavras; sem URL, sem marcação, sem emoji). Sem brief confiante não há áudio. Falha do Deepgram vira `followupErrors` e não muda nada no diagnóstico nem no reparo.
- **Voz: `flux-haley-en`** (Flux TTS, `POST /v2/speak`). O brief é em inglês (as histórias do Radar são em inglês, e os jurados também leem inglês). O Aura-2 não tem português (7 línguas: en, es, de, fr, nl, it, ja; https://developers.deepgram.com/docs/tts-models-languages-overview), e a própria Deepgram recomenda o Flux. Não testei voz PT-BR no Flux; com conteúdo em inglês, uma voz em inglês é a escolha certa.
- Saída WAV 16 bits mono 24 kHz: a duração é **exata** pelo tamanho (o cabeçalho de streaming vem com tamanhos de placeholder, e o Farol reescreve os reais). Orçamento calibrado com medidas reais: 1,65 palavra/s → **100 palavras ≈ 61 s** (no ar desde `0d2138a76480`; as rodadas acima ainda usaram 150 e 90).
- O áudio fica em `/home/sprite/farol-data/<fonte>/audio/<run-id>.wav`, é servido em `GET /api/runs/<id>/audio` (CSP ganhou `media-src 'self'`) e vai pro Box junto com a rodada.

### Reparo real: o que foi feito e o que não foi (de propósito)

- **Admin via gateway provado em leitura**: `GET <gateway custom_api>/api/pipeline/pending-scores?limit=5` → 200 `{"items":[]}`, e as duas rodadas LIVE leram a fila por `admin` (antes era `public-scan`), 0 pendentes.
- **Fila LIVE não estava travada** (R3 nas duas rodadas). Então **nenhum dry run de reparo LIVE rodou e nada foi escrito no Horizon**, como manda a regra: sem reparo forçado em produção. `FAROL_LIVE_WRITES=off` continua.
- **Reparo ponta a ponta com as pernas reais: no SAMPLE** (duas vezes, `v6` e `v7`, acima).
- **Pendente pra uma trava LIVE de verdade**: não há conector de LLM (OpenRouter) ligado, então uma trava LIVE hoje **escala** em vez de pontuar (o LIVE nunca usa o pontuador heurístico do simulador). Ordem quando houver trava real: dry run (writes off) → com o Jp olhando, `FAROL_LIVE_WRITES=on`.

### Suíte

- Local: **120 testes, 120 passam** (`npm run check`, typecheck + testes).
- No Sprite (deploy `62bc2f4982df`): **120 testes, 119 passam, 0 falham, 1 pulado de propósito** (o teste do prompt byte a byte lê o fonte Go do horizon-go, que só existe nesta máquina).
- Novos: `test/voice.test.ts` (roteiro dentro do orçamento e a melhor primeiro; cliente Deepgram contra stub: `/v2/speak` pro Flux e `/v1/speak` pro Aura, sem `Authorization`, WAV reescrito e duração exata, 403/JSON/formato errado falham alto, host fora do gateway recusado); `test/connectors.test.ts` (sondas do Pinecone e do Box, dimensão errada recusada, upload binário byte a byte, rotas derivadas na config); `test/followup.integration.test.ts` (sonda falha → substituto rotulado com o motivo, no log e na rodada, e a rodada seguinte volta ao conector; áudio arquivado e guardado; sem brief confiante não há áudio; falha do Deepgram só vira erro de follow-up); `test/web.test.ts` (tabela de caminhos, player e rota do áudio, 404 sem áudio).

### Plataforma depois deste passe

- Release no ar: **`62bc2f4982df`** (deploy terminou às **16:32 BRT**; `0d2138a76480` às 16:06 foi o das rodadas acima, e o `62bc2f` só acrescenta a espera do OAuth do Box). URL privada: GET anônimo `/api/runs` → 401, POST anônimo `/break` → 302.
- Automations recriadas pelo deploy com os mesmos horários: `guard-1630` (próxima **hoje 17:15 BRT**, a primeira agendada de verdade, agora com as pernas reais) e `guard-0730` (27/12 08:15).
- Checkpoints: **`v9`** (19:3xZ, release `62bc2f4982df`, **ponto de recuperação atual**), `v8` (19:06Z, release `0d2138a76480`), `v7` e `v6` (criados pelo próprio Farol antes dos reparos SAMPLE).
- Gasto: limite US$ 5,00; uso do mês US$ 0,03 estimado.

### Riscos e coisas a conferir

- **Primeiro acesso ao Pinecone depois de ocioso → 502** (duas vezes em 4 rodadas, as duas resolvidas no retry, com 20 s de atraso). Se os dois falharem, a rodada cai no substituto, rotulada. Conferir na `guard-1630`.
- **Token OAuth do Box: janela de renovação medida.** O token expirava às 19:27:44Z. Sondas depois disso: 19:29:29Z, 19:30:01Z e 19:30:24Z → **500 `{"error":"gateway error: :oauth_unreachable"}`**. Às 19:30:45Z → 200, e o conector passou a mostrar `updated_at 19:30:47Z`, `token_expires_at 20:32:04Z`. Ou seja, o gateway renova sozinho, mas **com uns 3 minutos de buraco**. Correção no ar (`62bc2f4982df`): a sonda do Box espera esse erro específico (até 6 tentativas, 30 s entre elas, ~2,5 min no máximo) e só então cai no substituto, rotulado; qualquer outro erro cai na hora. A nova expiração (17:32 BRT) fica depois da `guard-1630`. A renovação parece vir a cada ~1 h, então uma rodada agendada pode cair num buraco: conferir nas próximas.
- **Limiares do Pinecone**: um ponto real até agora (mesmo estado: 0,962, que passa do limiar de recall de 0,75; mesmas histórias: 1,0, que passa do limiar de duplicata de 0,85). Paráfrases e estados diferentes ainda não foram medidos, então a calibragem não terminou.
- **Histórico do substituto (passos 2 a 4)** não foi migrado pro Pinecone: as rodadas antigas continuam no substituto do disco, e a memória real começa em 26/12 15:53 BRT.

### Próximo passo

1. Conferir a `guard-1630` (17:15): `trigger: automation`, deadline 17:45, os três `connector`, áudio, pasta no Box.
2. README como interface do jurado (URL, "por que é agente e não cron", tabela conector → função → prova com os ids acima, limites honestos), visão pública só-leitura, ensaio da demo.
3. Conector de LLM (OpenRouter) pra o reparo LIVE poder pontuar; calibrar os limiares do Pinecone.

---

# Estado anterior (passe 3, 15:10 BRT), mantido como histórico

## Plataforma (fatos conferidos com `flyctl` em 26/12 ~15:00 BRT)

- **Sprite `farol` no Sprites 2**, org pessoal do Jp. URL: **https://farol-b6cv7.sprites.app**, **privada** (`url-auth: sprite`, só admins da org logados). Prova no deploy: GET anônimo em `/api/runs` → 401, POST anônimo em `/break` → 302.
- **Limite de gasto: US$ 5,00** configurado; uso do mês: US$ 0,01 estimado.
- **Serviço `http`** (porta 8080, `restart always`) rodando a sala de controle; `/healthz` responde `{"ok":true}` de dentro do Sprite.
- **Duas Automations nativas ligadas**, America/Sao_Paulo, cada uma um `exec` de `ops/sprite-launch.sh run --source live --trigger automation`, timeout 20 min, `sleep_if_woken` depois:
  - `guard-0730`, 08:15 todo dia (vigia a coleta das 07:30; próxima: 27/12 08:15 BRT)
  - `guard-1630`, 17:15 todo dia (vigia a coleta das 16:30; **primeira: hoje, 26/12 17:15 BRT**, já com o passo 4)
  - Nenhuma das duas rodou ainda (LAST RUN vazio). A primeira rodada agendada de verdade é a de hoje às 17:15.
- **Release no ar: `d6d0161d7212`** (passo 4), em `/home/sprite/farol-releases/d6d0161d7212`, Node v26.10.0 do Sprite. Suíte no próprio Sprite: 109 testes, 108 passam, 0 falham, 1 pulado de propósito (o teste do prompt byte a byte lê o fonte Go do horizon-go, que só existe nesta máquina; aqui ele passa).
- **Checkpoints reais do Sprite** (`fly sprites checkpoints list`):
  - `v5` (26/12 18:05Z): release `d6d0161d7212` no ar, depois da primeira rodada LIVE do passo 4. **Ponto de recuperação atual.**
  - `v4` (17:41Z): criado **pelo próprio Farol** (`sprite-env checkpoints create`, de dentro do serviço http) antes do reparo da rodada SAMPLE `sample-20261226T174022Z-03d7` (quebre agora → `repaired`).
  - `v3` (17:40Z): release `b6ccdecadb20` (passe 2) no ar.
  - `v1`, `v2`: sondas do passe 2 (criação de checkpoint a partir de uma sessão exec).
- **Rodadas LIVE feitas de dentro do Sprite** (store `/home/sprite/farol-data/live/runs/`):
  - `live-20261226T173836Z-878f` (passe 2, 14:38 BRT, via automation de sonda disparada à mão e depois apagada): `saudavel` por **R3**, as 4 verificações `pass`, coleta das 07:30 vista às 07:30:01, fila lida por `public-scan`, 32 requisições, 61 s.
  - `live-20261226T180408Z-6618` (passe 3, 15:04 BRT, manual): `saudavel` por **R3**, 35 requisições, 61 s, **brief confiante de 5 histórias de 31 candidatas reais** (melhor: item 2351, nota 8), arquivo com 4 arquivos, memória de histórias gravada, zero erro de follow-up.

## Resumo da ordem de build

| Passo | Estado | Prova |
|---|---|---|
| 1. Leitura do feed real, tabela de decisão, sala de controle mínima | **Feito** | testes da tabela; 5 rodadas LIVE reais (3 locais, 2 de dentro do Sprite), todas `saudavel` R3 com evidência |
| 1. Automation acordando | **Feito (agendada), primeira execução hoje 17:15 BRT** | `guard-0730` e `guard-1630` ligadas; no passe 2, uma automation de sonda disparada à mão executou uma rodada LIVE de dentro do Sprite (segundo a nota gravada na rodada `live-20261226T173836Z-878f`, que tem `trigger: manual`) |
| 2. Laço checkpoint → verificação → rollback | **Feito** contra o simulador, inclusive no Sprite | 11 testes de integração; rodada SAMPLE no Sprite com checkpoint real `v4` → `repaired` |
| 2. Reparo contra o Horizon real | **Pendente (token admin)** | cliente testado contra o simulador; teste ponta a ponta real não feito |
| 3. Sala de controle completa + "quebre agora" | **Feito**, no ar no Sprite (URL privada) | testes do app inteiro; demo local de 78 s; quebre agora rodou no Sprite |
| 4. Memória (recall, recorrência, dedupe, autoavaliação) + arquivo | **Feito sobre substitutos locais rotulados**, no ar no Sprite | 21 testes novos (109 no total), 5 mutações pegas, rodada LIVE real local e de dentro do Sprite |
| 4. Pinecone e Box de verdade | **Pendente (conexões no painel da Fly)** | clientes escritos e testados contra stubs do contrato; nenhuma chamada real ainda |
| 5. Deepgram + README + ensaio da demo | **Não começado** | |

## Passo 4: o que existe e como foi provado

**Arquitetura.** Duas interfaces, cada uma com duas implementações, escolhidas pela configuração:
- `VectorMemory` (`src/memory/`): `pinecone` (gateway do Sprites; embeddings pela inferência hospedada do Pinecone, `POST /embed`, modelo `llama-text-embed-v2`, 1024 dimensões; índice com `/vectors/upsert`, `/query`, `/vectors/fetch`, `/vectors/update`; header `X-Pinecone-API-Version: 2025-04`) e `local-standin` (vetores de palavras com hashing, 512 dimensões, um JSON por namespace no disco do Sprite). Namespaces separados por fonte: `farol-live-incidents`, `farol-live-stories`, `farol-sample-*`. LIVE e SAMPLE nunca se misturam.
- `DocumentArchive` (`src/archive/`): `box` (gateway do Sprites; cria a pasta, reaproveita a existente num 409 `item_name_in_use`, upload multipart, nova versão num conflito de nome) e `local-standin` (mesma árvore no disco do Sprite). Layout: `Farol/<LIVE|SAMPLE>/<dia>/<run-id>/{brief.md, incident-report.md, decision-log.jsonl, run.json}`.
- Os dois clientes de parceiro **não guardam chave nenhuma**: só aceitam `http://sprite.internal/...` (ou localhost nos testes) e nunca mandam `Authorization`/`Api-Key`.
- **Hoje, no Sprite, os dois rodam no substituto local**, e a sala de controle diz isso em cada rodada ("local stand-in (connection not set up)") e na lista de pendências. Nada é apresentado como Pinecone ou Box sem ser.

**O que o Farol faz com isso** (`src/followup.ts`, ligado em `src/agent.ts`):
1. **Recall** logo após o diagnóstico (só quando não está saudável): embute os sintomas (estado, linha, as 4 verificações), busca incidentes parecidos da mesma fonte. **2 incidentes anteriores parecidos do mesmo estado em 7 dias = recorrente**, e uma trava recorrente é **escalada mesmo com o reparo verificado** ("o Farol conserta o sintoma toda vez; a causa precisa de um humano"). É a memória mudando o comportamento.
2. **Brief**: histórias projetadas nas últimas 24 h, ordenadas pela nota do próprio pipeline (código escolhe, modelo nenhum), duplicatas descartadas contra o próprio brief e contra tudo que já foi brifado antes. **Sem brief confiante** se a rodada não for `healthy` ou `repaired` (rollback, escalada, indeterminado, erro). Nunca é postado.
3. **Autoavaliação no dia seguinte**: cada rodada procura uma chamada anterior da mesma fonte com 20 a 72 h e ainda não avaliada, relê os itens em volta dela (ids pendentes, os 5 abaixo do item mais novo do feed, e a sondagem para frente até passar do horário da chamada) e aplica uma **tabela de retrospectiva**: sem fetch depois do slot devido → `coleta_parada`; algum item que esperava na hora da chamada e esperou mais de 45 min → `fila_pontuacao_travada`; senão `saudavel`. Bate com a chamada = `correct`, não bate = `wrong`, sem âncora = `unverifiable` (inclusive chamadas `indeterminado`). Itens que o próprio Farol escreveu contam pela idade na hora da chamada, não pelo resgate. Também avalia a **melhor história** daquele brief: `held` (continua com a maior nota depois que a coleta inteira foi pontuada), `close`, `missed`. A nota é publicada na sala de controle (placar por raia, e "Graded the next day" na rodada avaliada), vai pro arquivo e é gravada no incidente na memória, onde o próximo recall a mostra.
4. **Arquivo** de cada rodada, inclusive as que terminam em erro.
5. **Cerca**: falha de memória, brief, nota ou arquivo vira `followupErrors` na rodada e entrada no log de decisão; **nunca muda o diagnóstico nem o resultado do reparo**. As requisições aos conectores entram no custo da rodada (`connectorRequests`).

**Provas**
- `test/followup.integration.test.ts` (simulador por HTTP real, substitutos locais): brief com a melhor primeiro, nenhum par do brief acima do limiar de duplicata, pelo menos uma re-reportagem pega no próprio brief, história brifada não volta uma hora depois; recall vazio no 1º incidente, 1 parecido no 2º, **3ª trava em 10 h = recorrente → `repaired` + escalada**; rollback = sem brief confiante e nenhuma história gravada, mas o incidente fica na memória; **chamada certa avaliada `correct` 24 h depois** (com a nota anexada ao incidente na memória, e avaliada uma vez só); **chamada errada forjada ("saudável" com o pontuador morto) avaliada `wrong`**; trava de coleta avaliada `correct`; memória e arquivo quebrando → resultado `repaired` intacto, erros registrados.
- `test/connectors.test.ts`: cliente Pinecone contra um stub do contrato (lotes de 96 no `/embed`, header de versão, sem chave, corpo exato de upsert/query com filtro `$eq`, upsert curto e 403 falham alto, update só de id existente, recusa host que não seja o gateway, namespace inválido); cliente Box contra um stub (caminho de pastas com reuso no 409, multipart conferido byte a byte, nova versão no conflito, 403, nomes inseguros, host fora do gateway); substitutos locais; config (Pinecone exige as duas URLs ou nenhuma).
- **Mutações** (cada uma derrubou pelo menos 1 teste): recorrência ignorada; dedupe por memória desligado; dedupe dentro do brief desligado; avaliador sempre "correct"; falha de follow-up escapando.
- Rodada LIVE real local (15:01 BRT) e de dentro do Sprite (15:04 BRT): brief confiante de 5 de 31 histórias reais, 4 arquivos arquivados, zero erro.
- O simulador passou a gerar histórias sintéticas distintas e re-reportagens de verdade (mesma história, outra fonte), pra o dedupe ter o que pegar; continua tudo rotulado "Sample:".

**Limites honestos do passo 4**
- O substituto local é **lexical**, não semântico: acha títulos reescritos que dividem palavras, não paráfrases. Limiares: duplicata 0,70, recall 0,50. Os limiares do Pinecone (0,85 e 0,75) são valores de partida e **precisam ser calibrados** com embeddings reais quando a conexão existir.
- A primeira autoavaliação real só pode acontecer amanhã: a de 27/12 17:15 BRT deve avaliar a rodada agendada de hoje às 17:15 (a das 08:15 de amanhã ainda não acha nenhuma chamada com 20 h).

## O que espera em cada conector (precisamente)

Fatos do catálogo (`fly sprites connectors find <nome> --json`, 26/12): Pinecone = `auth_kind api_key`, `upstream_host api.pinecone.io`; Box = `auth_kind oauth`, `upstream_host api.box.com`, escopo `root_readwrite`. Hoje: **nenhuma conexão** (`fly sprites connectors list`: Connected none). Forma da URL do gateway no Sprites 2: `http://sprite.internal/v1/gateway/<provider>/<connection_id>/<path>`, o caminho depois do id vai direto ao provedor com a credencial anexada (fonte: https://docs.fly.io/sprites/concepts/connectors.md).

- **Pinecone** (espera o Jp no painel):
  1. Criar a conexão no painel da Fly (Sprites → Connectors → New → Pinecone, Sprite `farol`; o link exato sai de `fly sprites connectors find pinecone`) com uma chave que liste/descreva índices e faça operações de vetor e inferência.
  2. Criar o índice `farol` (denso, 1024 dimensões, cosseno). O Farol não cria índice sozinho.
  3. **A verificar na hora**: como o gateway encaminha as chamadas do plano de dados para o host do índice (o upstream declarado é só `api.pinecone.io`). Por isso há duas URLs na configuração.
  4. Pôr em `/home/sprite/farol.env`: `FAROL_PINECONE_GATEWAY_URL` (inferência) e `FAROL_PINECONE_INDEX_URL` (plano de dados); opcionais `FAROL_PINECONE_INDEX`, `FAROL_PINECONE_MODEL`, `FAROL_PINECONE_DIMENSION`.
  5. Rodada real + calibrar os limiares + trazer o histórico do substituto (re-embutir os incidentes a partir do texto guardado; script a escrever).
- **Box** (espera o Jp no painel):
  1. Conectar no painel da Fly (Sprites → Connectors → New → Box, Sprite `farol`; link exato em `fly sprites connectors find box`) e aprovar o acesso a arquivos.
  2. Pôr `FAROL_BOX_GATEWAY_URL` (e, se quiser uma pasta própria, `FAROL_BOX_FOLDER_ID`; padrão é a raiz `0`).
  3. **A verificar na hora**: se o upload (que no Box mora em `upload.box.com`) passa pelo gateway cujo upstream é `api.box.com`. Se não passar, `FAROL_BOX_UPLOAD_ROOT` aponta pra outra rota; se nenhuma servir, registro o limite e procuro alternativa.
  4. Rodada real + subir o arquivo local já acumulado.
- **Custom API (admin do Horizon)**: espera o **token admin**, que continua indisponível. Sem ele o Farol diagnostica só por rotas públicas e o **reparo LIVE ponta a ponta continua não testado**. Ordem do teste quando houver token: (1) conector Custom API com o token, `HORIZON_ADMIN_GATEWAY_URL` no env, `FAROL_LIVE_WRITES` desligado → rodada LIVE em dry run; (2) com o Jp olhando, `FAROL_LIVE_WRITES=on` numa trava real. O token nunca vai pro `farol.env` (o `sprite-install.sh` recusa).
- **OpenRouter**: espera a conexão e a escolha do modelo (`FAROL_LLM_BASE_URL`, `FAROL_LLM_MODEL`). Sem ele, o LIVE não tem pontuador e escala em vez de reparar. O `LlmScorer` só foi testado contra stub.
- **Deepgram**: passo 5, não começado.

## Passos 1 a 3 (resumo do que já estava provado)

- `src/diagnose.ts`: tabela de decisão em código, 4 verificações com limiares fixos (`collection_freshness`, `unscored_age`, `queue_trend`, `scorer_heartbeat`), linhas R1–R6, estados `saudavel`, `coleta_parada`, `fila_pontuacao_travada`, `indeterminado`. Só `fila_pontuacao_travada` é reparável. 26 testes de borda e as 81 combinações.
- `src/repair.ts`: cerca → checkpoint (Sprite + snapshot do `state/`) → lista pendentes → pontua com o prompt exato do pipeline → verificação pré-escrita (distribuição contra 7 dias) → escreve → verificação pós-escrita (fila, notas relidas, itens no feed) → ou rollback + escalada com os ids escritos. Teto de 25 itens, kill switch, LIVE só escreve com `FAROL_LIVE_WRITES=on`.
- Sala de controle: raias LIVE e SAMPLE separadas, 7 manhãs, evidência por verificação, cada passo do reparo, checkpoints, custo, a cerca, a tabela publicada, pendências; "quebre agora" com 3 modos, só no simulador, com cooldown e guarda de mesma origem.
- Deadline por slot: o despertar das 08:15 vigia a coleta das 07:30 (prazo 08:45), o das 17:15 vigia a das 16:30 (prazo 17:45). Isso resolveu a dúvida antiga do horário (06:45 vigiava a coleta errada).

## Decisões que a pesquisa mudou (com fonte)

1. **Rollback**: restore de checkpoint do Sprite apaga tudo desde o checkpoint e é operação de fora; de dentro só existe `create` (https://docs.fly.io/sprites/concepts/checkpoints.md). Por isso: checkpoint do Sprite (restore pelo humano) + snapshot do `state/` restaurado automaticamente, com a trilha de auditoria fora do `state/`.
2. **Escrita no Horizon não tem desfazer** (`SaveScore` só grava onde `score IS NULL`): verificação em duas fases e lista de ids pra revisão humana.
3. **Credenciais pelo gateway** (https://docs.fly.io/sprites/concepts/connectors.md): admin do Horizon, Pinecone e Box só pelo `sprite.internal`, nenhuma chave no Sprite.
4. **Diagnóstico sem token**: `/api/items/{id}` é público pra qualquer status, daí o `public-scan`. A mesma rota pública é o que permite a autoavaliação de retrospectiva.
5. **Duas bases pro Pinecone e upload configurável no Box**: o catálogo da Fly declara um único upstream por conector (`api.pinecone.io`, `api.box.com`), mas o plano de dados do Pinecone e o upload do Box moram em outros hosts. Em vez de chutar, deixei os dois como configuração e marquei como "a verificar" acima.

## Pendências e bloqueios

- **Token admin do Horizon: indisponível.** Reparo LIVE ponta a ponta pendente (ordem do teste acima).
- **Conexões no painel da Fly (Pinecone, Box, Custom API, OpenRouter): a configurar com o Jp.**
- **Checkpoint dentro de uma Automation exec**: provado de uma sessão exec (`v1`, `v2`) e de dentro do serviço (`v4`); **de dentro de uma rodada disparada por Automation ainda não**, porque só uma trava reparável dispara checkpoint e nenhuma rodada agendada achou trava ainda.
- **Primeira rodada agendada**: hoje 17:15 BRT (`guard-1630`). Conferir depois: a rodada no store LIVE com `trigger: automation`, deadline 17:45, brief e arquivo.
- **Visão pública pra jurado**: a URL do Sprite é privada porque tem o "quebre agora"; a visão só-leitura (`FAROL_READONLY=on` num serviço separado) ainda não está no ar.
- **Passo 5**: Deepgram (brief em áudio), README de jurado, ensaio da demo.
- **Autor dos commits**: configurei `Jpdev <jpdev@farol.invalid>` pra não vazar e-mail do trabalho num repositório pessoal. Troque pelo seu e-mail pessoal antes do push (`git config user.email ...` + `git rebase --root --exec 'git commit --amend --no-edit --reset-author'`).

## Próximo passo

Passo 5: Deepgram TTS do brief (o brief já existe e é a entrada), README como interface do jurado (URL, "por que é agente e não cron", tabela conector → função → prova, limites honestos) e a visão pública só-leitura. Em paralelo, assim que o Jp abrir as conexões: Pinecone e Box reais, calibragem e migração do histórico.
