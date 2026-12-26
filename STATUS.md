# STATUS — Farol (Hack-mas Fly.io)

Atualizado: 2026-12-26 (sáb), ~15:10 BRT, fim do passe 3. Tudo abaixo marcado "provado" foi conferido neste passe, no Sprite ou com os testes. O que não foi provado está escrito como pendente.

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
