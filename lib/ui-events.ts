// Tiny client-side event bridge for UI actions that originate inside download
// orchestration helpers rather than React components.
export const ACCOUNT_DONATION_EVENT = 'maxtune:open-account-donation';
export const LIMITED_DOWNLOAD_CONFIRM_EVENT = 'maxtune:confirm-limited-download';

export type AccountDonationOpenDetail = {
    platform?: string;
    context?: string;
};

export type LimitedDownloadConfirmDetail = {
    platform: string;
    platformLabel: string;
    title: string;
    deezer: boolean;
    resolve: (confirmed: boolean) => void;
    handled?: boolean;
};

const LIMITED_WARNING_SUPPRESS_KEY = 'maxtune:limited-warning-suppressed';

function readSuppressedWarnings(): Record<string, boolean> {
    if (typeof window === 'undefined') return {};
    try {
        const parsed = JSON.parse(window.localStorage.getItem(LIMITED_WARNING_SUPPRESS_KEY) ?? '{}');
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
        return {};
    }
}

export function isLimitedDownloadWarningSuppressed(platform: string): boolean {
    return !!readSuppressedWarnings()[platform];
}

export function suppressLimitedDownloadWarning(platform: string) {
    if (typeof window === 'undefined' || !platform) return;
    const next = { ...readSuppressedWarnings(), [platform]: true };
    window.localStorage.setItem(LIMITED_WARNING_SUPPRESS_KEY, JSON.stringify(next));
}

export function openAccountDonation(detail: AccountDonationOpenDetail = {}) {
    if (typeof window === 'undefined') return;
    window.dispatchEvent(new CustomEvent(ACCOUNT_DONATION_EVENT, { detail }));
}

/** Ask the global modal whether a download should continue when the pool has
 * no verified premium/full-audio account evidence. If the modal provider is not
 * mounted (tests/legacy pages), fail open to preserve existing behavior. */
export function confirmLimitedDownload(input: Omit<LimitedDownloadConfirmDetail, 'resolve'>): Promise<boolean> {
    if (typeof window === 'undefined') return Promise.resolve(true);
    return new Promise((resolve) => {
        const detail: LimitedDownloadConfirmDetail = { ...input, resolve };
        window.dispatchEvent(new CustomEvent(LIMITED_DOWNLOAD_CONFIRM_EVENT, { detail }));
        setTimeout(() => {
            if (!detail.handled) resolve(true);
        }, 0);
    });
}
