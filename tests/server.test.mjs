import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { createAppServer } from '../server.mjs';

const runningServers = new Set();

async function startServer(options = {}) {
    const server = createAppServer({ allowedOrigins: ['http://localhost:3000'], ...options });
    server.listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    runningServers.add(server);
    return `http://127.0.0.1:${server.address().port}`;
}

afterEach(async () => {
    await Promise.all([...runningServers].map(server => new Promise(resolve => server.close(resolve))));
    runningServers.clear();
});

test('rejects searches when the server key is not configured', async () => {
    const baseUrl = await startServer({ apiKey: '' });
    const response = await fetch(`${baseUrl}/api/search`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ niche: 'dentistas', location: 'Belo Horizonte', solution: 'agendamento' })
    });

    assert.equal(response.status, 503);
    assert.match((await response.json()).error, /chave da API Gemini/);
});

test('serves the static app and public API configuration', async () => {
    const baseUrl = await startServer();
    const [pageResponse, configResponse, healthResponse] = await Promise.all([
        fetch(`${baseUrl}/`),
        fetch(`${baseUrl}/api-config.js`),
        fetch(`${baseUrl}/health`)
    ]);

    assert.equal(pageResponse.status, 200);
    assert.match(await pageResponse.text(), /HS HARDCORE SOFTWARE/);
    assert.equal(configResponse.status, 200);
    assert.match(await configResponse.text(), /HS_API_BASE_URL/);
    assert.deepEqual(await healthResponse.json(), { ok: true, apiConfigured: false });
});

test('rejects non-object JSON bodies', async () => {
    const baseUrl = await startServer({ apiKey: 'test-key' });
    const response = await fetch(`${baseUrl}/api/search`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: 'null'
    });

    assert.equal(response.status, 400);
    assert.match((await response.json()).error, /objeto JSON/);
});

test('validates search fields before calling Gemini', async () => {
    let called = false;
    const baseUrl = await startServer({ apiKey: 'test-key', fetchImpl: async () => { called = true; } });
    const response = await fetch(`${baseUrl}/api/search`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ niche: '', location: 'Belo Horizonte', solution: 'agendamento' })
    });

    assert.equal(response.status, 400);
    assert.equal(called, false);
});

test('returns only search leads tied to grounding sources', async () => {
    let sentApiKey;
    const baseUrl = await startServer({
        apiKey: 'test-key',
        fetchImpl: async (_url, options) => {
            sentApiKey = options.headers['x-goog-api-key'];
            return new Response(JSON.stringify({
                candidates: [{
                    content: { parts: [{ text: JSON.stringify({ leads: [{
                        companyName: 'Clínica Exemplo',
                        segment: 'Odontologia',
                        location: 'Belo Horizonte - MG',
                        phone: 'Não divulgado publicamente',
                        digitalPresence: 'Site institucional',
                        painPoint: 'Não verificada',
                        opportunity: 'Avaliar agendamento online',
                        priority: 'Média',
                        sourceUrls: ['https://example.org/clinic']
                    }] }) }] },
                    groundingMetadata: { groundingChunks: [{ web: { uri: 'https://example.org/clinic', title: 'Clínica Exemplo' } }] }
                }]
            }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
    });
    const response = await fetch(`${baseUrl}/api/search`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ niche: 'dentistas', location: 'Belo Horizonte', solution: 'agendamento' })
    });
    const result = await response.json();

    assert.equal(response.status, 200);
    assert.equal(sentApiKey, 'test-key');
    assert.equal(result.leads.length, 1);
    assert.equal(result.leads[0].sourceUrls[0], 'https://example.org/clinic');
    assert.equal(result.sources[0].title, 'Clínica Exemplo');
});

test('serves the pitch endpoint through the backend key', async () => {
    const baseUrl = await startServer({
        apiKey: 'test-key',
        fetchImpl: async () => new Response(JSON.stringify({
            candidates: [{ content: { parts: [{ text: 'Olá, Clínica Exemplo!' }] } }]
        }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    });
    const response = await fetch(`${baseUrl}/api/pitch`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ lead: {
            companyName: 'Clínica Exemplo',
            segment: 'Odontologia',
            location: 'Belo Horizonte',
            digitalPresence: 'Site institucional',
            painPoint: 'Não verificada',
            opportunity: 'Avaliar agendamento online',
            targetSolution: 'Sistema de agendamento'
        } })
    });

    assert.equal(response.status, 200);
    assert.equal((await response.json()).text, 'Olá, Clínica Exemplo!');
});
