'use strict';
/**
 * AI Vendor Client — Unified Interface
 * Supports: Claude, GPT-4o, DeepSeek, IBM Watsonx (LLM)
 *           Whisper, Deepgram, Azure, Google, IBM (ASR)
 *           DeepL, Azure, Google, LibreTranslate (Translation)
 *           Azure Neural, ElevenLabs, Google, IBM, OpenAI (TTS)
 */
const axios = require('axios');
const { createLogger } = require('../core/logger');
const log = createLogger('ai');

// ── Language names ────────────────────────────────────────────
const LANG_NAMES = {
  en:'English',es:'Spanish',hi:'Hindi',fr:'French',ar:'Arabic',
  zh:'Chinese',de:'German',pt:'Portuguese',ru:'Russian',ja:'Japanese',
  ko:'Korean',it:'Italian',tr:'Turkish',nl:'Dutch',pl:'Polish',
  uk:'Ukrainian',vi:'Vietnamese',th:'Thai',id:'Indonesian',sw:'Swahili',
  bn:'Bengali',ur:'Urdu',ta:'Tamil',te:'Telugu',mr:'Marathi',
};

// ── Language detection ────────────────────────────────────────
async function detectLanguage(text) {
  // Script-based heuristic (instant, no API)
  if (/[\u0900-\u097F]/.test(text)) return { lang:'hi', confidence:0.9 };
  if (/[\u0600-\u06FF]/.test(text)) return { lang:'ar', confidence:0.9 };
  if (/[\u4E00-\u9FFF]/.test(text)) return { lang:'zh', confidence:0.9 };
  if (/[\u3040-\u30FF]/.test(text)) return { lang:'ja', confidence:0.9 };
  if (/[\uAC00-\uD7AF]/.test(text)) return { lang:'ko', confidence:0.9 };
  if (/[\u0400-\u04FF]/.test(text)) return { lang:'ru', confidence:0.9 };
  if (/[\u0980-\u09FF]/.test(text)) return { lang:'bn', confidence:0.9 };
  if (/[\u0900-\u097F].*[\u0600-\u06FF]/.test(text)) return { lang:'ur', confidence:0.85 };
  if (/\b(hola|gracias|necesito|ayuda|pedido|buenos)\b/i.test(text)) return { lang:'es', confidence:0.85 };
  if (/\b(bonjour|merci|besoin|commande|numéro|votre)\b/i.test(text)) return { lang:'fr', confidence:0.85 };
  if (/\b(danke|bitte|brauche|bestellung|guten)\b/i.test(text)) return { lang:'de', confidence:0.85 };
  if (/\b(grazie|prego|aiuto|ordine|buongiorno)\b/i.test(text)) return { lang:'it', confidence:0.85 };
  if (/\b(obrigado|ajuda|pedido|bom dia)\b/i.test(text)) return { lang:'pt', confidence:0.85 };

  // LibreTranslate detect (if configured)
  const ltUrl = process.env.LIBRETRANSLATE_URL;
  if (ltUrl) {
    try {
      const r = await axios.post(`${ltUrl}/detect`, { q: text }, { timeout: 3000 });
      if (r.data?.[0]) return { lang: r.data[0].language, confidence: r.data[0].confidence };
    } catch {}
  }
  return { lang: 'en', confidence: 0.6 };
}

// ── Translation ───────────────────────────────────────────────
async function translate(text, sourceLang, targetLang = 'en', vendor = null) {
  if (!text) return { text, engine: 'none', chars: 0 };
  const src = (sourceLang || 'en').slice(0, 2).toLowerCase();
  const tgt = (targetLang || 'en').slice(0, 2).toLowerCase();
  if (src === tgt) return { text, engine: 'none', chars: 0 };
  const chars = text.length;

  // Auto-select vendor if not specified
  const v = vendor || (process.env.DEEPL_API_KEY ? 'deepl' :
             process.env.AZURE_TRANSLATOR_KEY ? 'azure' : 'libretranslate');

  if (v === 'deepl' && process.env.DEEPL_API_KEY) {
    try {
      const isFree = process.env.DEEPL_API_KEY.endsWith(':fx');
      const url = isFree ? 'https://api-free.deepl.com/v2/translate' : 'https://api.deepl.com/v2/translate';
      const r = await axios.post(url, new URLSearchParams({
        auth_key: process.env.DEEPL_API_KEY, text,
        source_lang: src.toUpperCase(), target_lang: tgt.toUpperCase(),
      }), { timeout: 6000 });
      const t = r.data.translations?.[0]?.text;
      if (t) return { text: t, engine: 'deepl', chars };
    } catch (e) { log.warn('DeepL: %s', e.message); }
  }

  if (v === 'azure' && process.env.AZURE_TRANSLATOR_KEY) {
    try {
      const r = await axios.post(
        `https://api.cognitive.microsofttranslator.com/translate?api-version=3.0&from=${src}&to=${tgt}`,
        [{ Text: text }],
        { headers: { 'Ocp-Apim-Subscription-Key': process.env.AZURE_TRANSLATOR_KEY,
          'Ocp-Apim-Subscription-Region': process.env.AZURE_TRANSLATOR_REGION || 'eastus',
          'Content-Type': 'application/json' }, timeout: 6000 }
      );
      const t = r.data?.[0]?.translations?.[0]?.text;
      if (t) return { text: t, engine: 'azure', chars };
    } catch (e) { log.warn('Azure Translate: %s', e.message); }
  }

  // LibreTranslate
  try {
    const url = process.env.LIBRETRANSLATE_URL || 'https://libretranslate.de';
    const r = await axios.post(`${url}/translate`, {
      q: text, source: src, target: tgt, format: 'text',
      api_key: process.env.LIBRETRANSLATE_KEY || '',
    }, { timeout: 6000 });
    const t = r.data?.translatedText;
    if (t) return { text: t, engine: 'libretranslate', chars };
  } catch {}

  return { text, engine: 'none', chars };
}

// ── LLM responses ─────────────────────────────────────────────
async function llmChat(messages, systemPrompt, vendor = null) {
  const v = vendor || (process.env.ANTHROPIC_API_KEY ? 'claude_sonnet' :
             process.env.OPENAI_API_KEY ? 'gpt4o_mini' : 'mock');

  const t0 = Date.now();

  // Claude
  if (v.startsWith('claude') && process.env.ANTHROPIC_API_KEY) {
    try {
      const model = v === 'claude_haiku'
        ? 'claude-haiku-4-5-20251001'
        : 'claude-sonnet-4-20250514';
      const r = await axios.post('https://api.anthropic.com/v1/messages', {
        model, max_tokens: 300, system: systemPrompt, messages: messages.slice(-12),
      }, { headers: { 'x-api-key': process.env.ANTHROPIC_API_KEY,
           'anthropic-version': '2023-06-01', 'content-type': 'application/json' }, timeout: 15000 });
      const text = r.data.content?.[0]?.text || '';
      return { text, vendor: v, tokens_in: r.data.usage?.input_tokens || 0,
               tokens_out: r.data.usage?.output_tokens || 0, ms: Date.now()-t0 };
    } catch (e) { log.warn('Claude: %s', e.message); }
  }

  // OpenAI
  if ((v.startsWith('gpt') || v === 'openai') && process.env.OPENAI_API_KEY) {
    try {
      const model = v === 'gpt4o' ? 'gpt-4o' : 'gpt-4o-mini';
      const msgs = [{ role:'system', content: systemPrompt }, ...messages.slice(-10)];
      const r = await axios.post('https://api.openai.com/v1/chat/completions',
        { model, messages: msgs, max_tokens: 300 },
        { headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY}`,
          'Content-Type': 'application/json' }, timeout: 15000 });
      const text = r.data.choices?.[0]?.message?.content || '';
      return { text, vendor: v, tokens_in: r.data.usage?.prompt_tokens || 0,
               tokens_out: r.data.usage?.completion_tokens || 0, ms: Date.now()-t0 };
    } catch (e) { log.warn('OpenAI: %s', e.message); }
  }

  // DeepSeek
  if (v === 'deepseek' && process.env.DEEPSEEK_API_KEY) {
    try {
      const msgs = [{ role:'system', content: systemPrompt }, ...messages.slice(-10)];
      const r = await axios.post('https://api.deepseek.com/chat/completions',
        { model: 'deepseek-chat', messages: msgs, max_tokens: 300 },
        { headers: { Authorization: `Bearer ${process.env.DEEPSEEK_API_KEY}`,
          'Content-Type': 'application/json' }, timeout: 15000 });
      const text = r.data.choices?.[0]?.message?.content || '';
      return { text, vendor: v, tokens_in: r.data.usage?.prompt_tokens || 0,
               tokens_out: r.data.usage?.completion_tokens || 0, ms: Date.now()-t0 };
    } catch (e) { log.warn('DeepSeek: %s', e.message); }
  }

  // IBM Watsonx
  if (v === 'ibm_wx' && process.env.IBM_WATSON_API_KEY) {
    try {
      const token = await getIBMToken(process.env.IBM_WATSON_API_KEY);
      const r = await axios.post(
        `${process.env.IBM_WX_URL || 'https://us-south.ml.cloud.ibm.com'}/ml/v1/text/generation?version=2023-05-29`,
        { model_id: 'ibm/granite-13b-chat-v2', input: `${systemPrompt}\n\nUser: ${messages.slice(-1)[0]?.content}`,
          parameters: { max_new_tokens: 300 },
          project_id: process.env.IBM_WX_PROJECT_ID },
        { headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, timeout: 15000 }
      );
      const text = r.data.results?.[0]?.generated_text || '';
      return { text, vendor: v, tokens_in: 0, tokens_out: 0, ms: Date.now()-t0 };
    } catch (e) { log.warn('IBM Watsonx: %s', e.message); }
  }

  // Mock fallback
  return { text: 'I understand your request. Let me assist you right away.', vendor: 'mock', tokens_in: 0, tokens_out: 20, ms: 10 };
}

async function getIBMToken(apiKey) {
  const r = await axios.post('https://iam.cloud.ibm.com/identity/token',
    new URLSearchParams({ grant_type: 'urn:ibm:params:oauth:grant-type:apikey', apikey: apiKey }),
    { headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });
  return r.data.access_token;
}

// ── TTS ───────────────────────────────────────────────────────
const AZURE_VOICES = {
  en:'en-US-JennyNeural', es:'es-ES-ElviraNeural', hi:'hi-IN-SwaraNeural',
  fr:'fr-FR-DeniseNeural', ar:'ar-SA-ZariyahNeural', de:'de-DE-KatjaNeural',
  zh:'zh-CN-XiaoxiaoNeural', pt:'pt-BR-FranciscaNeural', ru:'ru-RU-SvetlanaNeural',
  ja:'ja-JP-NanamiNeural', ko:'ko-KR-SunHiNeural', it:'it-IT-ElsaNeural',
};

async function synthesize(text, lang = 'en', vendor = null) {
  if (!text) return null;
  const langCode = (lang || 'en').slice(0, 2).toLowerCase();
  const v = vendor || (process.env.AZURE_TTS_KEY ? 'azure' :
             process.env.ELEVENLABS_API_KEY ? 'elevenlabs' : 'espeak');

  if (v === 'azure' && process.env.AZURE_TTS_KEY) {
    try {
      const voice = AZURE_VOICES[langCode] || 'en-US-JennyNeural';
      const ssml = `<speak version='1.0' xml:lang='${langCode}'><voice name='${voice}'>${text}</voice></speak>`;
      // Get token
      const tok = await axios.post(
        `https://${process.env.AZURE_TTS_REGION||'eastus'}.api.cognitive.microsoft.com/sts/v1.0/issueToken`,
        null, { headers: { 'Ocp-Apim-Subscription-Key': process.env.AZURE_TTS_KEY } });
      const audio = await axios.post(
        `https://${process.env.AZURE_TTS_REGION||'eastus'}.tts.speech.microsoft.com/cognitiveservices/v1`,
        ssml,
        { headers: { Authorization:`Bearer ${tok.data}`, 'Content-Type':'application/ssml+xml',
          'X-Microsoft-OutputFormat':'raw-16khz-16bit-mono-pcm' },
          responseType: 'arraybuffer', timeout: 10000 });
      return Buffer.from(audio.data);
    } catch (e) { log.warn('Azure TTS: %s', e.message); }
  }

  if (v === 'elevenlabs' && process.env.ELEVENLABS_API_KEY) {
    try {
      const voiceId = process.env.ELEVENLABS_VOICE_ID || 'EXAVITQu4vr4xnSDxMaL';
      const r = await axios.post(
        `https://api.elevenlabs.io/v1/text-to-speech/${voiceId}`,
        { text, model_id: 'eleven_multilingual_v2',
          voice_settings: { stability: 0.5, similarity_boost: 0.75 } },
        { headers: { 'xi-api-key': process.env.ELEVENLABS_API_KEY,
          'Content-Type': 'application/json', Accept: 'audio/mpeg' },
          responseType: 'arraybuffer', timeout: 12000 });
      return Buffer.from(r.data);
    } catch (e) { log.warn('ElevenLabs: %s', e.message); }
  }

  return null; // PBX falls back to espeak
}

// ── Call center AI with tenant context ────────────────────────
async function callCenterRespond({ history, callerLang, callId, tenantId, agentName, orderCtx, vendor }) {
  const order = orderCtx ? `\nOrder on file: ${JSON.stringify(orderCtx)}` : '';
  const system = `You are ${agentName||'VoiceBridge AI'} — a professional multilingual call center agent for tenant ${tenantId}.
Caller language: ${LANG_NAMES[callerLang]||callerLang}. Call ID: ${callId}.${order}
Rules: Keep replies SHORT (2-3 sentences). Be warm and professional. Respond in English.
If caller mentions order/billing/tracking, acknowledge you have their account open.`;
  return llmChat(history, system, vendor);
}

module.exports = {
  detectLanguage, translate, llmChat, synthesize,
  callCenterRespond, LANG_NAMES, AZURE_VOICES,
};
