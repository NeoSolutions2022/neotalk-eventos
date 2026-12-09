# Roadmap da plataforma NeoTalk

## Busca no dataset · candidata local

- Indexar todo o snapshot de poses; manter até 8 mil IDs como contexto-base do modelo e acrescentar até 32 correspondências lexicais por frase vindas do índice completo. Isso remove o corte na busca literal, não torna a recuperação de sinônimos sem correspondência lexical exaustiva acima de 8 mil.
- Buscar por acentos, hífen, sublinhado e etiqueta final `(EXTERNO)`. Usar o identificador cadastrado, preferir a entrada sem etiqueta em equivalências inequívocas e não trocar variantes numeradas automaticamente. O painel de lacunas também reconhece a forma-base de glosas externas.
- A execução depende de atualizar e verificar a API de sinais além da plataforma. No teste contra a API atual, `EU ACRÉSCIMO (EXTERNO)` gerou um arquivo, mas retornou `eu.pose` seguido de letras, não `acréscimo (externo).pose`. O checkout da API tem uma correção de pré-processamento que preserva a etiqueta para o resolvedor de arquivos; confirmar a fonte da implantação e repetir o teste de execução antes de liberar.

Revisão: 08/12/2026. Prioridades e prazos abaixo são propostas. Problema relatado, correção em código e validação em produção são estados diferentes.

**Pagamentos/Efí — concluído, conforme atualização da equipe.** Retorno ao backlog apenas para incidentes ou novos requisitos. **Vinícius — em Qualidade**, com foco em validar casos, revisar a sinalização e converter achados em critérios de aceite. Demais frentes sem responsável confirmado.

## P0 · Confiabilidade e fidelidade ao vivo

| Frente | Próximo trabalho | Critério de aceite |
| --- | --- | --- |
| Agente e catálogo | Preservar prompt ativo; medir versão candidata com siglas, expressões compostas, flexões, negações, termos regionais, pausas e sinais ausentes. Confirmar que o catálogo da sala contém IA e que o widget resolve sua pose. | Mesma amostra e catálogo no A/B; sem falso IA em “eu ia viajar”; nenhuma glosa fora do catálogo; revisão do sentido pelo QA e sem regressão relevante de p95. |
| Captação, legendas e fila | Reproduzir travamento e perda de fala com ritmo de pitch e uma sessão longa; isolar captação/legenda da reprodução; observar fila, reenvios e lacunas. | Em 60 min, a fila não suspende o microfone; legenda segue produzindo durante backlog; registrar explicitamente qualquer trecho perdido; sem reset silencioso do avatar. |
| Fluidez e latência | Medir fim da fala → transcrição → agente → pose pronta → primeiro frame, e último frame → primeiro frame seguinte. Comparar sala e mini-player, cache frio e quente. | Registrar p50/p95 e evolução da fila para a mesma amostra. Validar melhoria ponta a ponta com WebGL real, incluindo final da última glosa; não aprovar só por melhoria de mediana. |
| Diagnóstico de falhas | Cobrir 502, timeout, cache expirado, perda de conexão e heartbeat. Separar pane de aviso recuperável e instrumentar tentativa, etapa e recuperação. | Legenda e captação permanecem ativas quando possível; problema recuperável não vira aviso permanente; correlação por lote e contagem de perdas no admin. |

## P1 · Qualidade do avatar, cobertura e dispositivos

| Frente | Próximo trabalho | Critério de aceite |
| --- | --- | --- |
| QA de sinais · Vinícius | Priorizar mão atravessando gola, dedos deformados, T-pose, final cortado e passagens entre glosas. Guardar frases, glosas, versões, referência e avaliação em texto/áudio. | Reproduzir antes/depois; aprovar sinais e transições representativos, incluindo EU QUERER PERGUNTAR_DÚVIDA; registrar regressões. |
| Catálogo e cobertura | Conferir em produção modal de lacunas, CSV e taxa de cobertura; separar cobertura lexical de fidelidade e de pose realmente tocada. Montar backlog de sinais pelo impacto e frequência. | Relatório reconciliado com amostra de lotes; equivalências válidas não confundidas com falta de sinal; separar lacuna real de falha de API/pose. |
| Mobile e mini-player | Testar Chrome/Google app/Samsung Internet no Android e Safari no iPhone/iPad; prever mensagens claras para permissões, carregamento e limites do navegador. Testar também mini-player minimizado, em loop e com troca de aba. | Matriz por dispositivo físico; medir primeiro frame, captação, bloqueio de tela e retorno de segundo plano; indicar quais combinações são suportadas e quais exigem alternativa. |
| Áudio concorrente | Medir locutor próximo, voz concorrente e ruído; comparar microfone direcional com cancelamento de eco/supressão do navegador e processamento adicional, se necessário. | Melhor acerto do locutor-alvo em gravações controladas, sem cortar início/fim da fala nem piorar o atraso da legenda. |

## P2 · Produto e operação

- **Analytics:** validar funil landing → /acesso → plataforma, abandono por etapa, conversões, mapa de calor e relatório semanal. Rever consentimento, retenção e controles no admin; não misturar telemetria com o fluxo do CRM.
- **Salas e histórico:** revisar expiração, retomada, retenção e consistência de status; fazer limpeza apenas com regra e backup definidos.
- **Exportação e transmissão:** consolidar vídeo horizontal/vertical com legenda, OBS/Meet/Zoom e controles do mini-player; delimitar o que é suportado por sistema e navegador.
- **Offline móvel:** retomar quando o ao vivo estiver estável. Reavaliar instalação, pacote de poses, voz local e limites de armazenamento em iOS/Android.
- **Homologação:** promover build só após teste com catálogo real, ensaio de 60 min e matriz de navegador; manter rollback documentado de plataforma, prompt e WebGL.

## Sequência proposta

1. **Agora:** baseline do prompt e da fila; Vinícius monta e revisa amostras; confirmar IA no catálogo de sala e a pose no widget.
2. **Próximo ciclo:** corrigir os principais casos do agente e perdas/travas do ao vivo, em paralelo com QA do avatar; medir o ganho contra a mesma referência.
3. **Depois da aprovação:** ativar por decisão explícita, verificar em produção e registrar métricas. Levar os trabalhos restantes ao Trello sem duplicar cartões existentes.

Caso sentinela: “Oi, eu sou a Eli. Eu traduzo português para Libras. Sou uma inteligência artificial de tradução de português para Libras.” Avaliar separadamente a transcrição, a seleção de IA, a disponibilidade da pose e a execução no avatar. Se “inteligência” e “artificial” caírem em lotes diferentes, testar segmentação/contexto da sala além do prompt.

**Como homologar a candidata:** em **Qualidade → Prompt do agente**, crie a revisão de siglas e expressões e compare na mesma frase do laboratório. A ativa permanece intacta e a comparação usa um único snapshot do catálogo e o mesmo modelo. Para reproduzir em lote, execute `PYTHONPATH=. python tests/eval_agent_semantics.py --prompt <texto-do-prompt> --catalog <glosas-uma-por-linha>` na pasta `backend`, com a chave de homologação no ambiente. Sem arquivos, o script usa o prompt inicial do código e um catálogo sintético; isso não substitui o ensaio com o catálogo da sala nem a avaliação do Vinícius. Se for ativada uma candidata, a versão substituída permanece selecionável para restauração.

**Resultado inicial (08/12):** no GPT real com 23 glosas sintéticas, o prompt inicial do repositório passou em 5/7 casos e a última candidata em 7/7, incluindo a frase sentinela, o verbo “ia” e uma negação. Esse placar verifica os critérios do roteiro, não a qualidade integral da Libras. A API de origem retornou 3.334 glosas, incluindo IA; o catálogo completo não foi enviado no ensaio. Falta validar com o prompt ativo, o catálogo sincronizado e a reprodução da pose da sala. Não ativado nem publicado.
