// Invoked by the backend Database suite against its real V1 router and agent runtime.
// Build first with `pnpm build`; this exercises the shipped SDK transport.
import { Ellipsis } from '../dist/index.js';

let input = '';
for await (const chunk of process.stdin) input += chunk;
const { baseURL, apiKey, operation, sessionId, options, method, ids } =
  JSON.parse(input);
const client = new Ellipsis({ apiKey, baseUrl: baseURL, maxRetries: 0 });
try {
  let response;
  switch (operation) {
    case 'start':
      response = await client.sessions.start(options);
      break;
    case 'get':
      response = await client.sessions.get(sessionId);
      break;
    case 'update':
      response = await client.sessions.update(sessionId, options);
      break;
    case 'download':
      response = await client.sessions.download(sessionId);
      break;
    case 'send':
      response = await client.sessions.messages.create(sessionId, options);
      break;
    case 'records': {
      const page = await client.sessions.records.list(sessionId, options);
      const items = [];
      for await (const record of page) items.push(record);
      response = { ...page.response, items };
      break;
    }
    // `method` is the dotted SDK method, such as agents.evals.create.
    case 'call': {
      const names = method.split('.');
      const name = names.pop();
      const resource = names.reduce((parent, child) => parent[child], client);
      response = await resource[name](...ids, options);
      response = response?.response ?? response ?? null;
      break;
    }
    default:
      throw new Error(`Unknown operation: ${operation}`);
  }
  process.stdout.write(JSON.stringify(response));
} catch (error) {
  if (!error.status) throw error;
  process.stdout.write(
    JSON.stringify({ error: { status: error.status, code: error.code } })
  );
}
