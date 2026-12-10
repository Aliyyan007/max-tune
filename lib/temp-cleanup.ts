import fs from 'fs';

export function rmrfSafe(target: string): void {
    const attempt = (): boolean => {
        try {
            fs.rmSync(target, { recursive: true, force: true, maxRetries: 2, retryDelay: 150 });
            return true;
        } catch {
            return false;
        }
    };
    if (attempt()) return;
    const delays = [500, 2000, 5000, 15000];
    const retry = (index: number) => {
        if (index >= delays.length) return;
        const timer = setTimeout(() => {
            if (!attempt()) retry(index + 1);
        }, delays[index]);
        timer.unref?.();
    };
    retry(0);
}
