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
- A API Neon de recebíveis já existe na branch de integração, mas o `store.ts` ainda não está conectado ao novo domínio. O uso offline de recebimentos/fiado continua pendente.
- Validação: commits registrados na branch. A execução dos testes ainda não foi confirmada nesta etapa; não declarar build/teste aprovado até rodar CI.


## Auditoria do fluxo transacional em `store.ts` (2026-12-02)
- A branch Neon atual tem uma função `enqueueDomainCommand` menor, limitada a `sales | cash | stock`. Ela não detecta runtime Electron, não valida sessão por tentativa transacional no caminho offline e não tem fallback desktop por erro de transporte.
- A branch desktop implementa um fluxo mais seguro para o EXE: gera uma chave idempotente estável; valida `/api/mobflow/session-context` e o `accountId` da empresa; tenta primeiro o endpoint transacional Neon; só grava na outbox se ocorrer falha de transporte; erros HTTP de autenticação/regra de negócio são devolvidos ao operador, sem mascarar como offline.
- No sucesso online, o desktop dispara pull incremental pelo cursor, em vez de baixar o snapshot completo após cada venda/caixa/estoque. Para recebíveis, também marca como sincronizado o pagamento local correspondente à chave idempotente.
- O caminho desktop usa `isDesktopRuntime()`, `isDesktopTransportUnavailable()`, `flushSyncOutbox()`, estado `mobflow-desktop-offline` e backup local da outbox. Essas dependências e o ciclo de retomada precisam ser integrados juntos; copiar somente o bloco de checkout deixaria o sistema inconsistente.
- A branch desktop também tem dependências adicionais de catálogo offline (`product-catalog`, `product-search`), cache por empresa e inicialização/hidratação próprias. Não transplantar o arquivo `store.ts` completo.
- Na branch de integração, os únicos pontos de chamada atuais de `enqueueDomainCommand` são caixa, venda e estoque; não há ainda chamada de recebíveis/fiado conectada à outbox. A ampliação do tipo isoladamente não faria o fiado offline funcionar.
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
- Na branch Neon atual, quando o envio fica offline, o comando pode ser salvo na outbox, mas a promessa rejeita para informar que ainda não houve confirmação; a tela mantém carrinho e não registra a venda/baixa de estoque localmente. Isso evita falso sucesso, mas ainda não entrega o fluxo offline completo esperado para o EXE.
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
