import { NextRequest } from 'next/server';
import { execFile } from 'child_process';
import fs from 'fs';
import path from 'path';
import z from 'zod';
import { PY_BIN, PY_ENV } from '@/lib/platforms/native-tools';

// Two-step OAuth connect for real Spotify audio:
//   GET  -> { url }           the authorize link â€” send to the account owner, they click Agree
//   POST -> { url, ok, user } paste the dead 127.0.0.1 redirect URL they land on; exchanges the code and stores session creds

const loginScript = path.join(process.cwd(), 'tools', 'spotify-login.py');
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;

// Both endpoints write/read account-session material â€” gate behind the admin
// password like /api/admin (was previously fully open).
function authed(request: NextRequest): boolean {
    return Boolean(ADMIN_PASSWORD) && request.headers.get('x-admin-password') === ADMIN_PASSWORD;
}

function run(args: string[]): Promise<any> {
    return new Promise((resolve, reject) => {
        execFile(PY_BIN, [loginScript, ...args], { env: { ...process.env, ...PY_ENV }, timeout: 90000 }, (err, stdout, stderr) => {
            const line = (stdout ?? '').trim().split('\n').pop() ?? '';
            try {
                resolve(JSON.parse(line));
            } catch {
                reject(new Error(err?.message || stderr?.trim().slice(-300) || 'spotify-auth failed'));
            }
        });
    });
}

export async function GET(request: NextRequest) {
    if (!authed(request)) return Response.json({ success: false, error: 'unauthorized' }, { status: 401 });
    try {
        const data = await run(['--start']);
        if (!data?.url) return Response.json({ success: false, error: data?.error ?? 'no url' }, { status: 500 });
        return Response.json({ success: true, data });
    } catch (e: any) {
        return Response.json({ success: false, error: e?.message ?? 'failed' }, { status: 500 });
    }
}

const bodySchema = z.object({ url: z.string().min(10) });

export async function POST(request: NextRequest) {
    if (!authed(request)) return Response.json({ success: false, error: 'unauthorized' }, { status: 401 });
    try {
        const { url } = bodySchema.parse(await request.json());
        const data = await run(['--finish', url]);
        if (!data?.ok) return Response.json({ success: false, error: data?.error ?? 'exchange failed' }, { status: 400 });
        // Persist the session to Redis so the WORKER sees it â€” web/worker have
        // separate ephemeral disks on hosted deploys.
        try {
            const { kvSet } = await import('@/lib/queue');
            const dataDir = path.join(process.cwd(), 'data');
            const files = fs.readdirSync(dataDir);
            const newest = (pat: RegExp) =>
                files
                    .filter((f) => pat.test(f))
                    .map((f) => path.join(dataDir, f))
                    .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0];
            const session = newest(/^spotify-(?!oauth-|pkce-).*\.json$/);
            const oauth = newest(/^spotify-oauth-.*\.json$/);
            if (session) await kvSet('session:spotify', fs.readFileSync(session, 'utf-8'));
            if (oauth) await kvSet('session:spotify-oauth', fs.readFileSync(oauth, 'utf-8'));
            // Identity metadata for the admin sessions view â€” the username is
            // known only at connect time, so persist it alongside the session.
            await kvSet('session:spotify-meta', JSON.stringify({ user: data?.user ?? null, connectedAt: Date.now() }));
            // A fresh connection may be a different â€” possibly unmigrated â€”
            // account: clear any DRM-migration verdict learned for the previous
            // session so the next download genuinely re-tests key access.
            try {
                const { noteAccountEvidence, SPOTIFY_VIRTUAL_ACCOUNT } = await import('@/lib/account-evidence');
                noteAccountEvidence('spotify', SPOTIFY_VIRTUAL_ACCOUNT, { fullAudio: 'unknown', playPlay: 'unknown', playPlayAt: 0, invalid: false });
            } catch {}
        } catch {}
        return Response.json({ success: true, data });
    } catch (e: any) {
        return Response.json({ success: false, error: e?.message ?? 'failed' }, { status: 500 });
    }
}
