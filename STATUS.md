# STATUS — Farol (Hack-mas Fly.io)

Atualizado: 2026-12-26 (sáb), ~14:25 BRT (passos 1 a 3 concluídos localmente). Build local nesta máquina: **a conta Fly está bloqueada no billing, não existe Sprite ainda.**

## Resumo

| Passo da ordem de build | Estado | Prova |
|---|---|---|
| 1. Esqueleto: leitura do feed real, tabela de decisão, sala de controle mínima | **Feito** (local) | 49 testes verdes; rodada LIVE real contra a produção às 13:56 BRT: `saudavel` por R3 com evidência real |
| 1. Automation acordando | **Pendente (Sprite)** | definição escrita em `ops/sprite-setup.sh`, nunca executada |
| 2. Laço de reparo checkpoint → verificação → rollback | **Feito** contra o simulador | 80 testes verdes; 11 testes de integração do laço por HTTP real; mutações conferidas |
| 2. Reparo contra o Horizon real | **Pendente (token admin)** | cliente escrito e testado contra o simulador; teste ponta a ponta real a fazer |
| 3. Sala de controle completa + "quebre agora" | **Feito** (local) | 83 testes verdes; demo real no relógio de verdade: 78 s do clique ao reparo verificado; screenshots conferidos |
| 3. URL pública do Sprite | **Pendente (Sprite)** | hoje só em `127.0.0.1` |

## Passo 1: feito, e como foi provado

**O que existe**
- TypeScript estrito (TS 7.1, `strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`), roda direto no Node 24 (type stripping), zero dependência de runtime. `npm run check` = typecheck + testes.
- `src/diagnose.ts`: **a tabela de decisão em código**. 4 verificações tipadas com limiares fixos, cada uma grava a evidência que comparou:
  - `collection_freshness`: fetch mais novo ≥ último slot de coleta devido (07:30 e 16:30 America/Sao_Paulo, devido 45 min após o slot, tolerância 10 min);
  - `unscored_age`: item não pontuado mais velho ≤ 45 min;
  - `queue_trend`: duas amostras da fila com 60 s de intervalo, passa se vazia ou encolhendo;
  - `scorer_heartbeat`: com itens esperando, uma nota nos últimos 30 min ou depois da chegada do item mais velho.
  - Linhas R1–R6, a primeira que casa decide. Estados: `saudavel`, `coleta_parada`, `fila_pontuacao_travada` e **`indeterminado`** (acréscimo meu: API fora ou evidência contraditória → o Farol não chuta). Só `fila_pontuacao_travada` é reparável (allowlist).
- `src/observe.ts`: lê LIVE e SAMPLE pelo mesmo código. Fila lida de dois jeitos, sempre registrado na evidência: `admin` (pending-scores, autoritativo) ou `public-scan` (sonda ids públicos acima do item mais novo do feed; heurístico). Detecta cold start do Render (resposta > 15 s) e espera a coleta de catch-up assentar.
- `src/analysis.ts`: porta do `analyzer.go` (prompt v2 exato + parser `ParseAnalysis`).
- `src/sim/`: simulador SAMPLE com a mesma API do Horizon (coletor, pontuador, dedup/projeção, cada um com sua janela de falha), toda resposta com `X-Farol-Data: SAMPLE`, itens sintéticos e rotulados ("Sample: …", host `sample.farol.invalid`). Token admin do simulador é aleatório por processo, nunca o real.
- `src/store.ts`: trilha de auditoria por fonte (`data/live/`, `data/sample/`, nunca misturadas): um JSON por rodada + `decision-log.jsonl` append-only; `state/` é o que o checkpoint cobre.
- `src/web/`: sala de controle mínima (raia LIVE e raia SAMPLE separadas, linha do tempo de 7 manhãs, evidência por verificação, a cerca, a tabela de decisão publicada, a lista do que está pendente), JSON em `/api/runs`, `/api/runs/<id>`, `/api/runs/<id>/log`, `/api/decision-table`.

**Provas**
- Testes unitários da tabela de decisão (`test/diagnose.test.ts`, 26 casos): cada limiar na borda (passa no limite, falha 1 min além), cada linha R1–R6, as 81 combinações de resultados decidem e só `fila_pontuacao_travada` é reparável, discriminação coleta parada × fila travada, determinismo, slot cruzando meia-noite e virada do ano.
- Prompt do pontuador **idêntico byte a byte** ao `analyzer.go` do horizon-go (teste lê o fonte Go).
- Integração contra o simulador por HTTP real (`test/observe.integration.test.ts`): pipeline sã → R3; pontuador travado → R5 (coleta `pass`, idade/tendência/batimento `fail`), pelos dois métodos de leitura da fila; coletor travado → R2; API inalcançável → R1; token admin rejeitado → cai pra varredura pública, registra o motivo e o token não aparece no log.
- Logger redige chaves de credencial e qualquer valor de segredo registrado, até dentro de mensagens de erro (`test/log.test.ts`); o token nunca entra no objeto de config.
- **Rodada LIVE real** (`node src/cli.ts run --source live`, 26/12 13:56 BRT, só rotas públicas, sem token): 32 requisições, 66 s; coleta das 07:30 encontrada às 07:30:01, nota mais nova 07:30:24, fila vazia nas duas amostras (62 s) → `saudavel` por R3. Bate com a conferência manual que fiz antes no feed.
- Sala de controle servida de verdade (porta local), página e JSONs conferidos; o teste da sala achou e corrigiu um bug real (regex de rota de run rejeitava o `T`/`Z` maiúsculo do id).

## Passo 2: feito (contra o simulador), e como foi provado

**O laço** (`src/repair.ts`): `fence → checkpoint → list_pending → stage → pre_commit_verify → commit → post_commit_verify`, e em qualquer verificação que falhe: `rollback + escalate`. Cada passo vai pro log de decisão com evidência e atualiza o arquivo da rodada ao vivo.
- **Cerca**: só entra com `fila_pontuacao_travada`; kill switch (`FAROL_KILL_SWITCH`); sem acesso admin ou sem pontuador → escala; LIVE só escreve com `FAROL_LIVE_WRITES=on` (senão dry run: estagia e verifica, não escreve); teto de lote `FAROL_MAX_ITEMS_PER_REPAIR` (25); o cliente admin só tem as duas operações da allowlist.
- **Checkpoint** antes de qualquer escrita: `local-state` (snapshot do `state/`, restaurado sozinho) e, no Sprite, `sprite-env checkpoints create` (obrigatório; se falhar, não repara). Restore do Sprite fica com o humano (o id vai na escalada).
- **Estágio**: cada item pontuado pelo prompt exato do pipeline (`src/analysis.ts`) via endpoint compatível com OpenAI (no Sprite: gateway do OpenRouter, sem chave no Sprite). A linha de base de 7 dias é lida **antes** de qualquer chamada de modelo (base pequena demais → nenhuma chamada). Falha de pontuação acima de 50% → aborta sem escrever.
- **Verificação pré-escrita**: base ≥ 20 notas; média do lote dentro de max(1,5; 3·dp/√n) da média de 7 dias; lote ≥ 5 com notas todas iguais = modelo quebrado; faixa 0..10.
- **Escrita** item a item, para após 3 erros seguidos; `saved=false` (o pontuador do pipeline ganhou a corrida) é contado e é inofensivo.
- **Verificação pós-escrita**, com até 4 esperas de 15 s pro dedup/projeção: itens saíram da fila; o Horizon guardou exatamente as notas estagiadas (relidas item a item); cada item escrito chegou ao feed (ou foi marcado `duplicate`). É isso que "frescor restaurado" quer dizer: o feed que o vídeo lê.
- **Rollback**: restaura o `state/`, não grava `last-repair.json`, escala com a lista exata de ids escritos (a API não tem como despontuar). A trilha de auditoria sobrevive ao próprio rollback.

**Provas** (`npm run check`: 80/80)
- `test/repair.integration.test.ts`, simulador por HTTP real, 11 cenários: reparo verificado (todos os pendentes escritos via fallback, fila zerada, itens projetados, estado limpo, 7 passos na ordem); **modelo quebrado (nota 10 constante) barrado antes de qualquer escrita**, estado restaurado; **pontuação + dedup parados → escreve, a pós-verificação falha só em `written_in_feed`, rollback, escalada com os ids**, auditoria intacta; teto de lote (5 de 12+); kill switch (nada de checkpoint, modelo ou escrita); LIVE sem opt-in = dry run; coleta parada nunca chama o reparo; sem ponto de recuperação não repara; pontuador falhando aborta; sem pontuador escala; base pequena = zero chamadas de modelo.
- `test/admin.integration.test.ts`: lista em ordem com limite, 401 com token errado, guarda `score IS NULL` (segundo save = `saved:false`), 400 pra análise inválida, recusa http fora de localhost, modo gateway só com `sprite.internal` e sem token, **redirect nunca seguido** (servidor hostil 302) e token fora do log.
- `test/scorer.test.ts`, contra um stub compatível com OpenAI: prompt de sistema exato, temperatura 0, sem header de auth quando não há chave (modo gateway), chave local como Bearer e fora do log, saída fora do contrato rejeitada.
- `test/verify-checkpoint.test.ts`: bordas da distribuição, as três checagens pós-escrita, snapshot/restore/poda do checkpoint local, ids validados contra path traversal, parse do id do `sprite-env` com um binário falso (o real está pendente).
- **Teste de mutação** (prova de que os testes mordem): desligar o gate pré-escrita → 1 teste falha; rollback que não restaura nada → 2 falham; sanitizador de delimitador enfraquecido → 1 falha; R5 ignorando a tendência → 1 falha.
- 2ª rodada LIVE real com o reparo já ligado (14:08 BRT): **o Render estava dormindo, primeira resposta em 212 s**, cold start detectado e registrado, espera de assentamento, `saudavel` por R3, 365 s no total. Por causa dessa medição, o timeout da Automation passou de 10 para 20 min em `ops/sprite-setup.sh`.

**Risco conhecido pro teste real**: se a trava real for falta de cota do modelo do pipeline, o dedup (que também usa modelo) pode estar parado junto. Nesse caso o reparo escreve as notas, mas a pós-verificação falha em `written_in_feed` e o Farol faz rollback + escala, que é o comportamento certo. Só o teste com o token vai dizer qual caso acontece de verdade.

## Passo 3: feito (local), e como foi provado

**O que a sala de controle mostra** (`src/web/page.ts`, `src/serve.ts`): "Right now" com o último veredito de cada raia; raias LIVE e SAMPLE separadas, cada uma com as últimas 7 manhãs (deadline cumprido ou não, tipo de trava com a linha da tabela, evidência e limiar de cada verificação, cada passo do reparo, as duas verificações com os números, checkpoints, ids pra revisão humana quando houver, custo da rodada em requisições, chamadas de modelo, tokens e duração); contadores de reparos tentados/verificados/desfeitos; a cerca; a tabela de decisão publicada; a lista honesta do que falta. Rodada em andamento atualiza a página a cada 4 s, sem JavaScript. Visual: fundo liso, um acento, sem gradiente/badge/emoji, caixa normal.

**"Quebre agora"** (`POST /break`): três modos, **só o simulador**: (1) fila de pontuação travada → reparo verificado; (2) pontuação + dedup parados → o reparo escreve, a verificação falha, rollback e escalada; (3) coletor parado → fora da allowlist, escala. Cooldown de 120 s, um por vez, recusado com kill switch, modo validado. A falha simulada se cura sozinha em 20 min.

**Provas**
- `test/break.integration.test.ts`, pelo app inteiro (form POST → falha simulada → rodada SAMPLE em segundo plano → página): modo 1 termina `repaired` e a raia LIVE continua com **zero** rodadas; modo 2 termina `rolled_back`; modo 3 termina `coleta_parada`/`escalated` sem reparo; cooldown recusa e não cria rodada; modo inválido = 400; kill switch desabilita o botão e não cria rodada.
- **Demo real, relógio de verdade** (servidor local, 26/12 14:17 BRT): POST `/break` modo 1 → `fila_pontuacao_travada` por R5 → 7 passos `ok` → 11 itens escritos → pré e pós-verificação aprovadas → **77,8 s de rodada, 82 s do clique ao fim**. Meta da missão: < 3 min.
- Screenshots em Chromium headless (página durante a rodada e depois, rodada expandida) conferidos a olho; deles saíram 6 correções de texto/layout (espaço solto, plural, custo "0 s" durante a rodada, dias vazios compactos, URL interna do simulador escondida, tempo de demo medido no texto).

## Decisões que a pesquisa mudou (com fonte)

1. **O que o rollback desfaz.** Restore de checkpoint de Sprite "substitui o filesystem e os serviços e reinicia; tudo escrito desde o checkpoint some" e restore é operação de fora (flyctl/API com token da org); de dentro só existe `sprite-env checkpoints create` (fonte: https://docs.fly.io/sprites/concepts/checkpoints.md). Um restore automático apagaria a própria evidência do reparo que falhou e exigiria token da org dentro do Sprite. Decisão: antes de cada reparo, **dois checkpoints**: o do Sprite (ponto de recuperação do ambiente, restore pelo humano) e um snapshot do `state/` do Farol (restaurado automaticamente no rollback). A trilha de auditoria fica fora do `state/`, então sobrevive ao rollback.
2. **Escrita no Horizon não tem desfazer.** O horizon-go não tem endpoint de "despontuar" e o `SaveScore` só grava onde `score IS NULL` (`ai.go`). Decisão: **verificação em duas fases**: distribuição das notas estagiadas contra os últimos 7 dias **antes** de escrever qualquer coisa; frescor do feed **depois**. Se a pós-verificação falhar: rollback do estado + escalada com a lista exata de ids escritos pra revisão humana.
3. **Token admin.** No Sprite, o conector Custom API anexa o token no gateway (`http://sprite.internal/v1/gateway/...`) e o Sprite nunca vê o token (fonte: https://docs.fly.io/sprites/concepts/connectors.md). Decisão: cliente admin com modo `gateway` (preferido no Sprite) e modo `env-token` lendo `HORIZON_ADMIN_TOKEN` (local, como pedido). Em qualquer modo: sem redirect, token só por https ou localhost.
4. **Diagnóstico sem token.** `/api/items/{id}` é público pra qualquer status (`isPublicReadPath` em `auth.go`), com `status`, `fetched_at`, `scored_at`; ids são sequenciais com buracos. Daí o método `public-scan`.
5. **Cadência real**: coletas às 07:30 e 16:30 America/Sao_Paulo, scheduler interno da API no Render com catch-up no boot (`.github/workflows/wake-and-collect.yml`).

## Próximo passo

Passo 4 da ordem de build: memória Pinecone (incidentes e histórias como vetores, busca de incidente parecido ao acordar, dedupe do brief, autoavaliação de ontem publicada) e arquivo Box (brief + relatório do incidente + log de decisões). Os dois dependem dos conectores do Sprite: dá pra escrever os clientes contra a doc e testar contra stubs, como fiz com o pontuador, mas a prova real fica pendente até existir Sprite. O campo `selfGrade` e o `state/` (coberto pelo checkpoint) já estão no lugar pra isso.

## Bloqueios e pendências

- **Sprite (billing bloqueado):** criar Sprite + limite de gasto, serviço http público, Automation das 06:45, checkpoint de Sprite real, conectores. Tudo escrito em `ops/sprite-setup.sh`, nada executado. A verificar no Sprite: se `sprite-env checkpoints create` funciona dentro de uma Automation exec (a doc diz que pelo HTTP exec API retorna 409) e se a imagem base tem Node 24.
- **Token admin do Horizon:** não disponível. **Pendente: teste ponta a ponta do reparo LIVE**, nesta ordem: (1) `HORIZON_ADMIN_TOKEN` no ambiente, `FAROL_LIVE_WRITES` desligado → rodada LIVE em dry run (lê a fila de verdade, estagia, verifica, não escreve); (2) com você olhando, `FAROL_LIVE_WRITES=on` numa trava real; (3) no Sprite, trocar o token pelo conector Custom API.
- **Modelo de pontuação:** sem chave/conector aqui, então o `LlmScorer` só foi testado contra um stub local. Pendente: uma chamada real pelo conector OpenRouter no Sprite e a escolha do modelo (`FAROL_LLM_MODEL`).
- **Decisão sua (Jp):** horário do despertar. Deixei 06:45 (antes do slot das 07:30, como na missão), mas às 06:45 a coleta das 07:30 ainda não aconteceu, então o Farol confere a coleta das 16:30 de ontem. Se o "deadline" do vídeo depende da coleta das 07:30, o despertar certo é ~08:15. É só trocar o cron.
- **Autor dos commits:** configurei localmente `Jpdev <jpdev@farol.invalid>` de propósito, pra não vazar o e-mail do trabalho num repositório pessoal e público. Troque pelo seu e-mail pessoal antes do push (`git config user.email ...` + `git rebase --root --exec 'git commit --amend --no-edit --reset-author'`).
