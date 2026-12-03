# 103 — Transferência da empresa de referência para PDV Production

Data: 2026-12-03  
Branch de trabalho: `production-data-transfer-20261203`  
Base: `migration/neon-preparation`

## Objetivo

Transferir a empresa de referência completa para o banco operacional PDV Production, preservando IDs, relacionamentos, históricos, cobrança e configurações. A origem permanece intacta. Nenhum domínio oficial ou Preview é alterado.

## Origem e destino confirmados

- Origem: projeto Neon `wild-dawn-45657846`, branch `br-lingering-lab-bdmyfj3d` (`production`), database `mobflow_pdv_prod`.
- Destino: projeto Neon `little-butterfly-84748717`, branch `br-sweet-block-bevu2xtk` (`production`), database `mobflow_pdv_prod`.
- Endpoint de origem fixado no script: `ep-royal-silence-bdg5v3mp.c-8.us-east-2.aws.neon.tech`.
- Endpoint de destino fixado no script: `ep-royal-sound-beiho7cq.c-9.us-east-2.aws.neon.tech`.
- Snapshot da origem: `snap-hidden-resonance-bde66wva`.
- Snapshot do destino PDV: `snap-bold-mud-bew7i5r4`.
- Snapshot do destino Admin: `snap-quiet-tooth-bdcfdjdc`.

## Inventário confirmado na origem

| Tabela / domínio | Registros |
|---|---:|
| companies | 1 |
| profiles | 5 |
| products | 71.804 |
| sales | 130 |
| sale_items | 158 |
| sale_payments | 144 |
| stock_movements | 96.175 |
| cash_sessions | 10 |
| cash_movements | 4 |
| promotions | 2 |
| receivable_payments | 14 |
| app_state | 1 |
| admin_billing_settings | 1 |
| account_allowlist | 6 |
| mobflow_sync_events | 76.766 |
| mobflow_login_audit_events | 228 |
| mobflow_auth_security_events | 130 |
| mobflow_admin_security_access_audit | 23 |

A origem possui também as tabelas restantes do esquema relacional, incluindo tabelas de sincronização, segurança, recuperação e backfill. As tabelas `admin_internal.company_deletion_audit` e `company_deletion_jobs` foram identificadas.

## Compatibilidade do schema

- 293 colunas públicas da origem foram comparadas com o destino.
- Nenhuma coluna da origem está ausente no destino.
- Nenhuma diferença de tipo foi encontrada nas colunas correspondentes.
- O destino possui tabelas Better Auth adicionais no banco operacional; elas não fazem parte do dump operacional e não serão sobrescritas.
- As constraints de FK foram revisadas. O perfil raiz (`id = account_id`) será inserido antes dos demais perfis para respeitar a FK autorreferente imediata.

## Autenticação preservada separadamente

- PDV Auth Production (`sparkling-firefly-80629899`, branch `br-bold-king-bdubaw92`, database `mobflow_pdv_auth`) já possui 5 usuários e 4 contas.
- Os fingerprints completos das tabelas `user` e `account` coincidem com o banco de ensaio de autenticação que contém os mesmos IDs dos 5 perfis.
- Sessões antigas não são copiadas: o destino está com 0 sessões para exigir novo login em Production.
- Admin Auth Production (`wispy-dust-39865738`, branch `br-fragrant-dust-bdfzrh2j`, database `mobflow_admin_auth`) já possui o usuário administrativo e 2FA habilitado. Esse estado não será sobrescrito.

## Divisão correta entre PDV e Admin

- Dados operacionais, empresa, usuários/perfis PDV, vendas, estoque, caixa, financeiro, histórico, cobrança e configurações de cobrança ficam no banco operacional do PDV.
- O Admin lê e administra esses dados pela conexão de dados compartilhada com o PDV (`MOBFLOW_DATA_DATABASE_URL`).
- Login administrativo, 2FA e auditoria de códigos de recuperação ficam no banco `mobflow_admin_auth`.
- `mobflow_admin_prod` está vazio e não é consultado pelo `api/admin.ts` atual. Não duplicar empresas ou cobrança nele sem refatorar o contrato da aplicação; isso criaria duas fontes de verdade.

## Execução preparada

Foram adicionados nesta branch:
- `.github/workflows/production-data-transfer.yml`: execução manual, sem gatilho automático.
- `scripts/migrate-production-data.sh`: exporta dados da origem, insere perfis em ordem pai-primeiro, restaura o restante em uma única transação e compara contagens + fingerprints de todas as tabelas.

O script aborta se os hosts dos secrets não forem exatamente os endpoints aprovados de origem/destino, se o nome do banco divergir ou se o destino não estiver vazio nas tabelas de origem. Ele não altera a origem, não toca nas tabelas Better Auth, não executa migrations de schema e não remove dados.

## Ação necessária para executar

No repositório GitHub `Willianx64bit/mobflow-pos-stock`, branch `production-data-transfer-20261203`:

1. Em Settings → Secrets and variables → Actions, criar:
   - `MOBFLOW_SOURCE_DATABASE_URL`: connection string do papel owner da origem acima.
   - `MOBFLOW_TARGET_DATABASE_URL`: connection string do papel owner do destino PDV Production acima.
2. Nunca colar essas connection strings no chat ou em arquivos do repositório.
3. Em Actions → “MobFlow Production data transfer” → Run workflow, selecionar `main` no seletor do workflow. O próprio arquivo do workflow faz checkout explícito da branch `production-data-transfer-20261203` para executar o script revisado.
4. Após a execução, revisar os fingerprints e o resultado final do job antes de conectar o Admin/PDV ao novo conjunto de dados.

## Estado atual

- Snapshots de origem e destinos: concluídos.
- Comparação de schema: concluída.
- Verificação de usuários e contas PDV Auth: concluída; sessões antigas intencionalmente não copiadas.
- Admin Auth Production: preservado.
- Workflow/script: preparados e commitados na branch isolada.
- **Transferência dos dados operacionais: ainda não executada.** Aguarda as duas connection strings adicionadas como GitHub Actions secrets e o disparo manual do workflow.
- Preview, domínios oficiais, Supabase, ColetaFlow e EXE: não alterados.
