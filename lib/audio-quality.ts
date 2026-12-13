// Fast container/bitstream identity probing. This is deliberately separate
// from the full decode-validation pass: probing parses only headers/metadata
// (milliseconds), while decode validation reads every frame (seconds on a
// weak vCPU). Platform metadata is a hint — these measurements are the truth
// used before accepting a rendition or packaging an output artifact.
import { spawn } from 'child_process';

export type AudioStreamInfo = {
    codec: string;
    sampleRate: number;
    bitDepth: number;
    channels: number;
    bitrateKbps: number;
    duration: number;
    lossless: boolean | null;
};

const LOSSLESS_CODEC = /^(flac|alac|pcm_|wavpack|tta|ape|mlp|truehd)/i;
const LOSSY_CODEC = /^(aac|mp3|vorbis|opus|ac3|eac3|wma|amr_|mp2|mp1)/i;

export function codecIsLossless(codec: string): boolean | null {
    const c = String(codec ?? '').toLowerCase();
    if (!c) return null;
    if (LOSSLESS_CODEC.test(c)) return true;
    if (LOSSY_CODEC.test(c)) return false;
    return null;
}

function parseChannels(layout: string): number {
    const s = String(layout ?? '').trim().toLowerCase();
    if (!s) return 0;
    if (s === 'mono') return 1;
    if (s === 'stereo') return 2;
    const direct = s.match(/^(\d+)\s*channels?$/);
    if (direct) return Number(direct[1]) || 0;
    const surround = s.match(/^(\d+)\.\d/);
    if (surround) return Number(surround[1]) + 1;
    return 0;
}

function parseBitDepth(line: string): number {
    const explicit = line.match(/\((\d{2})\s*bit\)/i);
    if (explicit) return Number(explicit[1]) || 0;
    // ffmpeg only prints the parenthetical for depths that differ from the
    // decoder sample format. s16 is therefore exact; s32 can mean 24/32 and
    // remains unknown unless the parenthetical was present.
    if (/\bs16p?\b/i.test(line)) return 16;
    if (/\bu8p?\b/i.test(line)) return 8;
    return 0;
}

/** Probe the first audio stream with ffmpeg's input banner. Returns null when
 * the file cannot be parsed or ffmpeg is unavailable; callers must treat null
 * as inconclusive, never as proof of bad quality. */
export function probeAudioStreamInfo(
    file: string,
    ffmpegPath: string,
    opts: { timeoutMs?: number; decryptKey?: string } = {}
): Promise<AudioStreamInfo | null> {
    return new Promise((resolve) => {
        const args = ['-hide_banner'];
        if (opts.decryptKey) args.push('-decryption_key', opts.decryptKey);
        args.push('-i', file);
        let p: any;
        try {
            p = spawn(ffmpegPath, args, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
        } catch {
            resolve(null);
            return;
        }
        let err = '';
        let settled = false;
        const finish = (value: AudioStreamInfo | null) => {
            if (settled) return;
            settled = true;
            clearTimeout(kill);
            resolve(value);
        };
        const kill = setTimeout(() => {
            try {
                p.kill('SIGKILL');
            } catch {}
            finish(null);
        }, Math.max(2_000, opts.timeoutMs ?? 10_000));
        kill.unref?.();
        p.stderr.on('data', (d: Buffer) => {
            err = (err + d.toString()).slice(-12000);
        });
        p.on('error', () => finish(null));
        p.on('close', () => {
            const durationMatch = err.match(/Duration:\s*(\d+):(\d+):([\d.]+)/);
            const streamLine = err
                .split(/\r?\n/)
                .map((line) => line.trim())
                .find((line) => /Audio:/.test(line));
            if (!streamLine) {
                finish(null);
                return;
            }
            const codec = (streamLine.match(/Audio:\s*([a-zA-Z0-9_]+)/)?.[1] ?? '').toLowerCase();
            const sampleRate = Number(streamLine.match(/,\s*(\d{4,6})\s*Hz/i)?.[1] ?? 0) || 0;
            const layout = streamLine.match(/,\s*\d{4,6}\s*Hz,\s*([^,]+)/i)?.[1] ?? '';
            const bitrateMatch = streamLine.match(/,\s*(\d+)\s*kb\/s/i);
            const info: AudioStreamInfo = {
                codec,
                sampleRate,
                bitDepth: parseBitDepth(streamLine),
                channels: parseChannels(layout),
                bitrateKbps: Number(bitrateMatch?.[1] ?? 0) || 0,
                duration: durationMatch ? Number(durationMatch[1]) * 3600 + Number(durationMatch[2]) * 60 + Number(durationMatch[3]) : 0,
                lossless: codecIsLossless(codec)
            };
            finish(info.codec || info.sampleRate ? info : null);
        });
    });
}

/** Apple's own catalog tiers: Lossless covers up to 24-bit/48kHz; Hi-Res
 * Lossless is the >48kHz ladder (88.2/96/176.4/192kHz). Bit depth alone does
 * not make a rendition hi-res. */
export function appleQualityLabel(info: AudioStreamInfo | null | undefined): string {
    if (!info?.codec) return 'unknown';
    if (info.codec === 'alac') {
        const rate = info.sampleRate ? `${(info.sampleRate / 1000).toFixed(info.sampleRate % 1000 ? 1 : 0)}kHz` : 'unknown-rate';
        const depth = info.bitDepth ? `${info.bitDepth}-bit/` : '';
        return `${info.sampleRate > 48_000 ? 'hi-res ' : ''}ALAC ${depth}${rate}`.trim();
    }
    if (info.codec === 'aac') return `AAC ${info.bitrateKbps ? `${info.bitrateKbps}kbps` : 'lossy'}`.trim();
    return info.codec;
}
