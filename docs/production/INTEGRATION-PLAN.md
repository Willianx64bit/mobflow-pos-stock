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
