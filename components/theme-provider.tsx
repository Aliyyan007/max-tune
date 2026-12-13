'use client';

import * as React from 'react';
import { ThemeProvider as NextThemesProvider, useTheme } from 'next-themes';
import { DEFAULT_THEME, normalizeThemeValue } from '@/lib/theme-options';

const USER_THEME_CHOICE_KEY = 'maxtune-theme-user-choice';
const APPLIED_SITE_THEME_KEY = 'maxtune-theme-site-default';

export function markUserThemeChoice() {
    try {
        localStorage.setItem(USER_THEME_CHOICE_KEY, '1');
        localStorage.removeItem(APPLIED_SITE_THEME_KEY);
    } catch {}
}

function SiteDefaultTheme() {
    const { setTheme } = useTheme();
    const setThemeRef = React.useRef(setTheme);

    React.useEffect(() => {
        setThemeRef.current = setTheme;
    }, [setTheme]);

    React.useEffect(() => {
        let cancelled = false;
        fetch('/api/site-config', { cache: 'no-store' })
            .then((res) => (res.ok ? res.json() : null))
            .then((json) => {
                if (cancelled) return;
                const defaultTheme = normalizeThemeValue(json?.data?.defaultTheme) ?? DEFAULT_THEME;
                try {
                    if (localStorage.getItem(USER_THEME_CHOICE_KEY) === '1') return;

                    const storedTheme = localStorage.getItem('theme');
                    const appliedSiteTheme = localStorage.getItem(APPLIED_SITE_THEME_KEY);
                    // Before this feature existed, any stored theme could only have
                    // been chosen manually. Treat it as a legacy explicit preference
                    // instead of letting the new site default override it once.
                    if (storedTheme && !appliedSiteTheme) {
                        localStorage.setItem(USER_THEME_CHOICE_KEY, '1');
                        return;
                    }

                    if (storedTheme !== defaultTheme) setThemeRef.current(defaultTheme);
                    localStorage.setItem(APPLIED_SITE_THEME_KEY, defaultTheme);
                } catch {}
            })
            .catch(() => {});
        return () => {
            cancelled = true;
        };
    }, []);

    return null;
}

export function ThemeProvider({ children, ...props }: React.ComponentProps<typeof NextThemesProvider>) {
    return (
        <NextThemesProvider {...props}>
            <SiteDefaultTheme />
            {children}
        </NextThemesProvider>
    );
}
