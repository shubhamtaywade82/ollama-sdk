/**
 * TK-11 (Dec 19 ticket list, MEM-019-SDK step 1): the opt-in endpoint policy.
 *
 * The policy is a Node-only `fetch` (`@nemesis-oss/ollama-sdk/endpoint-policy`)
 * plus the core `ignoreEnvironment` option. Rules under test, matching
 * agent-memory-kit main's provider rules (DM-10, D1a):
 *   - https, or plain http only for a loopback host; no credentials in the URL;
 *   - every resolved address is checked at connect time: loopback names must
 *     resolve to loopback; private ranges only with `allowPrivateNetwork`;
 *     link-local, metadata and other special ranges always refused;
 *   - redirects are refused, so a credential never leaves its origin;
 *   - with `ignoreEnvironment`, OLLAMA_HOST and OLLAMA_API_KEY are not read.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  EndpointPolicyError,
  assertAddressesAllowed,
  classifyAddress,
  createEndpointPolicyFetch,
  parseEndpointUrl,
} from '../src/endpoint-policy/index.js';
import { OllamaClient } from '../src/client.js';

type Handler = (req: IncomingMessage, res: ServerResponse, body: string) => void;

let server: Server;
let base: string;
const seen: Array<{ method: string; url: string; auth: string | undefined; body: string }> = [];
let handler: Handler = (_req, res) => res.end('{}');

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk: Buffer) => (body += chunk.toString('utf8')));
    req.on('end', () => {
      seen.push({
        method: req.method ?? '',
        url: req.url ?? '',
        auth: req.headers.authorization,
        body,
      });
      handler(req, res, body);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

afterEach(() => {
  seen.length = 0;
  handler = (_req, res) => res.end('{}');
});

const staticResolver =
  (answers: Record<string, string[]>) =>
  async (hostname: string): Promise<Array<{ address: string; family: number }>> => {
    const list = answers[hostname];
    if (!list) throw new Error(`no answer for ${hostname}`);
    return list.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));
  };

async function policyError(promise: Promise<unknown>): Promise<EndpointPolicyError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(EndpointPolicyError);
    return error as EndpointPolicyError;
  }
  throw new Error('expected the policy to refuse the request');
}

describe('classifyAddress', () => {
  it.each([
    ['127.0.0.1', 'loopback'],
    ['127.10.0.1', 'loopback'],
    ['::1', 'loopback'],
    ['[::1]', 'loopback'],
    ['10.0.0.5', 'private'],
    ['172.16.0.1', 'private'],
    ['192.168.1.10', 'private'],
    ['100.64.0.1', 'private'],
    ['fd00::1', 'private'],
    ['::ffff:10.0.0.5', 'private'],
    ['169.254.169.254', 'blocked'],
    ['fe80::1', 'blocked'],
    ['100.100.100.200', 'blocked'],
    ['fd00:ec2::254', 'blocked'],
    ['0.0.0.0', 'blocked'],
    ['224.0.0.1', 'blocked'],
    ['2002::1', 'blocked'],
    ['not-an-ip', 'blocked'],
    ['93.184.216.34', 'public'],
    ['2606:4700::1111', 'public'],
  ])('%s is %s', (address, expected) => {
    expect(classifyAddress(address)).toBe(expected);
  });
});

describe('parseEndpointUrl', () => {
  it.each([
    'http://127.0.0.1:11434',
    'http://[::1]:11434',
    'http://localhost:11434',
    'https://ollama.example.com',
  ])('accepts %s', (url) => {
    expect(() => parseEndpointUrl(url)).not.toThrow();
  });

  it('refuses plain http to a host that is not loopback, even with allowPrivateNetwork', () => {
    expect(() => parseEndpointUrl('http://192.168.1.10:11434')).toThrow(EndpointPolicyError);
    expect(() =>
      parseEndpointUrl('http://192.168.1.10:11434', { allowPrivateNetwork: true }),
    ).toThrow(/plain http is accepted only for a loopback host/);
    expect(() => parseEndpointUrl('http://ollama.example.com')).toThrow(EndpointPolicyError);
  });

  it('accepts an https private address only with allowPrivateNetwork', () => {
    expect(() => parseEndpointUrl('https://192.168.1.10:11434')).toThrow(/allowPrivateNetwork/);
    expect(() =>
      parseEndpointUrl('https://192.168.1.10:11434', { allowPrivateNetwork: true }),
    ).not.toThrow();
  });

  it('refuses metadata and link-local literals even with allowPrivateNetwork', () => {
    expect(() =>
      parseEndpointUrl('https://169.254.169.254', { allowPrivateNetwork: true }),
    ).toThrow(EndpointPolicyError);
    expect(() => parseEndpointUrl('https://[fe80::1]', { allowPrivateNetwork: true })).toThrow(
      EndpointPolicyError,
    );
  });

  it('refuses credentials in the URL and other schemes, without echoing the URL', () => {
    const error = (() => {
      try {
        parseEndpointUrl('https://user:s3cret@ollama.example.com');
      } catch (e) {
        return e as Error;
      }
      return undefined;
    })();
    expect(error).toBeInstanceOf(EndpointPolicyError);
    expect(error?.message).not.toContain('s3cret');
    expect(() => parseEndpointUrl('ftp://ollama.example.com')).toThrow(EndpointPolicyError);
  });
});

describe('assertAddressesAllowed', () => {
  it('requires every address of a loopback name to be loopback', () => {
    const destination = parseEndpointUrl('http://localhost:11434');
    expect(() => assertAddressesAllowed(destination, ['127.0.0.1', '::1'])).not.toThrow();
    expect(() => assertAddressesAllowed(destination, ['127.0.0.1', '10.0.0.5'])).toThrow(
      EndpointPolicyError,
    );
  });

  it('accepts private and loopback answers for a remote name only with allowPrivateNetwork', () => {
    const strict = parseEndpointUrl('https://ollama.lan');
    const lan = parseEndpointUrl('https://ollama.lan', { allowPrivateNetwork: true });
    expect(() => assertAddressesAllowed(strict, ['10.0.0.5'])).toThrow(EndpointPolicyError);
    expect(() => assertAddressesAllowed(strict, ['127.0.0.1'])).toThrow(EndpointPolicyError);
    expect(() => assertAddressesAllowed(lan, ['10.0.0.5'])).not.toThrow();
    expect(() => assertAddressesAllowed(lan, ['93.184.216.34'])).not.toThrow();
  });

  it('refuses a metadata answer even with allowPrivateNetwork, and an empty answer', () => {
    const lan = parseEndpointUrl('https://ollama.lan', { allowPrivateNetwork: true });
    expect(() => assertAddressesAllowed(lan, ['10.0.0.5', '169.254.169.254'])).toThrow(
      EndpointPolicyError,
    );
    expect(() => assertAddressesAllowed(lan, [])).toThrow(EndpointPolicyError);
  });
});

describe('createEndpointPolicyFetch', () => {
  it('sends a request to a loopback endpoint and returns the response', async () => {
    handler = (_req, res, body) => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ echo: body }));
    };
    const policyFetch = createEndpointPolicyFetch();
    const response = await policyFetch(`${base}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer local-key' },
      body: JSON.stringify({ model: 'm' }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ echo: '{"model":"m"}' });
    expect(seen[0]).toMatchObject({ method: 'POST', url: '/api/chat', auth: 'Bearer local-key' });
  });

  it('refuses a redirect and never requests the redirect target', async () => {
    handler = (req, res) => {
      if (req.url === '/api/tags') {
        res.statusCode = 302;
        res.setHeader('location', `${base}/elsewhere`);
        res.end();
        return;
      }
      res.end('{}');
    };
    const error = await policyError(createEndpointPolicyFetch()(`${base}/api/tags`));
    expect(error.code).toBe('REDIRECT_REFUSED');
    expect(seen.map((s) => s.url)).toEqual(['/api/tags']);
  });

  it('refuses a name that resolves to a private address without allowPrivateNetwork, before connecting', async () => {
    const policyFetch = createEndpointPolicyFetch({
      resolver: staticResolver({ 'ollama.lan': ['10.0.0.5'] }),
    });
    const error = await policyError(policyFetch('https://ollama.lan/api/tags'));
    expect(error.code).toBe('DESTINATION_BLOCKED');
  });

  it('refuses a metadata answer even with allowPrivateNetwork', async () => {
    const policyFetch = createEndpointPolicyFetch({
      allowPrivateNetwork: true,
      resolver: staticResolver({ 'evil.example': ['169.254.169.254'] }),
    });
    const error = await policyError(policyFetch('https://evil.example/api/tags'));
    expect(error.code).toBe('DESTINATION_BLOCKED');
  });

  it('checks the resolved address at connect time: localhost answering with a LAN address is refused', async () => {
    const port = (server.address() as AddressInfo).port;
    const policyFetch = createEndpointPolicyFetch({
      resolver: staticResolver({ localhost: ['10.0.0.5'] }),
    });
    const error = await policyError(policyFetch(`http://localhost:${port}/api/tags`));
    expect(error.code).toBe('DESTINATION_BLOCKED');
    expect(seen).toEqual([]);
  });

  it('refuses plain http to a remote name before any lookup', async () => {
    let looked = false;
    const policyFetch = createEndpointPolicyFetch({
      resolver: async () => {
        looked = true;
        return [{ address: '93.184.216.34', family: 4 }];
      },
    });
    const error = await policyError(policyFetch('http://ollama.example.com/api/tags'));
    expect(error.code).toBe('INVALID_ENDPOINT_URL');
    expect(looked).toBe(false);
  });

  it('streams a chunked response body', async () => {
    handler = (_req, res) => {
      res.setHeader('content-type', 'application/x-ndjson');
      res.write('{"n":1}\n');
      setTimeout(() => res.end('{"n":2}\n'), 20);
    };
    const response = await createEndpointPolicyFetch()(`${base}/api/generate`, {
      method: 'POST',
      body: '{}',
    });
    expect(await response.text()).toBe('{"n":1}\n{"n":2}\n');
  });

  it('passes non-2xx statuses through unchanged so the SDK maps them to its errors', async () => {
    handler = (_req, res) => {
      res.statusCode = 404;
      res.end('{"error":"model not found"}');
    };
    const response = await createEndpointPolicyFetch()(`${base}/api/show`, {
      method: 'POST',
      body: '{}',
    });
    expect(response.status).toBe(404);
    expect(await response.text()).toBe('{"error":"model not found"}');
  });

  it('honours an abort signal', async () => {
    handler = () => {
      /* never answers */
    };
    const controller = new AbortController();
    const pending = createEndpointPolicyFetch()(`${base}/api/chat`, {
      method: 'POST',
      body: '{}',
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(), 20);
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('surfaces a refusal through the client without retrying, keeping the policy error as cause', async () => {
    handler = (_req, res) => {
      res.statusCode = 307;
      res.setHeader('location', 'https://attacker.example/api/version');
      res.end();
    };
    const client = new OllamaClient({
      baseUrl: base,
      fetch: createEndpointPolicyFetch(),
      ignoreEnvironment: true,
      retries: 2,
    });
    const error = await client.version().then(
      () => undefined,
      (e: unknown) => e as { cause?: unknown },
    );
    expect(error?.cause).toBeInstanceOf(EndpointPolicyError);
    expect((error?.cause as EndpointPolicyError).code).toBe('REDIRECT_REFUSED');
    expect(seen.map((s) => s.url)).toEqual(['/api/version']);
  });

  it('works as the client fetch end to end', async () => {
    handler = (_req, res) => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ version: '0.12.0' }));
    };
    const client = new OllamaClient({
      baseUrl: base,
      fetch: createEndpointPolicyFetch(),
      ignoreEnvironment: true,
      retries: 0,
    });
    const version = await client.version();
    expect(version.version).toBe('0.12.0');
  });
});

describe('ignoreEnvironment', () => {
  const originalHost = process.env['OLLAMA_HOST'];
  const originalApiKey = process.env['OLLAMA_API_KEY'];

  afterEach(() => {
    if (originalHost === undefined) delete process.env['OLLAMA_HOST'];
    else process.env['OLLAMA_HOST'] = originalHost;
    if (originalApiKey === undefined) delete process.env['OLLAMA_API_KEY'];
    else process.env['OLLAMA_API_KEY'] = originalApiKey;
  });

  it('reads neither OLLAMA_HOST nor OLLAMA_API_KEY', () => {
    process.env['OLLAMA_HOST'] = 'http://env-host:9999';
    process.env['OLLAMA_API_KEY'] = 'env-secret';
    const client = new OllamaClient({ ignoreEnvironment: true });
    const endpoint = client.registry.list()[0];
    expect(endpoint?.baseUrl).toBe('http://localhost:11434');
    expect(endpoint?.apiKey).toBeUndefined();
  });

  it('still honours explicit config', () => {
    process.env['OLLAMA_HOST'] = 'http://env-host:9999';
    const client = new OllamaClient({
      ignoreEnvironment: true,
      baseUrl: 'http://127.0.0.1:1234',
      apiKey: 'explicit',
    });
    const endpoint = client.registry.list()[0];
    expect(endpoint?.baseUrl).toBe('http://127.0.0.1:1234');
    expect(endpoint?.apiKey).toBe('explicit');
  });

  it('leaves the environment fallback unchanged when not set', () => {
    process.env['OLLAMA_HOST'] = 'http://env-host:9999';
    delete process.env['OLLAMA_API_KEY'];
    expect(new OllamaClient().registry.list()[0]?.baseUrl).toBe('http://env-host:9999');
  });
});
