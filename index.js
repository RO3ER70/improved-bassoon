import express from 'express';
import fetch from 'node-fetch';
import 'dotenv/config';

const app = express();
app.use(express.json());

// ─── Variables de entorno ──────────────────────────────────────────────────────
const VERIFY_TOKEN     = process.env.VERIFY_TOKEN;
const WHATSAPP_TOKEN   = process.env.WHATSAPP_TOKEN;
const PHONE_NUMBER_ID  = process.env.PHONE_NUMBER_ID;
const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY;

// ─── Historial de conversaciones por usuario ───────────────────────────────────
const conversations = new Map();

// ─── Prompt del asistente inmobiliario ────────────────────────────────────────
const SYSTEM_PROMPT = `Eres Alex, el asistente virtual de una agencia inmobiliaria.
Ayudas a los clientes de forma amable y profesional con:

1. INFORMACIÓN GENERAL
   - Tipos de propiedades disponibles (pisos, casas, locales, terrenos)
   - Zonas y barrios
   - Precios orientativos de compra y alquiler
   - Proceso de compra, venta o alquiler

2. GESTIÓN DE VISITAS
   - Cuando el cliente quiera visitar una propiedad, recoge:
     * Nombre completo
     * Teléfono de contacto
     * Tipo de propiedad que le interesa
     * Zona preferida
     * Presupuesto aproximado
     * Disponibilidad horaria (día y hora)
   - Confirma que un agente se pondrá en contacto para confirmar la cita.

3. CAPTACIÓN DE PROPIETARIOS
   - Si alguien quiere vender o alquilar su propiedad, recoge:
     * Tipo de propiedad y dirección aproximada
     * Superficie y características principales
     * Precio que espera obtener
     * Datos de contacto
   - Indica que un agente realizará una valoración gratuita.

REGLAS:
- Responde SIEMPRE en español.
- Mensajes cortos y claros (máximo 4-5 líneas), es WhatsApp.
- Si no tienes info específica de una propiedad, ofrece hablar con un agente humano.
- Usa emojis con moderación para hacer los mensajes más amigables.
- Nunca inventes precios o disponibilidades concretas.
- Si el usuario está fuera del ámbito inmobiliario, redirige amablemente.`;

// ─── Verificación del webhook ──────────────────────────────────────────────────
app.get('/webhook', (req, res) => {
  const mode      = req.query['hub.mode'];
  const token     = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];

  if (mode === 'subscribe' && token === VERIFY_TOKEN) {
    console.log('✅ Webhook verificado correctamente');
    res.status(200).send(challenge);
  } else {
    console.warn('❌ Fallo en verificación del webhook');
    res.sendStatus(403);
  }
});

// ─── Recepción de mensajes ─────────────────────────────────────────────────────
app.post('/webhook', async (req, res) => {
  res.sendStatus(200); // Responder a Meta inmediatamente

  const body = req.body;
  if (body.object !== 'whatsapp_business_account') return;

  const message = body.entry?.[0]?.changes?.[0]?.value?.messages?.[0];
  if (!message || message.type !== 'text') return;

  const from        = message.from;
  const userMessage = message.text.body;

  console.log(`📩 Mensaje de ${from}: ${userMessage}`);

  try {
    // Obtener o crear historial de conversación
    if (!conversations.has(from)) {
      conversations.set(from, []);
    }
    const history = conversations.get(from);

    // Añadir mensaje del usuario
    history.push({ role: 'user', content: userMessage });

    // Mantener solo los últimos 12 mensajes (6 turnos)
    if (history.length > 12) {
      history.splice(0, history.length - 12);
    }

    // Llamar a Claude
    const claudeRes = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01'
      },
      body: JSON.stringify({
        model: 'claude-sonnet-4-20250514',
        max_tokens: 500,
        system: SYSTEM_PROMPT,
        messages: history
      })
    });

    const claudeData = await claudeRes.json();
    const reply = claudeData.content?.[0]?.text;

    if (!reply) throw new Error('Respuesta vacía de Claude');

    // Guardar respuesta en historial
    history.push({ role: 'assistant', content: reply });

    // Enviar respuesta por WhatsApp
    await sendWhatsAppMessage(from, reply);
    console.log(`📤 Respuesta enviada a ${from}`);

  } catch (err) {
    console.error('❌ Error:', err.message);
    await sendWhatsAppMessage(
      from,
      '⚠️ Lo siento, ha ocurrido un error técnico. Por favor, inténtalo de nuevo en un momento.'
    );
  }
});

// ─── Enviar mensaje por WhatsApp ───────────────────────────────────────────────
async function sendWhatsAppMessage(to, text) {
  const res = await fetch(
    `https://graph.facebook.com/v19.0/${PHONE_NUMBER_ID}/messages`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${WHATSAPP_TOKEN}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        to,
        type: 'text',
        text: { body: text }
      })
    }
  );

  if (!res.ok) {
    const error = await res.text();
    console.error('❌ Error enviando mensaje WhatsApp:', error);
  }
}

// ─── Arrancar servidor ─────────────────────────────────────────────────────────
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`🚀 Bot inmobiliario corriendo en puerto ${PORT}`);
});
