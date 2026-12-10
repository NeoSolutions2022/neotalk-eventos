# Tradução automática de vídeos

Na aba **Tradução de vídeos**, selecione MP4, MOV ou WebM, a posição da Lia e **Traduzir vídeo**. A saída é MP4 quando o navegador consegue gravá-lo, ou WebM, com o áudio do original recodificado. Esta versão é experimental e precisa de revisão linguística antes de uso como material de acessibilidade.

## Onde o trabalho acontece

- Navegador: extrai o áudio, concatena e sincroniza as poses, renderiza a Lia e codifica o vídeo. O arquivo original e o resultado não são enviados à plataforma. Não há compartilhamento de tela.
- Plataforma: recebe WAV mono de até dez segundos por chamada, transcreve em português e traduz semanticamente com o agente existente. Há no máximo uma operação em andamento por conta e duas por processo nessa rota; o limite não é global entre réplicas.
- Serviço de poses: usa a mesma API e o mesmo catálogo. Cada exportação pede uma pose por vez. As poses podem ser armazenadas pelo serviço do widget, como na sala ao vivo.

Se um termo não tiver sinal aplicável, a tradução usa a datilologia já suportada no catálogo. A plataforma compara a sequência retornada com a solicitada, inclusive cada letra. Não entrega um arquivo se faltar parte da sequência confirmada ou a execução ficar fora de sincronia. Isso não verifica, por si só, se a instrução do agente preservou todos os fatos da fala.

## Limites e operação

- Entrada experimental: 100 MiB, 60 segundos, até 3840 × 2160 pixels de área. Pose temporizada: até 16 MiB. Saída: até Full HD e 300 MiB. Arquivo, codecs e memória do dispositivo podem reduzir esses limites na prática.
- A montagem ocorre em tempo real após a tradução. Mantenha a aba ativa; o cancelamento encerra a exportação local e solicita o cancelamento das requisições, mas pode haver uma tarefa já aceita a terminar no serviço de poses.
- Use inicialmente Chromium desktop. A aba de clipes a partir de texto mantém o fluxo existente.
- O widget deve anunciar `video-export-v1` e executar sua confirmação nativa de quadros. Publique o widget antes da plataforma, configure `AVATAR3D_EXPORT_ORIGINS` se o domínio não for `https://plataforma.neotalk.app`, e mantenha o domínio na allowlist normal do widget.
- Antes de ampliar o uso, meça uso de memória dos navegadores, profundidade de fila da API de poses e p95 da sala ao vivo enquanto executa exportações concorrentes. O limite por processo não é uma fila distribuída.
- A pose única de 11 min 38 s e 16.748 quadros falhou no WebGL real com `memory access out of bounds`. Para longas durações, não aumente o limite: renderize blocos em instâncias de memória limitada e componha o arquivo final com timestamps contínuos e uma única trilha de áudio.

## Checklist de implantação

1. Rodar `npm test` e os testes Python da plataforma e do widget.
2. Confirmar em homologação um arquivo curto com fala e datilologia, com áudio na saída, e uma entrada mais longa.
3. Publicar o widget, conferir seu runtime e fazer um smoke da sala ao vivo antes de publicar a plataforma.
4. Publicar o frontend e o backend no EasyPanel. Conferir o health da API e realizar uma exportação autenticada na aba `/videos`; confirmar duração, áudio e último trecho da Lia.

## Candidato em blocos

O fluxo longo só é exibido se o widget anunciar `video-export-exact-v1`, com build Unity recompilado, codificação WebCodecs e armazenamento privado local. O fluxo curto permanece disponível no build anterior. O modo longo aceita MP4 com AAC, usa no máximo um bloco Unity por vez e gera MP4 em disco a 24 fps, sem recodificar os pacotes AAC.

No teste local, a pose de 16.748 quadros foi dividida em 14 arquivos de cerca de 8 MB. O SHA-256 dos blocos reunidos bateu com o original e o Unity atual abriu os 14 blocos, renderizando o início de cada um em instâncias separadas. O teste de composição em Edge usou o render existente da Lia no lugar da nova ponte nativa; gerou 16.748 quadros e 32.711 pacotes AAC com o mesmo SHA-256 da faixa de origem, em cerca de 125 segundos, com cerca de 862 MiB de heap e buffers reportados pelo DevTools. Isso não mede a RAM total do navegador nem inclui o Unity.

Não habilitar o modo longo antes de testar a nova build com o documentário inteiro, a captura de todos os índices, o áudio original e a latência da sala ao vivo sob carga. O teste local não substitui transcrição e tradução real de ponta a ponta.
