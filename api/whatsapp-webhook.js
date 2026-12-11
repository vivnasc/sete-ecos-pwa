/**
 * WhatsApp Business API — Webhook Meta Cloud API
 *
 * Webhook para receber e responder mensagens WhatsApp via Meta Cloud API.
 * Usa o módulo partilhado chatbot-respostas.js para respostas e detecção.
 *
 * Configuração no Meta Business:
 * 1. Ir a developers.facebook.com > App > WhatsApp > Configuration
 * 2. Callback URL: https://app.seteecos.com/api/whatsapp-webhook
 * 3. Verify Token: o valor de WHATSAPP_VERIFY_TOKEN (ex: "seteecos2026")
 * 4. Webhook fields: messages
 *
 * Variáveis de ambiente (Vercel):
 * - WHATSAPP_VERIFY_TOKEN: Token de verificação (ex: "seteecos2026")
 * - WHATSAPP_ACCESS_TOKEN: Token permanente da Meta Cloud API
 * - WHATSAPP_PHONE_NUMBER_ID: ID do número no Meta Business
 */

import crypto from 'node:crypto';
import { gerarResposta, COACH_NUMERO } from './_lib/chatbot-respostas.js';
import { logMensagem } from './_lib/chatbot-log.js';
import { conversaDoRefugio, responderRefugio, RESPOSTA_RECURSO_REFUGIO, RESPOSTA_MEDIA_REFUGIO } from './_lib/atendimento-refugio.js';
import { responderVendas, RESPOSTA_RECURSO, RESPOSTA_MEDIA, lerReencaminhamento, ehMensagemDeSistema } from './_lib/atendimento-vendas.js';

const VERIFY_TOKEN = (process.env.WHATSAPP_VERIFY_TOKEN || 'seteecos2026').trim();
const ACCESS_TOKEN = () => (process.env.WHATSAPP_ACCESS_TOKEN || '').trim();
const PHONE_NUMBER_ID = () => (process.env.WHATSAPP_PHONE_NUMBER_ID || '').trim();

// ===== LOG DE ACTIVIDADE (in-memory para diagnóstico) =====
const activityLog = [];
const MAX_LOG = 50;

function logActivity(type, data) {
  activityLog.unshift({ type, ...data, ts: new Date().toISOString() });
  if (activityLog.length > MAX_LOG) activityLog.length = MAX_LOG;
}

// ===== DEDUPLICAÇÃO DE MENSAGENS =====
// Meta pode reenviar webhooks se o processamento demora >5s
const mensagensProcessadas = new Set();
const MAX_CACHE = 500;
const CACHE_TTL = 5 * 60 * 1000; // 5 minutos
const cacheTimestamps = new Map();

function jaProcessada(messageId) {
  if (!messageId) return false;
  if (mensagensProcessadas.has(messageId)) return true;

  // Limpar cache se muito grande
  if (mensagensProcessadas.size > MAX_CACHE) {
    const agora = Date.now();
    for (const [id, ts] of cacheTimestamps) {
      if (agora - ts > CACHE_TTL) {
        mensagensProcessadas.delete(id);
        cacheTimestamps.delete(id);
      }
    }
  }

  mensagensProcessadas.add(messageId);
  cacheTimestamps.set(messageId, Date.now());
  return false;
}

// ===== ANTI-LOOP: Rate limiting por número =====
// Máximo de respostas por número num intervalo curto
const rateLimitMap = new Map();
const RATE_LIMIT_WINDOW = 60 * 1000; // 1 minuto
const RATE_LIMIT_MAX = 5; // máx 5 respostas por minuto por número

function verificarRateLimit(telefone) {
  if (!telefone) return true; // permitir se sem número

  const agora = Date.now();
  const registo = rateLimitMap.get(telefone);

  if (!registo || agora - registo.inicio > RATE_LIMIT_WINDOW) {
    rateLimitMap.set(telefone, { inicio: agora, count: 1 });
    return true;
  }

  registo.count++;
  if (registo.count > RATE_LIMIT_MAX) {
    console.warn('RATE LIMIT atingido para:', telefone, '| msgs:', registo.count);
    logActivity('rate_limited', { telefone, count: registo.count });
    return false;
  }

  return true;
}

// ===== ANTI-LOOP: IDs de mensagens enviadas pelo bot =====
// Se a Meta reenvia a nossa própria mensagem como echo, ignoramos
const mensagensEnviadas = new Set();
const MAX_SENT_CACHE = 200;

function registarMensagemEnviada(msgId) {
  if (!msgId) return;
  mensagensEnviadas.add(msgId);
  if (mensagensEnviadas.size > MAX_SENT_CACHE) {
    const iter = mensagensEnviadas.values();
    for (let i = 0; i < 50; i++) mensagensEnviadas.delete(iter.next().value);
  }
}

function eMensagemPropria(msgId) {
  return msgId && mensagensEnviadas.has(msgId);
}

// ===== ENVIAR MENSAGEM VIA META CLOUD API =====

async function enviarMensagem(para, texto) {
  const token = ACCESS_TOKEN();
  const phoneId = PHONE_NUMBER_ID();

  if (!token || !phoneId) {
    console.error('WhatsApp Meta API não configurada — WHATSAPP_ACCESS_TOKEN ou WHATSAPP_PHONE_NUMBER_ID em falta');
    return { ok: false, error: 'not_configured' };
  }

  // Limpar número: só dígitos, sem +, sem espaços
  const paraLimpo = para.replace(/[^0-9]/g, '');

  const url = `https://graph.facebook.com/v22.0/${phoneId}/messages`;

  const payload = {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to: paraLimpo,
    type: 'text',
    text: { body: texto },
  };

  console.log('enviarMensagem →', { para: paraLimpo, phoneId, urlBase: `v22.0/${phoneId}/messages`, textoLen: texto.length });

  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    });

    if (!response.ok) {
      let errData;
      try { errData = await response.json(); } catch (_) { errData = await response.text(); }
      console.error('Erro Meta API:', response.status, JSON.stringify(errData));
      logActivity('send_error', { para: paraLimpo, status: response.status, error: errData?.error?.message || 'unknown' });
      return { ok: false, error: 'api_error', status: response.status, metaError: errData };
    }

    const result = await response.json();
    const msgId = result.messages?.[0]?.id;
    console.log('Meta API sucesso:', msgId);
    logActivity('send_ok', { para: paraLimpo, messageId: msgId });
    // ANTI-LOOP: registar ID da mensagem enviada para ignorar echos
    registarMensagemEnviada(msgId);
    return { ok: true, messageId: msgId };
  } catch (err) {
    console.error('Erro ao enviar mensagem Meta:', err.message);
    logActivity('send_exception', { para: paraLimpo, error: err.message });
    return { ok: false, error: 'network_error' };
  }
}

// ===== MARCAR COMO LIDA =====

async function marcarComoLida(messageId) {
  const token = ACCESS_TOKEN();
  const phoneId = PHONE_NUMBER_ID();
  if (!token || !phoneId) return;

  try {
    await fetch(`https://graph.facebook.com/v22.0/${phoneId}/messages`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        status: 'read',
        message_id: messageId,
      }),
    });
  } catch (_) {
    // Não bloqueia — apenas cosmético (ticks azuis)
  }
}

// ===== NOTIFICAR COACH =====
// Nota: COACH_NUMERO é o mesmo que o número do negócio WhatsApp,
// portanto NÃO podemos enviar mensagem de si para si.
// Se VIVIANNE_PERSONAL_NUMBER estiver configurado no Vercel, envia para lá.
// Caso contrário, registamos no log de actividade e no Supabase (que já é feito).

async function avisarPorEmail(assunto, texto) {
  const chave = (process.env.RESEND_API_KEY || '').trim();
  const para = (process.env.VIVIANNE_EMAIL || 'viv.saraiva@gmail.com').trim();
  if (!chave) return { ok: false, error: 'sem RESEND_API_KEY' };
  try {
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${chave}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: 'WhatsApp de vendas <feedback@seteecos.com>', to: para, subject: assunto, text: texto }),
    });
    return r.ok ? { ok: true } : { ok: false, error: `resend ${r.status}` };
  } catch (e) { return { ok: false, error: e.message }; }
}

/**
 * Avisa a Vivianne. Devolve { ok, via }: ok só é verdadeiro se o aviso chegou mesmo a sair.
 * Primeiro pelo WhatsApp pessoal (só passa se ela tiver falado com o número nas últimas 24 h);
 * se a Meta recusar, segue por email, para ela não ter de escrever ao bot todos os dias.
 */
async function notificarVivianne(clienteNumero, clienteNome, contexto, vendas = false) {
  const personalNumber = (process.env.VIVIANNE_PERSONAL_NUMBER || '').trim();

  logActivity('coach_notify', { cliente: clienteNumero, nome: clienteNome, contexto });

  const msg = vendas
    ? `*WhatsApp de vendas: precisa de ti*\n\n${clienteNome || 'Contacto novo'}\n+${clienteNumero}\n${contexto}\n\nPara responderes pelo número da marca, escreve aqui:\n${clienteNumero} a tua mensagem`
    : `*Nova mensagem Sete Ecos*\n\n${clienteNome || 'Contacto novo'}\n+${clienteNumero}\n${contexto}\n\nResponde directamente à cliente no WhatsApp.`;

  if (personalNumber && personalNumber !== COACH_NUMERO) {
    const r = await enviarMensagem(personalNumber, msg);
    if (r?.ok) return { ok: true, via: 'whatsapp' };
    console.warn('Aviso por WhatsApp recusado:', r?.error);
  }
  const e = await avisarPorEmail(`WhatsApp de vendas: ${clienteNome || '+' + clienteNumero} precisa de ti`,
    msg.replace(/\*/g, '') + '\n\nSe o WhatsApp não te deixar responder com o atalho, abre o WhatsApp Business do número da marca.');
  if (e.ok) return { ok: true, via: 'email' };
  console.error('Aviso à Vivianne falhou por todos os canais:', e.error);
  return { ok: false, via: null };
}

// ===== CORPO EM BRUTO (para verificar a assinatura da Meta) =====
export const config = { api: { bodyParser: false } };

async function lerCorpoBruto(req) {
  // Ler os bytes ANTES de tocar em req.body: no Vercel, req.body é um getter que consome o stream
  // e devolve o JSON já parseado; re-serializá-lo muda os bytes (\u escapes, \/) e a assinatura falha.
  const partes = [];
  try {
    if (req.readable !== false) {
      for await (const p of req) partes.push(typeof p === 'string' ? Buffer.from(p) : p);
    }
  } catch (_) { /* stream já consumido */ }
  if (partes.length) return Buffer.concat(partes).toString('utf8');
  if (typeof req.body === 'string') return req.body;
  if (Buffer.isBuffer(req.body)) return req.body.toString('utf8');
  if (req.body && typeof req.body === 'object') return JSON.stringify(req.body);
  return '';
}

// Só a Meta conhece o App Secret: sem assinatura válida, o pedido não pode usar o reencaminhamento.
function assinaturaMetaValida(req, bruto) {
  const segredo = (process.env.WHATSAPP_APP_SECRET || process.env.META_APP_SECRET || '').trim();
  const recebida = String(req.headers?.['x-hub-signature-256'] || '');
  if (!segredo || !recebida.startsWith('sha256=')) return false;
  const esperada = 'sha256=' + crypto.createHmac('sha256', segredo).update(bruto, 'utf8').digest('hex');
  const a = Buffer.from(recebida), b = Buffer.from(esperada);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// ===== HANDLER PRINCIPAL =====

export default async function handler(req, res) {
  // ===== OPTIONS = preflight CORS (para simulador) =====
  if (req.method === 'OPTIONS') {
    setCorsHeaders(req, res);
    return res.status(200).end();
  }

  // ===== GET = verificação do webhook pela Meta =====
  if (req.method === 'GET') {
    const mode = req.query['hub.mode'];
    const token = req.query['hub.verify_token'];
    const challenge = req.query['hub.challenge'];

    // Verificação Meta
    if (mode === 'subscribe' && token === VERIFY_TOKEN) {
      console.log('Webhook WhatsApp Meta verificado');
      return res.status(200).send(challenge);
    }

    // ===== SETUP: ?action=setup — diagnosticar e subscrever WABA =====
    if (req.query.action === 'setup') {
      return handleSetup(req, res);
    }

    // ===== STATUS: ?action=status — ver actividade recente =====
    if (req.query.action === 'status') {
      return res.status(200).json({
        status: 'ok',
        endpoint: 'whatsapp-webhook (Meta Cloud API)',
        config: {
          hasAccessToken: !!ACCESS_TOKEN(),
          hasPhoneNumberId: !!PHONE_NUMBER_ID(),
          phoneNumberId: PHONE_NUMBER_ID() ? `${PHONE_NUMBER_ID().slice(0, 4)}...${PHONE_NUMBER_ID().slice(-4)}` : 'N/A',
          tokenPreview: ACCESS_TOKEN() ? `${ACCESS_TOKEN().slice(0, 8)}...` : 'N/A',
          verifyToken: VERIFY_TOKEN,
          apiVersion: 'v22.0',
        },
        actividade: activityLog,
        deduplicacao: {
          mensagensEmCache: mensagensProcessadas.size,
        },
        timestamp: new Date().toISOString(),
        nota: 'Se "actividade" está vazio e enviaste mensagens, o webhook NÃO está a receber POSTs da Meta. Verifica a configuração do webhook em developers.facebook.com → App → WhatsApp → Configuration.',
      });
    }

    // Diagnóstico rápido no browser
    const hasToken = !!ACCESS_TOKEN();
    const hasPhoneId = !!PHONE_NUMBER_ID();
    return res.status(200).json({
      status: 'ok',
      endpoint: 'whatsapp-webhook (Meta Cloud API)',
      config: {
        hasAccessToken: hasToken,
        hasPhoneNumberId: hasPhoneId,
        verifyToken: VERIFY_TOKEN ? 'configurado' : 'NÃO CONFIGURADO',
        apiVersion: 'v22.0',
      },
      urls: {
        status: '/api/whatsapp-webhook?action=status',
        setup: '/api/whatsapp-webhook?action=setup',
      },
      timestamp: new Date().toISOString()
    });
  }

  // ===== POST com action=setup — subscrever app ao WABA =====
  if (req.query?.action === 'setup') {
    return handleSetup(req, res);
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Método não permitido' });
  }

  const corpoBruto = await lerCorpoBruto(req).catch(() => '');
  let corpo = {};
  try { corpo = corpoBruto ? JSON.parse(corpoBruto) : {}; } catch (_) { corpo = {}; }
  // substitui o getter do Vercel pelo corpo já lido (o stream já foi consumido acima)
  Object.defineProperty(req, 'body', { value: corpo, writable: true, configurable: true });
  const assinado = assinaturaMetaValida(req, corpoBruto);

  // Com o App Secret configurado, só a Meta entra: um POST sem assinatura válida
  // nunca chega ao atendimento (evita gastar a API com pedidos forjados).
  const temSegredo = Boolean((process.env.WHATSAPP_APP_SECRET || process.env.META_APP_SECRET || '').trim());
  const modoTeste = req.query?.mode === 'test' || req.body?.mode === 'test';
  if (temSegredo && !assinado && !modoTeste) {
    console.warn('Webhook: assinatura inválida, pedido ignorado');
    return res.status(401).send('assinatura inválida');
  }

  // ===== MODO TESTE (simulador sem Meta API) =====
  const isTest = req.query?.mode === 'test' || req.body?.mode === 'test';
  if (isTest) {
    setCorsHeaders(req, res);

    try {
      const { mensagem, nome } = req.body || {};
      if (!mensagem) return res.status(400).json({ error: 'mensagem é obrigatória' });

      const { resposta, chave, notificarCoach } = gerarResposta(mensagem, nome || 'Teste', 'teste-simulador');

      logMensagem({
        telefone: 'teste-simulador',
        nome: nome || 'Teste',
        mensagemIn: mensagem,
        mensagemOut: resposta,
        chave,
        notificouCoach: notificarCoach,
        canal: 'simulador',
      }).catch(() => {});

      return res.status(200).json({
        resposta,
        chave,
        notificarCoach,
        input: mensagem,
        timestamp: new Date().toISOString()
      });
    } catch (error) {
      console.error('Erro no teste chatbot:', error);
      return res.status(500).json({ error: 'Erro interno' });
    }
  }

  // ===== WEBHOOK META (mensagens reais) =====
  try {
    const body = req.body;

    // Log de TUDO que chega por POST — crucial para diagnóstico
    console.log('WEBHOOK POST recebido:', JSON.stringify({
      hasBody: !!body,
      object: body?.object,
      entryCount: body?.entry?.length,
      firstEntry: body?.entry?.[0] ? {
        id: body.entry[0].id,
        changesCount: body.entry[0].changes?.length,
        field: body.entry[0].changes?.[0]?.field,
        hasMessages: !!body.entry[0].changes?.[0]?.value?.messages,
        hasStatuses: !!body.entry[0].changes?.[0]?.value?.statuses,
      } : 'N/A',
    }));

    logActivity('webhook_post', {
      object: body?.object,
      hasMessages: !!body?.entry?.[0]?.changes?.[0]?.value?.messages,
      hasStatuses: !!body?.entry?.[0]?.changes?.[0]?.value?.statuses,
      entryId: body?.entry?.[0]?.id,
    });

    const entry = body?.entry?.[0];
    const changes = entry?.changes?.[0];
    const value = changes?.value;

    // Sem mensagens — pode ser status update, etc.
    if (!value?.messages?.[0]) {
      console.log('POST sem mensagens — provavelmente status update');
      logActivity('webhook_no_msg', { field: changes?.field, statuses: value?.statuses?.length });
      return res.status(200).send('OK');
    }

    const message = value.messages[0];
    const from = message.from; // número sem +
    const nome = value.contacts?.[0]?.profile?.name || '';
    const messageId = message.id;
    const messageType = message.type; // text, image, document, etc.

    // Número do negócio (extraído do payload Meta)
    const businessPhone = value.metadata?.display_phone_number?.replace(/[^0-9]/g, '') || '';

    console.log('WhatsApp Meta recebeu:', JSON.stringify({
      from, nome, type: messageType,
      body: message.text?.body?.slice(0, 100),
      messageId,
      businessPhone,
    }));

    logActivity('msg_received', { from, nome, type: messageType, body: message.text?.body?.slice(0, 50), messageId });

    // ANTI-LOOP 1: Ignorar mensagens enviadas pelo próprio bot (echos)
    if (eMensagemPropria(messageId)) {
      console.log('ANTI-LOOP: Mensagem própria (echo) ignorada:', messageId);
      logActivity('echo_blocked', { messageId, from });
      return res.status(200).send('OK');
    }

    // Deduplicação: ignorar mensagens já processadas (Meta pode reenviar)
    if (jaProcessada(messageId)) {
      console.log('Mensagem duplicada ignorada:', messageId);
      return res.status(200).send('OK');
    }

    // ANTI-LOOP 2: Detectar se a mensagem é do número do negócio ou da coach
    // COACH_NUMERO é o mesmo que o número do negócio WhatsApp (258851006473)
    // Se a mensagem vem desse número, é a Vivianne a responder manualmente
    // NÃO devemos processar automaticamente — senão cria loop
    const isCoachMsg = from === COACH_NUMERO || (businessPhone && from === businessPhone);

    if (isCoachMsg) {
      console.log('ANTI-LOOP: Mensagem da coach/número do negócio — ignorar processamento automático');
      logActivity('coach_msg_skipped', { from, nome, body: message.text?.body?.slice(0, 50) });

      // Registar no Supabase para histórico mas NÃO responder
      logMensagem({
        telefone: from,
        nome,
        mensagemIn: message.text?.body || `[${messageType}]`,
        mensagemOut: '[coach — sem resposta automática]',
        chave: 'coach_manual',
        notificouCoach: false,
        canal: 'whatsapp-meta',
      }).catch(() => {});

      // Marcar como lida para mostrar ticks azuis
      marcarComoLida(messageId).catch(() => {});
      return res.status(200).send('OK');
    }

    // ===== A VIVIANNE A RESPONDER PELO NÚMERO DA MARCA =====
    // Do número pessoal dela: "258841234567 texto" segue para essa pessoa.
    const pessoal = (process.env.VIVIANNE_PERSONAL_NUMBER || '').replace(/[^0-9]/g, '');
    if (pessoal && from === pessoal && assinado) {
      marcarComoLida(messageId).catch(() => {});
      // "teste ..." : a Vivianne fala com o atendimento como se fosse uma cliente
      const corpoTxt = (message.text?.body || '').trim();
      const mTeste = corpoTxt.match(/^teste[:\s]+([\s\S]+)$/i);
      if (mTeste) {
        let resp = RESPOSTA_RECURSO, passarT = false, erroT = null;
        // "teste" a falar do Refúgio (ou a continuar uma conversa de teste do Refúgio) vai para o atendimento do Refúgio
        const histT = await conversaDoRefugio('teste-vivianne', mTeste[1].trim()).catch(() => null);
        try {
          if (histT) ({ resposta: resp, passar: passarT } = await responderRefugio({ telefone: 'teste-vivianne', nome: '', texto: mTeste[1].trim(), hist: histT }));
          else ({ resposta: resp, passar: passarT } = await responderVendas({ telefone: 'teste-vivianne', nome: '', texto: mTeste[1].trim() }));
        }
        catch (e) { erroT = e.message; }
        const envT = await enviarMensagem(from, `${resp}${passarT ? '\n\n(teste: aqui passava para ti)' : ''}${erroT ? `\n\n(teste: o atendimento falhou: ${erroT.slice(0, 120)})` : ''}`);
        await logMensagem({ telefone: 'teste-vivianne', nome: 'teste', mensagemIn: mTeste[1].trim(),
          mensagemOut: envT.ok ? resp : `[NÃO ENVIADA: ${envT.error || 'erro'}] ${resp}`,
          chave: erroT ? 'teste_erro' : 'teste', notificouCoach: false, canal: histT ? 'whatsapp-refugio' : 'whatsapp-vendas' }).catch(() => {});
        return res.status(200).send('OK');
      }
      const reenc = lerReencaminhamento(corpoTxt);
      if (reenc) {
        const r = await enviarMensagem(reenc.para, reenc.texto);
        // só fica como enviada se a Meta aceitou; recusada fica registada como tal
        logMensagem({ telefone: reenc.para, nome: '', mensagemIn: '[resposta da Vivianne]',
          mensagemOut: r.ok ? reenc.texto : `[NÃO ENVIADA: ${r.error || 'erro'}] ${reenc.texto}`,
          chave: r.ok ? 'vivianne_manual' : 'vivianne_manual_falhou', notificouCoach: false, canal: 'whatsapp-vendas' }).catch(() => {});
        await enviarMensagem(pessoal, r.ok ? `Enviado para +${reenc.para}.` : `Não consegui enviar para +${reenc.para} (${r.error || 'erro'}). Se a pessoa não escreveu nas últimas 24 horas, o WhatsApp só deixa responder com um modelo aprovado.`);
      } else {
        await enviarMensagem(pessoal, 'Para responderes a alguém pelo número da marca, começa pelo número dessa pessoa, tudo junto e sem espaços, e depois a mensagem. Exemplo:\n258841234567 Olá, já vi o teu pedido.');
      }
      return res.status(200).send('OK');
    }

    // ANTI-LOOP 3: Rate limiting — máx 5 respostas por minuto por número
    if (!verificarRateLimit(from)) {
      console.log('ANTI-LOOP: Rate limit atingido para', from);
      marcarComoLida(messageId).catch(() => {});
      return res.status(200).send('OK');
    }

    // Marcar como lida (ticks azuis)
    marcarComoLida(messageId).catch(() => {});

    // ===== ATENDIMENTO DE VENDAS =====
    // Desde dez. 2026 o número é o WhatsApp de vendas da Vivianne dos Santos e o Vitalis já não existe:
    // toda a gente é atendida aqui. O robô antigo da Sete Ecos e as atualizações de plano saíram.
    const textoIn = (message.text?.body || '').trim();

    // ===== REFÚGIO DA ALMA =====
    // O mesmo número atende o Refúgio da Alma (orefugiodaalma.com): conversas que falam do Refúgio,
    // ou de quem já falou com esse atendimento nos últimos 3 dias. Canal próprio, nunca se mistura com as vendas.
    const histRefugio = ehMensagemDeSistema(textoIn) ? null : await conversaDoRefugio(from, textoIn).catch(() => null);
    if (histRefugio) {
      if (!textoIn) {
        const env = await enviarMensagem(from, RESPOSTA_MEDIA_REFUGIO);
        const av = await notificarVivianne(from, nome, `[Refúgio da Alma] Enviou ${messageType}.`, true).catch(() => ({ ok: false }));
        await logMensagem({ telefone: from, nome, mensagemIn: `[${messageType}]`,
          mensagemOut: env.ok ? RESPOSTA_MEDIA_REFUGIO : `[NÃO ENVIADA: ${env.error || 'erro'}] ${RESPOSTA_MEDIA_REFUGIO}`,
          chave: 'refugio_media', notificouCoach: Boolean(av.ok), canal: 'whatsapp-refugio' }).catch(() => {});
        return res.status(200).send('OK');
      }
      let resposta = RESPOSTA_RECURSO_REFUGIO, passar = true, erro = null, codigo = null;
      try { ({ resposta, passar, codigo } = await responderRefugio({ telefone: from, nome, texto: textoIn, hist: histRefugio })); }
      catch (e) { erro = e.message; console.error('Atendimento do Refúgio falhou:', e.message); }
      const env = await enviarMensagem(from, resposta);
      let av = { ok: false };
      if (passar) {
        av = await notificarVivianne(from, nome, `[Refúgio da Alma] Mensagem: "${textoIn.slice(0, 500)}"\nRespondi: "${resposta.slice(0, 300)}"${erro ? '\n(o atendimento automático falhou)' : ''}`, true).catch(() => ({ ok: false }));
      }
      const chave = erro ? 'refugio_erro' : codigo ? (codigo.ok ? 'refugio_codigo' : 'refugio_codigo_falhou') : (passar ? 'refugio_passar' : 'refugio');
      await logMensagem({ telefone: from, nome, mensagemIn: textoIn,
        mensagemOut: env.ok ? resposta : `[NÃO ENVIADA: ${env.error || 'erro'}] ${resposta}`,
        chave, notificouCoach: Boolean(av.ok), canal: 'whatsapp-refugio' }).catch(() => {});
      return res.status(200).send('OK');
    }

    if (!textoIn) {
      const env = await enviarMensagem(from, RESPOSTA_MEDIA);
      const av = await notificarVivianne(from, nome, `Enviou ${messageType}.`, true).catch(() => ({ ok: false }));
      await logMensagem({ telefone: from, nome, mensagemIn: `[${messageType}]`,
        mensagemOut: env.ok ? RESPOSTA_MEDIA : `[NÃO ENVIADA: ${env.error || 'erro'}] ${RESPOSTA_MEDIA}`,
        chave: 'vendas_media', notificouCoach: Boolean(av.ok), canal: 'whatsapp-vendas' }).catch(() => {});
      return res.status(200).send('OK');
    }
    // códigos de verificação e avisos automáticos (Instagram, Meta, bancos): guardam-se, sem resposta
    if (ehMensagemDeSistema(textoIn)) {
      await logMensagem({ telefone: from, nome, mensagemIn: textoIn, mensagemOut: '[sem resposta: mensagem automática]',
        chave: 'vendas_sistema', notificouCoach: false, canal: 'whatsapp-vendas' }).catch(() => {});
      return res.status(200).send('OK');
    }
    let resposta = RESPOSTA_RECURSO, passar = true, erro = null, msgPessoal = false;
    try { ({ resposta, passar, pessoal: msgPessoal } = await responderVendas({ telefone: from, nome, texto: textoIn })); }
    catch (e) { erro = e.message; console.error('Atendimento de vendas falhou:', e.message); }
    // mensagem pessoal (família, trabalho, fornecedores): o atendimento não responde, só reencaminha à Vivianne
    if (msgPessoal) {
      const av = await notificarVivianne(from, nome, `Mensagem pessoal (o atendimento não respondeu): "${textoIn.slice(0, 500)}"`, true).catch(() => ({ ok: false }));
      await logMensagem({ telefone: from, nome, mensagemIn: textoIn, mensagemOut: '[sem resposta: mensagem pessoal]',
        chave: 'vendas_pessoal', notificouCoach: Boolean(av.ok), canal: 'whatsapp-vendas' }).catch(() => {});
      return res.status(200).send('OK');
    }
    const env = await enviarMensagem(from, resposta);
    // notificouCoach = o aviso SAIU mesmo; um pedido passado com aviso falhado fica visível no painel
    let av = { ok: false };
    if (passar) {
      av = await notificarVivianne(from, nome, `Mensagem: "${textoIn.slice(0, 500)}"\nRespondi: "${resposta.slice(0, 300)}"${erro ? '\n(o atendimento automático falhou)' : ''}`, true).catch(() => ({ ok: false }));
    }
    await logMensagem({ telefone: from, nome, mensagemIn: textoIn,
      mensagemOut: env.ok ? resposta : `[NÃO ENVIADA: ${env.error || 'erro'}] ${resposta}`,
      chave: erro ? 'vendas_erro' : (passar ? 'vendas_passar' : 'vendas'), notificouCoach: Boolean(av.ok), canal: 'whatsapp-vendas' }).catch(() => {});
    return res.status(200).send('OK');
  } catch (error) {
    console.error('Erro no webhook WhatsApp Meta:', error);
    // Meta espera sempre 200 — senão tenta reenviar
    return res.status(200).send('OK');
  }
}

// ===== SETUP: Diagnosticar, descobrir WABA, testar envio =====

const API_VERSION = 'v22.0';
const GRAPH_BASE = `https://graph.facebook.com/${API_VERSION}`;

async function graphGet(path, token) {
  const res = await fetch(`${GRAPH_BASE}/${path}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  return { ok: res.ok, data: await res.json() };
}

async function graphPost(path, token, body = {}) {
  const res = await fetch(`${GRAPH_BASE}/${path}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { ok: res.ok, data: await res.json() };
}

async function handleSetup(req, res) {
  const token = ACCESS_TOKEN();
  const phoneId = PHONE_NUMBER_ID();

  if (!token || !phoneId) {
    return res.status(200).json({
      erro: 'Variáveis em falta no Vercel',
      WHATSAPP_ACCESS_TOKEN: token ? 'OK' : 'EM FALTA',
      WHATSAPP_PHONE_NUMBER_ID: phoneId ? 'OK' : 'EM FALTA',
      instrucoes: 'Vai a vercel.com > Settings > Environment Variables e adiciona as que faltam.',
    });
  }

  // ===== ?action=setup&test=true → envia mensagem de teste =====
  if (req.query.test === 'true') {
    return handleTestSend(req, res, token, phoneId);
  }

  const baseUrl = `${req.headers?.['x-forwarded-proto'] || 'https'}://${req.headers?.host || 'app.seteecos.com'}`;
  const result = {
    timestamp: new Date().toISOString(),
    phoneNumberId: phoneId,
    resumo: {},
    passos: [],
  };

  try {
    // ── Passo 1: Verificar número ──
    const phone = await graphGet(`${phoneId}?fields=display_phone_number,verified_name,quality_rating,id`, token);
    result.passos.push({
      passo: '1. Número de telefone',
      ok: phone.ok,
      resultado: phone.ok
        ? `${phone.data.verified_name} (${phone.data.display_phone_number})`
        : 'FALHOU — Phone Number ID pode estar errado',
      dados: phone.data,
    });
    result.resumo.numero = phone.ok ? 'OK' : 'FALHOU';

    // ── Passo 2: Descobrir WABA ID (múltiplos métodos) ──
    let wabaId = null;
    let appId = null;
    const wabaAttempts = [];

    // Método 0: URL param ?waba=XXXXX (input manual directo)
    if (req.query.waba) {
      const manualWaba = req.query.waba.trim();
      const check = await graphGet(`${manualWaba}?fields=id,name,currency,message_template_namespace`, token);
      if (check.ok && check.data?.id) {
        wabaId = check.data.id;
        wabaAttempts.push({ metodo: '0: URL param ?waba (manual)', ok: true, wabaId, nome: check.data.name });
      } else {
        wabaAttempts.push({ metodo: '0: URL param ?waba (manual)', ok: false, wabaTestado: manualWaba, resposta: check.data });
      }
    }

    // Método A: Campo whatsapp_business_account no phone number
    if (!wabaId) {
      const wabaA = await graphGet(`${phoneId}?fields=whatsapp_business_account`, token);
      if (wabaA.data?.whatsapp_business_account?.id) {
        wabaId = wabaA.data.whatsapp_business_account.id;
        wabaAttempts.push({ metodo: 'A: phone_number → waba', ok: true, wabaId });
      } else {
        wabaAttempts.push({ metodo: 'A: phone_number → waba', ok: false, resposta: wabaA.data });
      }
    }

    // Método B: GET /debug_token para ver app ID e permissões
    const debug = await graphGet(`debug_token?input_token=${token}`, token);
    appId = debug.data?.data?.app_id;
    const scopes = debug.data?.data?.scopes || [];
    wabaAttempts.push({
      metodo: 'B: debug_token',
      ok: !!appId,
      appId,
      permissoes: scopes,
    });

    // Método C: Listar WABAs do business que criou o token
    if (!wabaId && appId) {
      // Tentar via o owner business do token
      const meInfo = await graphGet(`me?fields=id,name`, token);
      if (meInfo.ok && meInfo.data?.id) {
        // O "me" com system user token retorna o system user
        const systemUserId = meInfo.data.id;

        // Tentar buscar assigned_pages ou assigned assets
        const assignedWabas = await graphGet(`${systemUserId}/assigned_whatsapp_business_accounts?fields=id,name`, token);
        if (assignedWabas.ok && assignedWabas.data?.data?.length > 0) {
          wabaId = assignedWabas.data.data[0].id;
          wabaAttempts.push({
            metodo: `C: system_user → assigned WABAs`,
            ok: true,
            wabaId,
            todosWabas: assignedWabas.data.data,
          });
        } else {
          wabaAttempts.push({
            metodo: `C: system_user (${meInfo.data.name || systemUserId})`,
            ok: false,
            resposta: assignedWabas.data,
          });
        }
      }
    }

    // Método D: Buscar businesses do utilizador do token
    if (!wabaId) {
      const biz = await graphGet(`me/businesses?fields=id,name`, token);
      if (biz.data?.data?.length > 0) {
        for (const business of biz.data.data.slice(0, 3)) {
          const wabas = await graphGet(`${business.id}/owned_whatsapp_business_accounts?fields=id,name`, token);
          if (wabas.data?.data?.length > 0) {
            wabaId = wabas.data.data[0].id;
            wabaAttempts.push({
              metodo: `D: business ${business.name} → WABAs`,
              ok: true,
              wabaId,
              todosWabas: wabas.data.data,
            });
            break;
          } else {
            wabaAttempts.push({
              metodo: `D: business ${business.name}`,
              ok: false,
              resposta: wabas.data,
            });
          }
        }
      } else {
        wabaAttempts.push({ metodo: 'D: me/businesses', ok: false, resposta: biz.data });
      }
    }

    // Método F: Business ID directo (conhecido ou via URL param ?business=XXXX)
    if (!wabaId) {
      const businessIds = [
        req.query.business,                                        // URL param
        (process.env.META_BUSINESS_ID || '').trim(),               // Env var
        '955492164319345',                                         // Business ID conhecido (Sete Ecos)
      ].filter(Boolean);

      for (const bizId of businessIds) {
        const wabas = await graphGet(`${bizId}/owned_whatsapp_business_accounts?fields=id,name,currency`, token);
        if (wabas.ok && wabas.data?.data?.length > 0) {
          wabaId = wabas.data.data[0].id;
          wabaAttempts.push({
            metodo: `F: business_id ${bizId} → WABAs`,
            ok: true,
            wabaId,
            wabaName: wabas.data.data[0].name,
            todosWabas: wabas.data.data,
          });
          break;
        } else {
          wabaAttempts.push({
            metodo: `F: business_id ${bizId}`,
            ok: false,
            resposta: wabas.data,
          });
        }
      }
    }

    // Método E: Env var WHATSAPP_BUSINESS_ACCOUNT_ID
    if (!wabaId && process.env.WHATSAPP_BUSINESS_ACCOUNT_ID) {
      const envWaba = (process.env.WHATSAPP_BUSINESS_ACCOUNT_ID || '').trim();
      const check = await graphGet(`${envWaba}?fields=id,name`, token);
      if (check.ok && check.data?.id) {
        wabaId = envWaba;
        wabaAttempts.push({ metodo: 'E: env var WHATSAPP_BUSINESS_ACCOUNT_ID', ok: true, wabaId });
      } else {
        wabaAttempts.push({ metodo: 'E: env var WHATSAPP_BUSINESS_ACCOUNT_ID', ok: false, nota: `ID ${envWaba} é INVÁLIDO — actualiza no Vercel!`, resposta: check.data });
      }
    }

    result.passos.push({
      passo: '2. Descobrir WABA ID',
      ok: !!wabaId,
      wabaId: wabaId || 'NÃO ENCONTRADO',
      tentativas: wabaAttempts,
      comoTestar: !wabaId ? `Tenta com o WABA ID manual: ${baseUrl}/api/whatsapp-webhook?action=setup&waba=COLOCA_WABA_ID_AQUI` : undefined,
    });
    result.resumo.wabaId = wabaId ? `OK (${wabaId})` : 'NÃO ENCONTRADO';

    // ── Passo 2B: Listar Phone Numbers do WABA (descobrir o correcto) ──
    if (wabaId) {
      const phoneNumbers = await graphGet(`${wabaId}/phone_numbers?fields=id,display_phone_number,verified_name,quality_rating,code_verification_status`, token);
      if (phoneNumbers.ok && phoneNumbers.data?.data?.length > 0) {
        const numeros = phoneNumbers.data.data;
        const phoneIdActual = PHONE_NUMBER_ID();
        const phoneIdCorreto = numeros[0]?.id;
        const phoneIdErrado = phoneIdActual && !numeros.some(n => n.id === phoneIdActual);

        result.passos.push({
          passo: '2B. Números de telefone do WABA',
          ok: true,
          numerosEncontrados: numeros.map(n => ({
            phoneNumberId: n.id,
            numero: n.display_phone_number,
            nome: n.verified_name,
            qualidade: n.quality_rating,
          })),
          phoneIdActual: phoneIdActual || 'NÃO CONFIGURADO',
          phoneIdCorreto: phoneIdCorreto,
          phoneIdErrado,
          accao: phoneIdErrado
            ? `PHONE NUMBER ID ERRADO! O correcto é: ${phoneIdCorreto}. Actualiza WHATSAPP_PHONE_NUMBER_ID no Vercel para: ${phoneIdCorreto}`
            : phoneIdActual === phoneIdCorreto
              ? 'Phone Number ID está CORRECTO!'
              : `Configura WHATSAPP_PHONE_NUMBER_ID no Vercel para: ${phoneIdCorreto}`,
        });
        result.resumo.phoneNumberId = phoneIdErrado
          ? `ERRADO — usar ${phoneIdCorreto}`
          : 'OK';
      } else {
        result.passos.push({
          passo: '2B. Números de telefone do WABA',
          ok: false,
          resultado: 'Não consegui listar os números — permissão pode faltar',
          dados: phoneNumbers.data,
        });
      }
    }

    // ── Passo 3: Webhook subscription ──
    let webhookOk = false;

    // 3A: Subscrição ao nível do WABA (se temos WABA ID)
    if (wabaId) {
      const subs = await graphGet(`${wabaId}/subscribed_apps`, token);
      const isSubscribed = subs.ok && subs.data?.data?.length > 0;

      if (req.query.subscribe !== 'false' && (!isSubscribed || req.query.subscribe === 'true')) {
        const sub = await graphPost(`${wabaId}/subscribed_apps`, token);
        webhookOk = sub.ok;
        result.passos.push({
          passo: '3A. Subscrição WABA',
          ok: sub.ok,
          accao: 'Subscrevemos o app ao WABA',
          resultado: sub.ok ? 'SUBSCRITO COM SUCESSO!' : 'FALHOU',
          dados: sub.data,
        });
      } else {
        webhookOk = isSubscribed;
        result.passos.push({
          passo: '3A. Subscrição WABA',
          ok: isSubscribed,
          resultado: isSubscribed ? 'JÁ SUBSCRITO' : 'NÃO SUBSCRITO',
          dados: subs.data,
        });
      }
    }

    // 3B: Subscrição ao nível da App (fallback — requer App Secret)
    const appSecret = (process.env.WHATSAPP_APP_SECRET || process.env.META_APP_SECRET || '').trim();
    if (!webhookOk && appId && appSecret) {
      const appToken = `${appId}|${appSecret}`;
      const callbackUrl = `${baseUrl}/api/whatsapp-webhook`;

      // Primeiro verificar subscrições existentes
      const existingSubs = await graphGet(`${appId}/subscriptions`, appToken);

      // Subscrever a app para receber webhooks WhatsApp
      const subResult = await fetch(`${GRAPH_BASE}/${appId}/subscriptions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          object: 'whatsapp_business_account',
          callback_url: callbackUrl,
          verify_token: VERIFY_TOKEN,
          fields: 'messages',
          access_token: appToken,
        }),
      });
      const subData = await subResult.json();
      webhookOk = subResult.ok && subData.success;

      result.passos.push({
        passo: '3B. Subscrição App-Level',
        ok: webhookOk,
        accao: `Subscrição ao nível da App (${appId})`,
        callbackUrl,
        resultado: webhookOk ? 'SUBSCRITO COM SUCESSO!' : 'FALHOU',
        dados: subData,
        subscricoesExistentes: existingSubs.data,
      });
    } else if (!webhookOk && !appSecret) {
      result.passos.push({
        passo: '3B. Subscrição App-Level (alternativa)',
        ok: false,
        resultado: 'App Secret não disponível',
        instrucoes: [
          'Para subscrever automaticamente sem WABA ID, adiciona ao Vercel:',
          'WHATSAPP_APP_SECRET = (App Secret de developers.facebook.com → App → Settings → Basic)',
          'Depois volta a correr este setup.',
        ],
      });
    }

    // Se nenhum método funcinou, instruções manuais
    if (!webhookOk) {
      result.passos.push({
        passo: '3C. Configuração Manual',
        ok: false,
        resultado: 'NECESSÁRIA — os métodos automáticos falharam',
        instrucoes: [
          '━━━ OPÇÃO 1: Encontrar o WABA ID ━━━',
          '1. Abre business.facebook.com',
          '2. No menu esquerdo: Business Settings → Accounts → WhatsApp Accounts',
          '3. Seleciona a conta "Sete Ecos"',
          '4. O WABA ID aparece no URL: business.facebook.com/settings/whatsapp-accounts/XXXXXXXXXX/',
          `5. Copia esse número e abre: ${baseUrl}/api/whatsapp-webhook?action=setup&waba=COLOCA_AQUI`,
          '',
          '━━━ OPÇÃO 2: Configurar webhook manualmente ━━━',
          '1. Abre developers.facebook.com',
          `2. Seleciona a App (ID: ${appId || 'desconhecido'})`,
          '3. Menu esquerdo: WhatsApp → Configuration',
          `4. Callback URL: ${baseUrl}/api/whatsapp-webhook`,
          `5. Verify Token: ${VERIFY_TOKEN}`,
          '6. Clica "Verify and Save"',
          '7. Abaixo, em Webhook Fields, activa "messages"',
          '',
          '━━━ OPÇÃO 3: Adicionar App Secret ━━━',
          `1. Abre developers.facebook.com → App (ID: ${appId || 'desconhecido'}) → Settings → Basic`,
          '2. Copia o "App Secret"',
          '3. Adiciona no Vercel: WHATSAPP_APP_SECRET = (o valor copiado)',
          '4. Volta a correr este setup',
        ],
      });
      result.resumo.webhook = 'FALHOU — ver instruções em 3C';
    } else {
      result.resumo.webhook = 'OK';
    }

    // ── Passo 4: Resumo e próximos passos ──
    const allOk = result.resumo.numero === 'OK' && webhookOk;
    result.resumo.estado = allOk ? 'PRONTO — o chatbot deve funcionar!' : 'INCOMPLETO — ver passos acima';

    result.urlsUteis = {
      testarEnvio: `${baseUrl}/api/whatsapp-webhook?action=setup&test=true`,
      verActividade: `${baseUrl}/api/whatsapp-webhook?action=status`,
      setupComWaba: `${baseUrl}/api/whatsapp-webhook?action=setup&waba=COLOCA_WABA_ID_AQUI`,
    };

  } catch (err) {
    result.erro = err.message;
    result.stack = err.stack?.split('\n').slice(0, 3);
  }

  return res.status(200).json(result);
}

// ===== TESTE DE ENVIO =====
async function handleTestSend(req, res, token, phoneId) {
  const destino = req.query.para || COACH_NUMERO;
  const texto = 'Teste Sete Ecos — se recebes esta mensagem, o chatbot WhatsApp está a funcionar correctamente! 🌿';

  // Primeiro, verificar o token
  const tokenCheck = await graphGet(`debug_token?input_token=${token}`, token);
  const tokenInfo = tokenCheck.data?.data || {};

  try {
    const sendResult = await enviarMensagem(destino, texto);

    // Diagnóstico baseado no tipo de erro
    let diagnostico = '';
    if (!sendResult.ok) {
      const metaErr = sendResult.metaError?.error || sendResult.metaError || {};
      const code = metaErr.code;
      const subcode = metaErr.error_subcode;
      const msg = metaErr.message || '';

      if (code === 190) {
        diagnostico = 'TOKEN EXPIRADO ou INVÁLIDO. Vai a developers.facebook.com → Tua App → WhatsApp → API Setup → gera um novo token permanente e actualiza WHATSAPP_ACCESS_TOKEN no Vercel.';
      } else if (code === 131030 || msg.includes('pair')) {
        diagnostico = 'O número de destino não tem conversa activa. Para enviar mensagem fora da janela de 24h, precisas de um Message Template aprovado pela Meta. Tenta mandar uma mensagem PRIMEIRO ao número Sete Ecos, e depois o bot responde.';
      } else if (code === 131047 || msg.includes('re-engage')) {
        diagnostico = 'Janela de 24h expirada. O contacto precisa mandar mensagem primeiro. Isto é normal — o chatbot SÓ responde a mensagens recebidas, não inicia conversas.';
      } else if (code === 100) {
        diagnostico = 'Parâmetro inválido. Verifica se o WHATSAPP_PHONE_NUMBER_ID está correcto no Vercel.';
      } else if (sendResult.status === 401) {
        diagnostico = 'Não autorizado. O token não tem permissão. Gera um novo System User Token com permissão whatsapp_business_messaging.';
      } else {
        diagnostico = `Erro Meta código ${code || sendResult.status}: ${msg}`;
      }
    }

    return res.status(200).json({
      teste: 'envio de mensagem',
      destino: `+${destino}`,
      sucesso: sendResult.ok,
      resultado: sendResult.ok
        ? 'MENSAGEM ENVIADA! Verifica o teu WhatsApp.'
        : 'FALHOU — ver diagnóstico abaixo',
      diagnostico: diagnostico || undefined,
      erroMeta: !sendResult.ok ? sendResult.metaError : undefined,
      tokenInfo: {
        valido: tokenInfo.is_valid,
        expira: tokenInfo.expires_at === 0 ? 'nunca (permanente)' : new Date((tokenInfo.expires_at || 0) * 1000).toISOString(),
        permissoes: tokenInfo.scopes,
        appId: tokenInfo.app_id,
      },
      proximoPasso: sendResult.ok
        ? 'O envio funciona! Manda uma mensagem ao número Sete Ecos no WhatsApp e vê se aparece resposta automática.'
        : 'Lê o diagnóstico acima. Se o erro é sobre janela 24h, isso é NORMAL — o chatbot responde a mensagens, não inicia conversas. Testa mandando uma mensagem ao número Sete Ecos.',
    });
  } catch (err) {
    return res.status(200).json({
      teste: 'envio de mensagem',
      sucesso: false,
      erro: err.message,
    });
  }
}

// ===== CORS HELPER =====

function setCorsHeaders(req, res) {
  const allowedOrigins = ['https://app.seteecos.com', 'https://seteecos.com', 'http://localhost:3000'];
  const origin = req.headers.origin;
  if (allowedOrigins.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
  }
  res.setHeader('Access-Control-Allow-Methods', 'POST, GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
}
