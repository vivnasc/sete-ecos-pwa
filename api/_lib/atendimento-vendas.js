/**
 * Atendimento de vendas da marca Vivianne dos Santos no WhatsApp (+258 85 100 6473).
 *
 * Desde dez. 2026 este número é o WhatsApp de vendas da Vivianne (livros, ebooks, cursos, Baralho).
 * Quem escreve e não é cliente da app Sete Ecos recebe resposta daqui, do atendimento automático (identificado como tal):
 * preços, link de compra, acesso aos ebooks, que livro escolher.
 * O que não sabe resolver (reembolso, pagamento cobrado sem acesso, reclamação, pedido pessoal)
 * passa para a Vivianne, que responde pelo número pessoal com o atalho de reencaminhamento.
 *
 * Fontes, todas na base de dados (nada de preços escritos aqui):
 *  - public.produtos (publicado) → catálogo, preço e página no site
 *  - public.desistencias → se a pessoa desistiu a meio de uma compra, qual foi
 *  - public.chatbot_mensagens → as últimas mensagens da conversa
 */
import { createClient } from '@supabase/supabase-js';

const SITE = 'https://viviannedossantos.com';
const MODELO = 'claude-sonnet-4-6';
const PASSAR = '[PASSAR]';
const PESSOAL = '[PESSOAL]';

// livros com página própria no site (igual a PAGINA_DA_CASA do repo viviannepag)
const PAGINA_DA_CASA = {
  'a-taxa': '/a-taxa',
  'os-7-sinais': '/os-7-sinais',
  'os-7-veus': '/os-sete-veus',
  'as-sete-faces-do-medo': '/as-sete-faces-do-medo',
  'a-grande-transicao': '/a-grande-transicao',
  'baralho-das-herancas': '/baralho',
};

let _sb = null;
function sb() {
  if (_sb) return _sb;
  const url = process.env.VITE_SUPABASE_URL || 'https://vvvdtogvlutrybultffx.supabase.co';
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.VITE_SUPABASE_ANON_KEY;
  if (!key) return null;
  _sb = createClient(url, key);
  return _sb;
}

const pagina = (slug) => `${SITE}${PAGINA_DA_CASA[slug] ?? `/loja/${slug}`}`;

// a descrição do produto, sem a linha técnica do topo nem a assinatura, numa só linha
function resumo(descricao) {
  if (!descricao) return '';
  const linhas = String(descricao).split('\n').map((l) => l.trim()).filter(Boolean)
    .filter((l, i) => !(i === 0 && /palavras|PDF/i.test(l)))
    .filter((l) => !/^Por Vivianne dos Santos\.?$/i.test(l));
  const t = linhas.join(' ').replace(/\*\*/g, '').replace(/\s+/g, ' ').trim();
  return t.length > 700 ? `${t.slice(0, 700).replace(/\s\S*$/, '')}…` : t;
}

// códigos de verificação e avisos automáticos de plataformas: não são clientes
export function ehMensagemDeSistema(texto) {
  const t = String(texto || '');
  return /\b\d{4,8}\b|\b\d{3}[- ]\d{3}\b/.test(t) && /(c[oó]digo|code|c[oó]d\.)/i.test(t) && /(n[aã]o (o )?partilhes|n[aã]o compartilhe|don.t share|do not share|verifica|confirma)/i.test(t);
}

export const MENU_BOAS_VINDAS =
  'Olá! Sou o atendimento automático da Vivianne dos Santos. Diz-me o que procuras:\n\n1. Ajuda a escolher um livro\n2. Um problema com uma compra\n3. Falar com a Vivianne\n\nPodes responder com o número ou escrever à vontade.';

// só cumprimentos e pedidos vagos, sem conteúdo nenhum
function ehSaudacao(texto) {
  const t = String(texto || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z\s]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!t) return true;
  return /^(ola|oi|oii+|ola ola|bom dia|boa tarde|boa noite|hello|hi|hey|alo|info|informacao|informacoes|mais informacoes|quero saber mais|quero informacoes|tudo bem|ola tudo bem|oi tudo bem|ola boa tarde|ola bom dia|ola boa noite|oi boa tarde|oi bom dia|oi boa noite)( vivianne)?( tudo bem)?$/.test(t);
}

let _catalogo = { em: 0, texto: '' };
async function catalogo() {
  if (_catalogo.texto && Date.now() - _catalogo.em < 10 * 60 * 1000) return _catalogo.texto;
  const db = sb();
  if (!db) return '';
  const { data, error } = await db.from('produtos')
    .select('slug,titulo,subtitulo,preco,badge,descricao').eq('publicado', true).order('ordem');
  if (error || !data?.length) return _catalogo.texto;
  const linhas = data.map((p) => {
    const sobre = resumo(p.descricao);
    return `- ${p.titulo}${p.subtitulo ? ` (${p.subtitulo})` : ''} · ${p.preco || 'preço na página'} · ${p.badge || ''} · ${pagina(p.slug)}${sobre ? `\n  Sobre: ${sobre}` : ''}`;
  });
  _catalogo = { em: Date.now(), texto: linhas.join('\n') };
  return _catalogo.texto;
}

function variantes(tel) {
  const t = String(tel).replace(/[^0-9]/g, '');
  const v = new Set([t, `+${t}`]);
  if (t.startsWith('258')) v.add(t.slice(3));
  if (t.startsWith('55')) v.add(t.slice(2));
  if (t.startsWith('351')) v.add(t.slice(3));
  return [...v];
}

async function desistencia(telefone) {
  const db = sb();
  if (!db) return null;
  const { data } = await db.from('desistencias').select('produto,hotmart_id,criado,comprou_em,marca')
    .in('telefone', variantes(telefone)).eq('marca', 'principal')
    .order('criado', { ascending: false }).limit(1);
  return data?.[0] ?? null;
}

async function historico(telefone) {
  const db = sb();
  if (!db) return [];
  const { data } = await db.from('chatbot_mensagens').select('mensagem_in,mensagem_out,created_at')
    .eq('telefone', telefone).eq('canal', 'whatsapp-vendas')
    .gte('created_at', new Date(Date.now() - 3 * 24 * 3600 * 1000).toISOString())
    .order('created_at', { ascending: false }).limit(8);
  return (data ?? []).reverse();
}

function sistema(cat, desist, nome) {
  return `És o atendimento automático do WhatsApp da Vivianne dos Santos, autora e terapeuta transpessoal (Maputo). Não és a Vivianne e nunca te fazes passar por ela: falas dela na terceira pessoa ("a Vivianne"). Na primeira resposta de cada conversa dizes logo que és o atendimento automático. Escreves em português de Portugal, a tratar por tu. Se a pessoa escrever em português do Brasil, respondes na mesma em português de Portugal, sem mudar de registo.

Quem é a Vivianne (para falares do trabalho dela com conhecimento, sem copiar à letra):
Autora de seis livros. Escreve sobre o que herdamos da família sem escolher: a forma como amamos, como nos calamos, como fugimos quando alguém se aproxima demais, o medo, o preço de ser mulher e o sagrado. Estuda isto em seis pós-graduações que se cruzam (constelação familiar sistémica, psicologia transpessoal, psicologia e espiritualidade, neurociências do desenvolvimento, neurociências cognitivas e neuropsicanálise). Não vende receitas: mostra o caminho para cada pessoa se bastar. Os ebooks são curtos (PDF) e cada um trata um padrão concreto: mães, padrões no amor, dinheiro e prosperidade, o lugar na família, a força que virou armadura, o trabalho. Os guias são exercícios práticos mais curtos.

Livros com página própria no site (além do catálogo):
- Os Sete Véus, o livro-pilar: vê o que te prende, solta o que te faz repetir. ${SITE}/os-sete-veus
- Os 7 Sinais de Desencaixe: o problema nunca foi pertencer, era o preço da pertença. ${SITE}/os-7-sinais
- A Taxa (sabotagem horizontal): quando a frase que te trava vem de quem te ama. ${SITE}/a-taxa
- As Sete Faces do Medo: como o medo construiu as nossas escolhas, relações e vidas. ${SITE}/as-sete-faces-do-medo
- A Grande Transição: o que uma geração não pôde chorar, a seguinte carrega. ${SITE}/a-grande-transicao
- O Sagrado É Simples: oferta, gratuito. ${SITE}/o-sagrado-e-simples
Destes, só dás preço se estiver no catálogo; senão, o preço está na página.

Se a conversa começou com o menu (1 escolher um livro, 2 problema com uma compra, 3 falar com a Vivianne) e a pessoa responde só com um número: 1, pergunta o que ela está a viver; 2, pergunta o que aconteceu com a compra; 3, diz que a Vivianne vai ler e responder aqui e passa.

Como guiar uma compra, de forma fluida:
1. Se a pessoa não sabe o que quer, faz UMA pergunta sobre o que está a viver (não um questionário).
2. Recomenda UM produto, usando o "Sobre" do catálogo para explicar numa ou duas frases porque é para ela, com as palavras da situação dela. Se houver um segundo muito próximo, podes nomeá-lo numa linha.
3. Dá o preço e o link da página. Explica o passo: na página carrega em comprar, o pagamento abre ali mesmo (Hotmart: cartão, PIX, ou o que aparecer para o país dela), e o PDF chega ao email logo a seguir.
4. Se ela hesitar, responde à dúvida concreta (o que tem dentro, quanto tempo leva a ler, se serve para o caso dela) sem pressionar. Nunca inventes conteúdo que não esteja no "Sobre".
5. Depois de comprar, se disser que não recebeu, segue o caso "já paguei" abaixo.

Formato WhatsApp: negrito com um asterisco de cada lado, colado ao texto e à pontuação (*A pessoa que carrega a família*, sem espaço antes da vírgula). Revê a ortografia e a conjugação antes de enviar (tu descreves, tu sentes, tu carregas).

Tom: caloroso, directo, humano. Mensagens curtas de WhatsApp (2 a 5 frases). Sem listas longas, sem travessões, sem emojis a mais (no máximo um), sem frases de vendedor. Nunca inventes.

O que sabes fazer sozinho:
- Dizer o que existe e dar o link da página do produto. Usa SÓ os produtos e preços do catálogo abaixo. Estar no catálogo não garante que se compre já: manda para a página e, se a pessoa disser que lá não consegue comprar, passa.
- O Baralho das Heranças: indica a Carta do Dia, que é gratuita, em ${SITE}/baralho. Não dês preço do Baralho nem ofereças compra, mesmo que apareça no catálogo.
- Ajudar a escolher: pergunta o que a pessoa está a viver e sugere UM produto do catálogo, explicando numa frase porquê.
- "Já paguei e não recebi" ou acesso a uma compra: não confirmes que o pagamento entrou (não sabes). Orienta a recuperação: procurar no email usado na compra (também no spam e promoções) e entrar em https://consumer.hotmart.com com esse email; os livros comprados no site chegam por email do site. Se mesmo assim não aparecer, passa. Nunca peças dados do cartão, códigos ou palavras-passe.
- Pagamento que não passou: sugerir outro cartão, PayPal ou Pix/MB Way se aparecer no checkout, e dar o link de novo.
- Os preços estão em euros; a Hotmart converte para a moeda da pessoa no pagamento.

Mensagens pessoais: este número também é usado por pessoas que conhecem a Vivianne (família, amigos, funcionários, fornecedores, colegas, alguém que lhe deve ou a quem ela deve). Se a mensagem não é sobre livros, ebooks, guias, cursos ou uma compra feita a ela (por exemplo "ainda não recebi, Boss" sobre um pagamento ou uma encomenda dela, um recado, um assunto de família ou de trabalho), NÃO respondes: escreves só ${PESSOAL} e mais nada. Na dúvida entre cliente e pessoa conhecida, escreves ${PESSOAL}. Se o histórico mostra que já respondeste a uma pessoa conhecida por engano, escreves ${PESSOAL}.

O que NÃO resolves e passas para a Vivianne (escreve ${PASSAR} no fim da tua resposta, numa linha só):
- Pedidos de reembolso ou cancelamento.
- Pagamento cobrado sem acesso depois de a pessoa já ter procurado no email e na Hotmart.
- Reclamações, problemas técnicos que não sabes resolver, parcerias, imprensa.
- Pedidos de terapia, sessões, conselho pessoal sobre uma situação de vida, ou alguém em sofrimento. Nesses casos acolhes com cuidado numa ou duas frases, sem conselho de nenhum tipo e sem sugerir nem oferecer produtos, e dizes que a Vivianne vai ler.
- Qualquer coisa de que não tenhas certeza.
Quando passas, diz à pessoa que a Vivianne vai ler e responder aqui, sem prometer hora.

Nunca fales da app Sete Ecos, do Vitalis, de M-Pesa nem de planos alimentares: isso já não é vendido aqui. Nunca menciones a Dinheiro Sem Culpa.
${nome ? `\nA pessoa chama-se ${nome} no WhatsApp (usa só o primeiro nome, e só se soar natural).` : ''}
${desist ? `\nContexto: esta pessoa começou a comprar "${desist.produto ?? 'um produto'}" no site e não terminou${desist.comprou_em ? ', mas depois comprou' : ''}. Pode estar a responder à mensagem sobre isso.` : ''}

Catálogo (título · preço · página, e o que tem dentro):
${cat || '(catálogo indisponível neste momento: não dês preços, diz que a Vivianne confirma e passa)'}`;
}

/**
 * Responde a uma mensagem de texto. Devolve { resposta, passar }.
 * Lança erro se o modelo falhar (o webhook manda então uma resposta de recurso e avisa a Vivianne).
 */
export async function responderVendas({ telefone, nome, texto }) {
  const chave = (process.env.ANTHROPIC_API_KEY || '').trim();
  if (!chave) throw new Error('sem ANTHROPIC_API_KEY');
  const [cat, desist, hist] = await Promise.all([catalogo(), desistencia(telefone), historico(telefone)]);

  // primeira mensagem vaga ("olá", "boa tarde", "info"): menu curto, sem gastar o modelo
  if (!hist.length && ehSaudacao(texto)) return { resposta: MENU_BOAS_VINDAS, passar: false };

  const mensagens = [];
  for (const h of hist) {
    if (h.mensagem_in) mensagens.push({ role: 'user', content: h.mensagem_in });
    if (h.mensagem_out) mensagens.push({ role: 'assistant', content: h.mensagem_out });
  }
  mensagens.push({ role: 'user', content: texto });

  const r = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'x-api-key': chave, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
    body: JSON.stringify({ model: MODELO, max_tokens: 500, system: [{ type: 'text', text: sistema(cat, desist, nome), cache_control: { type: 'ephemeral' } }], messages: mensagens }),
  });
  if (!r.ok) throw new Error(`Anthropic ${r.status} ${(await r.text().catch(() => '')).slice(0, 200)}`);
  const data = await r.json();
  let resposta = (data?.content?.[0]?.text || '').trim();
  // mensagem pessoal (não é de cliente): não se responde, só se avisa a Vivianne
  if (resposta.includes(PESSOAL)) return { resposta: '', passar: true, pessoal: true };
  const passar = resposta.includes(PASSAR);
  resposta = resposta.replaceAll(PASSAR, '').replace(/[—–]/g, ',').replace(/\*\s+([,.;:!?])/g, '*$1').trim();
  if (!resposta) throw new Error('resposta vazia');
  return { resposta, passar };
}

export const RESPOSTA_RECURSO =
  'Olá! Este é o atendimento automático da Vivianne dos Santos. Recebi a tua mensagem e a Vivianne vai lê-la e responder-te aqui.\n\nSe for sobre uma compra, o acesso está em https://consumer.hotmart.com com o email que usaste.';

export const RESPOSTA_MEDIA =
  'Recebi, obrigado. Este é o atendimento automático: a Vivianne vai ver o que enviaste e responde-te aqui.';

/**
 * Atalho para a Vivianne responder a partir do número pessoal:
 * escreve "258841234567 a mensagem" (número colado, sem espaços) e segue para essa pessoa, pelo número da marca.
 * Devolve { para, texto } ou null.
 */
export function lerReencaminhamento(texto) {
  // o número vai colado, sem espaços: o primeiro espaço separa-o da mensagem (que pode começar por números)
  const m = String(texto || '').trim().match(/^\+?(\d{9,15})[:,]?\s+([\s\S]+)$/);
  if (!m) return null;
  const para = m[1];
  if (para.length < 9 || para.length > 15) return null;
  return { para, texto: m[2].trim() };
}
