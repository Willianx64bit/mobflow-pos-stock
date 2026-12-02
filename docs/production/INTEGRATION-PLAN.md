# MobFlow PDV — integração Neon + Desktop (Production)

Atualizado em 2026-12-02.

## Base e proteção
- Branch de trabalho criada a partir de `migration/neon-preparation`.
- Branches `migration/neon-preparation` e `desktop/exe-fast-export-integrity` preservadas.
- Nenhum merge, rebase, migration SQL, alteração de banco ou deploy realizado nesta etapa.
- Preview e domínios `-gestao` permanecem intocados.

## Evidências comparadas
- `migration/neon-preparation` e `desktop/exe-fast-export-integrity` estão divergentes (553 commits exclusivos da branch desktop e 201 commits exclusivos da migration, conforme comparação GitHub).
- `src/lib/sync-outbox.ts`: desktop acrescenta domínio `receivables`, endpoint de recebíveis, ordenação monotônica de timestamps, limpeza de comandos separada, retorno de `lastError` e exige confirmação explícita `body.ok === true` antes de reconhecer envio.
- `src/lib/store.ts`: diferença ampla (centenas de alterações estruturais). Não substituir integralmente; requer reconciliação por domínio e preservação de tipos/contratos Neon.
- Desktop adiciona runtime Electron local, cache/catalogação offline, busca local e workflow Windows.
- `desktop-wrapper/app-config.cjs` ainda restringe o host a `mobflow-pdv-gestao.vercel.app`; não trocar até os novos domínios Production serem testados e aprovados.
- Workflow `build-mobflow-exe.yml` compila shell local, roda testes focados, empacota EXE e executa smoke test de inicialização offline. Depende da variável de Actions `MOBFLOW_PRODUCTION_NEON_REALTIME_URL`; sem ela usa fallback incremental.

## Bloqueios antes de promover código
1. Reconciliar `store.ts` por partes: tipos, catálogo, vendas, recebíveis/fiado, estoque, caixa e persistência local.
2. Revisar contratos e testes da outbox para garantir que endpoints Neon aceitem o formato `receivables` e que falhas não sejam reconhecidas como sucesso.
3. Confirmar migrações e schema Neon compatíveis com paginação de catálogo, filtros de estoque, recebíveis e soft-delete.
4. Verificar rotas e autenticação Better Auth em todos os endpoints usados pelo runtime desktop.
5. Executar workflows de testes e build na branch de integração antes de abrir PR para Production.

## Regra de segurança
Não copiar arquivos grandes do desktop por cima da migration sem revisão. Não aplicar migrations `_DRAFT.sql` ou migrations desktop automaticamente. Não configurar domínios/segredos de Production com valores de Preview. Não publicar nem alterar os projetos Preview.

## Verificação adicional de contratos (2026-12-02)
- A API Neon `/api/mobflow/receivables` existe nas duas branches e compartilha a mesma base transacional/idempotente. A branch desktop ajusta a leitura/retorno do histórico para incluir `idempotency_key`; preservar esse contrato ao reconciliar o estado visual de fiado no `store.ts`.
- A rota de vendas também compartilha o contrato principal entre as branches.
- A rota de estoque tem diferenças estruturais mais sensíveis: a branch migration inclui leitura de histórico legado em `app_state`, enquanto a branch desktop remove esse bloco e modifica o shape de entrada. Não copiar a rota desktop inteira sem validar compatibilidade com dados e histórico existentes.
- A API de produtos desktop acrescenta leitura de detalhes/paginação e suporte de imagem com `Buffer`; exige conferir runtime Node/Nitro e configuração de armazenamento R2 antes de incorporar.
- O workflow Windows usa build local do app, smoke test de inicialização sem internet, validação de rotas profundas e checksum SHA-256. A compilação oficial depende de variáveis GitHub Actions próprias para o endpoint Realtime Production; não configurar com URL Preview.
- A pesquisa textual do GitHub não retornou hits para Supabase nos branches consultados (a pesquisa indexada cobre o branch padrão, portanto isso NÃO prova ausência de referências). A auditoria Supabase permanece aberta e deve usar varredura completa dos arquivos de cada branch antes de retirar qualquer variável/função.

## Etapa de integração 1 — fila incremental (2026-12-02)
- Integrado seletivamente em `src/lib/sync-outbox.ts`, sem substituir o arquivo inteiro da branch Neon:
  - novo domínio `receivables` e rota `/api/mobflow/receivables`;
  - ordenação monotônica de comandos criados sem timestamp explícito;
  - reconhecimento de comando somente quando HTTP é sucesso e o corpo contém `ok: true`;
  - diagnóstico `lastError` no resultado da fila e no resultado agregado de sincronização;
  - parâmetro `deliveryMode=automatic` explícito e codificado no pull padrão.
- Preservados os métodos de bootstrap `isBootstrapped/markBootstrapped` e os escopos de cursor já existentes na branch Neon. Isso evita importar a remoção desses contratos que ocorreu na branch desktop.
- Atualizados testes unitários de `src/test/sync-outbox.test.ts` para o endpoint de recebíveis, ordenação, confirmação explícita, diagnóstico de falha e parâmetro de modo.
- Atualização posterior: o `store.ts` da branch de integração já conecta o EXE ao domínio `receivables`; a ação gera chave idempotente, valida sessão/empresa, tenta o endpoint transacional e só usa a outbox após falha de transporte. O estado local do recebimento é atualizado após a confirmação do comando. A validação integrada real ainda está pendente.
- Validação: commits registrados na branch. A execução dos testes ainda não foi confirmada nesta etapa; não declarar build/teste aprovado até rodar CI.


## Auditoria do fluxo transacional em `store.ts` (2026-12-02)
- Histórico da auditoria: a versão inicial da branch Neon tinha `enqueueDomainCommand` limitada a `sales | cash | stock`. A branch de integração atual já incorporou o fluxo Electron e o domínio `receivables`; esta constatação descreve o estado anterior e não deve ser usada como status atual.
- A branch desktop implementa um fluxo mais seguro para o EXE: gera uma chave idempotente estável; valida `/api/mobflow/session-context` e o `accountId` da empresa; tenta primeiro o endpoint transacional Neon; só grava na outbox se ocorrer falha de transporte; erros HTTP de autenticação/regra de negócio são devolvidos ao operador, sem mascarar como offline.
- No sucesso online, o desktop dispara pull incremental pelo cursor, em vez de baixar o snapshot completo após cada venda/caixa/estoque. Para recebíveis, também marca como sincronizado o pagamento local correspondente à chave idempotente.
- O caminho desktop usa `isDesktopRuntime()`, `isDesktopTransportUnavailable()`, `flushSyncOutbox()`, estado `mobflow-desktop-offline` e backup local da outbox. Essas dependências e o ciclo de retomada precisam ser integrados juntos; copiar somente o bloco de checkout deixaria o sistema inconsistente.
- A branch desktop também tem dependências adicionais de catálogo offline (`product-catalog`, `product-search`), cache por empresa e inicialização/hidratação próprias. Não transplantar o arquivo `store.ts` completo.
- Atualização posterior: `enqueueDomainCommand` já aceita `receivables`, e `addFiadoPayment` no runtime Electron usa esse domínio. `createSyncCommand` mapeia recebíveis para `/api/mobflow/receivables`. Não considerar o Fiado offline aprovado até testar o fluxo com Electron, IndexedDB, API Neon e reconexão.
- Decisão técnica: não fazer um port parcial do bloco desktop ainda. Próxima etapa é mapear o ciclo completo de sessão, bootstrap/cache por empresa, flush/retry da outbox e confirmação do checkout, depois portar em commits pequenos com testes. Prioridade: impedir que o carrinho seja limpo ou a venda seja apresentada como concluída antes da confirmação online ou da persistência local durável.
- Validação: inspeção estática de ambas as versões do arquivo. Nenhum teste/build foi executado e nenhum comportamento foi declarado aprovado.


## Ciclo de preparação e retomada offline (auditoria estática)
- O desktop não libera offline só porque existe um snapshot no `localStorage`: exige vínculo com o `OWNER_KEY` da empresa autenticada, timestamp de sincronização válido (janela máxima de 7 dias), coleções operacionais completas e chave Pix; o catálogo pode estar no IndexedDB dedicado.
- A validação do modo offline também exige Service Worker ativo, shell e scripts de rotas armazenados em cache. O EXE verifica isso separadamente de validar o snapshot.
- A abertura offline usa `hydrateStoreOffline(accountId)`, valida a empresa novamente, rejeita snapshot antigo/incompleto e carrega o catálogo persistente. Não reutilizar snapshot de outro CNPJ/empresa.
- A retomada online usa uma chamada autenticada a `/api/mobflow/session-context`; conectividade só é considerada recuperada quando a sessão Neon confirma o `accountId`. Depois restaura o backup local da outbox e tenta hidratar a empresa antes de limpar o estado offline.
- O flush automático e o botão de sincronização usam fila durável IndexedDB, backup de recuperação em localStorage, retry explícito de falhas permanentes e atualização incremental. O desktop mantém o cache da empresa isolado por tenant.
- Dependências identificadas para o port: `product-catalog`, `product-search`, Service Worker desktop, preparação offline, sessão offline/fiado e reconexão. Essas partes não existem em conjunto na branch Neon atual; o port deve trazer módulos/testes coordenados, não apenas a função de venda.
- A outbox da branch Neon já tem `flushSyncOutbox`, portanto essa função não precisa ser copiada da branch desktop. A branch desktop possui adicionalmente `clearCommands(tenantId)`, que apaga comandos sem apagar cursores/bootstrap; a branch Neon só possui `clearTenant`, que também limpa cursores e marcadores de bootstrap. Não usar `clearTenant` para limpar pendências operacionais, pois isso reinicia o estado incremental.
- Próximo port seguro: primeiro alinhar o ciclo de preparação/offline e testes isolados; em seguida runtime + probe autenticado + restauração/flush; por último adaptar a transação de venda/fiado e a confirmação do carrinho. O contrato do checkout precisa ser testado para garantir que erro real não seja confundido com falha de transporte e que a UI nunca zere o carrinho antes de persistência/commit.


## Checkout e retenção do carrinho (comparação de fluxo)
- A tela PDV `src/routes/index.tsx` já aguarda `confirmLastDomainCommand()` antes de limpar o carrinho; a limpeza usa `clearCartIfUnchanged(snapshot)`, preservando itens novos adicionados durante a requisição.
- Histórico da versão anterior à integração Electron: a branch Neon mantinha o carrinho quando a confirmação online falhava. Na branch de integração atual, o EXE diferencia venda sincronizada de venda pendente após persistência durável na outbox, e a tela só limpa o carrinho após confirmação do commit ou da fila local.
- Na branch desktop, quando a transação online confirma, a venda local é marcada como sincronizada; quando há falha de transporte e a outbox IndexedDB confirma persistência, o estado local recebe a venda e estoque como pendentes e só então limpa o carrinho. A mesma chave idempotente protege uma eventual repetição se a conexão cair depois do commit no Neon.
- Portanto, o port deve manter a confirmação atual do checkout, mas permitir uma segunda condição segura no EXE: confirmação de persistência local durável (não simples tentativa de enqueue) acompanhada de estado `pending`; nunca confundir essa condição com venda confirmada online. O estado visual deve distinguir claramente pendente/offline de sincronizado.


## Correção isolada da limpeza da outbox
- Adicionado `SyncOutbox.clearCommands(tenantId)`: remove apenas comandos pendentes/falhos daquele tenant, sem apagar cursores incrementais nem marcadores de bootstrap.
- Mantido `clearTenant(tenantId)` como operação de reset completo, explicitamente distinta da limpeza de operações.
- Não alterei o store nem liguei a limpeza a nenhuma ação da interface. Nenhuma operação existente foi apagada.
- Validação ainda pendente: testes automatizados/build. A implementação foi revisada estaticamente; não foi adicionada dependência de teste nem alterado o lockfile.


## Pipeline de validação para a branch de integração
- Criado `.github/workflows/integration-validation.yml` para executar `bun install --frozen-lockfile`, `bun run test` e `bun run build` em pushes da branch de integração e PRs para `migration/neon-preparation`.
- O primeiro deploy Vercel do commit anterior ficou `READY`; o commit que adiciona o workflow está com Preview em construção no momento desta atualização.
- A Vercel executa o build de aplicação, mas isso não substitui Vitest. O resultado do GitHub Actions ainda precisa ser confirmado; não declarar testes verdes antes do check aparecer.


## Atualização real da integração offline (2026-12-02 — branch de trabalho)
A auditoria anterior foi superada por ports seletivos. Os itens abaixo estão implementados na branch de integração, mas ainda precisam de teste manual no EXE real antes de qualquer merge:

- `src/lib/product-catalog.ts` foi trazido como módulo isolado de IndexedDB por tenant. A hidratação desktop baixa o catálogo ativo/inativo em páginas de até 500 itens, usando snapshot estável e cursor por nome/ID; antes de concluir a geração, confere a contagem no Neon. Falha ou interrupção preserva o catálogo ativo anterior.
- `store.ts` grava deltas de produto no catálogo offline quando estoque/preço/produto muda, sem substituir o snapshot completo em cada operação.
- A preparação offline verifica `OWNER_KEY`, catálogo não vazio, coleções de vendas/caixa/estoque/operações, dados da empresa, chave Pix e validade máxima de 7 dias. A abertura offline restaura somente o snapshot da empresa autorizada, rejeitando cache incompleto, inválido ou vencido.
- `__root.tsx` passou a reconhecer o runtime Electron, guardar autorização local criptografada apenas para operador PDV (sem salvar senha/cookie/token), restaurar a sessão local quando a API remota está indisponível e manter gerente online-only. A reconexão valida `/api/mobflow/session-context` e o `accountId`; não confia apenas em `navigator.onLine`.
- A fila desktop tenta primeiro a transação Neon com chave idempotente estável. Só falha de transporte permite guardar o comando na outbox durável IndexedDB (com backup local de recuperação); erro HTTP de sessão/regra de negócio não é disfarçado como offline.
- `performSyncNow` agora também executa `flushSyncOutbox` no caminho em que a sincronização incremental ainda está desabilitada. Ao reconectar, restaura backup, permite retry solicitado, envia pendências e atualiza o estado local após confirmação. A validade do cache só é renovada quando a fila está sem pendências/falhas.
- Checkout no EXE aplica venda e baixa de estoque somente após confirmação do Neon ou persistência durável da outbox; o carrinho só é limpo se continuar igual ao snapshot enviado. A venda local fica marcada como `pending` ou `synced`, e a tela lê o estado final da store para não exibir “venda salva offline” em uma venda online.
- Recebimento de fiado usa domínio `receivables` e só aparece no estado local depois de confirmação online ou persistência offline. A chave idempotente acompanha o pagamento.
- Caixa, ajuste de estoque, baixa e transferência receberam caminhos de fila offline no runtime desktop, com atualização local após a confirmação/persistência; as ações de caixa e ajuste impedem atualização otimista quando não foi possível preparar a fila.
- A busca do PDV reavalia o modo offline ao receber o evento de mudança de conectividade, usando o catálogo local completo; a pesquisa remota não é chamada enquanto a sessão estiver offline.

### Validação automatizada confirmada
- Commit validado: `234d82175b250c9be20111c54878100e65c9b4bf`.
- GitHub Actions — workflow `Integration validation`, run `46882882842`: sucesso.
- Testes: 184 passaram em 24 arquivos.
- Build de produção: sucesso.
- Vercel Preview: `READY` para o commit acima; URL `https://mobflow-pos-stock-ovciu9b2y-willianx64bit.vercel.app`.
- Branch de integração: 33 commits à frente de `migration/neon-preparation`, zero atrás. PR #41 continua draft e sem merge.

### Pendências reais
1. Teste manual do fluxo completo no EXE: login online, preparação de catálogo, fechar e abrir sem internet, busca/código de barras, abrir/fechar caixa, venda em dinheiro/cartão/Pix/fiado, baixa/transferência, reconexão e confirmação de que cada comando foi aplicado uma única vez.
2. Revisar comportamento de falha de IndexedDB/backup e erro de regra de negócio online; a validação automatizada atual não simula todo o runtime Electron nem um Neon real.
3. Integrar/validar os restantes fluxos de Operações e anexos/documentos offline; alguns anexos continuam online-only.
4. Compilar EXE com o workflow desktop usando as variáveis Production corretas. Ainda não foi gerado nem publicado novo instalador.
5. Não apontar o EXE para o novo domínio Production, não alterar os domínios oficiais, não aplicar migrations e não mexer no Supabase até os testes acima e a configuração de Production estarem concluídos.


## Runtime Electron local — build de integração concluído (2026-12-02)
- Copiados seletivamente da branch desktop para a branch de integração os módulos `desktop-wrapper/` (main, preload, local runtime, sessão offline, tela offline, config e testes), `public/mobflow-desktop-sw.js` e o modo SPA local em `vite.config.ts`. O modo SPA só ativa com `MOBFLOW_DESKTOP_BUILD=1`; o build web normal permanece inalterado.
- Adicionado workflow `.github/workflows/build-mobflow-exe.yml` com branch `integration/neon-desktop-production`. O artefato é nomeado explicitamente como teste de integração e não incorpora URL Realtime nem segredo Production. O `app-config.cjs` continua limitado ao host atual `mobflow-pdv-gestao.vercel.app`; não é o instalador oficial para o novo domínio Production.
- Primeira tentativa de build EXE detectou `ReferenceError: window is not defined` no `RootComponent` durante o prerender do shell SPA. Corrigido o acesso a `window.mobflowDesktop` no render para ser seguro no SSR; a segunda tentativa passou.
- Workflow Windows run `46884482046` concluiu com sucesso:
  - build local SPA e verificação do shell: sucesso;
  - testes do app: 184 testes em 24 arquivos aprovados;
  - testes Electron/offline-session: sucesso;
  - instalador `MobFlow-Setup-1.1.0-x64.exe` gerado e maior que 10 MB;
  - checksum SHA-256: `05096914825e9aecbee9a04cbe001ad0d861878b2248f1323c7295f652125499`;
  - instalação silenciosa e duas inicializações Electron consecutivas sem internet: aprovadas, mantendo a mesma origem local;
  - artefato de teste `mobflow-windows-exe-integration-test-1.1.0` publicado no GitHub Actions, artifact ID `15606575215`, expira em 2027-01-01.
- Link do run/artefato: https://github.com/Willianx64bit/mobflow-pos-stock/actions/runs/46884482046
- Isso valida empacotamento e shell local, não a operação real de venda/estoque/fiado offline contra Neon. O artefato é somente teste e não deve substituir o EXE atualmente usado nem ser divulgado como instalador oficial.


## Atualização de auditoria — 02/12/2026

A contagem anterior de 33 commits à frente era uma fotografia histórica. Na comparação mais recente, a branch `integration/neon-desktop-production` está 62 commits à frente e zero atrás de `migration/neon-preparation` (inclui commits de documentação desta Etapa 2). O PR #41 continua aberto, draft e sem merge.

- O build web/Preview e a validação automatizada do código passaram no commit de código `ac7e0c7`; o Preview correspondente ficou READY.
- O workflow Windows EXE #408 também passou todas as etapas, incluindo instalação e inicialização local sem internet. O artefato é de teste e não representa release Production.
- A falha anterior de prerender (`window is not defined`) foi corrigida movendo a detecção do runtime Electron para depois da montagem no cliente.
- `desktop-wrapper/app-config.cjs` continua fixo em `https://mobflow-pdv-gestao.vercel.app/`; não alterar até a nova Production ser aprovada.
- A branch de integração não tinha variáveis Vercel Preview específicas na última consulta; build READY não comprova login, Neon ou sincronização real.

O mapa consolidado de Vercel, Neon, Admin, PDV, R2, Resend, Supabase, migrations e variáveis está em [ETAPA-2-MAPA-PRODUCTION.md](./ETAPA-2-MAPA-PRODUCTION.md). Ele registra os bloqueios e a regra de não aplicar migrations nem trocar domínios sem aprovação.


## Continuação da integração — autorização offline do Fiado (02/12/2026)

Portada seletivamente da branch desktop para `integration/neon-desktop-production`:
- `src/lib/offline-fiado-auth.ts`: valida sessão PDV cacheada, mesma empresa/operador, permissão Fiado e validade máxima de 7 dias.
- `src/lib/fiado-password.ts`: valida online normalmente; em offline/erro de transporte, exige sessão local válida e revalida a senha com o cofre criptografado do Electron.
- `src/routes/fiado.tsx`: passa a usar o helper comum, sem duplicar o login HTTP.
- `src/test/offline-fiado-auth.test.ts`: cobre empresa/operador/role/permissão, validade de 7 dias e timestamp futuro.

A infraestrutura IPC/preload e o cofre `safeStorage` já estavam presentes e idênticos nas duas branches; não foi necessário substituir arquivos do Electron.

Validação do commit `26087df`:
- GitHub Actions `Integration validation #121`: testes automatizados concluídos com sucesso e build de produção concluído com sucesso.
- Vercel Preview correspondente: deployment READY.
- PR #41 continua aberto/draft/sem merge; Production não foi publicada.
- O EXE ainda não foi recompilado com esta alteração; a validação de runtime Windows offline fica para a etapa de build dedicado após o conjunto de integrações.


## Continuação da integração — busca persistente do catálogo offline (02/12/2026)

Integração seletiva do mecanismo de busca que já existia na branch desktop:
- `flexsearch@0.8.212` adicionado em `package.json` e `bun.lock`.
- `src/lib/offline-search-engine.ts`: índice IndexedDB por empresa, fingerprint para validar cache, rebuild em lotes de 500 e aplicação incremental de deltas.
- `src/lib/product-search.ts` e `src/lib/product-search.worker.ts`: cliente worker dedicado, busca sem acentos, códigos de barras, nomes e categorias; worker mantém indexação fora da thread do PDV.
- `src/routes/index.tsx`: busca persistente em offline, fallback local limitado a 50 resultados e mantém pesquisa remota quando online.
- `src/lib/store.ts`: atualiza o índice local nas mudanças do catálogo e eventos incrementais, sem substituir o store inteiro.
- `src/test/product-search.test.ts`: testes da busca local e do índice de códigos.

Validação da revisão atual da branch (commit `53f21f8`, que também contém ajustes paralelos de autenticação):
- GitHub Actions `Integration validation #153`: testes automatizados passaram e build de produção passou.
- Vercel Preview correspondente: READY.
- O teste persistente de IndexedDB/FlexSearch ainda não está no conjunto da validação da branch; o build e os testes de busca local passaram. Validar a persistência no smoke test Windows dedicado antes do EXE candidato.
- PR #41 permanece draft e sem merge. Nenhuma publicação Production.


## Revalidação de estado — 2026-12-02 (rodada de continuidade)
- Comparação GitHub atual: `integration/neon-desktop-production` está 123 commits à frente e 0 atrás de `migration/neon-preparation`. O número anterior de 55/68 commits estava desatualizado.
- Comparação Admin atual: `migration/neon-preparation` está 195 commits à frente e 0 atrás de `main`; a promoção segue bloqueada até validação de banco, Auth e R2.
- GitHub Actions no commit `a9e24e8783e61c1da1492374923a2bef45190ce1`: `Integration validation` concluído com sucesso (run 46899947364).
- Projetos Vercel novos consultados novamente: Admin e PDV continuam com zero deployments. Não estão operacionais.
- Neon PDV Operational Production (`mobflow_pdv_prod`) consultado read-only: zero tabelas públicas de aplicação; conexão administrativa observada como `mobflow_owner`. Não configurar a aplicação com essa conexão.
- Neon PDV Auth Production (`mobflow_pdv_auth`) consultado read-only: zero tabelas públicas de aplicação; conexão observada como `mobflow_auth`. Schema e runtime ainda precisam ser preparados.
- Inspeção estática atual do fluxo Fiado no desktop: o domínio `receivables` cria comando com idempotency key; tenta sessão autenticada e POST transacional antes de fallback offline; só grava em IndexedDB após falha de transporte; a interface aguarda `confirmLastDomainCommand()` antes de atualizar o saldo local. A API transacional valida tenant, venda Fiado concluída, saldo, forma e idempotência.
- Limitação remanescente: inspeção estática não substitui teste integrado com Electron, Neon e retomada online. Fiado offline ainda não está aprovado para Production.
- Nenhum deployment, migration, alteração de dados, variável, domínio ou alias foi realizado nesta rodada.
