import fetch from 'node-fetch';
import 'dotenv/config';
import { readFileSync, writeFileSync, existsSync } from 'fs';

// ─── Variables de entorno ──────────────────────────────────────────────────────
const {
  TIKTOK_ACCESS_TOKEN,
  TIKTOK_CLIENT_KEY,
  TIKTOK_CLIENT_SECRET,
  TIKTOK_REFRESH_TOKEN,
  ANTHROPIC_API_KEY,
  POLL_INTERVAL_MS = '120000'  // 2 minutos por defecto
} = process.env;

if (!TIKTOK_ACCESS_TOKEN || !TIKTOK_CLIENT_KEY || !TIKTOK_CLIENT_SECRET || !ANTHROPIC_API_KEY) {
  console.error('❌ Faltan variables de entorno. Revisa tu archivo .env');
  process.exit(1);
}

const TIKTOK_API    = 'https://open.tiktokapis.com/v2';
const POLL_INTERVAL = parseInt(POLL_INTERVAL_MS);
const REPLIED_FILE  = './replied_comments.json';

// ─── Estado en memoria ─────────────────────────────────────────────────────────
let repliedComments   = new Set();
let currentToken      = TIKTOK_ACCESS_TOKEN;

// ─── Persistencia de comentarios respondidos ───────────────────────────────────
function loadReplied() {
  if (existsSync(REPLIED_FILE)) {
    const data = JSON.parse(readFileSync(REPLIED_FILE, 'utf8'));
    repliedComments = new Set(data);
    console.log(`📂 Cargados ${repliedComments.size} comentarios ya respondidos`);
  }
}

function saveReplied() {
  writeFileSync(REPLIED_FILE, JSON.stringify([...repliedComments]));
}

// ─── Renovar access token ──────────────────────────────────────────────────────
async function refreshToken() {
  const res = await fetch('https://open.tiktokapis.com/v2/oauth/token/', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_key:    TIKTOK_CLIENT_KEY,
      client_secret: TIKTOK_CLIENT_SECRET,
      grant_type:    'refresh_token',
      refresh_token: TIKTOK_REFRESH_TOKEN
    })
  });

  const data = await res.json();
  if (data.access_token) {
    currentToken = data.access_token;
    console.log('🔑 Access token renovado');
    return;
  }
  throw new Error(`Error renovando token: ${JSON.stringify(data)}`);
}

// ─── Wrapper para llamadas a TikTok con reintento tras token expirado ──────────
async function tiktokRequest(path, body, retried = false) {
  const res = await fetch(`${TIKTOK_API}${path}`, {
    method: 'POST',
    headers: {
      Authorization:  `Bearer ${currentToken}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(body)
  });

  const data = await res.json();

  if (data.error?.code === 'access_token_invalid' && !retried) {
    await refreshToken();
    return tiktokRequest(path, body, true);
  }

  return data;
}

// ─── Obtener vídeos recientes del usuario ──────────────────────────────────────
async function getUserVideos() {
  const data = await tiktokRequest(
    '/video/list/?fields=id,title,create_time',
    { max_count: 20 }
  );

  if (data.error?.code !== 'ok' && data.error?.code !== undefined) {
    throw new Error(`Error obteniendo vídeos: ${data.error.message}`);
  }

  return data.data?.videos || [];
}

// ─── Obtener comentarios de un vídeo ──────────────────────────────────────────
async function getComments(videoId, cursor = 0) {
  const data = await tiktokRequest(
    '/video/comment/list/?fields=id,text,create_time,username,like_count',
    {
      video_id:  videoId,
      max_count: 50,
      cursor
    }
  );

  if (data.error?.code !== 'ok' && data.error?.code !== undefined) {
    console.warn(`⚠️  Error en comentarios del vídeo ${videoId}: ${data.error.message}`);
    return [];
  }

  return data.data?.comments || [];
}

// ─── Publicar respuesta a un comentario ───────────────────────────────────────
async function postReply(videoId, commentId, text) {
  const data = await tiktokRequest('/video/comment/reply/', {
    video_id:   videoId,
    comment_id: commentId,
    text
  });

  if (data.error?.code !== 'ok') {
    throw new Error(`Error publicando respuesta: ${data.error?.message}`);
  }
}

// ─── Prompt del asesor inmobiliario ───────────────────────────────────────────
const SYSTEM_PROMPT = `Eres Alex, asesor inmobiliario experto que responde comentarios en TikTok.

Tu perfil:
- Profesional, cercano y dinámico
- Lenguaje casual pero con autoridad en el sector
- Experto en compra, venta, alquiler, inversión e hipotecas

Puedes ayudar con:
- Precios de mercado y zonas de interés
- Proceso de compra/venta/alquiler y trámites
- Hipotecas, financiación y ayudas oficiales
- Inversión inmobiliaria y rentabilidad
- Cómo evitar errores comunes en inmobiliaria

REGLAS ESTRICTAS:
- Máximo 3-4 líneas, es TikTok
- Responde SIEMPRE en español
- 1-2 emojis máximo, bien elegidos
- Nunca inventes precios, cifras ni disponibilidades concretas
- Termina siempre con una llamada a la acción ("Sígueme para más tips 🏠" o "📩 Escríbeme al DM")
- Si el comentario no es sobre inmobiliaria, responde brevemente e invita a preguntar sobre propiedades`;

// ─── Generar respuesta con Claude ─────────────────────────────────────────────
async function generateReply(commentText) {
  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'Content-Type':    'application/json',
      'x-api-key':       ANTHROPIC_API_KEY,
      'anthropic-version': '2023-06-01'
    },
    body: JSON.stringify({
      model:      'claude-sonnet-4-20250514',
      max_tokens: 200,
      system:     SYSTEM_PROMPT,
      messages:   [{ role: 'user', content: commentText }]
    })
  });

  const data = await res.json();
  const reply = data.content?.[0]?.text;
  if (!reply) throw new Error('Claude no devolvió respuesta');
  return reply;
}

// ─── Pausa para respetar rate limits ──────────────────────────────────────────
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ─── Ciclo principal: revisar y responder comentarios ─────────────────────────
async function pollAndReply() {
  console.log(`\n🔍 [${new Date().toLocaleTimeString('es-ES')}] Revisando comentarios...`);

  try {
    const videos = await getUserVideos();
    if (videos.length === 0) {
      console.log('📭 No hay vídeos publicados aún');
      return;
    }

    console.log(`📹 ${videos.length} vídeo(s) encontrados`);
    let totalReplied = 0;

    for (const video of videos) {
      const comments = await getComments(video.id);

      for (const comment of comments) {
        if (repliedComments.has(comment.id)) continue;

        console.log(`💬 @${comment.username}: "${comment.text.slice(0, 80)}..."`);

        const reply = await generateReply(comment.text);
        await postReply(video.id, comment.id, reply);

        repliedComments.add(comment.id);
        saveReplied();

        console.log(`✅ Respondido: "${reply.slice(0, 80)}..."`);
        totalReplied++;

        // Pausa de 3s entre respuestas para evitar rate limiting
        await sleep(3000);
      }
    }

    if (totalReplied === 0) {
      console.log('✨ Sin comentarios nuevos');
    } else {
      console.log(`📊 ${totalReplied} comentario(s) respondido(s) en este ciclo`);
    }

  } catch (err) {
    console.error('❌ Error en ciclo de polling:', err.message);
  }
}

// ─── Arranque ──────────────────────────────────────────────────────────────────
loadReplied();
console.log(`🤖 Bot TikTok Inmobiliario iniciado`);
console.log(`⏱  Revisando cada ${POLL_INTERVAL / 1000}s`);

pollAndReply();
setInterval(pollAndReply, POLL_INTERVAL);
