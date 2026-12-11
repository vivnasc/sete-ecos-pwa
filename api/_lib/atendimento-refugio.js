/**
 * Atendimento do Refúgio da Alma (orefugiodaalma.com, @oracao_que_cura) no mesmo WhatsApp (+258 85 100 6473).
 *
 * O número é partilhado com o atendimento de vendas da Vivianne dos Santos. Uma conversa é do Refúgio quando:
 *  - a mensagem fala do Refúgio (o botão do site abre o WhatsApp já com "Refúgio da Alma" escrito), ou
 *  - a pessoa já falou com este atendimento nos últimos 3 dias (canal whatsapp-refugio).
 * Aqui nunca se fala da Vivianne, dos livros dela, da Sete Ecos nem da Dinheiro Sem Culpa.
 *
 * Resolve sozinho: como entrar, código que não chegou (reenvia o código se houver compra aprovada com aquele email),
 * compra feita com outro email, como pedir reembolso dentro da garantia. O resto passa para a Vivianne.
 */
import { createClient } from '@supabase/supabase-js';

const SITE = 'https://orefugiodaalma.com';
const MODELO = 'claude-sonnet-4-6';
const PASSAR = '[PASSAR]';
const ENVIAR = '[ENVIAR_CODIGO]';
const CANAL = 'whatsapp-refugio';
const SUPABASE_URL = () => process.env.VITE_SUPABASE_URL || 'https://vvvdtogvlutrybultffx.supabase.co';

let _sb = null;
function sb() {
  if (_sb) return _sb;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!key) return null;
  _sb = createClient(SUPABASE_URL(), key);
  return _sb;
}

const EMAIL = /[^\s@<>()"',;:]{1,64}@[^\s@<>()"',;:]{1,190}\.[a-z]{2,}/gi;

export const falaDoRefugio = (texto) => /ref[uú]gio/i.test(String(texto || ''));

async function historico(telefone) {
  const db = sb();
  if (!db) return [];
  const { data } = await db.from('chatbot_mensagens').select('mensagem_in,mensagem_out,created_at')
    .eq('telefone', telefone).eq('canal', CANAL)
    .gte('created_at', new Date(Date.now() - 3 * 24 * 3600 * 1000).toISOString())
    .order('created_at', { ascending: false }).limit(10);
  return (data ?? []).reverse();
}

/** A conversa é do Refúgio? Devolve o histórico (vazio se for a primeira mensagem) ou null. */
export async function conversaDoRefugio(telefone, texto) {
  const hist = await historico(telefone).catch(() => []);
  if (hist.length || falaDoRefugio(texto)) return hist;
  // quem escreve só o email (sem dizer "Refúgio") e esse email é de alguém do Refúgio
  const emails = (String(texto || '').match(EMAIL) || []).map((e) => e.toLowerCase().replace(/[.]+$/, ''));
  const db = sb();
  if (emails.length && db) {
    const [c, i] = await Promise.all([
      db.from('rda_compras').select('email').in('email', emails).limit(1),
      db.from('rda_inicio').select('email').in('email', emails).limit(1),
    ]).catch(() => [{}, {}]);
    if (c?.data?.length || i?.data?.length) return hist;
  }
  return null;
}


// o último email que a pessoa escreveu na conversa
function ultimoEmail(hist, texto) {
  const todos = [...hist.map((h) => h.mensagem_in || ''), texto].join('\n').match(EMAIL) || [];
  return todos.length ? todos[todos.length - 1].toLowerCase().replace(/[.]+$/, '') : '';
}

async function compras(email) {
  const db = sb();
  if (!db || !email) return null;
  const { data, error } = await db.from('rda_compras').select('estado,criado,boas_vindas,teste')
    .eq('email', email).order('criado', { ascending: false }).limit(3);
  if (error) return null;
  return (data ?? []).filter((c) => !c.teste);
}

async function enviarCodigo(email) {
  try {
    const r = await fetch(`${SUPABASE_URL()}/functions/v1/rda-entrar`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email }),
    });
    const d = await r.json().catch(() => ({}));
    return r.ok && d.ok ? { ok: true } : { ok: false, erro: d.erro || `estado ${r.status}` };
  } catch (e) { return { ok: false, erro: e.message }; }
}

const quando = (iso) => new Date(iso).toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' });

function sistema(email, lista, nome) {
  let contexto = 'A pessoa ainda não escreveu nenhum email nesta conversa.';
  if (email && lista === null) contexto = `A pessoa escreveu o email ${email}, mas a consulta das compras falhou agora. Não confirmes nada sobre a compra e passa.`;
  else if (email && !lista.length) contexto = `A pessoa escreveu o email ${email} e NÃO há nenhuma compra do Refúgio com esse email.`;
  else if (email) {
    const linhas = lista.map((c) => `- compra de ${quando(c.criado)}: ${c.estado}${c.estado === 'aprovada' ? (c.boas_vindas ? ', email de boas-vindas enviado' : ', email de boas-vindas ainda não enviado') : ''}`);
    contexto = `A pessoa escreveu o email ${email}. Compras do Refúgio com esse email:\n${linhas.join('\n')}`;
  }

  return `Você é o atendimento automático do Refúgio da Alma no WhatsApp. O Refúgio da Alma é um santuário digital de oração: uma app (no navegador, dá para pôr na tela inicial do celular) com uma oração e um momento de recolhimento por noite, que muda todos os dias. As primeiras 7 noites são grátis; depois a chave custa R$ 47, uma vez só (sem mensalidade), na Hotmart, com 7 dias de garantia.

Na primeira resposta da conversa diga que é o atendimento automático do Refúgio da Alma. Escreva em português do Brasil, tratando por "você". Mensagens curtas de WhatsApp (2 a 5 frases), calorosas e simples, sem listas longas, sem travessões, no máximo um emoji. Negrito com um asterisco de cada lado, colado ao texto. Nunca invente.

Nunca fale de outras marcas, autores, livros ou projetos, nem diga quem está por trás do Refúgio. Se perguntarem, diga só que é o atendimento do Refúgio da Alma.

Como se entra no Refúgio:
1. Abrir ${SITE}/app no celular.
2. Escrever o email usado na compra da Hotmart.
3. Chega por email um código de 8 números (remetente Refúgio da Alma). Escrever o código na app. O código vale por uma hora.
4. Para deixar à mão: no iPhone, Safari > Compartilhar > Adicionar à Tela de Início; no Android, menu do Chrome > Adicionar à tela inicial.
Num celular novo é igual: o mesmo email, um código novo.

O que você resolve sozinho:
- Dúvidas de como entrar: explique os passos acima.
- Código que não chegou: peça para olhar o spam e as promoções. Se não estiver lá, peça o email usado na compra (se ainda não tiver). Se o contexto abaixo mostrar uma compra *aprovada* com esse email, diga que está enviando um código novo agora, que chega em um minuto, e escreva ${ENVIAR} sozinho numa linha no fim. Só use ${ENVIAR} com compra aprovada e nunca duas vezes seguidas sem a pessoa pedir.
- App diz que não tem acesso, ou nenhuma compra com o email: o acesso fica ligado ao email da compra na Hotmart. Peça para conferir qual email usou (está no recibo da Hotmart, e em https://consumer.hotmart.com) e para entrar com esse. Se a pessoa disser que pagou com aquele email e o contexto não mostrar compra aprovada, passe.
- Compra pendente (boleto, Pix ainda não compensado): o acesso libera sozinho quando o pagamento for aprovado; o email de boas-vindas chega na hora.
- Reembolso: dentro dos 7 dias da garantia, a pessoa pode pedir em https://consumer.hotmart.com, entrando com o email da compra, abrindo a compra e pedindo o reembolso. Explique isso com gentileza, sem tentar convencer a ficar, e passe também, para a equipe acompanhar.
- Quem ainda não comprou: o Refúgio está em ${SITE}, onde dá para ver tudo e comprar.

Passe para a equipe (escreva ${PASSAR} sozinho numa linha no fim) quando: reembolso, cobrança sem acesso depois de conferir o email, reclamação, problema técnico que você não resolve, qualquer pedido de oração pessoal ou alguém em sofrimento (acolha com cuidado numa ou duas frases, sem conselho), ou quando não tiver certeza. Ao passar, diga que a equipe do Refúgio vai ler e responder aqui, sem prometer horário.

Nunca peça dados de cartão, senhas ou o código de entrada.
${nome ? `\nA pessoa se chama ${nome} no WhatsApp (use só o primeiro nome, e só se soar natural).` : ''}

Contexto da compra:
${contexto}`;
}

export const RESPOSTA_RECURSO_REFUGIO =
  'Olá! Aqui é o atendimento automático do Refúgio da Alma. Recebemos sua mensagem e a equipe vai ler e responder aqui.\n\nSe for sobre entrar: abra https://orefugiodaalma.com/app e use o email da compra na Hotmart.';

export const RESPOSTA_MEDIA_REFUGIO =
  'Recebemos, obrigado. Aqui é o atendimento automático do Refúgio da Alma: a equipe vai ver o que você enviou e responde aqui.';

/**
 * Responde a uma mensagem de texto do Refúgio. Devolve { resposta, passar, codigo }.
 * Lança erro se o modelo falhar (o webhook manda então a resposta de recurso e avisa a Vivianne).
 */
export async function responderRefugio({ telefone, nome, texto, hist = [] }) {
  const chave = (process.env.ANTHROPIC_API_KEY || '').trim();
  if (!chave) throw new Error('sem ANTHROPIC_API_KEY');
  const email = ultimoEmail(hist, texto);
  const lista = email ? await compras(email) : [];

  const mensagens = [];
  for (const h of hist) {
    if (h.mensagem_in) mensagens.push({ role: 'user', content: h.mensagem_in });
    if (h.mensagem_out) mensagens.push({ role: 'assistant', content: h.mensagem_out });
  }
  mensagens.push({ role: 'user', content: texto });

  const r = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'x-api-key': chave, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
    body: JSON.stringify({ model: MODELO, max_tokens: 500, system: sistema(email, lista, nome), messages: mensagens }),
  });
  if (!r.ok) throw new Error(`Anthropic ${r.status} ${(await r.text().catch(() => '')).slice(0, 200)}`);
  const data = await r.json();
  let resposta = (data?.content?.[0]?.text || '').trim();
  let passar = resposta.includes(PASSAR);
  const pediuCodigo = resposta.includes(ENVIAR);
  resposta = resposta.replaceAll(PASSAR, '').replaceAll(ENVIAR, '')
    .replace(/[—–]/g, ',').replace(/\*\s+([,.;:!?])/g, '*$1').trim();
  if (!resposta) throw new Error('resposta vazia');

  // o código só sai com uma compra aprovada para aquele email, confirmada aqui e não só pelo modelo
  let codigo = null;
  if (pediuCodigo) {
    const aprovada = Array.isArray(lista) && lista.some((c) => c.estado === 'aprovada');
    codigo = aprovada ? await enviarCodigo(email) : { ok: false, erro: 'sem compra aprovada' };
    if (!codigo.ok) {
      resposta = codigo.erro === 'espere um minuto' || codigo.erro === 'muitos pedidos'
        ? 'Acabou de sair um código para o seu email há pouquinho. Espere um minuto, olhe também o spam e as promoções, e use o código mais recente.'
        : 'Não consegui enviar o código agora. A equipe do Refúgio vai ver e responder aqui.';
      if (codigo.erro !== 'espere um minuto' && codigo.erro !== 'muitos pedidos') passar = true;
    }
  }
  return { resposta, passar, codigo };
}
