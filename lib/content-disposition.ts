export function encodeRFC5987Value(value: string): string {
    return encodeURIComponent(value).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

function asciiFallbackFilename(filename: string): string {
    let cleaned = '';
    for (const ch of filename) {
        const code = ch.charCodeAt(0);
        cleaned += code >= 32 && code <= 126 && ch !== '"' && ch !== '\\' ? ch : '_';
    }
    return cleaned.trim() || 'download';
}

export function contentDispositionAttachment(filename: string): string {
    return `attachment; filename="${asciiFallbackFilename(filename)}"; filename*=UTF-8''${encodeRFC5987Value(filename)}`;
}
