# STATUS — Farol (Hack-mas Fly.io)

Atualizado: 2026-12-26 (sáb), ~14:30 BRT. Build local nesta máquina: **a conta Fly está bloqueada no billing, não existe Sprite ainda.**

## Resumo

| Passo da ordem de build | Estado | Prova |
|---|---|---|
| 1. Esqueleto: leitura do feed real, tabela de decisão, sala de controle mínima | **Feito** (local) | 49 testes verdes; rodada LIVE real contra a produção às 13:56 BRT: `saudavel` por R3 com evidência real |
| 1. Automation acordando | **Pendente (Sprite)** | definição escrita em `ops/sprite-setup.sh`, nunca executada |
| 2. Laço de reparo checkpoint → verificação → rollback | em andamento | — |
| 3. Sala de controle completa + "quebre agora" | a fazer | — |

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

## Decisões que a pesquisa mudou (com fonte)

1. **O que o rollback desfaz.** Restore de checkpoint de Sprite "substitui o filesystem e os serviços e reinicia; tudo escrito desde o checkpoint some" e restore é operação de fora (flyctl/API com token da org); de dentro só existe `sprite-env checkpoints create` (fonte: https://docs.fly.io/sprites/concepts/checkpoints.md). Um restore automático apagaria a própria evidência do reparo que falhou e exigiria token da org dentro do Sprite. Decisão: antes de cada reparo, **dois checkpoints**: o do Sprite (ponto de recuperação do ambiente, restore pelo humano) e um snapshot do `state/` do Farol (restaurado automaticamente no rollback). A trilha de auditoria fica fora do `state/`, então sobrevive ao rollback.
2. **Escrita no Horizon não tem desfazer.** O horizon-go não tem endpoint de "despontuar" e o `SaveScore` só grava onde `score IS NULL` (`ai.go`). Decisão: **verificação em duas fases**: distribuição das notas estagiadas contra os últimos 7 dias **antes** de escrever qualquer coisa; frescor do feed **depois**. Se a pós-verificação falhar: rollback do estado + escalada com a lista exata de ids escritos pra revisão humana.
3. **Token admin.** No Sprite, o conector Custom API anexa o token no gateway (`http://sprite.internal/v1/gateway/...`) e o Sprite nunca vê o token (fonte: https://docs.fly.io/sprites/concepts/connectors.md). Decisão: cliente admin com modo `gateway` (preferido no Sprite) e modo `env-token` lendo `HORIZON_ADMIN_TOKEN` (local, como pedido). Em qualquer modo: sem redirect, token só por https ou localhost.
4. **Diagnóstico sem token.** `/api/items/{id}` é público pra qualquer status (`isPublicReadPath` em `auth.go`), com `status`, `fetched_at`, `scored_at`; ids são sequenciais com buracos. Daí o método `public-scan`.
5. **Cadência real**: coletas às 07:30 e 16:30 America/Sao_Paulo, scheduler interno da API no Render com catch-up no boot (`.github/workflows/wake-and-collect.yml`).

## Próximo passo

Passo 2: laço de reparo (cerca → checkpoint → listar pendentes → estagiar notas pelo prompt exato → verificar distribuição → escrever → verificar frescor → ou rollback + escalada), com testes de integração contra o simulador: reparo verificado, gate pré-escrita barrando um modelo quebrado, pós-verificação falhando → rollback, kill switch, teto de lote, LIVE sem opt-in = dry run.

## Bloqueios e pendências

- **Sprite (billing bloqueado):** criar Sprite + limite de gasto, serviço http público, Automation das 06:45, checkpoint de Sprite real, conectores. Tudo escrito em `ops/sprite-setup.sh`, nada executado. A verificar no Sprite: se `sprite-env checkpoints create` funciona dentro de uma Automation exec (a doc diz que pelo HTTP exec API retorna 409) e se a imagem base tem Node 24.
- **Token admin do Horizon:** não disponível. O teste ponta a ponta do reparo LIVE fica pendente.
- **Decisão sua (Jp):** horário do despertar. Deixei 06:45 (antes do slot das 07:30, como na missão), mas às 06:45 a coleta das 07:30 ainda não aconteceu, então o Farol confere a coleta das 16:30 de ontem. Se o "deadline" do vídeo depende da coleta das 07:30, o despertar certo é ~08:15. É só trocar o cron.
- **Autor dos commits:** configurei localmente `Jpdev <jpdev@farol.invalid>` de propósito, pra não vazar o e-mail do trabalho num repositório pessoal e público. Troque pelo seu e-mail pessoal antes do push (`git config user.email ...` + `git rebase --root --exec 'git commit --amend --no-edit --reset-author'`).
