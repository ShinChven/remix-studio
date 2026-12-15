// A stand-in for an OpenAI-compatible AI provider, served on localhost. Tests
// create providers whose API URL points here, so the app runs its real
// generation and assistant code while every "model" answers instantly, for
// free, with fixed output.
//
// Run on its own (for the end-to-end tests): node tests/support/mock-provider.mjs [port]
//
// Chat: the reply echoes the last user message. To make the assistant call a
// tool, put `[[tool:NAME {json args}]]` in the user message; after the tool
// result comes back, the mock answers "Done: NAME".
import http from 'node:http';
import { pathToFileURL } from 'node:url';

/** 64x64 solid PNG, returned as every generated image. */
export const MOCK_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAn0lEQVRoge2SQQkAQRDDqrReznMErIh7hIFCBKSh6cdpoht0A9ArdhfiLtENugHoFbsLcZfoBt0A9IrdhbhLdINuAHrF7kLcJbpBNwC9Ynch7hLdoBuAXrG7EHeJbtANQK/YXYi7RDfoBqBX7C7EXaIbdAPQK3YX4i7RDboB6BW7C3GX6AbdAPSK3YW4S3SDbgB6xe5C3CW6QTcAveIfHhRaMbSCatrOAAAAAElFTkSuQmCC';

export const MOCK_MODELS = ['mock-chat', 'mock-image'];

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function json(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

function textOf(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((part) => part?.text ?? '').join('');
  return '';
}

function chatCompletion(body) {
  const messages = Array.isArray(body.messages) ? body.messages : [];
  const last = messages[messages.length - 1] || {};
  const usage = { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 };
  const base = { id: `chatcmpl-mock-${Date.now()}`, object: 'chat.completion', created: Math.floor(Date.now() / 1000), model: body.model || 'mock-chat', usage };

  if (last.role === 'tool') {
    const call = [...messages].reverse().find((m) => m.role === 'assistant' && m.tool_calls?.length)?.tool_calls?.[0];
    return { ...base, choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: `Done: ${call?.function?.name ?? 'tool'}` } }] };
  }

  const userText = textOf([...messages].reverse().find((m) => m.role === 'user')?.content);
  const toolRequest = userText.match(/\[\[tool:([a-z0-9_]+)\s*(\{.*?\})?\]\]/i);
  if (toolRequest && Array.isArray(body.tools) && body.tools.some((t) => t.function?.name === toolRequest[1])) {
    return {
      ...base,
      choices: [{
        index: 0,
        finish_reason: 'tool_calls',
        message: {
          role: 'assistant',
          content: null,
          tool_calls: [{ id: `call_${Date.now()}`, type: 'function', function: { name: toolRequest[1], arguments: toolRequest[2] || '{}' } }],
        },
      }],
    };
  }

  return { ...base, choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: `Mock reply: ${userText.slice(0, 200)}` } }] };
}

/** The same behaviour as chatCompletion, in the shape of OpenAI's Responses API. */
function responsesReply(body) {
  const input = Array.isArray(body.input) ? body.input : [];
  const last = input[input.length - 1] || {};
  const usage = { input_tokens: 100, output_tokens: 10, total_tokens: 110 };
  const base = { id: `resp_mock_${Date.now()}`, object: 'response', status: 'completed', model: body.model || 'mock-chat', usage };
  const message = (text) => ({ ...base, output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text, annotations: [] }] }] });

  if (last.type === 'function_call_output') {
    const call = [...input].reverse().find((item) => item.type === 'function_call');
    return message(`Done: ${call?.name ?? 'tool'}`);
  }
  const user = [...input].reverse().find((item) => item.role === 'user');
  const userText = textOf(typeof user?.content === 'string' ? user.content : (user?.content || []).map((p) => ({ text: p.text ?? '' })));
  const toolRequest = userText.match(/\[\[tool:([a-z0-9_]+)\s*(\{.*?\})?\]\]/i);
  if (toolRequest && Array.isArray(body.tools) && body.tools.some((t) => t.name === toolRequest[1])) {
    return { ...base, output: [{ type: 'function_call', id: `fc_${Date.now()}`, call_id: `call_${Date.now()}`, name: toolRequest[1], arguments: toolRequest[2] || '{}' }] };
  }
  return message(`Mock reply: ${userText.slice(0, 200)}`);
}

/**
 * Starts the mock on `port` (0 picks a free one). Resolves with its base URL,
 * the requests it received, and a close function.
 */
export async function startMockProvider(port = 0) {
  const requests = [];
  // While set, image requests are recorded but not answered until released.
  let imageHold = null;
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://localhost');
    const raw = await readBody(req);
    const isJson = (req.headers['content-type'] || '').includes('application/json');
    let body = {};
    if (isJson && raw.length) {
      try { body = JSON.parse(raw.toString('utf8')); } catch { body = {}; }
    }

    if (url.pathname === '/__mock/requests') return json(res, 200, requests);
    if (url.pathname === '/__mock/reset') { requests.length = 0; return json(res, 200, { ok: true }); }

    requests.push({ method: req.method, path: url.pathname, authorization: req.headers.authorization || null, body: isJson ? body : null });

    const path = url.pathname.replace(/^\/v1/, '');
    if (req.method === 'GET' && path === '/models') {
      return json(res, 200, { object: 'list', data: MOCK_MODELS.map((id) => ({ id, object: 'model', owned_by: 'mock' })) });
    }
    if (req.method === 'POST' && path === '/chat/completions') return json(res, 200, chatCompletion(body));
    if (req.method === 'POST' && path === '/responses') return json(res, 200, responsesReply(body));
    if (req.method === 'POST' && (path === '/images/generations' || path === '/images/edits')) {
      if (imageHold) await imageHold;
      return json(res, 200, { created: Math.floor(Date.now() / 1000), data: [{ b64_json: MOCK_PNG_BASE64 }] });
    }
    return json(res, 404, { error: { message: `Mock provider has no ${req.method} ${url.pathname}` } });
  });

  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
  const address = server.address();
  return {
    url: `http://127.0.0.1:${address.port}/v1`,
    port: address.port,
    requests,
    holdImages: () => {
      let release;
      imageHold = new Promise((resolve) => { release = resolve; });
      return () => { imageHold = null; release(); };
    },
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const mock = await startMockProvider(Number(process.argv[2] || process.env.MOCK_PROVIDER_PORT || 3199));
  console.log(`Mock provider listening on ${mock.url}`);
}
