# Auditoria do MobFlow Windows EXE — corte para Production

**Branch de trabalho:** `desktop/production-cutover`  
**Branch de origem preservada:** `desktop/catalog-offline-scale`  
**Commit-base:** `e0e12714d8e6dc7b3a4d38a62dacc11b18c4e8d6`  
**Escopo:** auditar o aplicativo Windows e preparar a conexão com o PDV Production sem alterar Preview, bancos, dados de empresas ou o EXE atualmente distribuído.

## 1. Proteção do trabalho

- A branch original `desktop/catalog-offline-scale` não foi modificada.
- A branch `desktop/production-cutover` foi criada a partir do commit-base acima.
- Nenhuma migration, gravação de banco, alteração de empresa ou deployment foi executado durante esta auditoria.
- Não copiar cache local, fila offline ou vendas pendentes para outro computador/banco durante o corte.

## 2. Conexão e arquitetura do EXE

- `desktop-wrapper/app-config.cjs` ainda define como padrão o domínio antigo `https://mobflow-pdv-gestao.vercel.app/` e rejeita qualquer hostname diferente.
- `desktop-wrapper/local-runtime.cjs` serve o shell e arquivos estáticos empacotados localmente e encaminha `/api/*` e `/_serverFn/*` ao domínio remoto.
- `desktop-wrapper/main.cjs` cria a origem local Electron/loopback, mas as APIs continuam dependendo do servidor remoto.
- O domínio Production atual do PDV é `https://mobflow-pdv-production.vercel.app/`.
- O projeto Vercel `mobflow-pdv-production` tem domínio Production verificado e variáveis Production para Better Auth, Neon, Realtime, catálogo e sincronização incremental. Os valores sensíveis não foram lidos nem expostos.
- O workflow de build usa `MOBFLOW_PRODUCTION_NEON_REALTIME_URL` do GitHub Actions para compilar a URL de Realtime. A existência e o valor dessa variável do GitHub ainda precisam ser confirmados sem revelar segredos.
- O workflow atual não lista `desktop/production-cutover` em `on.push.branches`; a execução manual ainda pode ser usada, mas o gatilho automático precisa ser ajustado.

## 3. Login, sessão e saída

- O login online usa Better Auth e valida o perfil no servidor.
- No Windows, a opção de lembrar acesso grava a senha por meio do Electron `safeStorage`; o CNPJ e o nome de usuário são usados para localizar o registro. No navegador comum, a senha não é persistida.
- O login automático só é tentado quando há senha recuperada do armazenamento seguro e a opção de lembrar acesso está ativa.
- O fluxo de sair define `mobflow-suppress-saved-login` na sessão atual, evitando que o login salvo seja enviado automaticamente após sair.
- A sessão autorizada para recuperação offline é criptografada em `safeStorage`; não armazena cookie Better Auth, token bearer ou senha.
- A sessão offline permite somente perfil PDV e permissões explicitamente permitidas (PDV, Operações e Fiado). Gerência permanece online.
- A autorização local expira em 7 dias. Logout limpa a sessão autorizada offline; o tratamento da senha salva é separado e depende da opção de lembrar acesso.

## 4. Dados e preparação offline

- O snapshot operacional é separado por empresa/tenant em `localStorage`, com chave `mobflow:v1:<tenantId>`; a empresa proprietária é conferida antes da restauração.
- O catálogo tem armazenamento offline próprio em IndexedDB, com fallback legado no snapshot.
- A preparação exige catálogo não vazio, vendas, caixa, movimentações, ajustes/baixas/transferências, conferências, recebimentos, validades, promoções, fornecedores, contatos e configurações essenciais.
- A chave Pix e o nome da empresa são requisitos explícitos para liberar o modo offline.
- A data da última preparação deve estar dentro da janela de 7 dias.
- A primeira carga online baixa o estado da empresa, catálogo e dados privados (contatos/configurações), valida o armazenamento local e só então libera a experiência offline.
- A mensagem de progresso atual apresenta etapas textuais (baixando dados, validando, preparando telas), mas não apresenta percentual detalhado nem contagem de registros.
- O catálogo tem paginação e sincronização incremental; não se deve substituir o catálogo completo por uma página parcial nem apagar o cache válido quando uma carga nova falhar.

## 5. Offline, reconexão e sincronização

- A fila transacional é IndexedDB (`mobflow-incremental-sync`) com cópia de recuperação; usa UUID e chave de idempotência.
- A fila cobre vendas, abertura/fechamento de caixa, sangria/reforço, ajustes/balanço de estoque, baixa/transferência e recebimentos posteriores de fiado.
- Um comando só é removido após confirmação positiva do servidor; falhas permanentes preservam a ordem causal e bloqueiam comandos posteriores até nova tentativa explícita.
- A reconexão consulta um endpoint autenticado, tenta sincronizar e busca eventos incrementais; o indicador OFFLINE é atualizado por eventos do estado de conectividade.
- Há assinatura Neon Realtime e recuperação por cursor incremental/polling como fallback.
- A sincronização manual apresenta quantidades enviadas, pendentes, com erro e alterações de cadastro recebidas.
- Cadastro/edição/importação de catálogo e algumas rotinas de Operações ainda dependem de endpoints online e não devem ser anunciadas como operações offline sem validação específica.

## 6. Arquivos, PDF e impressão

- Existe a ponte Electron `mobflow:save-pdf`, exposta no preload como `savePdf`; ela abre diálogo de salvar e gera o PDF com `webContents.printToPDF`.
- `saveCurrentPageAsPdf` usa essa ponte no EXE. No navegador comum, o fallback é `window.print()`, que pode abrir a caixa de impressão/Salvar como PDF.
- O relatório **Analisar resultados da empresa** tem ação explícita “Salvar relatório em PDF” e usa `saveCurrentPageAsPdf`.
- As telas de **Transferências** e **Baixa de produtos** também usam `saveCurrentPageAsPdf` para gerar a DANFE, tanto na conclusão quanto no histórico.
- `printReceipt` gera comprovante em janela separada e chama `window.print()`; esse fluxo deve continuar sendo impressão, não ser convertido em download PDF automaticamente.
- No EXE, `saveCurrentPageAsPdf` usa a ponte Electron e o diálogo “Salvar documento em PDF”. No navegador comum, o fallback é `window.print()`; portanto, ver a caixa de impressão no site não significa que o EXE deva fazer o mesmo.
- O Electron também intercepta downloads comuns e abre diálogo para escolher onde salvar.
- A auditoria de chamadas de PDF/impressão ainda deve ser fechada para cada relatório/exportação, garantindo que botões de PDF usem a ponte no EXE e que comprovantes/DANFE mantenham a impressão quando apropriado.

## 7. Lacunas e pontos a validar antes de publicar o novo EXE

1. Trocar o hostname padrão e a lista permitida em `app-config.cjs` para o domínio Production novo; atualizar testes de configuração.
2. Confirmar a variável GitHub Actions `MOBFLOW_PRODUCTION_NEON_REALTIME_URL` e garantir que contém somente a URL de Realtime da branch Neon Production do PDV.
3. Atualizar o workflow para executar build também a partir de `desktop/production-cutover`.
4. Confirmar que todos os endpoints usados pelo EXE existem e funcionam no PDV Production, inclusive sessão, catálogo, vendas, caixa, estoque, fiado, dados privados e eventos incrementais.
5. Validar o primeiro login online, lembrança de acesso, logout, troca de usuário e recuperação offline com empresa de teste isolada.
6. Validar a preparação offline com catálogo completo, progresso claro e bloqueio quando faltar qualquer dado obrigatório.
7. Validar cada ação de PDF no EXE: salvar em arquivo sem abrir impressão; manter impressão para comprovante e documentos que exigem impressora.
8. Validar sincronização bidirecional, queda durante envio, retomada, idempotência, erro definitivo e preservação de pendências após reiniciar o Windows.
9. Confirmar que a mudança de domínio não altera nem apaga IndexedDB/localStorage existente. Pendências antigas devem ser inventariadas antes de qualquer migração de identidade/empresa; nunca limpar a fila automaticamente.
10. Executar testes automatizados, build Windows e ensaio manual em Windows real antes de publicar/distribuir.

## 8. Critério de liberação

O novo instalador só deve ser considerado pronto quando o login online e offline, preparação dos dados, status de conexão, sincronização bidirecional, salvamento de PDF, impressão de comprovantes e recuperação após reinicialização forem validados. O smoke test atual do workflow confirma o shell local e uma rota profunda, mas não substitui esse ensaio funcional completo.


## 9. Atualizações já aplicadas na branch de corte

- `desktop-wrapper/app-config.cjs` agora usa `https://mobflow-pdv-production.vercel.app/` como padrão e aceita somente esse hostname Production.
- `desktop-wrapper/test/app-config.test.cjs` agora valida o domínio novo e rejeita explicitamente o domínio antigo, Preview, HTTP e hosts externos.
- `.github/workflows/build-mobflow-exe.yml` agora inclui `desktop/production-cutover` nos gatilhos de push.
- Essas alterações estão isoladas na branch de corte; ainda não foram publicadas como instalador nem aplicadas ao site Production.

## 10. Novos riscos observados durante a auditoria

- O projeto Vercel PDV Production reporta `ssoProtection.enabled=true` com `deploymentType=all_except_custom_domains`. Como o domínio atual é `.vercel.app`, é necessário confirmar que o acesso público do EXE às APIs não será interceptado por proteção SSO antes de liberar o instalador. Nenhuma configuração de proteção foi alterada.
- `AppHeader.tsx` marcava imediatamente OFFLINE ao receber `window.offline`, embora o evento possa refletir apenas a interface loopback do Electron. A branch de corte já foi ajustada para o cabeçalho aguardar a confirmação autenticada da API/Neon antes de mudar o indicador no Electron; ainda falta validação funcional.
- O smoke test atual valida o shell local, uma rota profunda e a reabertura do processo Electron sem rede. Ele não comprova sozinho o login real, o download completo de dados, a impressão/PDF, nem uma sincronização real contra Production.
- O workflow recebe a URL de Realtime por `vars.MOBFLOW_PRODUCTION_NEON_REALTIME_URL`. A variável GitHub Actions ainda não foi verificada por este acesso; não presumir que o valor está configurado só porque a URL e o segredo existem no projeto Vercel.


## 11. Isolamento dos dados locais entre ambiente antigo e Production

Para evitar que o novo EXE confunda o cache antigo com o novo banco, a branch de corte passou a usar o identificador local `mobflow-pdv-production`:

- O workflow define `VITE_MOBFLOW_ENVIRONMENT_ID=mobflow-pdv-production`.
- As chaves de snapshot, empresa proprietária, data de preparação e backup da fila em `localStorage` recebem namespace do ambiente.
- Os bancos IndexedDB de outbox, catálogo e índice de busca recebem sufixo do ambiente.
- O Electron mantém a partição persistente original para não tornar inacessíveis os IndexedDB/localStorage antigos; os caches operacionais Production são separados por namespace e nomes de banco. O arquivo de sessão offline criptografado é específico de Production.
- O arquivo de senhas salvas continua compartilhado no perfil do Windows, protegido por `safeStorage`, para preservar a opção de lembrar o login. A senha só é enviada ao novo domínio quando o usuário inicia/autoriza o login.
- O cache antigo, o banco IndexedDB antigo, o backup antigo e a sessão antiga não são apagados nem copiados para Production. O novo EXE não os reutiliza automaticamente. Como a partição persistente foi mantida, uma etapa posterior pode inspecionar a fila antiga em modo somente leitura antes de decidir qualquer reconciliação.
- A separação evita envio acidental de pendências antigas ao Neon Production, mas ainda falta uma inspeção somente leitura da fila antiga para descobrir se há comandos pendentes/falhos e definir uma reconciliação segura. Não publicar o instalador final antes dessa verificação.

**Importante:** a primeira abertura do novo EXE precisa ocorrer online para autenticar no Production e montar o cache local Production. O cache antigo não será tratado como cache válido do novo ambiente.
