# MobFlow — Mapa de prontidão para Production (Etapa 2)

**Atualizado:** 2026-12-02  
**Escopo:** MobFlow Admin + PDV; auditoria read-only de Vercel, GitHub, Neon, Supabase, Cloudflare R2 e Resend.  
**Regra:** este documento registra evidências e decisões técnicas. Não autoriza deploy Production, troca de domínio, alteração de secrets, migration SQL, backfill ou desligamento do Supabase.

## 1. Decisão de branches

### Admin
- `migration/neon-preparation` está 195 commits à frente de `main`, sem commits atrás.
- A branch `production` do repositório Admin está idêntica a `migration/neon-preparation` na comparação atual.
- Base candidata para o novo projeto Admin: `production` (ou migration, enquanto a branch permanecer idêntica).
- O código migrado usa Better Auth, `POST /api/admin`, PostgreSQL/Neon e R2. A branch `main` ainda é a linha antiga com Supabase.
- Não promover enquanto variáveis, schema de dados, R2 e domínio não estiverem preparados.

### PDV
- Base candidata: `integration/neon-desktop-production`, derivada de `migration/neon-preparation`.
- Na última comparação, a integração estava 55 commits à frente e zero atrás da branch Neon.
- A branch desktop original continua divergente da migration (553 commits à frente e 201 atrás). Não fazer merge automático nem substituir `store.ts` inteiro.
- Último commit observado nesta atualização: `ac7e0c7e91162edee8c2ae0e980dfe660899805c`.
- GitHub Actions Integration validation: sucesso; Preview Vercel do commit: READY.
- PR de integração continua separado da Production. Testes automatizados e build não substituem o teste manual completo do EXE.

## 2. Vercel e domínios

### Projetos novos
- Admin: `mobflow-admin-production`, domínio temporário `mobflow-admin-production.vercel.app`.
- PDV: `mobflow-pdv-production`, domínio temporário `mobflow-pdv-production.vercel.app`.
- Os dois projetos novos foram criados e os domínios foram verificados/associados, mas na última auditoria estavam sem conexão Git, sem variáveis e sem deployments.
- Não considerar os domínios como aplicações Production operacionais.

### Projetos antigos e Preview
- Os projetos existentes continuam sendo `mobflow-will` (Admin) e `mobflow-pos-stock` (PDV).
- Os domínios `mobflow-admin-gestao.vercel.app` e `mobflow-pdv-gestao.vercel.app` permanecem preservados como Preview.
- Não alterar aliases oficiais nem trocar o destino do EXE antes da validação do novo Production.
- O projeto antigo Admin ainda mantém variáveis Supabase no escopo Production; não removê-las antes de confirmar o corte.
- No Admin antigo, os comentários das variáveis `BETTER_AUTH_URL` e `BETTER_AUTH_TRUSTED_ORIGINS` no escopo Production dizem “official Admin Production origin”, mas o valor efetivo não ficou visível na consulta sem descriptografar. Um relatório anterior sinalizou possível conflito com o alias `mobflow-admin-gestao.vercel.app` (Preview). Tratar o host como pendente de reconciliação, sem assumir que comentário ou relatório antigo está correto.
- `MOBFLOW_DATA_DATABASE_URL` não está configurada no escopo Production do Admin antigo.
- No PDV antigo, há variáveis no escopo Production cujos comentários indicam destinos de Preview/ensaio, incluindo `NEON_DATABASE_URL`, Realtime e Better Auth. Não reutilizar esses valores no novo projeto.
- A branch de integração não tinha variáveis Vercel Preview específicas na última consulta. O deployment READY comprova build, não conectividade real com Neon.

## 3. Neon — estado atual e proteção de dados

### Admin Auth Production
- Projeto: `mobflow-admin-auth-prod`; branch `production` em estado `ready`.
- Banco: `mobflow_admin_auth`; contém as tabelas Better Auth e auditoria.
- Contagens agregadas verificadas: 1 usuário, 1 conta Better Auth e 1 registro two-factor; não há sessões ativas.
- Os papéis `mobflow_admin_auth_prod` e `mobflow_admin_auth_runtime` existem e não têm SUPERUSER nem BYPASSRLS.
- A branch não está protegida. Preservar o usuário e o registro 2FA existentes; não recriar nem apagar a identidade durante a preparação.

### PDV Operational Production
- Projeto: `mobflow-pdv-prod`; branch `production` em estado `ready`.
- Banco: `mobflow_pdv_prod`; o schema público está vazio, sem tabelas de aplicação.
- O único papel observado é `mobflow_owner`; ainda não há papel de runtime PDV nem papel de dados Admin.
- A branch não está protegida. Não conectar aplicações nem aplicar DDL antes de aprovar a cadeia de migrations e os grants.

### Branch de ensaio histórica
- A branch `mobflow-historical-rehearsal-20261109` contém vários bancos de ensaio.
- O banco `mobflow_pdv_clean_start` NÃO está vazio: leitura somente agregada encontrou 1 empresa ativa, 5 perfis, 71.804 produtos, 130 vendas e 96.175 movimentos de estoque com origem `live`, datados entre 12/11 e 01/12/2026.
- Variáveis antigas do PDV identificam `mobflow_pdv_clean_start` como banco de Preview/ensaio. Preservar os dados; não tratar o nome “clean_start” como garantia de banco vazio e não copiar esse banco integralmente para Production.
- A base `mobflow_pdv_real_backfill` retornou zero linhas nas tabelas centrais consultadas, apesar do documento histórico de backfill relatar contagens positivas. A divergência entre documentação e estado atual precisa ser reconciliada antes de qualquer backfill.
- Portanto, a branch histórica é referência de ensaio e investigação, não origem automática da Production.

## 4. Arquitetura de dados do Admin

- O código do Admin separa autenticação Better Auth em um banco Neon dedicado (`MOBFLOW_AUTH_DATABASE_URL`).
- O arquivo `.env.example` define `MOBFLOW_DATA_DATABASE_URL` como conexão ao banco operacional PDV, onde ficam empresas e configurações de cobrança.
- A Production precisa de um papel Admin de privilégio mínimo no banco PDV Production; esse papel ainda não existe.
- As migrations Admin `0001`–`0009` foram escritas para Preview e contêm nomes fixos como `mobflow_admin_data_preview`, `mobflow_admin_auth_preview` e `mobflow_pdv_test_owner`. Não aplicar esses arquivos diretamente em Production.
- A API atual já contém o fluxo `delete_company` em duas fases (bloqueio/manifesto, limpeza R2, finalização Neon). Documentos antigos que dizem que a API retorna HTTP 501 estão desatualizados. A implementação depende de funções `admin_internal` e de credenciais R2 de remoção com escopo correto.
- O código de validação e exclusão R2 ainda contém mensagens/comentários específicos de Preview. Revisar textos, papéis, grants e bucket antes da versão Production.

## 5. Migrations PDV e schema

- A pasta `neon/migrations` contém migrations ativas de identidade, Better Auth, sync e Realtime, além dos rascunhos:
  - `0006_operational_relational_foundation_DRAFT.sql`
  - `0007_incremental_sales_cash_event_compatibility_DRAFT.sql`
  - `0008_app_state_relational_backfill_DRAFT.sql`
- Também existem migrations ativas numeradas `0006` e `0007` para Realtime. A numeração repetida e os sufixos DRAFT impedem executar a pasta por ordem lexical sem um manifesto explícito.
- Os ensaios históricos comprovaram parte de RLS/constraints com dados sintéticos, mas não aprovam o schema completo nem o backfill atual.
- O draft 0006 cobre apenas catálogo, caixa, vendas/pagamentos, recebíveis básicos e ledger de estoque; faltam domínios relacionais para recebimentos, conferências, ajustes, baixas, transferências, validades, contatos e outros dados.
- Antes de Production, criar manifesto de migrations com ID imutável, checksum, dependências, ambiente-alvo e evidência de aplicação; excluir DRAFT até aprovação específica.
- Manter `app_state` como fallback/rollback até reconciliação e cutover por domínio. Não executar backfill geral nem promover dados reconstruídos a histórico exato.

## 6. R2, Resend e Supabase

### Cloudflare R2
- Buckets identificados: `mobflow-admin-files-prod`, `mobflow-preview-files` e `mobflow-pdv-files-prod`.
- O Admin Production antigo tem Account ID e bucket, mas não tem credenciais de upload/leitura nem as credenciais separadas de leitura/remoção usadas pelo fluxo de exclusão.
- Credenciais Preview são bucket-scoped e não podem ser copiadas para Production.
- Validar upload, leitura, URL assinada, remoção e isolamento por tenant no bucket Production antes de ativar comprovantes/fotos.

### Resend
- A consulta atual da conta Resend retornou: nenhum domínio encontrado.
- Não declarar envio Production pronto. Definir domínio/subdomínio de envio, publicar DNS, verificar o domínio e só então configurar chave restrita no novo projeto.
- A variável `RESEND_API_KEY` foi observada em Preview, não como configuração Production pronta.

### Supabase
- O código migrado do PDV e do Admin possui substitutos Neon/Better Auth, mas funções antigas ainda aparecem implantadas no Supabase.
- O Supabase Admin permanece ativo e as Edge Functions antigas não foram desativadas; o projeto PDV aparece inativo.
- Não apagar/desativar funções, projetos, variáveis ou dados até concluir a busca por consumidores externos e provar paridade dos fluxos.

## 7. EXE Windows

- `desktop-wrapper/app-config.cjs` ainda fixa e valida `https://mobflow-pdv-gestao.vercel.app/`.
- Não alterar esse host até a nova Production estar publicada, testada e aprovada.
- O build de teste 1.1.0 da branch de integração foi gerado com sucesso após corrigir o acesso a `window` durante prerender.
- O workflow passou build local, testes de fila offline, validação de sessão, geração do instalador, checksum e instalação/inicialização sem internet.
- Artefato de teste: `MobFlow-Setup-1.1.0-x64.exe`; SHA-256 verificado localmente: `a0c7b27efd56583e3cdd89203207c6abc498a84da97768cdbc9bea2e1180d67e`.
- O instalador é test-only e continua apontando para o domínio antigo. Não é release Production nem valida venda real contra o novo banco.

## 8. Portões obrigatórios antes de Production

1. Fechar a escolha de branches e manter a integração PDV como linha de trabalho; sem merge ou deploy Production automático.
2. Reconciliar os bancos históricos, especialmente `mobflow_pdv_clean_start` e `mobflow_pdv_real_backfill`, preservando todos os dados existentes.
3. Aprovar schema completo, manifesto de migrations e estratégia de backfill dry-run.
4. Criar e testar papéis de runtime PDV, Admin data e Admin Auth com privilégio mínimo e isolamento tenant.
5. Configurar variáveis novas em projetos novos, sempre com destinos Production exclusivos; não copiar secrets Preview.
6. Preparar R2 Production e domínio Resend verificado.
7. Executar testes manuais do EXE e de duas instalações/dispositivos: login, cache offline, venda, caixa, estoque, fiado, operações, reconexão, retry e idempotência.
8. Testar Admin: login/MFA, cobrança, empresas, comprovantes R2, exclusão em ambiente isolado e recuperação.
9. Só depois publicar nos domínios temporários, validar e solicitar aprovação explícita para trocar os domínios oficiais.

## 9. Alterações feitas nesta atualização

- Nenhuma migration SQL, backfill, alteração de dados Neon, variável Vercel, domínio, bucket, função Supabase ou secret foi executada.
- Foi feita uma correção isolada no código da branch de integração para evitar falha de prerender no build Windows Electron.
- Foi gerado um EXE de teste e o checksum foi conferido.
- Preview e Production oficiais permanecem sem troca de domínio.


## 10. Recontagem read-only do schema de ensaio

Consulta adicional em `mobflow_pdv_clean_start` (branch histórica, sem escrita):
- 35 tabelas em todos os schemas (33 em `public` e 2 em `admin_internal`);
- 104 índices e 434 constraints;
- 42 funções em `public` e 5 em `admin_internal`;
- 30 policies RLS;
- 21 tabelas com RLS habilitado, sendo 1 com FORCE RLS;
- 0 triggers de usuário;
- nenhuma tabela de controle de migrations identificada por nomes contendo migration/schema_version/drizzle/prisma.

Os números atuais de índices e constraints (104/434) são maiores que os números do relatório anterior (101/415). Usar esta consulta como fotografia mais recente, mas não inferir histórico de aplicação: sem ledger de migrations, é necessário reconciliar o DDL real com cada arquivo e checksum antes de criar a sequência Production.


## 11. Matriz de variáveis exigidas pelo código

Os projetos Vercel novos estavam sem variáveis na última auditoria. Abaixo estão os nomes e destinos lógicos; nenhum valor secreto foi copiado ou configurado.

### Admin Production

| Variável | Destino/finalidade |
|---|---|
| `MOBFLOW_AUTH_DATABASE_URL` | Neon Admin Auth Production, usando papel runtime de privilégio mínimo |
| `BETTER_AUTH_SECRET` | Segredo exclusivo do Admin |
| `BETTER_AUTH_URL` | URL temporária do novo Admin Production |
| `BETTER_AUTH_TRUSTED_ORIGINS` | Lista exata de origens Production autorizadas |
| `MOBFLOW_ADMIN_EMAIL` | Allowlist do administrador autorizado |
| `MOBFLOW_DATA_DATABASE_URL` | Banco operacional PDV Production, por papel Admin restrito |
| `CLOUDFLARE_R2_ACCOUNT_ID` | Conta Cloudflare |
| `CLOUDFLARE_R2_BUCKET_NAME` | `mobflow-admin-files-prod` |
| `CLOUDFLARE_R2_ACCESS_KEY_ID` / `CLOUDFLARE_R2_SECRET_ACCESS_KEY` | Credencial bucket-scoped para operações normais de arquivo |
| `CLOUDFLARE_R2_DELETE_ACCESS_KEY_ID` / `CLOUDFLARE_R2_DELETE_SECRET_ACCESS_KEY` | Credencial separada e restrita para limpeza de arquivos na exclusão de empresa |

O código Admin usa `MOBFLOW_DATA_DATABASE_URL` para operações empresariais e `MOBFLOW_AUTH_DATABASE_URL` para autenticação. A API de exclusão depende das credenciais R2 separadas de remoção. Não configurar `MOBFLOW_DATA_DATABASE_URL` com role owner.

### PDV Production

| Variável | Destino/finalidade |
|---|---|
| `NEON_DATABASE_URL` | Banco operacional `mobflow_pdv_prod`, papel runtime PDV |
| `MOBFLOW_AUTH_DATABASE_URL` | Neon Auth Production do PDV, banco `mobflow_pdv_auth` |
| `MOBFLOW_SIGNUP_DATABASE_URL` | Conexão separada e restrita para cadastro público |
| `BETTER_AUTH_SECRET` | Segredo exclusivo do PDV |
| `BETTER_AUTH_URL` | URL temporária do novo PDV Production |
| `BETTER_AUTH_TRUSTED_ORIGINS` | Origens Production exatas |
| `MOBFLOW_AUTH_PROVIDER` / `VITE_MOBFLOW_AUTH_PROVIDER` | Ativação do Better Auth no servidor e cliente |
| `NEON_REALTIME_SECRET` / `VITE_NEON_REALTIME_URL` | Realtime vinculado exclusivamente ao banco Production e às origens Production |
| `RESEND_API_KEY` / `MOBFLOW_APP_URL` | Recuperação de senha adicional da Gerência |
| `TURNSTILE_SECRET` / `TURNSTILE_HOSTNAMES` / `VITE_TURNSTILE_SITE_KEY` | Proteção Turnstile no servidor e cliente |
| `CLOUDFLARE_R2_ACCOUNT_ID`, `CLOUDFLARE_R2_BUCKET_NAME`, `CLOUDFLARE_R2_ACCESS_KEY_ID`, `CLOUDFLARE_R2_SECRET_ACCESS_KEY` | Upload de comprovantes do cadastro no bucket PDV Production |
| `MOBFLOW_RELATIONAL_BOOTSTRAP_ENABLED` | Controle do bootstrap relacional no servidor |
| `VITE_MOBFLOW_CATALOG_READ_PROVIDER` | Seleção da leitura do catálogo no cliente |
| `VITE_MOBFLOW_INCREMENTAL_BOOTSTRAP_READY` / `VITE_MOBFLOW_INCREMENTAL_SYNC` | Liberação do bootstrap/sync incremental no cliente |

As flags relacionais/incrementais devem permanecer desativadas até schema, backfill e testes de isolamento serem aprovados. Realtime também não deve apontar para a branch histórica.

### Configurações não transferíveis

- Não copiar `NEON_DATABASE_URL`, `NEON_REALTIME_SECRET`, `VITE_NEON_REALTIME_URL`, `BETTER_AUTH_SECRET`, `BETTER_AUTH_URL`, R2 keys ou Turnstile de Preview para Production.
- `RESEND_API_KEY` está observada em Preview, mas a conta Resend não tem domínio verificado; o código de recuperação ainda usa `onboarding@resend.dev`. Antes de habilitar envio, escolher domínio, verificar DNS e atualizar o remetente para o domínio validado.
- `MOBFLOW_DISPOSABLE_TEST_PROVISIONING_SECRET` é de provisionamento descartável de teste e não deve existir em Production.
- `GMAIL_SMTP_HOST` e `GMAIL_SMTP_PORT` aparecem em variáveis de Preview antigas; o fluxo atual de recuperação usa Resend, então não presumir que SMTP seja requisito de Production.
- `MOBFLOW_APP_URL` precisa usar o domínio temporário Production durante os testes, nunca o alias Preview.


### Atualização — PDV Auth Production

- O projeto `mobflow-pdv-auth-prod` tem branch `production` em estado `ready`, mas o banco `mobflow_pdv_auth` está com schema `public` vazio.
- O único papel observado é `mobflow_auth`; não há tabelas Better Auth nem papel runtime separado.
- Portanto, `MOBFLOW_AUTH_DATABASE_URL` ainda não tem um destino operacional pronto. A migration Better Auth precisa ser revisada/adaptada e ensaiada em branch temporária antes de qualquer aplicação nessa Production.


### Nota técnica — schema Better Auth do PDV

- `neon/migrations/0004_better_auth_core_schema.sql` cria apenas `user`, `session`, `account` e `verification`, revogando acesso de PUBLIC e sem conceder grants a papel de aplicação.
- A API Better Auth conecta por `MOBFLOW_AUTH_DATABASE_URL` (com fallback para `NEON_DATABASE_URL`). Para separar autenticação, o banco `mobflow_pdv_auth` precisa receber esse schema e um papel runtime dedicado com CRUD somente nas tabelas necessárias; o papel owner `mobflow_auth` não deve ser usado pelo runtime.
- A migration `0003_runtime_role_and_auth_subject_policy.sql` é do banco operacional: ela depende de `profiles`, `auth_identity_links` e `app_state`. Não aplicá-la no banco Auth separado.
- O banco operacional Production também precisará do papel `mobflow_api` e do papel separado de signup, com grants avaliados por domínio. O banco operacional Production atualmente só tem `mobflow_owner`.


### Conteúdo da base de importação de autenticação

A consulta agregada na base de ensaio `mobflow_auth_import_rehearsal` encontrou 5 usuários Better Auth, 5 contas, 2 sessões, 4 perfis e 2 empresas. Tratar essa base como conjunto de ensaio com possíveis credenciais/hash importados; não copiar para Auth Production nem usar como origem de usuários sem reconciliação e autorização de migração.


## 12. Bloqueio de segurança — papel Admin Production no ensaio

A leitura das permissões da branch histórica revelou que o papel de ensaio `mobflow_admin_data_prod` não é um modelo seguro para reutilização:
- É login role sem SUPERUSER e sem BYPASSRLS, mas é membro de `mobflow_admin_data_preview`; portanto herda todas as permissões desse papel Preview, inclusive grants que não pertencem ao plano mínimo de acesso Admin Production.
- Os grants diretos de `mobflow_admin_data_prod` são poucos, mas a herança concede também os grants de `mobflow_admin_data_preview`. Não usar a membership como atalho.
- As policies RLS de `companies` concedem SELECT/UPDATE sem filtro apenas a `mobflow_admin_data_preview`. Um novo papel Production precisa de policy explícita própria, sem BYPASSRLS.
- As cinco funções SECURITY DEFINER em `admin_internal` (`begin_company_deletion`, `record_company_deletion_manifest`, `record_company_deletion_r2_result`, `record_company_deletion_failure`, `finalize_company_deletion`) verificam `session_user = 'mobflow_admin_data_preview'`. A consulta do catálogo confirmou o guard nas cinco funções.
- Logo, conceder EXECUTE a um novo papel não basta: a função rejeitará a sessão se o login for `mobflow_admin_data_prod` ou outro papel Production. O guard precisa ser atualizado para a identidade runtime Production aprovada.
- As migrations Admin `0001`, `0002` e `0004` também fixam o owner `mobflow_pdv_test_owner` e o nome Preview. Devem ser parametrizadas/adaptadas para o owner e runtime Production, sem usar o papel Preview como herança.

Desenho recomendado para revisão (não aplicado): criar um papel Admin data runtime independente, sem membership em `mobflow_api` ou `mobflow_admin_data_preview`, sem BYPASSRLS, com grants somente em empresas/cobrança/auditoria e EXECUTE nas funções de exclusão após atualizar o guard. O runtime de autenticação continua no banco Admin Auth separado.


### Preservação do segredo Admin Auth

- O código Admin usa `BETTER_AUTH_SECRET` não só para a sessão Better Auth: também o usa como chave HMAC na validação dos códigos de recuperação 2FA.
- O Auth Production atual tem 1 usuário e 1 registro two-factor. Trocar o segredo sem plano pode invalidar sessões e quebrar a validação de códigos de recuperação existentes.
- O novo projeto Vercel Admin está sem variáveis. Antes de ligar o novo projeto ao mesmo banco Auth, decidir de forma segura se o segredo Production atual será preservado ou se haverá rotação com reconfiguração/recuperação 2FA do administrador. Não gerar um segredo novo às cegas nem expor o valor em logs/documentos.


### Escopo mínimo candidato do Admin data runtime

A leitura dos SQLs em `api/admin.ts` indica que a conexão `MOBFLOW_DATA_DATABASE_URL` precisa operar principalmente em:
- `public.companies`: SELECT e UPDATE;
- `public.admin_billing_settings`: SELECT, INSERT e UPDATE;
- `public.mobflow_subscription_payment_events`: SELECT e INSERT;
- `public.mobflow_login_audit_events`: SELECT;
- `public.mobflow_admin_security_access_audit`: INSERT e privilégio de sequência quando aplicável;
- schema `admin_internal`: USAGE e EXECUTE somente nas funções de exclusão auditável.

As consultas de usuário/sessão/2FA pertencem a `MOBFLOW_AUTH_DATABASE_URL`, não devem ser herdadas pelo papel Admin data. Validar cada coluna/consulta e os grants de sequência na migration revisada. A policy RLS de `companies` deve autorizar explicitamente esse papel de backend sem conceder BYPASSRLS ou membership em `mobflow_api`.


## 13. Inventário adicional da pasta de migrations PDV

A leitura dos arquivos SQL atuais confirmou que a pasta não é uma sequência Production pronta:
- As migrations base `0001`–`0005` misturam schema operacional, identidade, role API, Better Auth e sync. `0004_better_auth_core_schema.sql` deve ser tratado como schema do banco Auth separado quando `MOBFLOW_AUTH_DATABASE_URL` for usado.
- `0006` e `0007` aparecem duplicados: há arquivos ativos de Realtime e arquivos DRAFT de fundação relacional/compatibilidade.
- As migrations com timestamp também incluem nomes explicitamente Preview/Teste: `mobflow_api_test`, `mobflow_admin_auth_preview`, `mobflow_admin_data_preview`, `mobflow_signup_preview` e `mobflow_pdv_test_owner`.
- Existem migrations de login, segurança, cobrança, cadastro público e exclusão de usuários que alteram funções SECURITY DEFINER e grants; não basta copiar somente as tabelas.
- `20261110040000_reconcile_preview_billing_price.sql` é específica de reconciliação de preço Preview; não executar em Production.
- A migration `202611260001_soft_delete_pdv_users_with_history.sql` altera funções de exclusão/listagem e owner; revisar o guard e o owner para a identidade Production.
- A ordem de aplicação deve separar pelo menos três destinos: banco operacional PDV, banco Auth PDV e banco operacional compartilhado com Admin. Cada destino precisa de manifest próprio e checksum. Não executar todos os SQLs por ordem de nome/data.


## 14. Manifesto preliminar de migrations — revisão, não execução

Inventário dos 31 SQLs encontrados em `neon/migrations/` na branch de integração. O manifesto abaixo é um mapa de triagem; não é uma ordem de execução e não atesta que algum arquivo foi aplicado.

### Banco operacional PDV (candidato)

| Arquivo | Classificação / dependência |
|---|---|
| `0001_initial_schema.sql` | Baseline legado derivado do catálogo Supabase; confirmar se corresponde ao schema atual e separar DDL de dados. |
| `0002_neon_auth_identity_links.sql` | Operacional; liga subject de auth a perfil MobFlow. |
| `0003_runtime_role_and_auth_subject_policy.sql` | Operacional; cria `mobflow_api`; exige revisão de owner, role e RLS para Production. |
| `0005_incremental_sync_foundation.sql` | Aditiva; cria ledger/counters e função de evento; comentário diz NOT YET APPLIED, requer reconciliação do schema antes. |
| `0006_realtime_signal_without_rls.sql` | Sinal Realtime; depende de `mobflow_sync_events`, counters e função append. |
| `0007_realtime_signal_automatic_only.sql` | Atualiza função de sinal; depende de 0005/0006. |
| `20261110130000_fix_login_profile_rls.sql` | Corrige descoberta de perfil; validar função/role de sessão. |
| `20261110140000_fix_pdv_login_role_permissions.sql` | Preview-specific; trocar referências `mobflow_admin_data_preview` e conferir grants antes de Production. |
| `20261110160000_manager_password_security_definer.sql` | Operacional; SECURITY DEFINER com owner e guard Preview/Teste. |
| `20261110173000_create_pdv_user_security_definer.sql` | Operacional; SECURITY DEFINER com owner e guard Preview/Teste. |
| `202611120001_grant_manager_password_helpers_to_api.sql` | Grants; depende dos helpers e role API finais. |
| `202611120002_list_pdv_users_with_manager_permission.sql` | Operacional; SECURITY DEFINER e owner Teste. |
| `202611120003_delete_pdv_user_security_definer.sql` | Operacional; SECURITY DEFINER e owner Teste. |
| `202611130001_auth_security_state.sql` | Estado de proteção contra abuso; comentários dizem Preview. |
| `202611130002_login_audit_events.sql` | Auditoria de login; grants e sequências a conferir. |
| `202611140001_login_audit_altitude.sql` | Aditiva sobre login audit. |
| `20261115_billing_plan_prices.sql` | Aditiva sobre configuração de preços; validar contrato e defaults. |
| `20261115_company_scoped_pdv_usernames.sql` | Aditiva; atualiza unicidade e helpers de login/criação. |
| `20261115_subscription_plan_contract_snapshot.sql` | Aditiva; snapshot do plano/valor de contratação. |
| `202611260001_soft_delete_pdv_users_with_history.sql` | Atualiza exclusão/listagem; SECURITY DEFINER e owner Teste precisam adaptação. |

### Banco Auth PDV (destino separado)

| Arquivo | Classificação / dependência |
|---|---|
| `0004_better_auth_core_schema.sql` | Somente schema Better Auth (`user`, `session`, `account`, `verification`); não aplicar no banco operacional. Criar role runtime dedicado e grants mínimos depois da revisão. |

### Banco compartilhado Admin/PDV (candidato; ainda sem decisão final)

| Arquivo | Classificação / dependência |
|---|---|
| `20261107010000_admin_billing_settings.sql` | Tabela de configuração de cobrança compartilhada; verificar se o schema já existe e definir owner/RLS. |
| `20261115_subscription_payment_events.sql` | Eventos/idempotência de pagamentos; comentário limita à branch Preview; precisa de revisão do Admin API e das políticas. |

### Exclusões / não aplicar como está

- `0006_operational_relational_foundation_DRAFT.sql`, `0007_incremental_sales_cash_event_compatibility_DRAFT.sql`, `0008_app_state_relational_backfill_DRAFT.sql`: DRAFT explícito; fora de qualquer execução automática. Exigem plano de backfill, contagem, reconciliação e rollback.
- `20261110030000_preview_auth_runtime_permissions.sql`: role `mobflow_api_test`, policies Preview.
- `20261110040000_reconcile_preview_billing_price.sql`: ajuste explícito de preço Preview.
- `20261110050000_public_signup_runtime_permissions.sql`, `20261110060000_signup_dedicated_role_grants.sql`, `20261110070000_signup_rls_and_subscription_gate.sql`: policies/roles de signup Preview; reescrever para roles Production e validar fluxo público.
- `20261107010000_admin_billing_settings.sql` e `20261115_subscription_payment_events.sql` não devem ser considerados compartilhados sem confirmar qual app é owner de cada tabela.

### Condições para transformar este manifesto em migrations Production

1. Capturar DDL atual de cada banco Production vazio e dos bancos de ensaio; gerar diff por objeto, não só contagem.
2. Para cada SQL candidato, registrar SHA-256, owner, destino, pré-condições, efeitos, validação pós-aplicação e rollback.
3. Separar os três destinos: PDV operacional, PDV Auth e dados de billing/Admin. Admin Auth é banco próprio e não recebe migrations operacionais.
4. Remover dependências de `mobflow_pdv_test_owner`, `mobflow_admin_data_preview`, `mobflow_signup_preview` e roles de teste. Definir roles finais sem herança entre Preview/Production.
5. Validar RLS, SECURITY DEFINER, `search_path`, owner, EXECUTE, sequences e grants de cada função; verificar isolamento cruzado de duas empresas.
6. Executar somente em branch temporária de ensaio; nunca aplicar este inventário diretamente na branch Production.
7. Criar ledger de migrations com versão, checksum e timestamp apenas depois de reconciliar o estado existente; não registrar retroativamente como aplicada uma migration sem evidência.


## 15. Reconciliação inicial do estado real dos bancos de ensaio

A consulta read-only ao branch histórico `mobflow_pdv_clean_start` confirmou que vários objetos de migrations estão presentes, apesar da ausência de ledger. Foram encontrados `mobflow_sync_events`, `mobflow_sync_counters`, `mobflow_realtime_signals`, `mobflow_legacy_backfill_runs`, `mobflow_auth_security_state`, `mobflow_auth_security_events`, `mobflow_login_audit_events`, `mobflow_subscription_payment_events`, `admin_billing_settings`, `auth_identity_links` e `profiles`.

Isso prova presença dos objetos, não qual arquivo/versão os criou. A ordem/estado de aplicação precisa ser reconstruída por comparação de DDL, constraints, policies e definições completas de função.

### Funções e owners ainda presos ao ambiente de ensaio

Na branch histórica, os helpers `mobflow_create_pdv_user`, `mobflow_delete_pdv_user`, `mobflow_find_login_profile`, `mobflow_get_manager_password_hash`, `mobflow_list_pdv_users` e `mobflow_set_manager_password_hash` têm owner `mobflow_pdv_test_owner` e são SECURITY DEFINER. Alguns concedem EXECUTE a `mobflow_admin_data_preview` ou `mobflow_preview_app`; o restante usa `mobflow_api`. `mobflow_append_sync_event` não é SECURITY DEFINER, também tem owner de teste e ACL explícita para `mobflow_api`.

Antes de Production, trocar o owner para role NOLOGIN dedicada de funções, revisar `search_path` fixo em cada SECURITY DEFINER, remover grants Preview e conceder EXECUTE apenas aos runtimes Production. Não conceder ao runtime permissão direta nas tabelas protegidas que os helpers encapsulam.

### Admin Auth — branch adicional encontrada

O projeto `mobflow-admin-auth-prod` agora tem duas branches READY:
- `production` (primary/default, protegida: não; role de runtime `mobflow_admin_auth_runtime` existe);
- `production-cutover` (clone da branch `production`, protegida: não; criada em 02/12/2026).

A branch `production-cutover` não é banco independente: é clone com parent LSN da branch `production`. Contagens agregadas nas duas são idênticas no momento da consulta: 1 usuário, 1 conta, 0 sessões, 1 registro 2FA, 0 verificações e 0 eventos/auditorias nas três tabelas de auditoria consultadas. Não expor dados de usuário ou segredo. Nenhuma gravação foi feita.

O clone pode servir como ponto de ensaio de cutover/rotação, mas não está protegido e compartilha a origem lógica da autenticação existente. Antes de usá-lo, definir como voltar, proteger a branch se o plano permitir e testar login/2FA com o administrador autorizado. Não apontar Vercel para ela ainda.


## 16. Auditoria de grants e cobertura RLS — branch histórica PDV

### Papel de aplicação

- `mobflow_api` é NOLOGIN, não é SUPERUSER, não cria roles/bancos e não tem BYPASSRLS.
- Os grants diretos do `mobflow_api` cobrem 22 tabelas: CRUD nas tabelas operacionais necessárias; SELECT em `companies`, `profiles`, `auth_identity_links` e `user`; INSERT/SELECT/UPDATE restritos nos eventos/estado de segurança, Realtime e sync.
- A role `mobflow_pdv_prod` é LOGIN e membro de `mobflow_api`. Porém, na branch de ensaio, ela também recebeu CRUD em tabelas Better Auth (`user`, `account`, `session`, `verification`) e SELECT em eventos de pagamento. Isso conflita com a arquitetura desejada de Auth PDV separado. Não copiar esses grants: o runtime operacional Production deve receber apenas a membership/grants operacionais; Better Auth deve usar a conexão Auth isolada.
- `mobflow_admin_data_preview` é membro de `mobflow_api`; `mobflow_admin_data_prod` é membro de `mobflow_admin_data_preview`. Portanto ambos herdam permissões operacionais do PDV e acesso de autenticação que não pertencem ao Admin data. É mais uma razão para não reutilizar essas roles.
- `mobflow_preview_app` também é membro de `mobflow_api`, além de ter grants diretos amplos em tabelas sem RLS. Não reutilizar como runtime Production.
- `mobflow_pdv_test_owner` é LOGIN, tem CREATEDB/CREATEROLE e BYPASSRLS, é membro de roles de teste/Preview/Production e de `neon_superuser`. É exclusivamente owner de ensaio; nunca usar como URL de aplicação.

### Cobertura RLS

Na fotografia atual há 35 tabelas: 21 com RLS habilitado e 14 sem RLS. A maioria das tabelas operacionais de vendas/estoque/produtos/caixa tem policy por `tenant_id = current_setting('app.account_id')`. `app_state` e `profiles` também verificam o contexto da conta/usuário. A tabela `promotion_sync_devices` é a única observada com FORCE RLS.

As 14 tabelas sem RLS incluem estruturas de autenticação Better Auth (`user`, `account`, `session`, `verification`), estruturas administrativas/billing, auditoria e sinal Realtime, além de tabelas internas em `admin_internal`. Para elas, o isolamento depende inteiramente de grants e do banco/role correto. Como o desenho Production separa Auth e dados operacionais, a revisão deve decidir quais tabelas devem sair do banco operacional e quais permanecem sem RLS com grants mínimos. Não declarar isolamento multiempresa aprovado apenas pela contagem de policies.

### Funções SECURITY DEFINER

As sete entradas consultadas têm `search_path=pg_catalog, public`, o que é melhor que search_path mutável; os runtimes não têm CREATE no schema public. Ainda assim, os owners são todos `mobflow_pdv_test_owner` e os ACLs incluem grants Preview em algumas funções. Antes de Production:
- transferir ownership para role NOLOGIN específica de funções;
- remover ACLs Preview/Teste e conceder EXECUTE somente a `mobflow_api` Production;
- manter search_path fixo e qualificar objetos onde possível;
- rever guards de `session_user` e tenant em cada helper;
- testar acesso cruzado e chamadas não autorizadas.

Esses dados são da branch de ensaio, não uma declaração de que a Production atual contém essas permissões.


## 17. Rechecagem dos projetos Vercel/Neon Production — 02/12/2026

A situação mudou desde a fotografia anterior. As consultas continuam sem descriptografar secrets.

### Admin Vercel Production novo

O projeto `mobflow-admin-production` agora tem 8 variáveis no escopo Production: `BETTER_AUTH_SECRET`, `BETTER_AUTH_URL`, `BETTER_AUTH_TRUSTED_ORIGINS`, `MOBFLOW_ADMIN_EMAIL`, `MOBFLOW_AUTH_DATABASE_URL`, `MOBFLOW_DATA_DATABASE_URL`, `CLOUDFLARE_R2_ACCOUNT_ID` e `CLOUDFLARE_R2_BUCKET_NAME`. Os comentários indicam origem temporária nova, Auth na branch `production-cutover` e dados no PDV Production. Os valores efetivos não foram descriptografados; portanto não estão validados.

Ainda faltam `CLOUDFLARE_R2_ACCESS_KEY_ID`, `CLOUDFLARE_R2_SECRET_ACCESS_KEY` e as duas credenciais separadas de exclusão R2. Não há deployment Production nesse projeto.

### PDV Vercel Production novo

O projeto `mobflow-pdv-production` continua com zero variáveis e sem deployment Production.

### PDV Neon Production — roles criadas, mas sem grants

A branch `production` do projeto `mobflow-pdv-prod` agora contém roles `mobflow_pdv_prod`, `mobflow_admin_data_prod` e `mobflow_signup_prod`, além de `mobflow_owner`. As três roles de aplicação são LOGIN, sem SUPERUSER/BYPASSRLS/CREATEDB/CREATEROLE.

Entretanto, o schema `public` continua vazio e a consulta de `information_schema.role_table_grants` não encontrou grants para nenhuma das três roles. Também não existe `mobflow_api` nessa branch ainda. Logo, os nomes/credenciais de papel existem, mas nenhuma conexão da aplicação está operacional. A role owner é BYPASSRLS/CREATEDB/CREATEROLE e não deve ser usada pelo app.

### Admin Auth Production — roles e grants

A branch `production-cutover` tem as mesmas tabelas e contagens agregadas da branch original. Foram encontrados dois papéis candidatos:
- `mobflow_admin_auth_runtime`: grants CRUD em Better Auth e rate limit; também tem DELETE/UPDATE em tabelas de eventos de login e tentativas, embora os eventos devam ser append-only.
- `mobflow_admin_auth_cutover`: grants CRUD amplos em todas as tabelas, inclusive auditoria e backup-code events. Não tratar como runtime mínimo.

O comentário da variável Vercel não revela qual papel está no URL. O valor não foi descriptografado. Antes de conectar, identificar o papel efetivo e restringir grants: manter CRUD apenas nas tabelas necessárias ao Better Auth; eventos/auditorias devem preferir INSERT/SELECT, sem UPDATE/DELETE; role de cutover/migração nunca deve ser runtime permanente.

### Resend

A conta conectada continua sem nenhum domínio cadastrado. Não há como habilitar envio de recuperação com remetente próprio até registrar/verificar um domínio e atualizar o remetente no código/configuração.


### Mapeamento confirmado do Admin API por conexão

A leitura do código Admin da branch `production` confirmou a separação real:
- `MOBFLOW_AUTH_DATABASE_URL`: Better Auth e eventos de backup codes (`mobflow_admin_backup_code_events`).
- `MOBFLOW_DATA_DATABASE_URL`: empresas, eventos de pagamento, configurações de billing, auditoria de login, auditoria de segurança Admin e funções `admin_internal.*` de exclusão auditável/R2.
- O endpoint `api/admin.ts` não usa um único pool para tudo: mantém pools separados para Auth e Data.

Portanto, o destino `MOBFLOW_DATA_DATABASE_URL` precisa ter schema operacional, tabelas de billing/auditoria e funções `admin_internal` compatíveis. O banco PDV Production está vazio; as roles `mobflow_admin_data_prod`/PDV/signup existem, mas nenhuma tem grants de tabela e não há role `mobflow_api` criada ali. O papel Admin não é ainda utilizável, mesmo que o URL esteja preenchido.

No Auth Production, o runtime Better Auth usa `mobflow_admin_auth_runtime`; atualmente esse papel tem CRUD em tabelas centrais Better Auth e rate-limit, mas também permissões excessivas de UPDATE/DELETE em eventos de autenticação/login. O papel `mobflow_admin_auth_cutover` é ainda mais amplo. O URL efetivo da Vercel não foi revelado, então confirmar qual login role foi usado antes de qualquer teste.


### Auditoria específica das funções de exclusão Admin

As cinco funções `admin_internal` (`begin_company_deletion`, `record_company_deletion_manifest`, `record_company_deletion_r2_result`, `record_company_deletion_failure`, `finalize_company_deletion`) estão como SECURITY DEFINER, owner `mobflow_pdv_test_owner`, search_path fixo `pg_catalog, public, admin_internal`, ACL EXECUTE somente para owner e `mobflow_admin_data_preview`. Todas contêm guard hardcoded para `session_user = 'mobflow_admin_data_preview'`.

O schema `admin_internal` concede USAGE a `mobflow_admin_data_preview` e `mobflow_admin_data_prod`; o segundo recebe isso pela membership em Preview. `mobflow_api` não tem USAGE. A migration Production precisa:
- criar papel owner NOLOGIN dedicado para as funções;
- substituir guard por uma identidade Production explícita, sem aceitar papel de Preview;
- manter as chamadas apenas no backend Admin;
- conceder USAGE/EXECUTE ao novo papel Admin data, sem conceder CREATE;
- testar a sequência completa e idempotente de exclusão, incluindo falha parcial R2 e retomada.


### Recuperação de senha da Gerência — código atual

A rota `src/routes/api/mobflow/manager-password-recovery.ts`:
- exige `RESEND_API_KEY`;
- usa `MOBFLOW_APP_URL` com fallback para `https://mobflow-pos-stock.vercel.app`;
- envia via Resend com remetente fixo `MobFlow <onboarding@resend.dev>`;
- grava/consulta tokens de recuperação no banco operacional via `getNeonPool()`.

O novo projeto PDV Production ainda tem zero env vars, então o fluxo não está configurado lá. Para Production, além de adicionar as variáveis com valores novos e exclusivos, será necessário alterar o remetente para um endereço no domínio verificado e confirmar que o link usa o novo domínio temporário. Como a conta Resend não tem domínio cadastrado, não ativar a recuperação por e-mail ainda.


## 18. Manifesto preliminar das migrations Admin

Inventário dos nove arquivos SQL em `Willianx64bit/mobflow-will/database/migrations/` na branch `production`. Separar por destino antes de qualquer execução:

### Banco operacional PDV / dados Admin

| Arquivo | Classificação / bloqueio |
|---|---|
| `0001_admin_delete_company.sql` | Rotina antiga de exclusão; Preview only; revisar se foi substituída por 0002/0004/0007. |
| `0002_retry_safe_company_deletion.sql` | Cria jobs e funções de exclusão; fixa owner `mobflow_pdv_test_owner`, guard `session_user='mobflow_admin_data_preview'`; não usar como está. |
| `0004_auditable_retry_safe_company_deletion.sql` | Cria schema/tabelas auditáveis e cinco funções SECURITY DEFINER; fixa owner e guard Preview; requer adaptação Production. |
| `0005_primary_admin_company_protection.sql` | Remove trigger/function de proteção por e-mail; validar se já aplicado e se o objeto existe. |
| `0006_remove_company_email_admin_guard.sql` | Remove a mesma proteção incorreta e ajusta fluxo; comparar com 0005 antes de aplicar, pois podem se sobrepor. |
| `0007_delete_better_auth_users_by_profile_id.sql` | Atualiza finalização de exclusão com purge Better Auth via identity link; guard Preview e owner a revisar. |

### Banco Auth Admin

| Arquivo | Classificação / bloqueio |
|---|---|
| `0003_admin_better_auth_schema.sql` | Cria tabelas Better Auth; comentário diz banco Admin dedicado e role `mobflow_admin_auth_preview`; não aplicar no banco de dados operacionais. |
| `0008_admin_security_stage1.sql` | Adiciona tabelas de login attempts/eventos; comentário exige banco Auth dedicado; grants amplos Preview devem ser reduzidos para Production. |
| `0009_admin_backup_code_audit.sql` | Cria `mobflow_admin_backup_code_events`; somente Auth DB; concede SELECT/INSERT ao papel Preview. |

### Impedimentos confirmados

- As migrations de exclusão Admin são explicitamente Preview e usam nomes/guards de Preview/Teste.
- 0005 e 0006 parecem sobrepor a remoção do mesmo trigger; reconciliar estado real antes de incluir uma única versão no manifesto.
- 0003, 0008 e 0009 pertencem ao banco Auth; não aplicar no banco operacional PDV.
- A tabela `mobflow_admin_backup_code_events` é lida pela API Admin e escrita pela API Better Auth, ambas usando `MOBFLOW_AUTH_DATABASE_URL`.
- O banco Auth Admin atual já tem essas tabelas e 1 usuário/2FA; não executar schema novamente sem diff e não substituir a identidade existente.


## 11. Revalidação independente — 2026-12-02
- Comparação GitHub atual confirmou Admin migration 195 commits à frente de main (0 atrás).
- Comparação GitHub atual confirmou PDV integration 123 commits à frente de migration (0 atrás). A integração contém os módulos desktop e os documentos de produção, mas continua em PR draft e não foi promovida.
- CI do commit `a9e24e8783e61c1da1492374923a2bef45190ce1` terminou com sucesso no run 46899947364.
- Consulta direta aos projetos Vercel novos retornou zero deployments para Admin e PDV. Os domínios verificados são apenas alvos atribuídos, não aplicações publicadas.
- Consulta direta ao banco PDV Operational Production `mobflow_pdv_prod`: zero tabelas públicas.
- Consulta direta ao banco PDV Auth Production `mobflow_pdv_auth`: zero tabelas públicas.
- A conexão de leitura usada na consulta operacional foi `mobflow_owner`; não deve ser usada como runtime. A conexão Auth foi `mobflow_auth`; permissões e schema runtime ainda devem ser formalizados.
- Inspeção estática da branch confirmou que o Fiado desktop já tem chamada transacional de recebíveis, chave idempotente, fallback para outbox após falha de transporte e atualização local somente após confirmação da persistência do comando. O fluxo continua sujeito a testes integrados reais.
- Esta revalidação não aplicou SQL, não alterou dados, não criou deployments e não tocou nos domínios Preview.


## Revalidação de procedência e completude da base histórica — 02/12/2026

A consulta read-only foi aprofundada por banco individual dentro da branch `mobflow-historical-rehearsal-20261109`:

- `mobflow_pdv_clean_start`: 35 tabelas (33 em `public` e 2 em `admin_internal`), 104 índices, 434 constraints, 42 funções em `public`, 5 em `admin_internal`, 30 policies RLS, 21 tabelas com RLS habilitado (1 com FORCE RLS) e zero triggers de usuário.
- Contagens atuais: 1 empresa, 5 perfis, 71.804 produtos, 130 vendas, 158 itens de venda, 10 sessões de caixa e 96.175 movimentos de estoque.
- `mobflow_legacy_backfill_runs` está vazia; não existe registro de execução/hash de backfill que prove a origem desses dados.
- A fotografia histórica do Supabase PDV de 06/11/2026 registrava 2 empresas e 7 perfis. O projeto Supabase PDV está atualmente INACTIVE, então não foi possível refazer a contagem diretamente. Os números não são comparáveis como prova de perda (datas e escopos diferentes), mas também não provam equivalência/completude.
- A empresa na base Neon foi criada em 12/11/2026; sem reconciliação segura de identidade com a origem, não afirmar que ela é a empresa antiga que deverá continuar operando.
- `mobflow_pdv_real_backfill` possui o schema relacional, mas as tabelas centrais consultadas estão vazias; reconciliar o documento histórico de backfill com o estado atual antes de usá-la.

### Decisão de preservação

A base `mobflow_pdv_clean_start` é uma referência operacional preenchida, não um destino Production e não uma origem de cutover aprovada. Antes de migrar a empresa antiga, produzir relatório de reconciliação por tenant com IDs estáveis, usuários, produtos, vendas/itens/pagamentos, caixa, estoque, recebíveis, promoções, app_state e arquivos R2. Validar login real em ambiente isolado e preservar hashes/identidades conforme estratégia aprovada. Não copiar ou sobrescrever dados de Production com base apenas em contagens agregadas.

### Revalidação das branches

- Admin: `migration/neon-preparation` e `production` estão idênticas (0 à frente / 0 atrás).
- PDV: `migration/neon-preparation` e `desktop/exe-fast-export-integrity` continuam divergentes (553 commits exclusivos da desktop e 201 exclusivos da migration). A branch de integração continua sendo a candidata para reconciliação seletiva; não fazer merge automático.


## Divergência entre backfill histórico e estado atual — 02/12/2026

O relatório `docs/migration/96-real-backfill-and-automatic-event-contract.md` afirma que `mobflow_pdv_real_backfill` foi preenchido com 2 empresas, 7 perfis, 2 snapshots e dados relacionais. A consulta read-only atual ao mesmo projeto/branch/banco retornou zero registros em companies, profiles, account_allowlist, app_state, mobflow_legacy_backfill_runs, products, sales, sale_items, sale_payments, cash_sessions, cash_movements, stock_movements, promotions e receivable_payments.

Na mesma branch, `mobflow_pdv_clean_start` contém 1 empresa, 5 perfis, 6 allowlist, 1 snapshot, 71.804 produtos, 130 vendas, 158 itens, 144 pagamentos, 10 sessões de caixa, 4 movimentos de caixa, 96.175 movimentos de estoque, 2 promoções e 14 recebimentos de Fiado; o marcador de backfill está vazio.

Essa diferença impede considerar o backfill histórico comprovado no estado atual. A causa ainda não foi determinada (banco esvaziado/recriado, branch/execução diferente ou documentação antiga). Não executar backfill novamente sobre nenhum banco existente. Próximo passo: localizar artefato/log original e reconciliar com backup/export autorizado da origem, preservando IDs e tenants.


## 19. Classificação confirmada da empresa `clean_start` como massa de teste — 02/12/2026

O usuário confirmou que a empresa presente em `mobflow_pdv_clean_start` é a empresa que ele utilizava para testes. Os 71.804 produtos e os demais registros dessa empresa podem ser aproveitados como massa de teste para validar a transferência e os fluxos do MobFlow.

**Destino definido:** manter essa empresa em ambiente/base de teste separado, fora da nova Production, inclusive depois que a nova Production estiver pronta. Não promovê-la, não misturá-la com a empresa antiga de Production e não descartar seus dados. Usar isolamento por tenant e preservar IDs durante os ensaios.

A confirmação do usuário autoriza o uso funcional desses dados para testes; ela não comprova que `mobflow_pdv_real_backfill` foi carregado corretamente e não substitui a reconciliação separada da empresa antiga de Production. Nenhuma escrita foi feita nos bancos nesta atualização.


## Atualização de evidências — empresa de teste e backfill histórico (02/12/2026)

- A empresa presente em `mobflow_pdv_clean_start`, com 71.804 produtos, foi confirmada pelo usuário como a empresa que ele utilizava para testes. Ela pode ser usada como massa de validação e deve permanecer separada da Production, inclusive depois do cutover.
- O destino nomeado no relatório antigo, `mobflow_pdv_real_backfill`, continua com zero registros nas tabelas centrais auditadas.
- O banco `mobflow_pdv_test` possui 2 empresas, 9 perfis, 4 snapshots e 4 marcadores, mas os marcadores somam apenas 2 produtos, 1 venda e 3 movimentos de estoque. Não confere com os 73 vendas/124 movimentos descritos no relatório de 09/11.
- Os workflows de CI do commit citado no relatório passaram, porém não contêm artefatos que comprovem a carga de dados.
- O backfill histórico da empresa antiga permanece não reconciliado. Exigir backup/export autorizado ou artefato original da carga antes de qualquer cutover. Não reativar o Supabase PDV inativo sem autorização.

Esta verificação foi somente leitura; nenhum dado ou configuração foi modificado.


## 12. Reauditoria dos projetos Vercel novos — 02/12/2026

Consulta read-only realizada diretamente nos projetos `mobflow-admin-production` e `mobflow-pdv-production` (team MobFlow):

### Admin Production novo
- Projeto Vercel existe, framework Vite, mas `latestDeployment=null`, `live=false` e a lista de domínios retornada está vazia. Ainda não é uma aplicação publicada.
- Foram encontradas 8 variáveis no escopo Production: `BETTER_AUTH_SECRET`, `BETTER_AUTH_URL`, `BETTER_AUTH_TRUSTED_ORIGINS`, `MOBFLOW_ADMIN_EMAIL`, `MOBFLOW_AUTH_DATABASE_URL`, `MOBFLOW_DATA_DATABASE_URL`, `CLOUDFLARE_R2_ACCOUNT_ID` e `CLOUDFLARE_R2_BUCKET_NAME`.
- As variáveis secretas foram listadas sem descriptografia; esta auditoria não validou seus valores nem conectividade.
- Estão ausentes da lista as credenciais R2 normais `CLOUDFLARE_R2_ACCESS_KEY_ID` e `CLOUDFLARE_R2_SECRET_ACCESS_KEY`, e as credenciais dedicadas de remoção `CLOUDFLARE_R2_DELETE_ACCESS_KEY_ID` e `CLOUDFLARE_R2_DELETE_SECRET_ACCESS_KEY`. O fluxo de comprovantes e a exclusão de empresa não podem ser considerados prontos.

### PDV Production novo
- Projeto Vercel existe, framework Vite, mas `latestDeployment=null`, `live=false` e a lista de domínios retornada está vazia. Ainda não é uma aplicação publicada.
- Foram encontradas 18 variáveis no escopo Production, incluindo URLs Better Auth, Neon, signup, Turnstile, R2, flags de bootstrap e sync incremental.
- As variáveis secretas foram listadas sem descriptografia; esta auditoria não validou seus valores nem conectividade.
- Não foram encontradas na lista as credenciais de acesso R2 (`CLOUDFLARE_R2_ACCESS_KEY_ID` / `CLOUDFLARE_R2_SECRET_ACCESS_KEY`) nem `RESEND_API_KEY`. Validar se os fluxos que dependem de armazenamento e e-mail precisam dessas variáveis antes de publicar.
- As flags `MOBFLOW_RELATIONAL_BOOTSTRAP_ENABLED`, `VITE_MOBFLOW_INCREMENTAL_SYNC` e `VITE_MOBFLOW_INCREMENTAL_BOOTSTRAP_READY` estão explicitamente configuradas como `false`; mantê-las desligadas até o backfill, migrations e testes autenticados serem aprovados.

### Proteção e publicação
- Os dois projetos retornaram SSO protection habilitado para todos os deployments exceto domínios customizados. Incluir esse comportamento na estratégia de teste temporário, para não confundir bloqueio de acesso com erro da aplicação.
- Nenhuma conexão Git, deployment, variável, domínio, banco ou segredo foi alterado nesta reauditoria.
- A documentação anterior que dizia “sem variáveis” estava desatualizada; esta seção substitui esse estado para os projetos Vercel novos.

## 13. Estado atual do bloqueio de dados

O projeto Supabase PDV `ezkwubdpblqkdfampopa` foi consultado novamente e permanece `INACTIVE`. A ferramenta disponível oferece uma operação de restauração, mas ela não foi acionada: reativar o projeto pode gerar custos e iniciar uma alteração no serviço de origem. É necessária autorização explícita do usuário antes de restaurar/reativar o Supabase ou usar qualquer backup pago. Até lá, não há fonte validada que permita fechar o backfill histórico da empresa antiga.
