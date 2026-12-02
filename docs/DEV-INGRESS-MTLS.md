# Contrato Dev de ingresso v1

O gateway suporta seleção explícita entre o perfil existente NPM_MTLS e PROXY_MTLS. Trocar o perfil exige recriar o processo com o conjunto completo de variáveis. O rollback de aplicação usa a unidade, ambiente e certificado anteriores. A entrega não aplica configuração na VPS.

## Contrato entre Hermes e o gateway

| Item | Requisito |
|---|---|
| Origem privada | No processo gateway, GATEWAY_TRANSPORT=PROXY_MTLS e GATEWAY_MODE=OPERATIONAL. GATEWAY_LISTEN_ADDRESS é IPv4 privado específico. GATEWAY_PROXY_PEER_ADDRESS é o IPv4 de origem observado pelo gateway para o Traefik. Loopback é aceito apenas com ambos em 127.0.0.1. Hermes deve verificar a origem efetiva através do rootless. |
| TLS | GATEWAY_TLS_SERVER_NAME é o DNS do SAN do certificado do gateway. No serversTransport, serverName igual a esse nome, rootCAs da autoridade do gateway e certificates com o certificado e chave próprios do proxy. Verificação do servidor obrigatória. No gateway, GATEWAY_TLS_CERT_FILE, GATEWAY_TLS_KEY_FILE e GATEWAY_CLIENT_CA_FILE são arquivos privados. GATEWAY_PROXY_FINGERPRINT e GATEWAY_MONITOR_FINGERPRINT são pins SHA-256 distintos, maiúsculos com dois-pontos. TLS mínimo 1.2. |
| Host | PUBLIC_GATEWAY_HOSTS contém a lista exata de DNS públicos, separados por vírgulas, sem espaços, porta ou wildcard. Omitir PUBLIC_GATEWAY_HOST neste perfil. Preservar o Host público com passHostHeader. Dev recebe somente os hosts cuja titularidade operacional lhe corresponda. |
| Monitor | Ao usar o worker do projeto, fornecer o mesmo modo de transporte, lista de hosts, SNI, endereço de escuta e peer, MONITOR_LOCAL_GATEWAY=1, MONITOR_GATEWAY_PORT e MONITOR_CA_FILE, MONITOR_CERT_FILE, MONITOR_KEY_FILE. Conecta diretamente ao endereço privado usando o primeiro Host e o SNI interno. O gateway exige o endereço local e a credencial exclusiva do monitor, apenas para GET /healthz. |
| Headers | Após autenticar o peer, exigir X-Forwarded-Proto=https e X-Forwarded-For com um IP literal normalizado. X-Forwarded-Host e X-Real-IP opcionais só são aceitos se reproduzirem Host e XFF. Rejeitar Forwarded, CF-Connecting-IP e duplicações de campos de confiança. Na borda, remover claims do visitante e produzir os valores a partir do peer real ou de uma cadeia de CDN explicitamente confiada. Se a topologia gerar uma lista XFF, o gateway responderá 400. Hermes precisa demonstrar a normalização confiável ou manter o corte pendente. |
| Rotas | Combinar Host exato, entrada HTTPS e PathRegexp ancorado gerado pelo build abaixo. Preservar caminho, query e bytes do corpo, sem StripPrefix, redirecionamento entre ambientes ou fallback para outro serviço. O handler valida método, alias, revisão e credenciais do webhook. O checkout por rota configurada só atende se houver configuração privada específica. |
| Administração | Ausência de upstream, router e publicação para o admin. Listener administrativo em loopback e SSH. Nenhuma publicação do banco, socket Docker ou worker. Conferir também os routers catch-all da VPS. |

Expressão para o router, no checkout do SHA aceito após build:

```sh
node --input-type=module -e "import {publicPathV1} from './dist/apps/public-paths.js'; console.log(publicPathV1.source.replaceAll('\\\\/', '/'))"
```

## Aceite na infraestrutura

1. Conferir host autorizado, certificado, SAN privado, pin e peer de proxy e monitor. Testar certificado ausente, SNI/Host errado, origem TCP inesperada, headers falsos/duplicados, acesso público ao admin e rota desconhecida.
2. Medir admissão antes de qualquer conexão upstream. Referência anterior de 2 req/s por IP, burst 20, até 10 requisições simultâneas por IP, 429 em excesso e corpo até 2 KiB. Comprovar comportamento sob carga, incluindo HTTP/2, IPv6 e latência inserida pelo limitador. Limites de tempo específicos do serviço devem evitar impacto em outros recursos do Coolify.
3. Ensaiar bootstrap, assets, preflight, telemetria, GIFs e webhooks assinados com corpo intacto e deduplicação. Respeitar no-store, evitar desafios e transformação. Verificar clique local e navegação original em caso de falha no prazo de decisão de 150 ms. Comparar medição do cliente com gravação de recibo, que é best-effort. Inspecionar os logs sem payloads, chaves, assinaturas ou IP de visitante persistido.
4. Confirmar o ambiente que recebe cada alias com instalação de teste autorizada. Registrar o SHA, configuração e reversão do ingresso antes da transferência.

## Inventário Dev e pendência Personal

Em 02/12/2026, consultas com default_transaction_read_only no banco dos processos admin e gateway Dev identificaram a LP 6c3b4fb0… (ativa e habilitada), revisão 1 atual, contrato 4. Em web-frame.net está SCRIPT (5356d33a…); em static-layer.com estão TELEMETRY (1becb848…) e STATIC_ASSETS (cd7f33ea…). Nenhum desses aliases apresentou investigation_receipts ou runtime_alias_activity, e a LP não apresentou page_installation_signals. Há dependência publicada. Consumo externo atual carece de confirmação pelo titular dos snippets.

A fotografia de 26/11 registrava 27 aliases de fixtures, seis do TESTE FRONT ENDPOINT e três do FlowMembers, então com consumidor conhecido. A consulta atual não dá baixa em cópias externas nem explica a mudança entre inventários. Reconciliar as publicações atuais e históricas com o titular antes de liberar cada domínio. Não testar URLs externas para inferir abandono.

Responsável Personal: configurar exclusivamente web-frame.net e static-layer.com no pool, nas origens por função, snippets e revisões desse ambiente. Confirmar seus consumidores e banco de destino. Hermes cuida de alcance privado, certificados, DNS/CDN, limites de borda, mudança e reversão. O Dev retém protect.leoceo.online para testes conforme a necessidade das instalações autorizadas.
