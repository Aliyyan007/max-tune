#!/usr/bin/env node
// PlayPlay license probe — test candidate (version, token, interactivity)
// triples against the live /playplay/v1/key endpoint using the connected
// session (data/playplay-creds.json). Pure stdlib: login5 -> access token ->
// hand-encoded protobuf POST.
//
// Usage:
//   node tools/probe-playplay.mjs <file_id>
//       probes the embedded pair (1.3.8 token, interactivity 1/2/3)
//   PP_TOKEN=<32hex> PP_VERSION=5 PP_INTER=1 node tools/probe-playplay.mjs <file_id>
//       probes a specific triple
//
// Discriminators observed: 403 empty = recognized but refused; 403 + body
// 0803 = burned published token; 500 = invalid token; 200 = license granted.

import fs from 'fs';
import path from 'path';

const CLIENT_ID_HEX = '65b708073fc0480ea92a077233ca87bd';
const EMBEDDED_TOKEN = '029e6d79cfb7820ca6c35972d33c442a';

const varint = (n) => {
    const out = [];
    for (;;) {
        let b = n & 0x7f;
        n >>>= 7;
        if (n) out.push(b | 0x80);
        else { out.push(b); return Buffer.from(out); }
    }
};
const fv = (num, val) => Buffer.concat([varint((num << 3) | 0), varint(val)]);
const fb = (num, val) => Buffer.concat([varint((num << 3) | 2), varint(val.length), val]);

async function post(url, body, headers) {
    const res = await fetch(url, { method: 'POST', body, headers });
    const buf = Buffer.from(await res.arrayBuffer());
    return { status: res.status, body: buf };
}

function* fieldsOf(buf) {
    let i = 0;
    while (i < buf.length) {
        let key = 0, shift = 0;
        for (;;) { const b = buf[i++]; key |= (b & 0x7f) << shift; shift += 7; if (!(b & 0x80)) break; }
        const fn = key >> 3, wt = key & 7;
        if (wt === 0) {
            let v = 0; shift = 0;
            for (;;) { const b = buf[i++]; v |= (b & 0x7f) << shift; shift += 7; if (!(b & 0x80)) break; }
            yield [fn, v];
        } else if (wt === 2) {
            let ln = 0; shift = 0;
            for (;;) { const b = buf[i++]; ln |= (b & 0x7f) << shift; shift += 7; if (!(b & 0x80)) break; }
            yield [fn, buf.subarray(i, i + ln)]; i += ln;
        } else return;
    }
}

const credsPath = path.join(process.cwd(), 'data', 'playplay-creds.json');
if (!fs.existsSync(credsPath)) {
    console.error('no data/playplay-creds.json — connect a Spotify session first');
    process.exit(1);
}
const creds = JSON.parse(fs.readFileSync(credsPath, 'utf-8'));
const fileId = process.argv[2] || '7c3afa90d5d129485c66ba9873f1870aa7b8296d';

const clientInfo = Buffer.concat([fb(1, Buffer.from(CLIENT_ID_HEX)), fb(2, Buffer.from(creds.device_id))]);
const stored = Buffer.concat([fb(1, Buffer.from(creds.username)), fb(2, Buffer.from(creds.data, 'base64'))]);
const { status, body } = await post('https://login5.spotify.com/v3/login',
    Buffer.concat([fb(1, clientInfo), fb(100, stored)]),
    { 'Content-Type': 'application/x-protobuf' });
console.log('login5:', status);
let token = null;
for (const [fn, v] of fieldsOf(body)) {
    if (fn === 1) for (const [f2, v2] of fieldsOf(v)) if (f2 === 2) token = v2.toString();
}
if (!token) { console.error('no access token'); process.exit(1); }
console.log('access token: ok');

const candidates = process.env.PP_TOKEN
    ? [{ token: process.env.PP_TOKEN, version: Number(process.env.PP_VERSION ?? 5), inter: Number(process.env.PP_INTER ?? 1) }]
    : [1, 2, 3].map((inter) => ({ token: EMBEDDED_TOKEN, version: 5, inter }));

for (const c of candidates) {
    const req = Buffer.concat([
        fv(1, c.version),
        fb(2, Buffer.from(c.token, 'hex')),
        fv(4, c.inter),
        fv(5, 1),
        fv(6, Math.floor(Date.now() / 1000)),
    ]);
    const { status, body } = await post(
        `https://gew1-spclient.spotify.com/playplay/v1/key/${fileId}`, req, {
            'Authorization': `Bearer ${token}`,
            'App-Platform': 'Linux',
            'Spotify-App-Version': '130800620',
            'User-Agent': 'Spotify/130800620 Linux/0 (PC desktop)',
            'Content-Type': 'application/x-www-form-urlencoded',
        });
    console.log(`token=${c.token.slice(0, 8)}… v=${c.version} inter=${c.inter} -> ${status} body=${body.toString('hex').slice(0, 40) || '(empty)'}`);
    await new Promise((r) => setTimeout(r, 4000)); // serialize — 429 trigger
}
