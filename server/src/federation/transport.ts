import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';

/** Node fetch adds Sec-Fetch-Mode, which the federation listener refuses. */
export function fetchFederation(
  url: string,
  init: {
    method: 'GET' | 'POST';
    headers: Record<string, string>;
    signal: AbortSignal;
    redirect: 'error';
    body?: string;
  },
): Promise<Pick<Response, 'ok' | 'status' | 'json'>> {
  const address = new URL(url);
  const request = address.protocol === 'https:' ? httpsRequest : httpRequest;
  const { method, headers, signal, body } = init;
  return new Promise((resolve, reject) => {
    const req = request(address, { method, headers, signal }, (res) => {
      const status = res.statusCode ?? 502;
      if ([301, 302, 303, 307, 308].includes(status) && res.headers.location) {
        res.destroy();
        reject(new Error('the federation listener redirected the request'));
        return;
      }
      resolve({
        ok: status >= 200 && status < 300,
        status,
        async json() {
          const chunks: Buffer[] = [];
          for await (const chunk of res) chunks.push(chunk);
          return JSON.parse(Buffer.concat(chunks).toString('utf8'));
        },
      });
    });
    req.on('error', reject);
    req.end(body);
  });
}
