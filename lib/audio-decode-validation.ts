// Shared post-production audio bitstream validation.
// Kept outside server-download so native producers can reject corrupt output
// before their quality ladder commits to it, without creating a module cycle.
import { spawn } from 'child_process';

export type DecodeScanVerdict = 'clean' | 'corrupt' | 'inconclusive';

const DEFAULT_DECODE_SCAN_TIMEOUT_MS = Math.max(10_000, Number(process.env.DECODE_VALIDATE_TIMEOUT_MS ?? 180_000) || 180_000);

// stderr noise that means the scan itself failed environmentally — never
// artifact corruption. Everything else at error level is a decode/bitstream
// complaint because '-v error' suppresses all benign output.
const DECODE_SCAN_ENVIRONMENTAL = /permission denied|no such file|error opening output|error initialising|muxer|output file/i;

export function scanFileDecode(
    file: string,
    ffmpegPath: string,
    opts: { timeoutMs?: number; childRef?: { p?: any } } = {}
): Promise<{ verdict: DecodeScanVerdict; detail?: string }> {
    return new Promise((resolve) => {
        const timeoutMs = opts.timeoutMs ?? DEFAULT_DECODE_SCAN_TIMEOUT_MS;
        let p: any;
        try {
            // '-f null -' is the cross-platform null-muxer idiom: decode every
            // frame, write nothing. Stderr carries the verdict; -xerror does
            // not reliably make mid-stream decode damage fatal.
            p = spawn(ffmpegPath, ['-hide_banner', '-v', 'error', '-i', file, '-f', 'null', '-'], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
        } catch (e: any) {
            resolve({ verdict: 'inconclusive', detail: `decode scan could not spawn ffmpeg: ${e?.message ?? e}` });
            return;
        }
        if (opts.childRef) opts.childRef.p = p;
        let errBuf = '';
        let settled = false;
        const finish = (verdict: DecodeScanVerdict, detail?: string) => {
            if (settled) return;
            settled = true;
            clearTimeout(kill);
            resolve({ verdict, detail });
        };
        const kill = setTimeout(() => {
            try {
                p.kill('SIGKILL');
            } catch {}
            // A very long/lossless artifact on a weak vCPU can legitimately
            // exceed the budget — inconclusive must never fail the job.
            finish('inconclusive', `decode scan timed out after ${Math.round(timeoutMs / 1000)}s`);
        }, timeoutMs);
        kill.unref?.();
        p.stderr.on('data', (d: Buffer) => (errBuf = (errBuf + d.toString()).slice(-6000)));
        p.on('error', (e: any) => finish('inconclusive', `decode scan ffmpeg failed to run: ${e?.message ?? e}`));
        p.on('close', (code: number | null) => {
            const text = errBuf.trim();
            if (!text) {
                // Silent non-zero exits are unattributable oddities, not proof
                // of damage — inconclusive by the same best-effort contract.
                finish(code === 0 ? 'clean' : 'inconclusive', code === 0 ? undefined : `decode scan exited ${code} without diagnostics`);
                return;
            }
            if (DECODE_SCAN_ENVIRONMENTAL.test(text)) {
                finish('inconclusive', `decode scan environment error: ${text.split('\n')[0].slice(0, 160)}`);
                return;
            }
            // Keep the first complaint lines — later lines are usually the same
            // damage repeated per frame/packet.
            const detail = text
                .split('\n')
                .map((l) => l.trim())
                .filter(Boolean)
                .slice(0, 2)
                .join(' | ')
                .replace(/@ 0x[0-9a-f]+/gi, '@')
                .slice(0, 240);
            finish('corrupt', detail);
        });
    });
}
