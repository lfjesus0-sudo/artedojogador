const express = require('express');
const cors = require('cors');
const multer = require('multer');
const { createClient } = require('@supabase/supabase-js');
const OpenAI = require('openai');
const fetch = (...args) => import('node-fetch').then(({default: f}) => f(...args));

const app = express();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } });

app.use(cors());
app.use(express.json({ limit: '20mb' }));

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_KEY
);

const openai = new OpenAI({ apiKey: process.env.OPENAI_KEY });

// ── Auth middleware ──────────────────────────────────────────
async function auth(req, res, next) {
  const token = (req.headers.authorization || '').replace('Bearer ', '');
  if (!token) return res.status(401).json({ error: 'Não autenticado' });
  const { data, error } = await supabase.auth.getUser(token);
  if (error || !data.user) return res.status(401).json({ error: 'Token inválido' });
  req.user = data.user;
  next();
}

// ── GET /credits ─────────────────────────────────────────────
app.get('/credits', auth, async (req, res) => {
  const { data, error } = await supabase
    .from('credits')
    .select('balance')
    .eq('user_id', req.user.id)
    .single();
  if (error) return res.json({ balance: 0 });
  res.json({ balance: data.balance });
});

// ── POST /generate ────────────────────────────────────────────
app.post('/generate', auth, upload.single('foto'), async (req, res) => {
  try {
    // Check credits
    const { data: creditData, error: creditError } = await supabase
      .from('credits')
      .select('balance')
      .eq('user_id', req.user.id)
      .single();

    const balance = creditData?.balance || 0;
    if (balance < 5) {
      return res.status(402).json({ error: 'Créditos insuficientes. Compre mais créditos para continuar.' });
    }

    const { jogador, posicao, numero, mandante, visitante, data, horario, estadio, competicao, tipo, placar_mandante, placar_visitante, estilo } = req.body;

    // Build prompt using GPT-4o vision
    const base64Image = req.file.buffer.toString('base64');
    const mimeType = req.file.mimetype;

    const gptResponse = await openai.chat.completions.create({
      model: 'gpt-4o',
      messages: [{
        role: 'user',
        content: [
          {
            type: 'text',
            text: `Look at this soccer player photo and create a detailed DALL-E 3 prompt for a professional sports poster.
Player: ${jogador}, position: ${posicao}${numero ? ', jersey #' + numero : ''}.
Match: ${mandante} vs ${visitante}${tipo === 'Resultado Final' ? ', final score: ' + mandante + ' ' + placar_mandante + ' x ' + placar_visitante + ' ' + visitante : ''}.
Date: ${data} at ${horario}, stadium: ${estadio}${competicao ? ', competition: ' + competicao : ''}.
Style: ${estilo}.
Include the player's visual characteristics from the photo. Include text overlays for player name, match info, date and stadium.
Return ONLY the image generation prompt, nothing else.`
          },
          {
            type: 'image_url',
            image_url: { url: `data:${mimeType};base64,${base64Image}` }
          }
        ]
      }],
      max_tokens: 600
    });

    const imagePrompt = gptResponse.choices[0].message.content;

    // Generate image with DALL-E 3
    const imageResponse = await openai.images.generate({
      model: 'dall-e-3',
      prompt: imagePrompt,
      n: 1,
      size: '1024x1792',
      quality: 'standard'
    });

    const imageUrl = imageResponse.data[0].url;

    // Download image and upload to Supabase Storage
    const imgFetch = await fetch(imageUrl);
    const imgBuffer = await imgFetch.arrayBuffer();
    const fileName = `${req.user.id}/${Date.now()}.png`;

    const { error: uploadError } = await supabase.storage
      .from('artes')
      .upload(fileName, Buffer.from(imgBuffer), { contentType: 'image/png' });

    if (uploadError) throw new Error('Erro ao salvar imagem: ' + uploadError.message);

    const { data: publicUrl } = supabase.storage.from('artes').getPublicUrl(fileName);

    // Deduct 5 credits
    await supabase
      .from('credits')
      .update({ balance: balance - 5 })
      .eq('user_id', req.user.id);

    // Save to history
    await supabase.from('history').insert({
      user_id: req.user.id,
      image_url: publicUrl.publicUrl,
      jogador,
      mandante,
      visitante,
      data_jogo: data
    });

    res.json({ imageUrl: publicUrl.publicUrl, newBalance: balance - 5 });

  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message || 'Erro ao gerar arte' });
  }
});

// ── GET /webhook/mercadopago (verificação do MP) ────────────────
app.get('/webhook/mercadopago', (req, res) => res.sendStatus(200));

// ── POST /webhook/mercadopago ─────────────────────────────────
app.post('/webhook/mercadopago', async (req, res) => {
  try {
    const { type, data } = req.body;
    if (type !== 'payment') return res.sendStatus(200);

    const mpRes = await fetch(`https://api.mercadopago.com/v1/payments/${data.id}`, {
      headers: { Authorization: `Bearer ${process.env.MP_ACCESS_TOKEN}` }
    });
    const payment = await mpRes.json();

    if (payment.status !== 'approved') return res.sendStatus(200);

    const userId = payment.metadata?.user_id;
    const credits = parseInt(payment.metadata?.credits || '0');

    if (!userId || !credits) return res.sendStatus(200);

    // Add credits
    const { data: existing } = await supabase
      .from('credits')
      .select('balance')
      .eq('user_id', userId)
      .single();

    if (existing) {
      await supabase
        .from('credits')
        .update({ balance: existing.balance + credits })
        .eq('user_id', userId);
    } else {
      await supabase
        .from('credits')
        .insert({ user_id: userId, balance: credits });
    }

    res.sendStatus(200);
  } catch (err) {
    console.error(err);
    res.sendStatus(500);
  }
});

// ── GET /history ──────────────────────────────────────────────
app.get('/history', auth, async (req, res) => {
  const { data, error } = await supabase
    .from('history')
    .select('*')
    .eq('user_id', req.user.id)
    .order('created_at', { ascending: false })
    .limit(20);
  if (error) return res.status(500).json({ error: error.message });
  res.json(data);
});

// ── GET / (health check) ────────────────────────────────────
app.get('/', (req, res) => res.json({ status: 'ok', service: 'Arte do Jogador API' }));

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Servidor rodando na porta ${PORT}`));
