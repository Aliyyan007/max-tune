// Amazon DASH byte-range assembly shared by the streaming and file-backed
// pipelines. The gateway models initialization and media ranges as separate
// nullable fields; treating media_range as a replacement for the init range
// can silently drop the fMP4 header and produce an unparseable artifact.
export type AmazonSegmentLike = { initialization_range?: string | null; media_range?: string | null };

const parseRange = (r: string): { start: number; end: number } | null => {
    const m = /^(\d+)-(\d+)$/.exec(r);
    if (!m) return null;
    const start = Number(m[1]);
    const end = Number(m[2]);
    return Number.isSafeInteger(start) && Number.isSafeInteger(end) && end >= start ? { start, end } : null;
};

export function amazonSegmentRanges(segments: AmazonSegmentLike[] | undefined): string[] {
    const intervals: { start: number; end: number }[] = [];
    for (const seg of segments ?? []) {
        // Both fields matter. Some manifests put them on separate entries;
        // some put initialization and the first media range on the same entry.
        for (const raw of [seg.initialization_range, seg.media_range]) {
            if (!raw) continue;
            const parsed = parseRange(raw);
            if (!parsed) throw new Error(`Amazon stream contains an invalid byte range: ${raw}`);
            intervals.push(parsed);
        }
    }
    if (!intervals.length) return [];
    intervals.sort((a, b) => a.start - b.start || a.end - b.end);
    if (intervals[0].start !== 0) throw new Error('Amazon stream byte ranges do not start at byte 0 — refusing to assemble corrupt audio');

    const merged: { start: number; end: number }[] = [];
    let expected = 0;
    for (const iv of intervals) {
        // Duplicates/overlaps are benign (the same init range is occasionally
        // repeated); a genuine gap is not — concatenating across it would shift
        // every following byte and corrupt the container.
        if (iv.start > expected) throw new Error(`Amazon stream byte ranges have a gap at byte ${expected} — refusing to assemble corrupt audio`);
        const last = merged[merged.length - 1];
        // Keep adjacent ranges separate: they are the parallelism unit for the
        // CloudFront windowed fetcher. Merge only true overlaps/duplicates.
        if (!last || iv.start > last.end) merged.push({ ...iv });
        else last.end = Math.max(last.end, iv.end);
        expected = Math.max(expected, iv.end + 1);
    }
    return merged.map((iv) => `${iv.start}-${iv.end}`);
}
