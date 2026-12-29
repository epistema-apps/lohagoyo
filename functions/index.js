// Funções do LoHagoYo (região Santiago).
// - Publicação automática: quando muda o que está APROVADO (publicados) ou uma avaliação aprovada.
// - Avaliações: e-mail de confirmação para quem avalia; avisos ao profissional e à moderação.
// - Conversa privada: aviso por e-mail a cada nova mensagem.
import { initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore } from 'firebase-admin/firestore';
import { defineSecret } from 'firebase-functions/params';
import { onDocumentCreated, onDocumentWritten } from 'firebase-functions/v2/firestore';
import { HttpsError, onCall, onRequest } from 'firebase-functions/v2/https';
import { randomBytes } from 'node:crypto';
import { logger, setGlobalOptions } from 'firebase-functions/v2';
import nodemailer from 'nodemailer';
import { montarEmail } from './email-layout.js';

initializeApp();
setGlobalOptions({ region: 'southamerica-west1', maxInstances: 2, memory: '256MiB' });

const GITHUB_TOKEN = defineSecret('GITHUB_TOKEN');
const SMTP_SENHA = defineSecret('SMTP_SENHA');
const REPO = 'epistema-apps/lohagoyo';
const SITE = 'https://lohagoyo.cl';
const REMETENTE = 'hola@lohagoyo.cl';
// Servidor SMTP da Cloudez: usar o nome do certificado dele (mail.lohagoyo.cl não está no certificado).
const db = () => getFirestore();

async function publicar(motivo) {
  if (process.env.FUNCTIONS_EMULATOR === 'true') return logger.info('[emulador] publicação não solicitada', motivo);
  const r = await fetch(`https://api.github.com/repos/${REPO}/dispatches`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${GITHUB_TOKEN.value()}`, Accept: 'application/vnd.github+json', 'User-Agent': 'lohagoyo-publicar' },
    body: JSON.stringify({ event_type: 'publicar', client_payload: { motivo } }),
  });
  if (!r.ok) logger.error('GitHub dispatch falhou', r.status, await r.text());
  else logger.info('publicação solicitada', motivo);
}

/** Envia e-mail com o layout da marca (HTML + texto). `msg` segue montarEmail(). */
async function email(para, assunto, msg) {
  if (!para) return logger.warn('sem destinatário para', assunto);
  const { html, text } = montarEmail(msg);
  if (process.env.FUNCTIONS_EMULATOR === 'true') return logger.info('[emulador] e-mail não enviado', { para, assunto, text });
  const t = nodemailer.createTransport({ host: 'ip-45-79-0-64.cloudezapp.io', port: 465, secure: true, auth: { user: REMETENTE, pass: SMTP_SENHA.value() } });
  await t.sendMail({ from: `LoHagoYo <${REMETENTE}>`, to: para, subject: assunto, html, text });
  logger.info('e-mail enviado', assunto);
}

/** E-mail do profissional: o informado no cadastro ou o da conta de login. */
async function emailDoProfissional(uid) {
  const pr = await db().doc(`profissionais/${uid}`).get();
  if (pr.get('email')) return pr.get('email');
  try { return (await getAuth().getUser(uid)).email ?? ''; } catch { return ''; }
}
const nomeDoPerfil = async (uid) => {
  const p = await db().doc(`perfis/${uid}`).get();
  return { nome: p.get('marca') || p.get('nomePublico') || 'tu página', primeiro: String(p.get('nomePublico') || '').split(' ')[0], slug: p.get('slug') };
};

// ---------- publicação automática ----------

export const aoMudarPublicado = onDocumentWritten({ document: 'publicados/{id}', secrets: [GITHUB_TOKEN, SMTP_SENHA] }, async (ev) => {
  await publicar(`publicado ${ev.params.id}: ${ev.data?.after?.exists ? 'atualizado' : 'retirado'}`);
  // saiu da auditoria e voltou ao ar: avisa o profissional
  const antes = ev.data?.before?.data();
  const depois = ev.data?.after?.data();
  if (antes?.suspenso && depois && !depois.suspenso) {
    const { primeiro } = await nomeDoPerfil(ev.params.id);
    await email(await emailDoProfissional(ev.params.id), 'Tu página volvió a estar publicada',
      {
        titulo: 'Tu página está publicada de nuevo',
        texto: [`Hola ${primeiro}:`, 'La verificación de tu página terminó y ya está en línea otra vez.'],
        botao: { texto: 'Ver mi página', url: `${SITE}/${depois.perfil?.slug ?? ''}/` },
      });
  }
});

// ---------- mudança só de aparência: publica na hora ----------
// Se o profissional mudou apenas o modelo da página (layout) e/ou a tarjeta (cartao) de uma página
// já publicada, não precisa de verificação: atualiza a versão publicada e volta o status para aprobado.
// Qualquer outra diferença (textos, fotos, contatos, serviços) segue esperando a aprovação.
const APARENCIA = ['layout', 'cartao'];
const IGNORAR = new Set([...APARENCIA, 'status', 'atualizadoEm', 'criadoEm', 'aprovadoPor', 'aprovadoEm']);
const estavel = (v) => {
  if (Array.isArray(v)) return `[${v.map(estavel).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.keys(v).filter((k) => v[k] !== undefined && v[k] !== null && v[k] !== '').sort().map((k) => `${JSON.stringify(k)}:${estavel(v[k])}`).join(',')}}`;
  return JSON.stringify(v);
};
const semCampos = (o, ign) => Object.fromEntries(Object.entries(o ?? {}).filter(([k]) => !ign.has(k)));
const IGN_SERV = new Set(['atualizadoEm', 'criadoEm']);
const chaveServicos = (lista) => estavel([...(lista ?? [])].map((x) => semCampos(x, IGN_SERV)).sort((a, b) => String(a.id).localeCompare(String(b.id))));

/** Avisa a administração de que há uma página esperando verificação (no máximo 1 aviso por perfil a cada hora). */
async function avisarPendente(uid, perfil, jaNoAr) {
  const ref = db().doc(`avisosCadastro/${uid}`); // sem regra no Firestore: só o servidor acessa
  const ultimo = (await ref.get()).get('em') ?? '';
  if (ultimo > new Date(Date.now() - 36e5).toISOString()) return;
  const nome = String(perfil.marca || perfil.nomePublico || 'Sin nombre').replace(/[*\r\n]/g, ' ').trim();
  const oficio = String(perfil.oficio || 'sin oficio').replace(/[*\r\n]/g, ' ').trim();
  await email(REMETENTE, jaNoAr ? `Cambios por verificar: ${nome}` : `Nuevo registro por verificar: ${nome}`, {
    titulo: jaNoAr ? 'Cambios por verificar' : 'Nuevo registro por verificar',
    texto: [
      `**${nome}** · ${oficio}`,
      jaNoAr
        ? 'Hizo cambios en su página. El sitio sigue mostrando la versión anterior hasta que se aprueben.'
        : 'Envió su página y espera verificación para publicarse.',
    ],
    botao: { texto: 'Abrir administración', url: `${SITE}/panel/admin/` },
  });
  await ref.set({ em: new Date().toISOString() });
}

export const aoMudarPerfil = onDocumentWritten({ document: 'perfis/{uid}', secrets: [SMTP_SENHA] }, async (ev) => {
  const depois = ev.data?.after?.data();
  const ficouPendente = depois?.status === 'pendiente' && ev.data?.before?.data()?.status !== 'pendiente';
  if (!depois || !['pendiente', 'aprobado'].includes(depois.status)) return;
  const uid = ev.params.uid;
  const pubRef = db().doc(`publicados/${uid}`);
  const pub = await pubRef.get();
  if (!pub.exists) { if (ficouPendente) await avisarPendente(uid, depois, false); return; } // cadastro novo
  if (pub.get('suspenso')) return;
  const aguarda = async () => { if (ficouPendente) await avisarPendente(uid, depois, true); };
  const noAr = pub.get('perfil') ?? {};
  if (estavel(semCampos(depois, IGNORAR)) !== estavel(semCampos(noAr, IGNORAR))) return aguarda(); // mudou conteúdo
  const sv = await db().collection('servicos').where('perfilId', '==', uid).get();
  const atuais = sv.docs.map((d) => ({ ...d.data(), id: d.id })).filter((x) => x.ativo !== false);
  if (chaveServicos(atuais) !== chaveServicos(pub.get('servicos'))) return aguarda(); // mudou serviços

  const mudouAparencia = APARENCIA.some((k) => estavel(depois[k] ?? null) !== estavel(noAr[k] ?? null));
  const t = new Date().toISOString();
  const b = db().batch();
  if (mudouAparencia) {
    b.update(pubRef, {
      'perfil.layout': depois.layout ?? 'foto',
      'perfil.cartao': depois.cartao ?? { estrutura: 'editorial', tema: 'blanco' },
      'perfil.atualizadoEm': t,
      publicadoEm: t,
    });
  }
  if (depois.status !== 'aprobado') b.update(ev.data.after.ref, { status: 'aprobado', atualizadoEm: t });
  if (!mudouAparencia && depois.status === 'aprobado') return;
  await b.commit();
  logger.info('aparência publicada sem verificação', uid, { mudouAparencia });
});

// ---------- avaliações ----------

export const aoMudarAvaliacao = onDocumentWritten(
  { document: 'avaliacoes/{id}', secrets: [GITHUB_TOKEN, SMTP_SENHA] },
  async (ev) => {
    const antes = ev.data?.before?.data();
    const depois = ev.data?.after?.data();
    const id = ev.params.id;

    // nova avaliação de visitante: pede confirmação do e-mail
    if (!antes && depois?.status === 'por_confirmar') {
      const pr = await db().doc(`avaliacoesPrivado/${id}`).get();
      const { nome } = await nomeDoPerfil(depois.perfilId);
      await email(pr.get('email'), `Confirma tu opinión sobre ${nome}`,
        {
          titulo: 'Confirma tu opinión',
          texto: [`Hola ${depois.nome}:`, `Gracias por tu opinión sobre **${nome}**. Para confirmarla y publicarla, toca el botón.`],
          botao: { texto: 'Confirmar mi opinión', url: `${SITE}/api/confirmar?id=${id}&t=${pr.get('token')}` },
          nota: 'Si no fuiste tú, ignora este correo.',
        });
    }

    // enviada ao profissional para conversar antes de publicar
    if (depois?.status === 'en_contestacion' && antes?.status !== 'en_contestacion') {
      const { primeiro } = await nomeDoPerfil(depois.perfilId);
      await email(await emailDoProfissional(depois.perfilId), 'Tienes una opinión pendiente en LoHagoYo',
        {
          titulo: 'Tienes una opinión pendiente',
          texto: [`Hola ${primeiro}:`, `Recibiste una opinión de un cliente (**${depois.nota} de 5**). Antes de que se publique, puedes responderla.`],
          botao: { texto: 'Ver y responder', url: `${SITE}/panel/` },
        });
    }

    // o que aparece no site mudou?
    const visivel = (a) => a?.status === 'aprobada';
    const mudouVisivel = visivel(antes) !== visivel(depois)
      || (visivel(depois) && ['nome', 'nota', 'texto', 'resposta'].some((k) => antes?.[k] !== depois?.[k]));
    if (mudouVisivel) await publicar(`avaliação ${id}`);

    // contou uma avaliação ruim confirmada? verifica o limite de bloqueio
    if (depois && CONTAM.includes(depois.status) && !CONTAM.includes(antes?.status)) {
      await verificarBloqueio(depois.perfilId);
    }
  },
);

// ---------- auditoria automática por avaliações negativas ----------
// Regra (publicada em /normas/): se entre as JANELA avaliações confirmadas mais recentes
// (só as recebidas desde a última auditoria, perfil.auditadoEm) houver LIMITE de nota <= NOTA_MA,
// a página sai do ar (fica uma página
// neutra "en verificación"), o profissional é avisado e o caso vai para a aba "Bloqueados".
// Ao "Desbloquear y publicar", auditadoEm = agora e a contagem recomeça.
const NOTA_MA = 2;
const LIMITE = 2;
const JANELA = 10;
const CONTAM = ['pendiente', 'en_contestacion', 'aprobada'];

async function verificarBloqueio(perfilId) {
  const ref = db().doc(`perfis/${perfilId}`);
  const p = await ref.get();
  if (!p.exists || p.get('status') === 'bloqueado') return;
  const desde = p.get('auditadoEm') ?? '';
  const s = await db().collection('avaliacoes').where('perfilId', '==', perfilId).get();
  const recentes = s.docs
    .filter((d) => CONTAM.includes(d.get('status')) && String(d.get('criadoEm') ?? '') > desde)
    .sort((a, b) => String(b.get('criadoEm')).localeCompare(String(a.get('criadoEm'))))
    .slice(0, JANELA);
  const mas = recentes.filter((d) => Number(d.get('nota')) <= NOTA_MA).length;
  if (mas < LIMITE) return;
  const agora = new Date().toISOString();
  const motivo = `${mas} de las últimas ${recentes.length} evaluaciones con ${NOTA_MA} estrellas o menos`;
  const pub = await db().doc(`publicados/${perfilId}`).get();
  const b = db().batch();
  b.update(ref, { status: 'bloqueado', bloqueadoEm: agora, motivoBloqueio: motivo, atualizadoEm: agora });
  // sai do ar: no lugar da página fica só um aviso neutro (sem dados pessoais)
  if (pub.exists) {
    b.set(db().doc(`publicados/${perfilId}`), {
      suspenso: true, suspensoEm: agora,
      perfil: { id: perfilId, slug: pub.get('perfil.slug') ?? p.get('slug'), marca: pub.get('perfil.marca') ?? p.get('marca') ?? '' },
    });
  }
  await b.commit();
  logger.warn('perfil em auditoria', perfilId, motivo);
  const { nome, primeiro } = await nomeDoPerfil(perfilId);
  await email(REMETENTE, `Auditoría automática: ${nome}`,
    {
      titulo: 'Auditoría automática',
      texto: [`**${nome}** salió del aire automáticamente (${motivo}).`, 'Decide en el panel, pestaña Profesionales > En auditoría.'],
      botao: { texto: 'Abrir auditoría', url: `${SITE}/panel/admin/` },
    });
  await email(await emailDoProfissional(perfilId), 'Tu página está en verificación',
    {
      titulo: 'Tu página está en verificación',
      texto: [
        `Hola ${primeiro}:`,
        `Entre las últimas opiniones de tu página hay **${mas} opiniones de ${NOTA_MA} estrellas o menos**. Según las Normas de calidad, quedó fuera del aire mientras se hace una revisión.`,
        'Puedes ver las opiniones y responderlas en tu panel. Recibirás un aviso cuando haya una decisión.',
      ],
      botao: { texto: 'Ver opiniones y responder', url: `${SITE}/panel/` },
      links: [{ texto: 'Leer las Normas de calidad', url: `${SITE}/normas/` }],
    });
}

// ---------- envio de opinião (servidor) ----------
// O visitante não grava mais direto no banco: tudo passa por aqui, com limites contra robôs e abuso.
// App Check (reCAPTCHA Enterprise, invisível) é exigido quando APP_CHECK=1 em functions/.env.

const DESCARTAVEIS = new Set([
  'mailinator.com', '10minutemail.com', 'guerrillamail.com', 'guerrillamail.net', 'sharklasers.com', 'yopmail.com',
  'tempmail.com', 'temp-mail.org', 'temp-mail.io', 'tempmail.net', 'throwawaymail.com', 'trashmail.com', 'getnada.com',
  'nada.email', 'dispostable.com', 'maildrop.cc', 'mintemail.com', 'fakeinbox.com', 'emailondeck.com', 'mohmal.com',
  'mailnesia.com', 'mytemp.email', 'tempail.com', 'burnermail.io', 'spamgourmet.com', 'inboxkitten.com', 'mailpoof.com',
  'tempr.email', 'discard.email', 'luxusmail.org', 'moakt.com', 'emltmp.com', 'tmpmail.org', 'tmpmail.net', '1secmail.com',
  'linshiyouxiang.net', 'byom.de', 'trash-mail.com', 'mail.tm', 'internxt.com', 'dropmail.me', 'minuteinbox.com',
]);
const LIM_EMAIL_DIA = 3;      // opiniões por e-mail em 24 h
const LIM_GLOBAL_HORA = 40;   // e-mails de confirmação por hora (teto de segurança)
const TEMPO_MINIMO_MS = 4000; // formulário enviado rápido demais = robô

export const enviarOpiniao = onCall(
  { enforceAppCheck: process.env.APP_CHECK === '1', maxInstances: 2 },
  async (req) => {
    const d = req.data ?? {};
    const recusa = (msg) => { throw new HttpsError('failed-precondition', msg); };
    const perfilId = String(d.perfilId ?? '');
    const nome = String(d.nome ?? '').trim();
    const email = String(d.email ?? '').trim().toLowerCase();
    const texto = String(d.texto ?? '').trim();
    const nota = Number(d.nota);

    // robôs: campo invisível preenchido ou envio instantâneo → finge sucesso e descarta
    if (d.site || Number(d.ms) < TEMPO_MINIMO_MS) {
      logger.warn('opinião descartada (robô)', { perfilId, ms: d.ms, site: !!d.site });
      return { ok: true };
    }
    if (!perfilId || perfilId.length > 128 || !nome || nome.length > 60 || texto.length > 1000
      || !Number.isInteger(nota) || nota < 1 || nota > 5
      || email.length > 120 || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) recusa('Revisa los datos del formulario.');
    if (DESCARTAVEIS.has(email.split('@')[1])) recusa('Usa un correo personal (no temporal).');

    const pub = await db().doc(`publicados/${perfilId}`).get();
    if (!pub.exists || pub.get('suspenso')) recusa('Esta página no recibe opiniones en este momento.');

    const agoraMs = Date.now();
    const doMesmo = await db().collection('avaliacoesPrivado').where('email', '==', email).get();
    if (doMesmo.docs.some((x) => x.get('perfilId') === perfilId)) recusa('Ya enviaste una opinión sobre este profesional con este correo.');
    const ultimoDia = new Date(agoraMs - 864e5).toISOString();
    if (doMesmo.docs.filter((x) => (x.get('criadoEm') ?? '') >= ultimoDia).length >= LIM_EMAIL_DIA) recusa('Enviaste varias opiniones hoy. Inténtalo mañana.');
    const ultimaHora = new Date(agoraMs - 36e5).toISOString();
    const naHora = await db().collection('avaliacoesPrivado').where('criadoEm', '>=', ultimaHora).count().get();
    if (naHora.data().count >= LIM_GLOBAL_HORA) {
      logger.error('limite global de opiniões por hora atingido');
      recusa('Hay muchas opiniones en este momento. Inténtalo en una hora.');
    }

    const t = new Date(agoraMs).toISOString();
    const ref = db().collection('avaliacoes').doc();
    const b = db().batch();
    b.set(ref, { perfilId, nome, nota, texto, status: 'por_confirmar', criadoEm: t });
    b.set(db().doc(`avaliacoesPrivado/${ref.id}`), { email, token: randomBytes(24).toString('hex'), criadoEm: t, perfilId });
    await b.commit(); // o e-mail de confirmação sai pelo gatilho aoMudarAvaliacao
    return { ok: true };
  },
);

// ---------- acesso do profissional (cadastro assistido) ----------
// O cadastro assistido cria o perfil com um id próprio ("lhy…") e nenhuma conta de login.
// Esta função (só administrador) cria a conta com uid = id do perfil e o e-mail do cadastro,
// gera o link para criar a senha, envia por e-mail e devolve o link (para mandar por WhatsApp).

async function ehModerador(auth) {
  if (!auth) return false;
  if (auth.token?.mod === true) return true;
  const c = await db().doc('config/moderadores').get();
  return (c.get('uids') ?? []).includes(auth.uid);
}

export const enviarAcesso = onCall({ secrets: [SMTP_SENHA], maxInstances: 2 }, async (req) => {
  if (!(await ehModerador(req.auth))) throw new HttpsError('permission-denied', 'Solo administración.');
  const perfilId = String(req.data?.perfilId ?? '');
  if (!perfilId) throw new HttpsError('invalid-argument', 'Falta el perfil.');
  const pr = await db().doc(`profissionais/${perfilId}`).get();
  // e-mail de acesso: o privado do cadastro; se vazio, o de contato da página
  const perfil = await db().doc(`perfis/${perfilId}`).get();
  const emailPr = String(pr.get('email') || perfil.get('contatos.email') || '').trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(emailPr)) throw new HttpsError('failed-precondition', 'El profesional no tiene correo registrado. Agrégalo en Editar > Contacto y guarda antes de enviar el acceso.');
  if (!pr.get('email')) await db().doc(`profissionais/${perfilId}`).set({ email: emailPr }, { merge: true });

  const auth = getAuth();
  let user = await auth.getUser(perfilId).catch(() => null);
  if (user && (user.email ?? '').toLowerCase() !== emailPr) {
    user = await auth.updateUser(perfilId, { email: emailPr });
  }
  if (!user) {
    const outro = await auth.getUserByEmail(emailPr).catch(() => null);
    if (outro) {
      throw new HttpsError('already-exists', `Ya existe otra cuenta con ${emailPr} (creada aparte). Para no perder la página, avisa a soporte técnico antes de seguir.`);
    }
    const { nome } = await nomeDoPerfil(perfilId);
    user = await auth.createUser({ uid: perfilId, email: emailPr, displayName: String(pr.get('nomeCompleto') || nome).slice(0, 80) });
    logger.info('conta criada para perfil assistido', perfilId);
  }

  const bruto = await auth.generatePasswordResetLink(emailPr, { url: `${SITE}/panel/` });
  const u = new URL(bruto);
  const link = `${SITE}/__/auth/action${u.search}${u.search.includes('lang=') ? '' : '&lang=es'}`;
  const { primeiro } = await nomeDoPerfil(perfilId);
  await email(emailPr, 'Crea tu contraseña de LoHagoYo', {
    titulo: 'Tu acceso a LoHagoYo',
    texto: [
      `Hola ${primeiro}:`,
      'Tu página ya está creada. Para entrar a tu panel y editarla cuando quieras, crea tu contraseña con el botón.',
      `Tu usuario es **${emailPr}**.`,
    ],
    botao: { texto: 'Crear mi contraseña', url: link },
    links: [{ texto: 'Entrar a mi panel', url: `${SITE}/panel/` }],
    nota: 'El enlace vence en unas horas. Si vence, en el panel usa "¿Olvidaste tu contraseña?".',
  });
  return { ok: true, email: emailPr, link };
});

// Link do e-mail: confirma a avaliação e ela é PUBLICADA na hora (regra: publicação automática;
// o controle é o bloqueio por avaliações ruins).
export const confirmarAvaliacao = onRequest(async (req, res) => {
  const id = String(req.query.id ?? '');
  const t = String(req.query.t ?? '');
  try {
    const [av, pr] = await Promise.all([db().doc(`avaliacoes/${id}`).get(), db().doc(`avaliacoesPrivado/${id}`).get()]);
    if (!av.exists || !pr.exists || !t || pr.get('token') !== t) return res.redirect(302, `${SITE}/opinion/?estado=invalido`);
    if (av.get('status') === 'por_confirmar') await av.ref.update({ status: 'aprobada' });
    return res.redirect(302, `${SITE}/opinion/?estado=confirmada`);
  } catch (e) {
    logger.error(e);
    return res.redirect(302, `${SITE}/opinion/?estado=erro`);
  }
});

// ---------- conversa privada ----------

export const aoNovaMensagem = onDocumentCreated(
  { document: 'avaliacoes/{id}/mensagens/{msg}', secrets: [SMTP_SENHA] },
  async (ev) => {
    const m = ev.data?.data();
    const av = await db().doc(`avaliacoes/${ev.params.id}`).get();
    if (!m || !av.exists) return;
    const { nome, primeiro } = await nomeDoPerfil(av.get('perfilId'));
    if (m.autor === 'admin') {
      await email(await emailDoProfissional(av.get('perfilId')), 'Nuevo mensaje en tu panel de LoHagoYo',
        {
          titulo: 'Tienes un nuevo mensaje',
          texto: [`Hola ${primeiro}:`, 'Hay un nuevo mensaje sobre una opinión de un cliente:'],
          citacao: m.texto,
          botao: { texto: 'Responder en mi panel', url: `${SITE}/panel/` },
        });
    } else {
      await email(REMETENTE, `Respuesta de ${nome} sobre una opinión`,
        {
          titulo: `Respuesta de ${nome}`,
          texto: [`**${nome}** respondió sobre una opinión:`],
          citacao: m.texto,
          botao: { texto: 'Ver en el panel', url: `${SITE}/panel/admin/` },
        });
    }
  },
);
