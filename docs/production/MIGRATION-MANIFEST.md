# Manifesto de migrações MobFlow — preparação Production

Atualizado em 02/12/2026. Inventário estático da branch `integration/neon-desktop-production`.
**Este documento não autoriza execução. Nenhuma migração foi aplicada por causa deste inventário.**

## Destinos lógicos

- **PDV operacional:** dados de empresa, produtos, vendas, caixa, estoque, sincronização e funções operacionais.
- **PDV Auth:** Better Auth (`user`, `session`, `account`, `verification`) e credenciais.
- **Banco operacional compartilhado/Admin:** tabelas de cobrança e auditoria consumidas pelo Admin; requer papel Admin de privilégio mínimo.
- **Preview/teste:** migrações com papéis, nomes de branch, dados ou owners específicos do ambiente atual.
- **DRAFT:** não executável; depende de revisão e ensaio.

## Inventário e classificação

| Arquivo | Destino candidato | Estado / bloqueio |
|---|---|---|
| `0001_initial_schema.sql` | PDV operacional | Baseline de teste; não é baseline Production validada |
| `0002_neon_auth_identity_links.sql` | PDV operacional (se Neon Managed Auth permanecer) | Reavaliar: Better Auth separado muda a necessidade desta ponte |
| `0003_runtime_role_and_auth_subject_policy.sql` | PDV operacional | Papel `mobflow_api`; revisar grants e modelo de identidade |
| `0004_better_auth_core_schema.sql` | PDV Auth | Separar do banco operacional; criar runtime Auth dedicado |
| `0005_incremental_sync_foundation.sql` | PDV operacional | Aditiva; validar RLS, sequência e idempotência em ensaio |
| `0006_operational_relational_foundation_DRAFT.sql` | PDV operacional | DRAFT; não executar |
| `0006_realtime_signal_without_rls.sql` | PDV operacional | Realtime; dependência de 0005 e endpoint autenticado |
| `0007_incremental_sales_cash_event_compatibility_DRAFT.sql` | PDV operacional | DRAFT; numeração duplicada |
| `0007_realtime_signal_automatic_only.sql` | PDV operacional | Depende de eventos e funções anteriores; revisar grants |
| `0008_app_state_relational_backfill_DRAFT.sql` | PDV operacional | DRAFT; backfill destrutivo em escopo controlado; exige snapshot, checksum, ensaio e rollback |
| `20261107010000_admin_billing_settings.sql` | Operacional compartilhado/Admin | Originou-se em QA; revisar contrato e RLS |
| `20261110030000_preview_auth_runtime_permissions.sql` | Preview/teste | Papéis `mobflow_api_test*`; não copiar |
| `20261110040000_reconcile_preview_billing_price.sql` | Preview/teste | Correção de preço específica; nunca executar em Production sem decisão comercial explícita |
| `20261110050000_public_signup_runtime_permissions.sql` | Preview/teste | Usa `mobflow_admin_auth_preview`; reescrever com papel Production |
| `20261110060000_signup_dedicated_role_grants.sql` | Preview/teste | Papel `mobflow_signup_preview`; reescrever |
| `20261110070000_signup_rls_and_subscription_gate.sql` | Preview/teste | Referencia branch/db e papéis Preview; reescrever e validar isolamento |
| `20261110130000_fix_login_profile_rls.sql` | PDV operacional | Rever função SECURITY DEFINER, contexto tenant e owner |
| `20261110140000_fix_pdv_login_role_permissions.sql` | Preview/teste | Concede role a `mobflow_admin_data_preview`; não copiar |
| `20261110160000_manager_password_security_definer.sql` | PDV operacional/Auth conforme split | Owner `mobflow_pdv_test_owner`; reescrever e revisar segredos |
| `20261110173000_create_pdv_user_security_definer.sql` | PDV operacional/Auth conforme split | Owner e role Preview/teste; substituída em parte pelo lifecycle split |
| `202611120001_grant_manager_password_helpers_to_api.sql` | PDV operacional | Grant para `mobflow_api`; validar função e papel final |
| `202611120002_list_pdv_users_with_manager_permission.sql` | PDV operacional | Owner de teste; revisar tenant e autorização Gerência |
| `202611120003_delete_pdv_user_security_definer.sql` | PDV operacional/Auth conforme split | Soft-delete histórico mais novo; evitar aplicar versões duplicadas |
| `202611130001_auth_security_state.sql` | PDV operacional ou Auth (decisão pendente) | Determinar qual DB é fonte de rate-limit e segurança |
| `202611130002_login_audit_events.sql` | PDV operacional/Auth (decisão pendente) | Definir retenção e acesso do Admin |
| `202611140001_login_audit_altitude.sql` | Mesmo destino de login audit | Dependente de 130002 |
| `20261115_billing_plan_prices.sql` | Operacional compartilhado/Admin | Compatibilidade de planos; revisar valores NULL e Admin API |
| `20261115_company_scoped_pdv_usernames.sql` | PDV operacional | Rever índices, unicidade por empresa e funções SECURITY DEFINER |
| `20261115_subscription_payment_events.sql` | Operacional compartilhado/Admin | Cabeçalho indica Preview; revisar idempotência e papel Admin |
| `20261115_subscription_plan_contract_snapshot.sql` | Operacional compartilhado/Admin | Preservar contratos legados e validar cálculos |
| `202611260001_soft_delete_pdv_users_with_history.sql` | PDV operacional/Auth conforme split | Owner `mobflow_pdv_test_owner`; reconciliar com lifecycle split |
| `202612020001_auth_database_split_user_lifecycle.sql` | PDV operacional + PDV Auth (duas etapas coordenadas) | Ensaio obrigatório; não é uma transação cross-database; retry/compensação requer teste |

## Regras de sequenciamento

1. Não usar a numeração do nome como ledger: há dois arquivos 0006 e dois 0007, além de DRAFTs.
2. Criar manifestos independentes para PDV operacional, PDV Auth e banco operacional compartilhado/Admin.
3. Antes de aplicar: fixar commit, calcular SHA-256 do conteúdo SQL, registrar checksum, dependências, owner, grants, RLS e estado prévio.
4. Não executar migrações Preview, correções de preço Preview ou DRAFTs em Production.
5. Não usar owner como conexão da aplicação. Criar papéis runtime distintos e sem BYPASSRLS.
6. Rever todas as funções SECURITY DEFINER: owner, search_path, validação tenant, execute grants e referências a `session_user`.
7. O split Auth/operacional não é atômico entre bancos. Criar comportamento retryável e teste de falha parcial antes de qualquer migração real.
8. Backfill relacional somente depois de snapshot verificável, contagem por tenant, checksum, teste de repetição e rollback ensaiado.

## Próximas verificações obrigatórias

- Capturar catálogo real de roles, memberships, default privileges, grants, owners de funções e políticas RLS em cada branch de ensaio.
- Comparar o SQL de cada migração com o catálogo da branch alvo e identificar o que já existe.
- Ensaiar criação de usuário, alteração de senha, desativação/remoção e retry de credencial entre bancos.
- Ensaiar o backfill DRAFT sem apagar `app_state`, medindo divergências por empresa.
- Só então gerar os scripts finais imutáveis para cada destino.

## Integridade da fonte

Os identificadores de blob GitHub são usados no inventário técnico como referências de versão, não como SHA-256. Checksums SHA-256 locais ainda precisam ser calculados antes do primeiro ensaio de execução.


## Auditoria adicional de roles — branch de ensaio `mobflow-historical-rehearsal-20261109`

Leitura somente; nenhum grant ou dado foi alterado.

- `mobflow_admin_data_prod` é membro de `mobflow_admin_data_preview`. Portanto herda privilégios do papel Preview; **não é seguro reutilizá-lo como role Admin Production**.
- `mobflow_pdv_prod` é membro de `mobflow_api`. A herança inclui os grants do runtime PDV no ensaio; revisar se esse é o desenho intencional antes de replicar em Production.
- `mobflow_pdv_test_owner` tem memberships com `ADMIN OPTION` para vários papéis, incluindo Admin Preview, PDV API, signup Preview e PDV Prod. Esse owner de ensaio não pode ser copiado para Production.
- As 15 funções SECURITY DEFINER listadas no catálogo são de propriedade de `mobflow_pdv_test_owner`, incluindo criação/remoção/listagem de usuários PDV, login, credenciais e segurança da Gerência.
- Os privilégios diretos de `mobflow_admin_data_preview` incluem operações DELETE/INSERT/UPDATE em tabelas de autenticação Better Auth (`user`, `account`, `session`, `verification`) além de dados operacionais. Isso viola a separação pretendida após mover Better Auth para DB próprio.
- O papel `mobflow_api` tem grants de escrita em várias tabelas operacionais, incluindo caixa, vendas, estoque, fiado e catálogo. A política RLS precisa ser validada por tabela e por função; grants amplos não substituem isolamento por tenant.
- O catálogo mostrou duas assinaturas de `mobflow_find_login_profile` (com e sem CNPJ); verificar qual rota usa cada uma e revogar a antiga se estiver obsoleta.

### Consequências para Production

1. Criar novo `mobflow_admin_data_prod` sem membership no papel Preview e com grants apenas sobre as tabelas e operações realmente usadas pelo Admin.
2. Criar papel PDV runtime de login próprio, sem herdar owner nem permissões de Admin; revisar o atual encadeamento `mobflow_pdv_prod -> mobflow_api`.
3. Separar autenticação: nenhum papel de Admin operacional recebe grants sobre as quatro tabelas Better Auth no banco PDV operacional.
4. Recriar SECURITY DEFINER com owner dedicado, não-login, sem privilégios excessivos, e validar `search_path`, tenant e EXECUTE.
5. Não replicar memberships com `ADMIN OPTION` em runtime.


## Auditoria de RLS — branch de ensaio (02/12/2026)

Consulta somente leitura do catálogo de políticas:

- Tabelas operacionais de vendas, itens, pagamentos, caixa, estoque, catálogo, promoções, fiado e sync possuem políticas tenant-scoped baseadas em `app.account_id` e, em alguns casos, `app.user_id`.
- `promotion_sync_devices` é a única tabela observada com **FORCE ROW LEVEL SECURITY**; as demais políticas não forçam RLS para owner.
- `companies` possui políticas Preview para `mobflow_admin_data_preview` com `USING (true)` em SELECT e UPDATE. É acesso global e não deve ser replicado no Admin Production.
- `profiles` tem política de signup Preview com SELECT `true`; exige remoção/substituição no conjunto Production.
- `account_allowlist` também tem SELECT `true` para `mobflow_signup_preview`; revisar se o fluxo público realmente precisa leitura global e restringir campos/linhas.
- `mobflow_subscription_payment_events`, `mobflow_login_audit_events`, `mobflow_auth_security_state`, `mobflow_auth_security_events`, `mobflow_admin_security_access_audit` e `mobflow_realtime_signals` não têm RLS habilitado no catálogo de ensaio. Os grants atuais devem ser tratados como fronteira de segurança; avaliar tenant isolation ou views/funções dedicadas.
- Better Auth (`user`, `account`, `session`, `verification`) não tem RLS no ensaio. Isso reforça a necessidade de isolamento físico em DB Auth separado e credenciais runtime restritas.
- `manager_security`, `manager_security_by_account` e `manager_password_recovery_tokens` têm RLS habilitado, mas sem política visível no catálogo; verificar uso de SECURITY DEFINER e confirmar que runtime não precisa de acesso direto.
- `app_state` mantém RLS por `owner_id = app.account_id`; preservar enquanto fonte de rollback/backfill.

### Bloqueadores de segurança derivados

1. Remover qualquer política Preview que conceda leitura global de `companies`, `profiles` ou `account_allowlist` no ambiente Production.
2. Desenhar política ou interface restrita para eventos de cobrança/auditoria sem abrir acesso cross-tenant.
3. Garantir que funções SECURITY DEFINER validem empresa e ator antes de ler tabelas sem RLS.
4. Testar com duas empresas e dois usuários, incluindo tentativas de leitura, alteração e eventos cruzados; sucesso de login isolado não comprova isolamento RLS.


## Revisão adicional do split Auth — 02/12/2026
Durante revisão linha a linha de `202612020001_auth_database_split_user_lifecycle.sql`, foi encontrado um conflito com a migração `20261115_company_scoped_pdv_usernames.sql`: a função `mobflow_create_pdv_profile` ainda verificava username globalmente e consultava/reativava `account_allowlist` apenas por username. Isso impedia que empresas diferentes reutilizassem o mesmo identificador, apesar do contrato de unicidade por empresa.

**Correção realizada na branch de integração:** a verificação de perfil agora usa `(account_id, username)`; a allowlist usa `(username, cnpj)` tanto na leitura quanto na reativação. Foi acrescentado teste estático de regressão em `src/test/mobflow-users-api.test.ts`. Commit da correção SQL: `99d2a3e`; teste: `e370a33`.

A correção ainda aguarda CI. Não foi aplicada em qualquer banco. O ensaio deve confirmar que o par de chaves composto está presente no destino e que duas empresas conseguem criar o mesmo username sem colisão, enquanto a duplicidade dentro da mesma empresa continua bloqueada.


### Verificação do contrato de username por empresa — 02/12/2026
Consulta somente leitura ao catálogo da branch de ensaio `mobflow-historical-rehearsal-20261109` confirmou:
- `profiles` possui UNIQUE composto `(account_id, username)`.
- `account_allowlist` possui PRIMARY KEY composto `(username, cnpj)`.
- A migration `202612020001_auth_database_split_user_lifecycle.sql` foi alinhada a essas chaves: busca de duplicidade em `profiles` por empresa; busca/reativação em allowlist por username + CNPJ.
- A variável local obsoleta `allowed_company` foi removida e o teste estático foi reforçado para exigir exatamente duas cláusulas de allowlist com chave composta e rejeitar consulta global por username.
- Commits da rodada: `0b4c104` (teste) e `7076bb2` (SQL).
- O CI do commit mais recente ainda não foi retornado pelo endpoint de runs; portanto, a correção está registrada, mas não é declarada aprovada.
- A verificação do catálogo foi somente leitura; nenhum dado ou esquema foi alterado.


### Achado de segurança — lookup legado de login
Consulta somente leitura à branch de ensaio identificou duas sobrecargas de `mobflow_find_login_profile`. A versão antiga de um argumento consulta apenas `username`, retorna `account_id`/CNPJ de qualquer empresa correspondente e também concede EXECUTE a `mobflow_api`. A rota atual de login chama a versão de dois argumentos (username + CNPJ). O catálogo não mostrou dependências SQL dessa versão antiga.
**Correção proposta no código de migração (ainda não aplicada ao banco):** remover `mobflow_find_login_profile(text)` durante a migração de ciclo de vida; adicionar teste para impedir regressão. O ensaio deve confirmar que a sobrecarga de dois argumentos continua funcionando e que nenhum chamador legado permanece antes de qualquer aplicação.


### Auditoria do lookup de login e papéis da Production — 02/12/2026
- A rota `src/routes/api/mobflow/login.ts` chama explicitamente `mobflow_find_login_profile($1, $2)` com username + CNPJ.
- Na branch de ensaio existe também a sobrecarga legada `mobflow_find_login_profile(text)`, que consulta só username e retorna perfil/empresa; `mobflow_api` tem EXECUTE nela. Não foram encontradas dependências SQL no catálogo. A migration agora prevê removê-la antes da nova implantação.
- O CI run `46906881242` identificou falha em uma asserção excessivamente ampla do teste de username (ela confundia a cláusula válida com CNPJ com consulta global). A regex foi corrigida no commit `e640583`; novo CI ainda pendente.
- Auditoria somente leitura dos papéis da DB PDV Production: existem `mobflow_owner`, `mobflow_pdv_prod`, `mobflow_signup_prod` e `mobflow_admin_data_prod`. O owner tem BYPASSRLS e privilégios administrativos, portanto não pode ser runtime. A Production ainda não tem papel `mobflow_api` nem grants de aplicação e o schema está vazio. A composição atual de memberships precisa ser redesenhada/validada antes de migrations ou conexão da aplicação.
- Nenhuma migration, grant ou alteração de dados foi aplicada à Production.


## Verificação complementar — 02/12/2026

- CI da branch: execução `46907063448` (`Integration validation`, run 230) concluída com sucesso. Os passos de testes automatizados e build de produção passaram.
- A execução associada diretamente ao commit de correção do teste (`e640583`) foi cancelada; a execução seguinte sobre o commit de atualização do manifesto (`7f1a3b9`) é a validação verde considerada nesta auditoria.
- Banco PDV Production `mobflow_pdv_prod`: consulta somente leitura confirmou 0 tabelas e 0 funções no schema `public`; não há schema operacional instalado.
- Banco PDV Auth Production `mobflow_pdv_auth`: consulta somente leitura confirmou 0 tabelas públicas e 0 tabelas Better Auth (`user`, `account`, `session`, `verification`); não há schema Auth instalado.
- A validação CI não substitui ensaio de migração nem comprova conexão/isolamento real entre PDV operacional, Auth e Admin.
- Nenhuma migração, role, grant, dado ou domínio Production foi alterado nesta verificação.


## Disponibilidade real de ambientes de ensaio e papéis — 02/12/2026

### Inventário Neon revalidado

- Projetos atualmente listados na organização: `mobflow-pdv-auth-prod`, `mobflow-pdv-prod`, `mobflow-admin-auth-prod`, `mobflow-pdv-realtime-test`, `mobflow-admin-test` e o projeto independente `coletaflow`.
- O branch `realtime-validation` do projeto `mobflow-pdv-realtime-test` não contém as tabelas/funções operacionais esperadas; a consulta retornou zero para ambas.
- O branch `mobflow-historical-rehearsal-20261109` desse projeto conecta ao banco `mobflow_auth_import_rehearsal` (15 tabelas públicas, 1 função), ou seja, é um rehearsal de identidade/Auth, não o banco operacional PDV.
- O projeto `mobflow-admin-test` contém somente o schema de Auth do Admin (9 tabelas públicas: Better Auth + segurança); não é um banco de ensaio do schema operacional PDV.
- Portanto, **não foi localizado entre os projetos atualmente listados um banco de ensaio operacional PDV completo**. Não iniciar aplicação sequencial das migrações operacionais até recuperar/identificar o ambiente de ensaio correto ou criar um novo branch isolado a partir de baseline validada.

### Papéis observados

- PDV operacional Production: existem `mobflow_pdv_prod`, `mobflow_signup_prod` e `mobflow_admin_data_prod`, mas não existe `mobflow_api`; o owner `mobflow_owner` tem `BYPASSRLS`, `CREATEDB`, `CREATEROLE` e memberships administrativos. Não usar owner como conexão de aplicação. Os papéis existentes ainda não têm grants operacionais porque o schema está vazio.
- PDV Auth Production: existem `mobflow_pdv_auth_prod` e `mobflow_admin_pdv_auth_prod` sem grants de tabela porque ainda não existem tabelas Better Auth. O papel `mobflow_auth` é privilegiado (`BYPASSRLS`, `CREATEDB`, `CREATEROLE`) e não deve ser usado pela aplicação.
- Admin Auth Production: existem papéis separados `mobflow_admin_auth_prod` e `mobflow_admin_auth_runtime`, ambos sem `BYPASSRLS`. O runtime possui grants DML sobre as tabelas Better Auth e permissões específicas de segurança; validar cada operação contra o código antes de copiar o modelo para PDV Auth.
- Admin Auth Production já possui schema e registros existentes. Não usar como alvo de ensaio nem alterar suas credenciais/dados. A existência de papéis com privilégios distintos deve ser preservada e reconciliada com o código atual antes de qualquer rotação.

### Próximo bloqueio técnico

1. Recuperar ou criar um banco/branch operacional de teste com baseline conhecida e dados descartáveis.
2. Montar manifestos e checksums SHA-256 por destino (PDV operacional, PDV Auth, Admin operacional compartilhado).
3. Ensaiar cada migração candidata em branch temporário, validar RLS, owners, grants, SECURITY DEFINER, sequências e rollback.
4. Só depois preparar as migrações de Production; nenhuma alteração de schema/roles/grants foi feita nesta auditoria.


## Revisão da cadeia-base e dependências — 02/12/2026

- `0001_initial_schema.sql` declara expressamente ser uma baseline **somente de teste**, derivada do catálogo Supabase. Ela assume Supabase Auth externo, perfis/IDs no modelo anterior e contexto de sessão definido pela API. Não é baseline Production pronta para o novo split Better Auth.
- A baseline inicial cria `profiles.username` globalmente único e `account_allowlist.username` como PK simples. A migração `20261115_company_scoped_pdv_usernames.sql` altera esses contratos para escopo por empresa/CNPJ; a sequência deve garantir que a versão final seja aplicada antes de qualquer carga/backfill de usuários.
- `0001` habilita RLS em sete tabelas, mas cria políticas somente para leitura de `profiles` e operações de `app_state`; os acessos de escrita e tabelas auxiliares dependem de migrações/funções posteriores. Não tratar a baseline isoladamente como funcional.
- `0002_neon_auth_identity_links.sql` cria ponte para Neon Managed Auth. Como o destino atual usa Better Auth separado, essa migração é condicional e não deve ser aplicada sem decisão explícita sobre a ponte de identidade.
- `0003_runtime_role_and_auth_subject_policy.sql` cria/usa `mobflow_api`, concede associação ao usuário de migração corrente e pressupõe `auth_identity_links`; revisar a semântica de role membership para Neon Production, não copiar grants/associações automaticamente.
- `0004_better_auth_core_schema.sql` é o schema Better Auth mínimo, sem grants de runtime. A aplicação exige um papel dedicado com privilégios necessários às operações reais, nunca o owner/BYPASSRLS.
- `0005_incremental_sync_foundation.sql` depende de `profiles` e `mobflow_api`; políticas RLS usam `app.account_id` e `app.user_id`. Deve ser ensaiada depois da baseline operacional final e da definição dos papéis.
- `0006_realtime_signal_without_rls.sql` introduz exceção deliberada sem RLS em `mobflow_realtime_signals`; o isolamento depende de a tabela ser acessada exclusivamente por backend com consulta selada e parâmetros derivados da sessão autenticada. Testar acesso direto, grants e queries de assinatura.
- `0007_realtime_signal_automatic_only.sql` substitui a função de append e depende de counters, events e realtime signals. Aplicar somente após 0005 e 0006, validando idempotência e ausência de notificação para eventos manuais.
- Resultado: não existe hoje uma sequência Production linear aprovada. O trabalho necessário é produzir uma baseline limpa para o modelo Better Auth + banco operacional separado, mapear dependências e ensaiar em branch temporário descartável. Não executar a pasta inteira por ordem lexical.


## Revalidação da branch histórica e descoberta do banco operacional preenchido — 02/12/2026

A inspeção anterior da branch `mobflow-historical-rehearsal-20261109` considerou apenas o primeiro banco retornado pelo catálogo e, por isso, classificou incorretamente toda a branch como ensaio de Auth. A branch contém múltiplos bancos PostgreSQL; cada banco precisa ser auditado separadamente.

### Bancos encontrados na mesma branch de ensaio

- `mobflow_pdv_clean_start`: schema operacional completo encontrado, com 35 tabelas, 104 índices e funções de aplicação/segurança, incluindo funções auxiliares da extensão pg_trgm. Consulta somente de leitura retornou 1 empresa, 5 perfis, 71.804 produtos, 130 vendas, 158 itens de venda, 10 sessões de caixa e 96.175 movimentações de estoque.
- `mobflow_pdv_real_backfill`: schema operacional presente, porém as contagens consultadas de empresas, perfis, produtos, vendas, sessões de caixa, movimentos de estoque e app_state foram zero.
- `mobflow_pdv_test`: contém schema de autenticação e tabelas operacionais de teste.
- `mobflow_pdv_import_rehearsal` e `mobflow_auth_import_rehearsal`: estruturas de ensaio de importação/Auth; não confundir com o banco operacional preenchido.

### Limites da descoberta

- A branch e o projeto continuam sendo recursos de teste, não Production.
- O banco `mobflow_pdv_clean_start` é uma base operacional preenchida e pode servir como referência para uma futura cópia descartável de ensaio.
- A tabela `mobflow_legacy_backfill_runs` existe, mas está vazia. Portanto, não há marcador de backfill que comprove a origem, o hash da origem ou a conclusão formal da carga.
- A única empresa encontrada foi criada em 12/11/2026 e está com assinatura ativa; isso não prova, por si só, que seja a empresa antiga de Production que precisa ser preservada.
- Antes de afirmar que os dados correspondem à empresa antiga, comparar a identidade da empresa de forma segura com a origem autorizada, sem expor CNPJ, e-mail, telefone, hashes ou credenciais.
- A branch filha `admin-pdv-integration-test` no projeto `mobflow-pdv-prod` contém somente 10 tabelas de identidade/estado e sincronização, sem o catálogo operacional completo; não é substituta para o banco histórico preenchido.

### Estado atualizado e próximo passo

O bloqueio anterior foi refinado: já existe uma base operacional preenchida para ensaio, mas a procedência dos dados e a equivalência com a empresa antiga ainda não foram comprovadas. O próximo passo seguro é documentar a origem, comparar o schema e os contratos das APIs, e preparar uma cópia descartável dessa base para ensaiar migrações e rollback. Nenhuma linha, schema, role ou variável foi alterada durante esta revalidação.


### Comparação com a fotografia histórica do Supabase PDV

O inventário de volume de 06/11/2026 em `docs/migration/10-production-volume-baseline.md` registrou na origem Supabase PDV 2 empresas e 7 perfis. Na leitura atual da base `mobflow_pdv_clean_start` foram encontrados 1 empresa e 5 perfis. As datas e escopos das leituras são diferentes, portanto os números não provam perda nem equivalência, mas mostram que a contagem da base Neon não coincide com a fotografia histórica completa.

O projeto Supabase PDV `ezkwubdpblqkdfampopa` está atualmente `INACTIVE`; a consulta ao projeto confirmou o estado, mas não permitiu validar novamente as contagens de origem. Não restaurar/reativar o projeto sem decisão específica. Até obter uma fonte histórica legível (backup/export autorizado ou restauração controlada), a identidade da empresa antiga e a completude dos dados permanecem **não comprovadas**.

Regra de cutover: não promover esta base como substituta da Production antiga enquanto não houver reconciliação por empresa/tenant e contagens por domínio (usuários, produtos, vendas, itens, pagamentos, caixa, estoque, recebíveis e app_state), com checksums/relatório de importação e teste de login da empresa preservada.


## Divergência crítica entre relatório de backfill e estado atual do Neon — 02/12/2026

O documento histórico `docs/migration/96-real-backfill-and-automatic-event-contract.md` afirma que o backfill real foi concluído em `mobflow_pdv_real_backfill`, com 2 empresas, 7 perfis, 2 snapshots e os domínios relacionais preenchidos. A consulta read-only atual no mesmo projeto/branch e banco retornou **zero registros em todas as tabelas centrais**: companies, profiles, account_allowlist, app_state, mobflow_legacy_backfill_runs, products, sales, sale_items, sale_payments, cash_sessions, cash_movements, stock_movements, promotions e receivable_payments.

No mesmo branch, `mobflow_pdv_clean_start` contém 1 empresa, 5 perfis, 6 allowlist, 1 app_state, 71.804 produtos, 130 vendas, 158 itens, 144 pagamentos, 10 sessões de caixa, 4 movimentos de caixa, 96.175 movimentos de estoque, 2 promoções e 14 recebimentos de Fiado; `mobflow_legacy_backfill_runs` está vazia.

### Interpretação e bloqueio

- A evidência histórica documentada e o estado atual não coincidem.
- Não está comprovado se `mobflow_pdv_real_backfill` foi esvaziado/recriado, se o relatório se referia a outra execução/branch, ou se ocorreu alguma alteração posterior.
- `mobflow_pdv_clean_start` não deve ser tratada como substituta do backfill histórico nem como origem de cutover.
- Nenhum comando de escrita, limpeza, restauração ou backfill foi executado nesta revalidação.

### Próxima ação segura

Localizar logs/artefatos da execução original do backfill, conferir o histórico de branches/bancos Neon e recuperar uma fonte Supabase legível por backup/export somente após aprovação. Reconciliar os IDs/tenants e os totais de cada domínio antes de qualquer cópia. Não executar novo backfill sobre qualquer banco existente.


## Esclarecimento do usuário — classificação da empresa de teste (02/12/2026)

O usuário confirmou expressamente que os 71.804 produtos de `mobflow_pdv_clean_start` pertencem à empresa que ele utilizava para testes. Portanto, essa empresa e seus dados estão autorizados como massa de teste para validar a migração e os fluxos operacionais (catálogo, estoque, vendas, caixa e demais domínios disponíveis).

Regras obrigatórias:
- Classificar essa empresa como **empresa de teste**, não como a empresa antiga de Production.
- Aproveitar os dados existentes em ensaios isolados, preservando os registros e IDs; não apagar nem sobrescrever a base de origem.
- Manter essa empresa fora da nova Production quando a transferência estiver pronta; ela deverá continuar disponível em ambiente/base de teste separado.
- Não misturar seus registros com a empresa antiga de Production nem com outras empresas/tenants.
- A reconciliação da empresa antiga de Production continua sendo uma trilha separada e obrigatória.

Este esclarecimento resolve a finalidade dos 71.804 produtos: eles são úteis e autorizados para testes. Não resolve, por si só, a procedência/completude do backfill histórico de `mobflow_pdv_real_backfill`, nem autoriza qualquer escrita, restauração ou deploy.


## Evidência adicional — reconciliação do backfill (02/12/2026)

A confirmação do usuário estabelece que `mobflow_pdv_clean_start` contém a empresa usada para testes e seus 71.804 produtos. Essa base fica classificada como massa de teste reutilizável, fora da Production, e deve continuar disponível separadamente após o cutover.

A auditoria read-only do branch Neon `br-red-tree-bdk94c7k` identificou quatro bancos relevantes:
- `mobflow_pdv_clean_start`: 33 tabelas públicas; empresa de teste confirmada pelo usuário; 71.804 produtos conforme contagem já auditada.
- `mobflow_pdv_real_backfill`: 25 tabelas públicas, mas zero linhas nas tabelas centrais consultadas (companies, profiles, app_state, backfill_runs, products, sales e stock_movements).
- `mobflow_pdv_test`: 2 empresas, 9 perfis, 4 snapshots e 4 marcadores; marcadores registram somente 2 produtos, 1 venda e 3 movimentos de estoque no total. Não corresponde, pelos números, ao relatório histórico de 9/11 (2 empresas, 7 perfis, 73 vendas, 124 movimentos de estoque).
- `mobflow_pdv_import_rehearsal`: esquema parcial de ensaio, sem tabelas relacionais de catálogo/vendas/estoque.

Os workflows GitHub Actions associados ao commit `c09161f5f13c44bb807b9fa256877da0d8ceae3f` foram encontrados e concluíram com sucesso, mas validam testes/build; não possuem artefatos de backfill. Portanto, não comprovam a execução/cópia histórica descrita no relatório.

Conclusão: o banco `mobflow_pdv_real_backfill` está vazio hoje e o banco `mobflow_pdv_test` contém apenas fixtures/ensaios em volume incompatível com o relatório. A carga histórica de 73 vendas/124 movimentos ainda não foi localizada. O relatório de 9/11 continua sendo evidência documental de uma execução anterior, mas não é suficiente para comprovar o estado atual do destino nem a preservação da empresa antiga.

Próxima ação necessária: localizar export/backup autorizado do Supabase PDV ou artefato original da execução de backfill. O projeto Supabase PDV está INACTIVE; não reativar/restaurar sem autorização explícita. Nenhum banco, dado, migration, role, variável ou deployment foi alterado nesta auditoria.
