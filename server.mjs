import { createServer } from 'node:http';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { loadEnvFile } from 'node:process';
import { fileURLToPath } from 'node:url';

const ENV_FILE = fileURLToPath(new URL('./.env', import.meta.url));
if (existsSync(ENV_FILE)) loadEnvFile(ENV_FILE);

const GEMINI_ENDPOINT = 'https://generativelanguage.googleapis.com/v1beta/models/gemini-3-flash-preview:generateContent';
const DEFAULT_ALLOWED_ORIGINS = [
    'http://localhost:3000',
    'http://127.0.0.1:3000',
    'https://lobaque29.github.io'
];
const SEARCH_SYSTEM_PROMPT = `Você é um pesquisador de inteligência comercial B2B. Pesquise na web empresas reais que correspondam ao nicho e à região informados. Inclua somente empresas encontradas em resultados de busca e não invente nomes, telefones, endereços, diagnósticos ou URLs. Cada empresa precisa ter ao menos uma URL de fonte retornada pela busca. Se não houver informação pública, use "Não divulgado publicamente". Retorne somente JSON válido no formato {"leads":[{"companyName":"...","segment":"...","location":"...","phone":"...","digitalPresence":"...","painPoint":"...","opportunity":"...","priority":"Alta ou Média","sourceUrls":["https://..."]}]}. Retorne no máximo 6 empresas.`;
const PITCH_SYSTEM_PROMPT = `Escreva uma mensagem curta, respeitosa e verdadeira para contato comercial B2B da HS Hardcore Software. Use somente os fatos recebidos, não invente observações sobre a empresa, use negrito do WhatsApp nos pontos principais, termine com uma pergunta leve e assine HS Hardcore Software | (31) 99759-6719. Máximo de 110 palavras.`;

class HttpError extends Error {
    constructor(statusCode, message) {
        super(message);
        this.statusCode = statusCode;
    }
}

function sendJson(response, statusCode, payload) {
    response.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8' });
    response.end(JSON.stringify(payload));
}

async function readJson(request) {
    const chunks = [];
    let size = 0;
    for await (const chunk of request) {
        size += chunk.length;
        if (size > 16 * 1024) throw new HttpError(413, 'A solicitação excede o tamanho permitido.');
        chunks.push(chunk);
    }

    try {
        return JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
        throw new HttpError(400, 'O corpo da solicitação precisa ser JSON válido.');
    }
}

function requiredText(value, field, maxLength) {
    if (typeof value !== 'string' || !value.trim() || value.trim().length > maxLength) {
        throw new HttpError(400, `O campo ${field} é obrigatório e deve ter até ${maxLength} caracteres.`);
    }
    return value.trim();
}

function extractJson(text) {
    const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
    const object = fenced?.[1] || text.match(/\{[\s\S]*\}/)?.[0];
    if (!object) throw new HttpError(502, 'A resposta da pesquisa veio em formato inválido.');

    try {
        return JSON.parse(object);
    } catch {
        throw new HttpError(502, 'A resposta da pesquisa veio em formato inválido.');
    }
}

function normalizeSources(candidate) {
    const chunks = candidate?.groundingMetadata?.groundingChunks || [];
    const unique = new Map();
    for (const chunk of chunks) {
        const web = chunk?.web;
        if (!web?.uri || !web?.title) continue;
        try {
            const url = new URL(web.uri);
            if (url.protocol === 'https:') unique.set(url.href, { uri: url.href, title: String(web.title).slice(0, 200) });
        } catch {
            continue;
        }
    }
    return [...unique.values()];
}

function normalizeLeads(rawLeads, sources, niche, location, solution) {
    const sourceUrls = new Set(sources.map(source => source.uri));
    return rawLeads
        .filter(lead => lead && typeof lead.companyName === 'string' && Array.isArray(lead.sourceUrls))
        .map(lead => ({
            companyName: lead.companyName.trim().slice(0, 160),
            segment: typeof lead.segment === 'string' ? lead.segment.trim().slice(0, 120) : niche,
            location: typeof lead.location === 'string' ? lead.location.trim().slice(0, 160) : location,
            phone: typeof lead.phone === 'string' ? lead.phone.trim().slice(0, 80) : 'Não divulgado publicamente',
            digitalPresence: typeof lead.digitalPresence === 'string' ? lead.digitalPresence.trim().slice(0, 500) : 'Não verificada nas fontes consultadas',
            painPoint: typeof lead.painPoint === 'string' ? lead.painPoint.trim().slice(0, 500) : 'Não verificada nas fontes consultadas',
            opportunity: typeof lead.opportunity === 'string' ? lead.opportunity.trim().slice(0, 500) : `Avaliar solução: ${solution}`,
            priority: lead.priority === 'Média' ? 'Média' : 'Alta',
            sourceUrls: lead.sourceUrls.filter(url => typeof url === 'string' && sourceUrls.has(url)).slice(0, 3)
        }))
        .filter(lead => lead.companyName && lead.sourceUrls.length > 0)
        .slice(0, 6);
}

function clientAddress(request) {
    return request.headers['x-forwarded-for']?.split(',')[0]?.trim() || request.socket.remoteAddress || 'unknown';
}

export function createAppServer({
    apiKey = process.env.GEMINI_API_KEY || '',
    allowedOrigins = (process.env.ALLOWED_ORIGINS || DEFAULT_ALLOWED_ORIGINS.join(','))
        .split(',').map(origin => origin.trim()).filter(Boolean),
    fetchImpl = fetch,
    rateLimit = 12,
    rateLimitWindowMs = 15 * 60 * 1000,
    now = Date.now
} = {}) {
    const requestCounts = new Map();

    return createServer(async (request, response) => {
        const origin = request.headers.origin;
        if (origin && allowedOrigins.includes(origin)) {
            response.setHeader('Access-Control-Allow-Origin', origin);
            response.setHeader('Vary', 'Origin');
            response.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
            response.setHeader('Access-Control-Allow-Headers', 'Content-Type');
        }

        if (request.method === 'OPTIONS') {
            if (origin && !allowedOrigins.includes(origin)) return sendJson(response, 403, { error: 'Origem não permitida.' });
            response.writeHead(204);
            return response.end();
        }

        const url = new URL(request.url, 'http://localhost');
        if (request.method === 'GET' && ['/', '/index.html', '/api-config.js'].includes(url.pathname)) {
            const fileName = url.pathname === '/api-config.js' ? 'api-config.js' : 'index.html';
            try {
                const contents = await readFile(new URL(`./${fileName}`, import.meta.url));
                const contentType = fileName.endsWith('.js') ? 'text/javascript; charset=utf-8' : 'text/html; charset=utf-8';
                response.writeHead(200, { 'Content-Type': contentType, 'Cache-Control': 'no-cache' });
                return response.end(contents);
            } catch {
                return sendJson(response, 500, { error: 'Não foi possível carregar a interface.' });
            }
        }
        if (request.method === 'GET' && url.pathname === '/health') {
            return sendJson(response, 200, { ok: true, apiConfigured: Boolean(apiKey) });
        }
        if (request.method !== 'POST' || !['/api/search', '/api/pitch'].includes(url.pathname)) {
            return sendJson(response, 404, { error: 'Rota não encontrada.' });
        }
        if (origin && !allowedOrigins.includes(origin)) {
            return sendJson(response, 403, { error: 'Origem não permitida.' });
        }

        const timestamp = now();
        const address = clientAddress(request);
        const current = requestCounts.get(address);
        if (!current || timestamp - current.startedAt >= rateLimitWindowMs) {
            requestCounts.set(address, { startedAt: timestamp, count: 1 });
        } else if (current.count >= rateLimit) {
            return sendJson(response, 429, { error: 'Limite de buscas atingido. Aguarde antes de tentar novamente.' });
        } else {
            current.count += 1;
        }

        try {
            if (!apiKey) throw new HttpError(503, 'O backend ainda não está configurado com a chave da API Gemini.');
            const body = await readJson(request);
            if (!body || typeof body !== 'object' || Array.isArray(body)) {
                throw new HttpError(400, 'O corpo da solicitação precisa ser um objeto JSON.');
            }

            if (url.pathname === '/api/search') {
                const niche = requiredText(body.niche, 'nicho', 120);
                const location = requiredText(body.location, 'localização', 160);
                const solution = requiredText(body.solution, 'solução', 160);
                const prompt = `Pesquise empresas reais do nicho "${niche}" localizadas em "${location}" para avaliar uma possível oferta de "${solution}". Use Google Search. Inclua apenas dados suportados pelas fontes; não infira falhas digitais sem evidência.`;
                const providerResponse = await fetchImpl(GEMINI_ENDPOINT, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
                    body: JSON.stringify({
                        contents: [{ parts: [{ text: prompt }] }],
                        tools: [{ google_search: {} }],
                        systemInstruction: { parts: [{ text: SEARCH_SYSTEM_PROMPT }] }
                    }),
                    signal: AbortSignal.timeout(45000)
                });
                if (!providerResponse.ok) throw new HttpError(502, 'O provedor de busca não conseguiu concluir a pesquisa. Tente novamente mais tarde.');

                const result = await providerResponse.json();
                const candidate = result?.candidates?.[0];
                const sources = normalizeSources(candidate);
                const rawText = (candidate?.content?.parts || []).map(part => part.text || '').join('\n');
                const parsed = extractJson(rawText);
                const leads = normalizeLeads(Array.isArray(parsed.leads) ? parsed.leads : [], sources, niche, location, solution);
                if (!sources.length || !leads.length) {
                    throw new HttpError(502, 'A busca não retornou empresas com fontes verificáveis. Nenhum lead foi criado.');
                }
                return sendJson(response, 200, { leads, sources });
            }

            const lead = body.lead;
            if (!lead || typeof lead !== 'object') throw new HttpError(400, 'Os dados da empresa são obrigatórios.');
            const prompt = [
                `Empresa: ${requiredText(lead.companyName, 'empresa', 160)}`,
                `Segmento: ${requiredText(lead.segment, 'segmento', 120)}`,
                `Localização: ${requiredText(lead.location, 'localização', 160)}`,
                `Presença digital: ${requiredText(lead.digitalPresence, 'presença digital', 500)}`,
                `Dor identificada: ${requiredText(lead.painPoint, 'dor', 500)}`,
                `Oportunidade: ${requiredText(lead.opportunity, 'oportunidade', 500)}`,
                `Solução: ${requiredText(lead.targetSolution, 'solução', 160)}`
            ].join('\n');
            const providerResponse = await fetchImpl(GEMINI_ENDPOINT, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
                body: JSON.stringify({
                    contents: [{ parts: [{ text: prompt }] }],
                    systemInstruction: { parts: [{ text: PITCH_SYSTEM_PROMPT }] }
                }),
                signal: AbortSignal.timeout(45000)
            });
            if (!providerResponse.ok) throw new HttpError(502, 'O gerador de mensagem está indisponível.');
            const result = await providerResponse.json();
            const text = result?.candidates?.[0]?.content?.parts?.map(part => part.text || '').join('\n').trim();
            if (!text) throw new HttpError(502, 'O gerador não retornou uma mensagem.');
            return sendJson(response, 200, { text });
        } catch (error) {
            const statusCode = error instanceof HttpError ? error.statusCode : 502;
            const message = error instanceof HttpError ? error.message : 'Não foi possível concluir a solicitação ao Gemini.';
            return sendJson(response, statusCode, { error: message });
        }
    });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
    const port = Number(process.env.PORT) || 3000;
    createAppServer().listen(port, '0.0.0.0', () => {
        console.log(`Prospector API listening on port ${port}`);
    });
}