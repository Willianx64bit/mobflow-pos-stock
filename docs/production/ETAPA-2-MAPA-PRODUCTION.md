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
- No Admin antigo, `BETTER_AUTH_URL` e `BETTER_AUTH_TRUSTED_ORIGINS` do escopo Production apontam para o domínio `mobflow-admin-gestao.vercel.app`, que é o alias de Preview.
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
