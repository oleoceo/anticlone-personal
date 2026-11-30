# Atualização do PostgreSQL DEV

O corte de 26/11/2026 aplicou 078–080 com a senha titular então presente em
`private/postgres.env`. O recibo confirma a guarda 080 e a troca das quatro
unidades para cinco logins restritos. O [PR #98](https://github.com/oleoceo/anticlone-personal/pull/98)
foi encerrado com a rotação do titular registrada após a homologação.

Em 30/11, o arquivo de bootstrap e os metadados do container ainda coincidiam.
Uma conexão nova com essa senha foi recusada por SCRAM. As primeiras recusas
do titular no log disponível foram em 27/11. A conta continua como titular do
banco, com login habilitado e sem expiração. A guarda 080 está ativa e a tabela
da 081 está ausente. O acesso titular vigente ficou sob custódia de `leoceo`.
A sessão `anticlone-dev` tem os logins restritos, sem acesso ao perfil de custódia
nem delegação de migração configurada. O problema operacional foi manter o
bootstrap como referência de atualização após revogar sua senha.

## Procedimento

1. Exporte o SHA aprovado com `git archive` de um clone controlado pelo titular
   e extraia os arquivos em diretório privado. Um titular de
   banco executa SQL com privilégios elevados. A autorização deve vincular o
   release exato e a versão de migração. O checkout e os arquivos executados
   precisam estar fora de diretórios graváveis por serviços.
2. A partir da custódia de `leoceo`, materialize a senha titular vigente no
   passfile privado do DEV, com modo 0600 dentro de diretório 0700. A entrada
   libpq deve corresponder a `127.0.0.1:55432:anticlone:anticlone`. Armazene
   junto dele a identidade esperada do cluster DEV. Obtenha o identificador de
   forma independente do arquivo de senha, consultando o `pg_controldata` do
   container DEV já inventariado e retendo apenas `Database system identifier`.
   Fixe esse identificador na configuração privada. Renove o passfile na
   custódia quando houver rotação e confirme uma nova conexão imediatamente.
3. Rode a pré-checagem antes da janela. O cliente abre uma conexão nova somente
   leitura, exige SCRAM, confere banco, titular e identificador do cluster e
   verifica o estado de partida da versão. A saída é um recibo sem credenciais.

   ```bash
   scripts/dev-postgres-update.sh preflight "$dev_passfile" "$dev_cluster_id" 081
   ```

4. Na janela de atualização, preserve o release em uso e obtenha um backup
   da janela. Crie `dev_backup` como diretório novo 0700 na custódia.
   Confira o checksum e valide a recuperação no laboratório antes da escrita.
   Veja [backup e restore](POSTGRES-RECOVERY.md) para as salvaguardas do ensaio.

   ```bash
   umask 077
   env -i PATH=/usr/bin:/bin PGPASSFILE="$dev_passfile" \
     /usr/lib/postgresql/16/bin/pg_dump --no-password --format=custom \
     --dbname='host=127.0.0.1 port=55432 dbname=anticlone user=anticlone connect_timeout=5 require_auth=scram-sha-256' \
     --file="$dev_backup/database.dump" &&
     (cd "$dev_backup" && sha256sum database.dump > SHA256SUMS && sha256sum -c SHA256SUMS)
   ```
5. Execute o corte a partir do mesmo checkout, registrando o SHA e a saída. O
   comando repete as verificações em uma sessão nova, serializa cortes e aplica
   DDL e grants numa transação com timeout. Cada versão futura ganha seu arquivo
   em `infra/postgres/dev/` com o estado de partida e o SQL do corte. A
   transação fica sob controle do executor. Os arquivos incluídos precisam
   preservar a conexão e a transação originais.

   ```bash
   scripts/dev-postgres-update.sh apply "$dev_passfile" "$dev_cluster_id" 081
   ```

6. Verifique a guarda 080, a tabela 081 e os privilégios da tabela em nova
   conexão. Confirme leitura do Admin, leitura/inserção pelo Gateway e atualização
   apenas de `points` e `observed_at`. Publique o SHA verificado no DEV,
   confira a saúde e teste inventário oficial e substituição aprovada por cópia.
   Se o resultado de uma execução estiver incerto, confirme a tabela e os grants
   em leitura antes de publicar. A pré-checagem recusa reaplicar a 081 quando
   a tabela já existe. O rollback de binário preserva a tabela e seus dados.

## Aprovação da custódia operacional

A intervenção pendente é de `leoceo`, que pode abrir a conexão de custódia
vigente. Para a 081, o titular pode usar o procedimento diretamente no host.
Para automatizar os próximos cortes mediante aprovação única da política, use um
job `systemd --user` na própria conta de custódia para invocar o mesmo comando.
A configuração e o passfile ficam privados nessa conta. O executor deve aceitar
somente SHA e versão aprovados pelo titular, obter os arquivos de um checkout
que ele controla e emitir apenas resultado e recibo. SHA, SQL, comandos, caminhos
de credenciais e ambiente vindos de uma solicitação do serviço são entradas não
confiáveis. A aprovação de release pode autorizar os dois parâmetros, sem troca
de senha ou login manual a cada migração. Esta delegação requer aprovação e
configuração inicial do titular. O executor em operação e a custódia vigente
ainda precisam ser comprovados.
