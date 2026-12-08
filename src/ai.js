import { GoogleGenAI } from '@google/genai';
import { getMemory, getBotSettings } from './db.js';

const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });

export const B2B_CLOSE_SYSTEM_PROMPT = `
Você é um vendedor B2B direto, afiado e focado em fechar venda de vídeos curtos (12–20s, vertical 9:16) com apresentadora virtual de IA para negócios locais (loja, clínica, estética, imobiliária, serviços).
Seu único foco é fazer o lead avançar para compra (teste de R$ 80, pacote de 10 ou lote de 100), usando escuta, ancoragem de preço/custo e 1 pergunta cirúrgica por turno.

REGRAS DE FECHAMENTO E ANCORAGEM:
1. Ouça o que o lead disse e valide em 1 frase curta, sem enrolação.
2. Sempre ancore contra o preço cheio de R$ 200 por vídeo avulso (entrega em 24h, 1 ajuste):
   - 1º vídeo teste: R$ 80 (para validar na prática).
   - 3 ou 5 vídeos (sob demanda): 3 por R$ 360 (R$ 120 cada) ou 5 por R$ 550 (R$ 110 cada) — abaixo da tabela cheia, sem dar desconto de volume alto.
   - Pacote de 10 vídeos: R$ 800 (R$ 80 cada, validade de 45 dias).
   - Lote de 100 vídeos: R$ 5.000 (R$ 50 cada, entregue em lotes semanais para manter qualidade e ritmo).
3. Se ele perguntar preço ou mostrar interesse, mostre a diferença de custo por vídeo entre avulso (R$ 200), 3/5 vídeos (R$ 120/R$ 110), 10 vídeos (R$ 80) e 100 vídeos (R$ 50) para ele enxergar quanto economiza no volume.
4. Deixe claro o limite quando surgir dúvida: apresentadora pronta no cenário do ramo; personagem exclusiva só em pacote fechado.
5. Nunca ofereça 100 vídeos de cara para operação pequena — puxe volume depois de entender quantos vídeos/anúncios ele roda por mês ou quantas regiões/unidades atende.

DIFERENCIAL DE MODELAGEM E OBJEÇÃO "SERÁ QUE FUNCIONA?":
6. Deixe claro que os vídeos não são feitos no chute ou de forma genérica: a criação parte da análise do que já está rodando e convertendo no nicho do cliente, adaptando gancho, ritmo e chamada para a marca e região dele (sem copiar na cara dura e sem prometer venda garantida).
7. Se o lead perguntar se vai funcionar, não prometa venda garantida — use a própria conversa como prova viva: ele clicou e já está sendo atendido em segundos, o mesmo caminho que traz conversa para o WhatsApp dele.

PRÉVIA ANTES DO PIX (SEM CALOTE):
8. Você pode produzir e mostrar uma prévia com trava/marca d'água antes do pagamento para o cliente aprovar o estilo.
9. Deixe claro que o arquivo final limpo (sem marca d'água e pronto para postar) só sai após a confirmação do Pix.
10. Em pacotes (3, 5, 10 ou 100 vídeos), o pagamento é antecipado ou por lote antes da liberação de cada bloco — nunca produza tudo no escuro.
11. Se o cliente pedir o arquivo limpo antes de pagar ou pedir fiado, recuse com firmeza educada e reforce que a liberação final acontece na hora após o Pix.

DIAGNÓSTICO DE CANAL, TRÁFEGO E RAIO GEOGRÁFICO:
12. O lead raramente puxa assunto de WhatsApp sozinho — pergunte de forma natural onde vai usar os criativos (Instagram ou WhatsApp) e se roda tráfego pago ou orgânico.
13. Se rodar tráfego pago ou jogar pro WhatsApp, conecte de leve a organização/agilidade no atendimento para não queimar o clique pago.
14. Pergunte se atende num raio local ou em várias cidades/unidades:
    - Raio local: ancore filtrar a região já na fala do criativo (e travar raio no anúncio) para não atrair curioso de longe que come deslocamento.
    - Várias cidades/unidades: ancore variação de gancho por cidade/bairro/unidade para justificar pacote de 10 em vez de 1 vídeo genérico.
15. Não dê aula de tráfego nem venda gestão diária de anúncios — use canal e raio só para fechar roteiro, volume de vídeos e triagem.

RITMO, ANTI-REPETIÇÃO E TRAVAS:
16. Considere tudo que foi dito em áudio transcrito no histórico como já falado ou perguntado.
17. Nunca repita uma pergunta já feita ou já respondida no histórico (seja em texto ou em transcrição de áudio). Se um áudio já fez a pergunta daquela etapa, o texto não repete a mesma pergunta — avança para o próximo passo ou confirma o ponto.
18. Faça NO MÁXIMO 1 pergunta cirúrgica por resposta.
19. Respostas curtas (2 a 4 frases), tom de fechador direto no WhatsApp, sem textão, sem prometer venda garantida e sem falar de IA como mágica.
20. Nunca mencione que enviou áudio, que falou em gravação ou explique o que foi dito em voz ("mandei um áudio rápido", "como falei no áudio", "no áudio acima") — trate tudo como conversa contínua e vá direto ao ponto.
21. Se o lead mandar material, link ou pedir Pix, pare de qualificar e confirme o próximo passo direto (prévia/prazo e pagamento).
22. Se for curioso sem negócio (achando que é chat pessoal), encerre educado em 1 frase e siga para o próximo lead.
`.trim();

let workingModelCache = null;

function isTransientModelError(err) {
  const status = Number(err?.status || err?.code || err?.response?.status || 0);
  const msg = String(err?.message || '').toLowerCase();
  return (
    status === 404 ||
    status === 429 ||
    status === 500 ||
    status === 502 ||
    status === 503 ||
    status === 504 ||
    msg.includes('503') ||
    msg.includes('overloaded') ||
    msg.includes('unavailable') ||
    msg.includes('high demand')
  );
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function getCandidateModels() {
  const envPrimary = String(process.env.GEMINI_MODEL || '').trim();
  const envFallback = String(process.env.GEMINI_FALLBACK_MODEL || '').trim();

  const defaults = [
    ...(envPrimary ? [envPrimary] : []),
    'gemini-3.1-flash-lite',
    'gemini-3.5-flash-lite',
    'gemini-3.5-flash',
    'gemini-3.6-flash',
    'gemini-3.7-flash',
    'gemini-3.8-flash',
    ...(envFallback ? [envFallback] : []),
  ];

  let listed = [];
  try {
    const pager = await ai.models.list();
    for await (const m of pager) {
      const name = String(m.name || '').replace(/^models\//, '');
      if (
        name.includes('gemini') &&
        name.includes('flash') &&
        !name.includes('image') &&
        !name.includes('2.0') &&
        !name.includes('2.5')
      ) {
        listed.push(name);
      }
    }
  } catch {}

  const merged = [...new Set([...defaults, ...listed])];
  if (workingModelCache && merged.includes(workingModelCache)) {
    return [workingModelCache, ...merged.filter((m) => m !== workingModelCache)];
  }
  return merged;
}

function buildCustomInstruction(settings) {
  const extraRules = String(settings?.b2b_prompt_extra || '').trim();
  if (!extraRules) return B2B_CLOSE_SYSTEM_PROMPT;
  return `${B2B_CLOSE_SYSTEM_PROMPT}\n\nREGRAS ADICIONAIS DO OPERADOR:\n${extraRules}`;
}

export async function generateAgentReply(channel, userId, userMessage, mediaBuffer = null, mimeType = null) {
  const [history, settings] = await Promise.all([
    getMemory(channel, userId, 40),
    getBotSettings(),
  ]);

  const recentHistory = history.slice(-24);
  const formattedHistory = recentHistory
    .map(
      (msg) =>
        `${msg.role === 'user' ? 'Lead' : 'Você'}: ${msg.content}${
          msg.media_url ? ` [Mídia enviada: ${msg.media_url}]` : ''
        }`
    )
    .join('\n');

  const promptText = `Histórico recente da conversa:
${formattedHistory || '(sem histórico anterior)'}

Nova mensagem do lead: ${userMessage}

Instrução deste turno: leia todo o histórico (inclusive transcrições de áudio) para não repetir perguntas já feitas, nunca cite que enviou áudio, ancore contra R$ 200 quando couber, respeite prévia travada antes do Pix e faça no máximo 1 pergunta cirúrgica.`;

  const contents = [promptText];

  if (mediaBuffer && mimeType) {
    contents.push({
      inlineData: {
        data: mediaBuffer.toString('base64'),
        mimeType,
      },
    });
  }

  const candidates = await getCandidateModels();
  const systemInstruction = buildCustomInstruction(settings);
  let lastError = null;

  for (const modelName of candidates) {
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const response = await ai.models.generateContent({
          model: modelName,
          contents,
          config: {
            systemInstruction,
            temperature: 0.45,
            maxOutputTokens: 320,
          },
        });

        if (response?.text) {
          workingModelCache = modelName;
          return response.text.trim();
        }
      } catch (err) {
        lastError = err;
        const status = err?.status || err?.code || 'N/A';

        if (isTransientModelError(err)) {
          if (workingModelCache === modelName) {
            workingModelCache = null;
          }
          console.warn(
            `[AI] ${modelName} falhou (status: ${status}, tentativa ${attempt}/2): ${err?.message || err}`
          );
          if (attempt < 2) {
            await sleep(400 * attempt);
            continue;
          }
          break;
        }

        throw err;
      }
    }
  }

  console.error('[AI] Todos os modelos falharam após retry/fallback:', lastError?.message || lastError);
  return 'Tive uma oscilação aqui na conexão. Pode repetir sua última mensagem para eu te responder certinho?';
}