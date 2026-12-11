// Client-side access helper for protected Apple decryptors.
//
// amdl cannot attach an Authorization header or pin a self-signed TLS
// certificate itself. For protected remote wrappers we therefore expose a
// short-lived loopback HTTP proxy to amdl; the proxy adds the fleet credential
// and verifies the decryptor certificate fingerprint before forwarding bytes.
// Only loopback sees unauthenticated traffic — the network path is protected.
import http from 'http';
import https from 'https';
import net from 'net';
import tls from 'tls';
import { effectiveDecryptorSecret } from './fleet-config';

export type AppleWrapperEndpoint = {
    url: string;
    authRequired?: boolean;
    tlsFingerprint?: string;
    maxConcurrency?: number;
};

export type WrapperProxyHandle = {
    url: string;
    transport: 'direct' | 'http-auth' | 'https' | 'https-pinned';
    close: () => Promise<void>;
};

const cleanUrl = (url: string) => url.trim().replace(/\/+$/, '');
const normalizeFp = (fp?: string) => String(fp ?? '').replace(/[^A-Fa-f0-9]/g, '').toUpperCase();

export function wrapperAccessKey(): string {
    return effectiveDecryptorSecret() ?? '';
}

export function wrapperNeedsProxy(endpoint: AppleWrapperEndpoint): boolean {
    if (endpoint.tlsFingerprint) return true;
    // Sending Authorization to a legacy unauthenticated wrapper is harmless;
    // using the proxy whenever a fleet key exists keeps behavior uniform for
    // static and registered endpoints. Operators can mark a known-open local
    // wrapper authRequired:false to bypass the tiny extra hop.
    return !!wrapperAccessKey() && endpoint.authRequired !== false;
}

function requestPath(target: URL, raw: string | undefined): string {
    let path = raw || '/';
    if (/^https?:\/\//i.test(path)) {
        try {
            const u = new URL(path);
            path = `${u.pathname}${u.search}`;
        } catch {
            path = '/';
        }
    }
    if (!path.startsWith('/')) path = `/${path}`;
    const prefix = target.pathname === '/' ? '' : target.pathname.replace(/\/+$/, '');
    return `${prefix}${path}`;
}

function filteredRequestHeaders(req: http.IncomingMessage, target: URL, key: string): Record<string, string | string[]> {
    const out: Record<string, string | string[]> = {};
    for (const [name, value] of Object.entries(req.headers)) {
        if (value === undefined) continue;
        const lower = name.toLowerCase();
        if (['host', 'connection', 'proxy-connection', 'keep-alive', 'transfer-encoding', 'authorization'].includes(lower)) continue;
        out[lower] = value;
    }
    out.host = target.host;
    if (key) out.authorization = `Bearer ${key}`;
    return out;
}

function filteredResponseHeaders(headers: http.IncomingHttpHeaders): http.OutgoingHttpHeaders {
    const out: http.OutgoingHttpHeaders = { ...headers };
    for (const name of ['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'upgrade']) delete out[name];
    return out;
}

/** Open a loopback proxy for one wrapper endpoint. If no protection is needed
 * the returned handle is the original URL and close() is a no-op. */
export async function openWrapperProxy(endpoint: AppleWrapperEndpoint): Promise<WrapperProxyHandle> {
    const target = new URL(cleanUrl(endpoint.url));
    if (!['http:', 'https:'].includes(target.protocol)) throw new Error('Apple wrapper URL must be http or https');
    const key = wrapperAccessKey();
    if (!wrapperNeedsProxy(endpoint)) {
        return { url: target.origin, transport: 'direct', close: async () => {} };
    }
    if (endpoint.authRequired !== false && !key) {
        throw new Error('Apple decryptor requires authentication — configure FLEET_SHARED_KEY or APPLE_DECRYPTOR_SHARED_KEY on the worker');
    }

    const fingerprint = normalizeFp(endpoint.tlsFingerprint);
    const transport: WrapperProxyHandle['transport'] = target.protocol === 'https:' ? (fingerprint ? 'https-pinned' : 'https') : 'http-auth';
    const sockets = new Set<net.Socket>();
    const server = http.createServer((req, res) => {
        const isHttps = target.protocol === 'https:';
        const options: https.RequestOptions = {
            protocol: target.protocol,
            hostname: target.hostname,
            port: target.port || (isHttps ? 443 : 80),
            method: req.method,
            path: requestPath(target, req.url),
            headers: filteredRequestHeaders(req, target, key),
            agent: false
        };
        if (isHttps && fingerprint) {
            // The decryptor uses a self-signed certificate. Its fingerprint is
            // distributed through the authenticated fleet registry, making the
            // pin a stronger trust anchor than CA hostname validation here.
            options.rejectUnauthorized = false;
            options.checkServerIdentity = (_host, cert) => {
                const got = normalizeFp((cert as any)?.fingerprint256);
                if (got && got === fingerprint) return undefined;
                return new Error('Apple decryptor TLS fingerprint mismatch');
            };
        }

        const upstream = (isHttps ? https : http).request(options, (upres) => {
            res.writeHead(upres.statusCode ?? 502, filteredResponseHeaders(upres.headers));
            upres.pipe(res);
        });
        if (isHttps && fingerprint) {
            // Defense in depth: independently inspect the negotiated peer
            // certificate rather than relying solely on checkServerIdentity's
            // behavior when rejectUnauthorized is false.
            upstream.on('socket', (socket) => {
                if (!(socket instanceof tls.TLSSocket)) return;
                socket.once('secureConnect', () => {
                    const got = normalizeFp((socket.getPeerCertificate() as any)?.fingerprint256);
                    if (!got || got !== fingerprint) upstream.destroy(new Error('Apple decryptor TLS fingerprint mismatch'));
                });
            });
        }
        upstream.setTimeout(5 * 60 * 1000, () => upstream.destroy(new Error('wrapper upstream timeout')));
        upstream.on('error', () => {
            if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'application/json' });
            if (!res.writableEnded) res.end(JSON.stringify({ code: 502, message: 'wrapper upstream error' }));
        });
        req.on('aborted', () => upstream.destroy());
        res.on('close', () => {
            if (!res.writableEnded) upstream.destroy();
        });
        req.pipe(upstream);
    });
    server.on('connection', (socket) => {
        sockets.add(socket);
        socket.on('close', () => sockets.delete(socket));
    });

    await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
            server.off('error', reject);
            resolve();
        });
    });
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    if (!port) throw new Error('failed to bind local Apple wrapper proxy');

    let closed = false;
    return {
        url: `http://127.0.0.1:${port}`,
        transport,
        close: async () => {
            if (closed) return;
            closed = true;
            await new Promise<void>((resolve) => server.close(() => resolve()));
            for (const socket of sockets) socket.destroy();
        }
    };
}

/** JSON helper used for /status and /m3u8 probes. The response body is fully
 * consumed before the ephemeral loopback proxy is closed. */
export async function fetchWrapperJson(endpoint: AppleWrapperEndpoint, path: string, timeoutMs = 15000): Promise<{ status: number; json: any }> {
    const key = wrapperAccessKey();
    const perform = async (base: string, headers: Record<string, string>) => {
        const res = await fetch(`${cleanUrl(base)}${path}`, {
            headers,
            cache: 'no-store',
            signal: AbortSignal.timeout(timeoutMs)
        });
        const text = await res.text();
        let json: any = null;
        try {
            json = text ? JSON.parse(text) : null;
        } catch {}
        return { status: res.status, json };
    };
    if (!wrapperNeedsProxy(endpoint)) {
        return perform(cleanUrl(endpoint.url), key && endpoint.authRequired !== false ? { Authorization: `Bearer ${key}` } : {});
    }
    const proxy = await openWrapperProxy(endpoint);
    try {
        return await perform(proxy.url, {});
    } finally {
        await proxy.close().catch(() => {});
    }
}
