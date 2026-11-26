# Cantor Litúrgico — WebSocket para Homedroid 0.9.4

## Estrutura do pacote
- `public/index.html`: interface do aplicativo (sem Firebase).
- `server.js`: API HTTP, armazenamento persistente de PDFs e WebSocket.
- `package.json`: dependências e comando de inicialização.

## Implantação
1. Crie um Deployment Node.js no Homedroid (não coloque apenas os arquivos em `www`, pois `www` é hospedagem estática).
2. Copie `server.js`, `package.json` e a pasta `public/` para o deployment. Coloque o `index_websocket.html` renomeado como `public/index.html`.
3. Configure o comando de início `npm start`. O Homedroid fornece a variável `$PORT`; o servidor já a utiliza.
4. Após iniciar, abra a URL do deployment e acrescente `/api/health`. Deve aparecer `ok: true`.
5. Abra o app pelo endereço do deployment, envie um PDF em modo Sala ao Vivo e acesse o mesmo link com `?sala=missa-principal&modo=live` nos demais aparelhos.

## Persistência
Por padrão os arquivos ficam em `./data/rooms/<sala>/`. Configure `DATA_DIR` para um diretório persistente do deployment se o Homedroid oferecer esse caminho. Não use uma pasta temporária de build.

## Limites e segurança
- Upload máximo padrão: 50 MB (`MAX_PDF_MB`).
- Use somente em rede confiável enquanto não houver autenticação por sala. Qualquer pessoa que alcance o servidor e conheça o código da sala poderá ler/substituir o PDF e transmitir páginas.
- Para acesso externo, use HTTPS via Tailscale/Cloudflare Tunnel; a página HTTPS conecta automaticamente por `wss://`.
- O servidor precisa permanecer ativo para os dispositivos sincronizarem e baixarem o PDF.

## Importante sobre `www`
O Caddy do Homedroid serve sites estáticos da pasta `www`. Um `index.html` nessa pasta não executa Node.js nem fornece endpoint WebSocket por si só. O backend precisa rodar como Deployment Node.js. A porta é recebida pela variável `$PORT`; não fixe uma porta manualmente.
