export type ThemeValue = 'light' | 'dark' | 'system' | 'purple' | 'pink' | 'blue' | 'green' | 'red' | 'orange' | 'yellow';

export type ThemeOption = {
    value: ThemeValue;
    label: string;
    hex: string;
};

export type ThemeGroup = {
    group: string;
    themes: readonly ThemeOption[];
};

export const themeGroups: readonly ThemeGroup[] = [
    {
        group: 'Base',
        themes: [
            {
                value: 'light',
                label: 'Light',
                hex: '#000000'
            },
            {
                value: 'dark',
                label: 'Dark',
                hex: '#FFFFFF'
            },
            {
                value: 'system',
                label: 'System',
                hex: 'auto'
            }
        ]
    },
    {
        group: 'Colored',
        themes: [
            {
                value: 'purple',
                label: 'Purple',
                hex: '#8b5cf6'
            },
            {
                value: 'pink',
                label: 'Pink',
                hex: '#ec4899'
            },
            {
                value: 'blue',
                label: 'Blue',
                hex: '#3b82f6'
            },
            {
                value: 'green',
                label: 'Green',
                hex: '#16a34a'
            },
            {
                value: 'red',
                label: 'Red',
                hex: '#f43f5e'
            },
            {
                value: 'orange',
                label: 'Orange',
                hex: '#f97316'
            },
            {
                value: 'yellow',
                label: 'Yellow',
                hex: '#fbbf24'
            }
        ]
    }
];

export const themeOptions: readonly ThemeOption[] = themeGroups.flatMap((group) => group.themes);

export const themeClassValues: string[] = themeOptions.filter((theme) => theme.value !== 'system').map((theme) => theme.value);

export const DEFAULT_THEME: ThemeValue = 'dark';

export function normalizeThemeValue(value: unknown): ThemeValue | null {
    const wanted = String(value ?? '').trim().toLowerCase();
    if (!wanted) return null;
    return themeOptions.find((theme) => theme.value === wanted)?.value ?? null;
}

export function themeLabel(value: unknown): string {
    const normalized = normalizeThemeValue(value) ?? DEFAULT_THEME;
    return themeOptions.find((theme) => theme.value === normalized)?.label ?? normalized;
}
