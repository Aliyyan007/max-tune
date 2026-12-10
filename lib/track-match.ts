// Shared fuzzy-but-conservative track matching used by radio playback and
// recent-download artwork repair. The goal is not to discover music; it is to
// avoid resolving the wrong recording when provider titles/versions differ.

export function stripTestNoise(s: string): string {
    return s.replace(/\s*\[fresh-\d+\]\s*/gi, ' ').replace(/\s+/g, ' ').trim();
}

export function canonicalTrackText(s: string): string {
    return stripTestNoise(s)
        .normalize('NFKD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/\(.*?(feat|featuring|with)\b.*?\)/g, ' ')
        .replace(/\b(feat|featuring|with)\b.*$/g, ' ')
        .replace(/[^a-z0-9]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

export function firstArtist(artist: string): string {
    return stripTestNoise(artist).split(/[,;/]| feat\.? | featuring | with /i)[0]?.trim() ?? '';
}

export function trackMatchScore(want: { title: string; artist: string; duration?: number }, t: any): number {
    const wantTitle = canonicalTrackText(want.title);
    const gotTitle = canonicalTrackText(t?.title ?? '');
    if (!wantTitle || !gotTitle) return -100;
    let score = 0;
    if (gotTitle === wantTitle) score += 7;
    else if (gotTitle.includes(wantTitle) || wantTitle.includes(gotTitle)) score += 4;
    else return -100;

    const wantArtist = canonicalTrackText(firstArtist(want.artist));
    if (wantArtist && wantArtist !== 'unknown') {
        const artists = (((t as any)?.artists) ?? []).map((x: any) => x?.name).filter(Boolean);
        const gotArtist = canonicalTrackText(artists[0] ?? t?.artist?.name ?? t?.performer?.name ?? '');
        if (!gotArtist) return -100;
        if (gotArtist === wantArtist) score += 5;
        else if (gotArtist.includes(wantArtist) || wantArtist.includes(gotArtist)) score += 3;
        else return -100;
    }

    const wantDur = Number(want.duration ?? 0);
    const gotDur = Number(t?.duration ?? 0);
    if (wantDur > 0 && gotDur > 0) {
        const diff = Math.abs(wantDur - gotDur);
        if (diff <= 3) score += 4;
        else if (diff <= 8) score += 2;
        else if (diff <= 15) score += 0;
        else return -100;
    }
    return score;
}
