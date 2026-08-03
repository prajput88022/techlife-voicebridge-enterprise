'use strict';
/**
 * Updated AI Client
 * Reads vendor preferences from tenant configuration instead of .env
 */
const axios = require('axios');
const db = require('./couch');
const cache = require('../core/cache');
const { createLogger } = require('../core/logger');
const log = createLogger('ai');

// Language names (same as before)
const LANG_NAMES = {
  en:'English',es:'Spanish',hi:'Hindi',fr:'French',ar:'Arabic',
  zh:'Chinese',de:'German',pt:'Portuguese',ru:'Russian',ja:'Japanese',
  ko:'Korean',it:'Italian',tr:'Turkish',nl:'Dutch',pl:'Polish',
  uk:'Ukrainian',vi:'Vietnamese',th:'Thai',id:'Indonesian',sw:'Swahili',
  bn:'Bengali',ur:'Urdu',ta:'Tamil',te:'Telugu',mr:'Marathi',
};

const AZURE_VOICES = {
  en:'en-US-JennyNeural', es:'es-ES-ElviraNeural', hi:'hi-IN-SwaraNeural',
  fr:'fr-FR-DeniseNeural', ar:'ar-SA-ZariyahNeural', de:'de-DE-KatjaNeural',
  zh:'zh-CN-XiaoxiaoNeural', pt:'pt-BR-FranciscaNeural', ru:'ru-RU-SvetlanaNeural',
  ja:'ja-JP-NanamiNeural', ko:'ko-KR-SunHiNeural', it:'it-IT-ElsaNeural',
};

/**
 * Get tenant vendor configuration from database
 */
async function getTenantVendorConfig(tenantId) {
  const cacheKey = `vendor_config:${tenantId}`;
  if (cache.has(cacheKey)) {
    return cache.get(cacheKey);
  }
  
  try {
    const config = await db.get(db.tdb(tenantId, 'config'), 'main_config');
    if (config) {
      cache.set(cacheKey, config, 3600000); // 1 hour
      return config;
    }
  } catch (e) {
    log.warn('Failed to get vendor config: %s', e.message);
  }
  
  return null;
}

/**
 * Get preferred vendor for a type
 */
async function getPreferredVendor(tenantId, vendorType) {
  const config = await getTenantVendorConfig(tenantId);
  if (!config?.vendors?.[vendorType]) {
    return getDefaultVendor(vendorType);
  }
  return config.vendors[vendorType].preferred;
}

function getDefaultVendor(type) {
  const defaults = {
    llm: 'claude_sonnet',
    tts: 'azure',
    asr: 'whisper',
    translation: 'deepl',
  };
  return defaults[type];
}

// Language detection (same as before)
async function detectLanguage(text) {
  if (/[\u0900-\u097F]/.test(text)) return { lang:'hi', confidence:0.9 };
  if (/[\u0600-\u06FF]/.test(text)) return { lang:'ar', confidence:0.9 };
  if (/[\u4E00-\u9FFF]/.test(text)) return { lang:'zh', confidence:0.9 };
  if (/[\u3040-\u30FF]/.test(text)) return { lang:'ja', confidence:0.9 };
  if (/[\uAC00-\uD7AF]/.test(text)) return { lang:'ko', confidence:0.9 };
  if (/[\u0400-\u04FF]/.test(text)) return { lang:'ru', confidence:0.9 };
  if (/[\u0980-\u09FF]/.test(text)) return { lang:'bn', confidence:0.9 };
  if (/\b(hola|gracias|necesito|ayuda|pedido|buenos)\b/i.test(text)) return { lang:'es', confidence:0.85 };
  if (/\b(bonjour|merci|besoin|commande|numéro|votre)\b/i.test(text)) return { lang:'fr', confidence:0.85 };
  return { lang: 'en', confidence: 0.6 };
}

// Translation
async function translate(text, sourceLang, targetLang = 'en', vendor = null, tenantId = null) {
  if (!text) return { text, engine: 'none', chars: 0 };
  const src = (sourceLang || 'en').slice(0, 2).toLowerCase();
  const tgt = (targetLang || 'en').slice(0, 2).toLowerCase();
  if (src === tgt) return { text, engine: 'none', chars: 0 };
  
  const chars = text.length;
  
  // Determine vendor from tenant config if not specified
  if (!vendor && tenantId) {
    vendor = await getPreferredVendor(tenantId, 'translation');
  }
  vendor = vendor || getDefaultVendor('translation');
  
  const config = await getTenantVendorConfig(tenantId);
  const vendorConfig = config?.vendors?.translation?.options?.[vendor];
  
  if (vendor === 'deepl' && vendorConfig?.enabled && vendorConfig.api_key) {
    try {
      const isFree = vendorConfig.api_key.endsWith(':fx');
      const url = isFree ? 'https://api-free.deepl.com/v2/translate' : 'https://api.deepl.com/v2/translate';
      const r = await axios.post(url, new URLSearchParams({
        auth_key: vendorConfig.api_key, text,
        source_lang: src.toUpperCase(), target_lang: tgt.toUpperCase(),
      }), { timeout: 6000 });
      const t = r.data.translations?.[0]?.text;
      if (t) return { text: t, engine: 'deepl', chars };
    } catch (e) { log.warn('DeepL: %s', e.message); }
  }
  
  return { text, engine: 'none', chars };
}

// LLM Chat
async function llmChat(messages, systemPrompt, vendor = null, tenantId = null) {
  if (!vendor && tenantId) {
    vendor = await getPreferredVendor(tenantId, 'llm');
  }
  vendor = vendor || getDefaultVendor('llm');
  
  const config = await getTenantVendorConfig(tenantId);
  const vendorConfig = config?.vendors?.llm?.options?.[vendor];
  
  const t0 = Date.now();
  
  if (vendor.startsWith('claude') && vendorConfig?.enabled && vendorConfig.api_key) {
    try {
      const model = vendor === 'claude_haiku' ? 'claude-haiku-4-5-20251001' : 'claude-sonnet-4-20250514';
      const r = await axios.post('https://api.anthropic.com/v1/messages', {
        model, max_tokens: 300, system: systemPrompt, messages: messages.slice(-12),
      }, {
        headers: {
          'x-api-key': vendorConfig.api_key,
          'anthropic-version': '2023-06-01',
          'content-type': 'application/json'
        },
        timeout: 15000
      });
      const text = r.data.content?.[0]?.text || '';
      return {
        text, vendor, tokens_in: r.data.usage?.input_tokens || 0,
        tokens_out: r.data.usage?.output_tokens || 0, ms: Date.now()-t0
      };
    } catch (e) { log.warn('Claude: %s', e.message); }
  }
  
  if ((vendor.startsWith('gpt') || vendor === 'openai') && vendorConfig?.enabled && vendorConfig.api_key) {
    try {
      const model = vendor === 'gpt4o' ? 'gpt-4o' : 'gpt-4o-mini';
      const msgs = [{ role:'system', content: systemPrompt }, ...messages.slice(-10)];
      const r = await axios.post('https://api.openai.com/v1/chat/completions',
        { model, messages: msgs, max_tokens: 300 },
        {
          headers: { Authorization: `Bearer ${vendorConfig.api_key}`, 'Content-Type': 'application/json' },
          timeout: 15000
        });
      const text = r.data.choices?.[0]?.message?.content || '';
      return {
        text, vendor, tokens_in: r.data.usage?.prompt_tokens || 0,
        tokens_out: r.data.usage?.completion_tokens || 0, ms: Date.now()-t0
      };
    } catch (e) { log.warn('OpenAI: %s', e.message); }
  }
  
  return { text: 'I understand your request. Let me assist you right away.', vendor: 'mock', tokens_in: 0, tokens_out: 20, ms: 10 };
}

// TTS
async function synthesize(text, lang = 'en', vendor = null, tenantId = null) {
  if (!text) return null;
  
  if (!vendor && tenantId) {
    vendor = await getPreferredVendor(tenantId, 'tts');
  }
  vendor = vendor || getDefaultVendor('tts');
  
  const langCode = (lang || 'en').slice(0, 2).toLowerCase();
  const config = await getTenantVendorConfig(tenantId);
  const vendorConfig = config?.vendors?.tts?.options?.[vendor];
  
  if (vendor === 'azure' && vendorConfig?.enabled && vendorConfig.api_key) {
    try {
      // Use natural voice if enabled in config
      const useNaturalVoice = config?.vendors?.tts?.natural_voice?.enabled;
      let voice = vendorConfig.voice_id || AZURE_VOICES[langCode] || 'en-US-JennyNeural';
      if (useNaturalVoice && config.vendors.tts.natural_voice.preferred_voices?.[langCode]) {
        voice = config.vendors.tts.natural_voice.preferred_voices[langCode];
      }
      
      const ssml = `<speak version='1.0' xml:lang='${langCode}'><voice name='${voice}'>${text}</voice></speak>`;
      const tok = await axios.post(
        `https://${vendorConfig.region || 'eastus'}.api.cognitive.microsoft.com/sts/v1.0/issueToken`,
        null,
        { headers: { 'Ocp-Apim-Subscription-Key': vendorConfig.api_key }, timeout: 5000 }
      );
      const audio = await axios.post(
        `https://${vendorConfig.region || 'eastus'}.tts.speech.microsoft.com/cognitiveservices/v1`,
        ssml,
        {
          headers: {
            Authorization:`Bearer ${tok.data}`,
            'Content-Type':'application/ssml+xml',
            'X-Microsoft-OutputFormat':'raw-16khz-16bit-mono-pcm'
          },
          responseType: 'arraybuffer',
          timeout: 10000
        });
      return Buffer.from(audio.data);
    } catch (e) { log.warn('Azure TTS: %s', e.message); }
  }
  
  return null;
}

// Call center AI
async function callCenterRespond({ history, callerLang, callId, tenantId, agentName, orderCtx, vendor }) {
  const order = orderCtx ? `\nOrder on file: ${JSON.stringify(orderCtx)}` : '';
  const system = `You are ${agentName||'VoiceBridge AI'} — a professional multilingual call center agent for tenant ${tenantId}.
Caller language: ${LANG_NAMES[callerLang]||callerLang}. Call ID: ${callId}.${order}
Rules: Keep replies SHORT (2-3 sentences). Be warm and professional. Respond in English.
If caller mentions order/billing/tracking, acknowledge you have their account open.`;
  return llmChat(history, system, vendor, tenantId);
}

module.exports = {
  detectLanguage, translate, llmChat, synthesize,
  callCenterRespond, LANG_NAMES, AZURE_VOICES,
  getTenantVendorConfig, getPreferredVendor,
};
