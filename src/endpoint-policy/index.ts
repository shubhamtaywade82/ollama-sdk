/**
 * Endpoint policy (TK-11, MEM-019-SDK step 1): an opt-in, Node-only `fetch`
 * that holds every Ollama request to the provider rules agent-memory-kit
 * enforces today (DM-10, with D1a: same-machine Ollama by default, LAN only
 * on an explicit opt-in).
 *
 * - The URL is https, or plain http only for a loopback host
 *   (`localhost`, `*.localhost`, 127.0.0.0/8, ::1). It carries no
 *   credentials.
 * - Every address a hostname resolves to is checked when the socket
 *   connects (the `lookup` hook of `node:http`), so a DNS answer cannot point
 *   the request at a range it is not allowed to reach, and a rebinding answer
 *   has no gap between check and connect. One refused address refuses the
 *   destination.
 * - A loopback name must resolve only to loopback. A remote name must
 *   resolve only to public addresses, unless `allowPrivateNetwork` is set,
 *   which also admits RFC 1918, CGNAT, ULA and loopback answers. Link-local,
 *   cloud metadata and other special-purpose ranges are always refused.
 * - Redirects are never followed: a 3xx answer fails with
 *   `REDIRECT_REFUSED`, so a credential only reaches the origin it was sent to.
 * - Error messages never repeat the URL, headers, body or credential.
 *
 * Use it as the client's `fetch`, together with `ignoreEnvironment: true` so
 * `OLLAMA_HOST` and `OLLAMA_API_KEY` cannot choose the destination:
 *
 *     new OllamaClient({ baseUrl, apiKey, ignoreEnvironment: true,
 *       fetch: createEndpointPolicyFetch({ allowPrivateNetwork: false }) });
 *
 * This entry point imports `node:http`; it is never imported from the main
 * bundle, which stays Edge/browser-safe (same arrangement as `./testing`).
 * The address classification is ported from agent-memory-kit
 * `src/providers/secure-http.ts` so both packages apply one rule.
 */

import { BlockList, isIP } from 'node:net';
import { lookup as dnsLookup } from 'node:dns/promises';
import type { LookupAddress } from 'node:dns';
import {
  request as httpRequest,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type RequestOptions,
} from 'node:http';
import { request as httpsRequest } from 'node:https';
import { Readable } from 'node:stream';
import type { ReadableStream as NodeWebReadableStream } from 'node:stream/web';

export type AddressClass = 'public' | 'loopback' | 'private' | 'blocked';

export type EndpointPolicyErrorCode =
  'INVALID_ENDPOINT_URL' | 'DESTINATION_BLOCKED' | 'REDIRECT_REFUSED';

/** A request the endpoint policy refused. `code` says which rule refused it. */
export class EndpointPolicyError extends Error {
  readonly code: EndpointPolicyErrorCode;
  readonly status: number | undefined;

  constructor(code: EndpointPolicyErrorCode, message: string, status?: number) {
    super(message);
    this.name = 'EndpointPolicyError';
    this.code = code;
    this.status = status;
  }
}

/** Resolves a hostname to every address it has. Tests pass a stub; production uses system DNS. */
export type EndpointResolver = (
  hostname: string,
) => Promise<Array<{ address: string; family: number }>>;

export interface EndpointPolicyOptions {
  /**
   * Trusted local deployment: accept RFC 1918, CGNAT (100.64.0.0/10), ULA
   * (fc00::/7) and loopback answers for a remote name, over https. Off by
   * default. Link-local and metadata addresses stay refused.
   */
  readonly allowPrivateNetwork?: boolean;
  /** Replaces system DNS. Its answers go through the same checks. */
  readonly resolver?: EndpointResolver;
}

/** A validated destination: where a request may connect, and under which address rule. */
export interface EndpointDestination {
  readonly origin: string;
  readonly protocol: 'http:' | 'https:';
  readonly hostname: string;
  readonly port: number;
  /** The host is a loopback literal or a localhost name: every resolved address must be loopback. */
  readonly loopback: boolean;
  readonly allowPrivateNetwork: boolean;
}

// Refused even inside ranges a trusted local deployment may use.
const METADATA = new BlockList();
METADATA.addAddress('100.100.100.200', 'ipv4'); // Alibaba Cloud metadata, inside 100.64.0.0/10
METADATA.addAddress('fd00:ec2::254', 'ipv6'); // AWS IPv6 metadata, inside fc00::/7

const LOOPBACK = new BlockList();
LOOPBACK.addSubnet('127.0.0.0', 8, 'ipv4');
LOOPBACK.addAddress('::1', 'ipv6');

const PRIVATE = new BlockList();
PRIVATE.addSubnet('10.0.0.0', 8, 'ipv4');
PRIVATE.addSubnet('172.16.0.0', 12, 'ipv4');
PRIVATE.addSubnet('192.168.0.0', 16, 'ipv4');
PRIVATE.addSubnet('100.64.0.0', 10, 'ipv4');
PRIVATE.addSubnet('fc00::', 7, 'ipv6');

const BLOCKED = new BlockList();
for (const [network, prefix] of [
  ['0.0.0.0', 8],
  ['169.254.0.0', 16],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const) {
  BLOCKED.addSubnet(network, prefix, 'ipv4');
}
for (const [network, prefix] of [
  ['::', 96], // unspecified and IPv4-compatible
  ['fe80::', 10],
  ['ff00::', 8],
  ['64:ff9b::', 96],
  ['64:ff9b:1::', 48],
  ['100::', 64],
  ['2001::', 32], // Teredo
  ['2001:db8::', 32],
  ['2002::', 16], // 6to4 can carry any IPv4 address
] as const) {
  BLOCKED.addSubnet(network, prefix, 'ipv6');
}

/** Expands a valid IPv6 address to its eight 16-bit groups. */
function ipv6Groups(address: string): number[] {
  const text = address.replace(
    /(\d+)\.(\d+)\.(\d+)\.(\d+)$/,
    (_match, a: string, b: string, c: string, d: string) =>
      `${((Number(a) << 8) | Number(b)).toString(16)}:${((Number(c) << 8) | Number(d)).toString(16)}`,
  );
  const [head = '', tail] = text.split('::');
  const parse = (part: string): number[] =>
    part ? part.split(':').map((group) => Number.parseInt(group, 16)) : [];
  const left = parse(head);
  const right = tail === undefined ? [] : parse(tail);
  return [...left, ...new Array<number>(8 - left.length - right.length).fill(0), ...right];
}

/** Classifies one IP address. Anything that is not a valid address is `blocked`. */
export function classifyAddress(raw: string): AddressClass {
  const address = raw.replace(/^\[|\]$/g, '').replace(/%.*$/, '');
  const family = isIP(address);
  if (family === 0) return 'blocked';
  if (family === 6) {
    const groups = ipv6Groups(address);
    // IPv4-mapped (::ffff:a.b.c.d) is classified as the IPv4 address it carries.
    if (groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff) {
      const high = groups[6] ?? 0;
      const low = groups[7] ?? 0;
      return classifyAddress(`${high >> 8}.${high & 0xff}.${low >> 8}.${low & 0xff}`);
    }
  }
  const type = family === 4 ? 'ipv4' : 'ipv6';
  if (METADATA.check(address, type)) return 'blocked';
  if (LOOPBACK.check(address, type)) return 'loopback';
  if (BLOCKED.check(address, type)) return 'blocked';
  if (PRIVATE.check(address, type)) return 'private';
  return 'public';
}

function isLoopbackName(hostname: string): boolean {
  return hostname === 'localhost' || hostname.endsWith('.localhost');
}

function invalid(message: string): EndpointPolicyError {
  return new EndpointPolicyError('INVALID_ENDPOINT_URL', `Endpoint URL ${message}`);
}

/**
 * Validates an endpoint URL against the scheme and literal-address rules.
 * Messages never repeat the URL, which may hold a mistyped secret.
 */
export function parseEndpointUrl(
  raw: string,
  options: { allowPrivateNetwork?: boolean | undefined } = {},
): EndpointDestination {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw invalid('is not a valid absolute URL');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw invalid('must use https');
  if (url.username || url.password) {
    throw invalid('must not contain credentials; pass the key as apiKey instead');
  }
  const hostname = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const literalClass = isIP(hostname) !== 0 ? classifyAddress(hostname) : undefined;
  const loopback = literalClass ? literalClass === 'loopback' : isLoopbackName(hostname);
  if (url.protocol === 'http:' && !loopback) {
    throw invalid('must use https (plain http is accepted only for a loopback host)');
  }
  const allowPrivateNetwork = options.allowPrivateNetwork === true;
  if (literalClass === 'blocked') throw invalid('points at an address that is not allowed');
  if (literalClass === 'private' && !allowPrivateNetwork) {
    throw invalid('points at a private address, which is not allowed without allowPrivateNetwork');
  }
  return {
    origin: url.origin,
    protocol: url.protocol,
    hostname,
    port: url.port ? Number(url.port) : url.protocol === 'https:' ? 443 : 80,
    loopback,
    allowPrivateNetwork,
  };
}

/** Refuses the destination unless every resolved address is acceptable for it. */
export function assertAddressesAllowed(
  destination: EndpointDestination,
  addresses: string[],
): void {
  if (addresses.length === 0) {
    throw new EndpointPolicyError(
      'DESTINATION_BLOCKED',
      'Endpoint host did not resolve to any address',
    );
  }
  for (const address of addresses) {
    const kind = classifyAddress(address);
    const allowed = destination.loopback
      ? kind === 'loopback'
      : kind === 'public' ||
        (destination.allowPrivateNetwork && (kind === 'private' || kind === 'loopback'));
    if (!allowed) {
      throw new EndpointPolicyError(
        'DESTINATION_BLOCKED',
        `Endpoint host resolved to a ${kind} address, which is not allowed for this endpoint`,
      );
    }
  }
}

const systemResolver: EndpointResolver = async (hostname) =>
  dnsLookup(hostname, { all: true, verbatim: true });

type LookupCallback = (
  error: NodeJS.ErrnoException | null,
  address: string | LookupAddress[],
  family?: number,
) => void;

const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);

function abortError(signal: AbortSignal): unknown {
  const reason: unknown = signal.reason;
  if (reason instanceof Error && reason.name === 'AbortError') return reason;
  return new DOMException('This operation was aborted', 'AbortError');
}

function toHeaders(raw: IncomingHttpHeaders): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(raw)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) for (const item of value) headers.append(name, item);
    else headers.set(name, value);
  }
  return headers;
}

async function bodyBytes(body: NonNullable<RequestInit['body']>): Promise<Buffer | Readable> {
  if (typeof body === 'string') return Buffer.from(body, 'utf8');
  if (body instanceof Uint8Array) return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  if (body instanceof ArrayBuffer) return Buffer.from(body);
  if (ArrayBuffer.isView(body)) return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  if (body instanceof URLSearchParams) return Buffer.from(body.toString(), 'utf8');
  if (typeof Blob !== 'undefined' && body instanceof Blob)
    return Buffer.from(await body.arrayBuffer());
  if (typeof ReadableStream !== 'undefined' && body instanceof ReadableStream) {
    return Readable.fromWeb(body as unknown as NodeWebReadableStream<Uint8Array>);
  }
  throw new TypeError('Unsupported request body type for the endpoint policy fetch');
}

/**
 * Builds a `fetch` that enforces the endpoint policy on every request. Pass
 * it as the client's `fetch` (and set `ignoreEnvironment: true`).
 */
export function createEndpointPolicyFetch(options: EndpointPolicyOptions = {}): typeof fetch {
  const resolver = options.resolver ?? systemResolver;
  const allowPrivateNetwork = options.allowPrivateNetwork === true;

  const policyFetch = async (
    input: Parameters<typeof fetch>[0],
    init: RequestInit = {},
  ): Promise<Response> => {
    const request = input instanceof Request ? input : undefined;
    const target = new URL(request ? request.url : String(input));
    const destination = parseEndpointUrl(target.origin, { allowPrivateNetwork });
    if (target.username || target.password) {
      throw invalid('must not contain credentials; pass the key as apiKey instead');
    }
    // An IP-literal host never goes through lookup, so it is checked here.
    if (isIP(destination.hostname) !== 0)
      assertAddressesAllowed(destination, [destination.hostname]);

    const signal = init.signal ?? request?.signal ?? undefined;
    if (signal?.aborted) throw abortError(signal);

    const method = (init.method ?? request?.method ?? 'GET').toUpperCase();
    const headers = new Headers(request?.headers);
    new Headers(init.headers).forEach((value, name) => headers.set(name, value));
    const rawBody = init.body ?? (request && request.body ? request.body : null);
    const payload =
      rawBody === null || rawBody === undefined ? undefined : await bodyBytes(rawBody);
    if (payload instanceof Buffer) headers.set('content-length', String(payload.length));

    const lookup = (
      hostname: string,
      lookupOptions: { all?: boolean },
      callback: LookupCallback,
    ): void => {
      resolver(hostname).then(
        (answers) => {
          try {
            assertAddressesAllowed(
              destination,
              answers.map((answer) => answer.address),
            );
          } catch (error) {
            callback(error as NodeJS.ErrnoException, '', 0);
            return;
          }
          const results: LookupAddress[] = answers.map((answer) => ({
            address: answer.address,
            family: answer.family,
          }));
          if (lookupOptions.all) callback(null, results);
          else callback(null, results[0]!.address, results[0]!.family);
        },
        (error: unknown) => {
          const failure = new Error(
            'getaddrinfo failed for the endpoint host',
          ) as NodeJS.ErrnoException;
          failure.code = (error as { code?: string }).code ?? 'ENOTFOUND';
          callback(failure, '', 0);
        },
      );
    };

    const outgoing: Record<string, string> = {};
    headers.forEach((value, name) => (outgoing[name] = value));
    const requestOptions: RequestOptions = {
      method,
      protocol: destination.protocol,
      hostname: destination.hostname,
      port: destination.port,
      path: `${target.pathname}${target.search}`,
      agent: false,
      lookup: lookup as unknown as RequestOptions['lookup'],
      headers: outgoing,
    };
    const send = destination.protocol === 'https:' ? httpsRequest : httpRequest;

    return new Promise<Response>((resolve, reject) => {
      let settled = false;
      let inbound: IncomingMessage | undefined;
      const settle = (error: unknown, response?: Response): void => {
        if (settled) return;
        settled = true;
        if (error !== undefined) reject(error);
        else resolve(response!);
      };
      const outbound = send(requestOptions, (response) => {
        inbound = response;
        const status = response.statusCode ?? 0;
        if (status >= 300 && status < 400) {
          response.resume();
          outbound.destroy();
          settle(
            new EndpointPolicyError(
              'REDIRECT_REFUSED',
              `Endpoint answered with a redirect (status ${status}); redirects are not followed`,
              status,
            ),
          );
          return;
        }
        const body =
          NULL_BODY_STATUSES.has(status) || method === 'HEAD'
            ? null
            : (Readable.toWeb(response) as unknown as ReadableStream<Uint8Array>);
        if (body === null) response.resume();
        const result = new Response(body, {
          status,
          statusText: response.statusMessage ?? '',
          headers: toHeaders(response.headers),
        });
        Object.defineProperty(result, 'url', { value: target.toString() });
        settle(undefined, result);
      });

      const onAbort = (): void => {
        const error = abortError(signal!);
        outbound.destroy();
        inbound?.destroy(error as Error);
        settle(error);
      };
      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true });
        outbound.once('close', () => {
          if (!inbound) signal.removeEventListener('abort', onAbort);
        });
        outbound.once('response', (response: IncomingMessage) => {
          response.once('close', () => signal.removeEventListener('abort', onAbort));
        });
      }

      outbound.on('error', (error: Error) => {
        if (error instanceof EndpointPolicyError) {
          settle(error);
          return;
        }
        settle(new TypeError('fetch failed', { cause: error }));
      });

      if (payload instanceof Readable) payload.pipe(outbound);
      else outbound.end(payload);
    });
  };

  return policyFetch as typeof fetch;
}
