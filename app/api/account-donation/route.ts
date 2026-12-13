import { NextRequest, NextResponse, after } from 'next/server';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import nodemailer from 'nodemailer';
import { clientIp, rateLimit } from '@/lib/rate-limit';
import { kvSet, queueEnabled } from '@/lib/queue';

export const runtime = 'nodejs';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const clean = (v: unknown, max: number) => String(v ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim().slice(0, max);

function json(body: any, status = 200) {
    return NextResponse.json(body, { status, headers: { 'Cache-Control': 'no-store' } });
}

async function persistOffer(record: Record<string, any>) {
    const serialized = JSON.stringify(record);
    if (queueEnabled()) {
        // kvSet encrypts values with the job-payload key before writing to Redis.
        await kvSet(`donation:account:${record.id}`, serialized).catch(() => {});
    }
    // Local/dev and operator backup. The file is private to the deployment host.
    try {
        const dir = path.join(process.cwd(), 'data');
        fs.mkdirSync(dir, { recursive: true });
        fs.appendFileSync(path.join(dir, 'account-donations.jsonl'), serialized + '\n', { mode: 0o600 });
    } catch {}
}

async function sendOfferEmail(record: Record<string, any>): Promise<{ sent: boolean; reason?: string }> {
    const user = process.env.SMTP_USER ?? process.env.DONATION_SMTP_USER ?? '';
    const pass = process.env.SMTP_PASS ?? process.env.DONATION_SMTP_PASS ?? '';
    const to = process.env.DONATION_NOTIFY_TO ?? '';
    if (!user || !pass || !to) return { sent: false, reason: 'smtp not configured' };
    const host = process.env.SMTP_HOST ?? '';
    const port = Number(process.env.SMTP_PORT ?? 465) || 465;
    const secure = process.env.SMTP_SECURE ? process.env.SMTP_SECURE === '1' : port === 465;
    // Gmail displays app passwords in spaced four-character groups. Those spaces
    // are formatting, not part of the secret.
    const authPass = (!host || /gmail\.com$/i.test(host)) ? pass.replace(/\s+/g, '') : pass;
    const transporter = nodemailer.createTransport(
        host
            ? {
                  host,
                  port,
                  secure,
                  auth: { user, pass: authPass },
                  connectionTimeout: 10000,
                  greetingTimeout: 10000,
                  socketTimeout: 15000
              }
            : {
                  service: 'gmail',
                  auth: { user, pass: authPass },
                  connectionTimeout: 10000,
                  greetingTimeout: 10000,
                  socketTimeout: 15000
              }
    );
    const from = process.env.DONATION_NOTIFY_FROM ?? user;
    const subject = `Max Tune account offer — ${record.platform}`;
    const text = [
        'A user offered a premium music account for Max Tune.',
        '',
        `Submitted: ${new Date(record.at).toISOString()}`,
        `Email: ${record.email}`,
        `Platform: ${record.platform}`,
        `Context: ${record.context || 'main page'}`,
        '',
        'Contact details:',
        record.contact,
        '',
        'Security reminder: contact the user first. Do not ask them to send credentials through this public form.'
    ].join('\n');
    await transporter.sendMail({
        to,
        from,
        subject,
        text
    });
    return { sent: true };
}

// POST {email, platform, contact, context?}
// This is deliberately a contact/offer form, not a credential-collection form.
export async function POST(request: NextRequest) {
    const ip = clientIp(request.headers);
    if (!(await rateLimit(`donation:${ip}`, 5, 3600))) return json({ success: false, error: 'too many submissions — please try again later' }, 429);
    const body = await request.json().catch(() => null);
    // Honeypot: real users never see or fill this field.
    if (clean(body?.website, 200)) return json({ success: true, data: { received: true, emailSent: false } });

    const email = clean(body?.email, 160).toLowerCase();
    const platform = clean(body?.platform, 100);
    const contact = clean(body?.contact, 1600);
    const context = clean(body?.context, 160);
    if (!EMAIL_RE.test(email)) return json({ success: false, error: 'enter a valid email address' }, 400);
    if (platform.length < 2) return json({ success: false, error: 'enter the platform you want to offer' }, 400);
    if (contact.length < 8) return json({ success: false, error: 'add contact details so the developer can reach you' }, 400);
    if (/password|token|cookie|arl|refresh[_ -]?token/i.test(contact)) {
        return json({ success: false, error: 'do not paste passwords, tokens, cookies, or account secrets here — contact details only' }, 400);
    }

    const record = {
        id: crypto.randomUUID(),
        at: Date.now(),
        email,
        platform,
        contact,
        context,
        userAgent: clean(request.headers.get('user-agent'), 180),
        ipHash: crypto.createHash('sha256').update(`${ip}:${process.env.JOB_PAYLOAD_ENCRYPTION_KEY ?? 'maxtune'}`).digest('hex').slice(0, 20)
    };
    await persistOffer(record);
    // The persisted Redis offer is authoritative. SMTP can hang for many
    // seconds on outbound-filtered hosts, so notification continues after the
    // user has received acknowledgement instead of holding the modal open.
    after(async () => {
        const mail = await sendOfferEmail(record).catch((e: any) => ({ sent: false, reason: String(e?.message ?? 'send failed').slice(0, 160) }));
        if (!mail.sent) console.warn(`[donation] stored offer ${record.id} but email was not sent: ${mail.reason}`);
    });
    return json({ success: true, data: { received: true, emailQueued: true } });
}
