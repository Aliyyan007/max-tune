import { NextResponse } from 'next/server';
import { getSettingShared } from '@/lib/token-pool';
import { DEFAULT_THEME, normalizeThemeValue } from '@/lib/theme-options';

export const runtime = 'nodejs';

// Tiny public configuration payload for the landing page. This endpoint must
// stay free of operational secrets; it is only for operator-authored display text.
export async function GET() {
    return NextResponse.json(
        {
            success: true,
            data: {
                siteNote: (await getSettingShared('siteNote')) ?? '',
                defaultTheme: normalizeThemeValue(await getSettingShared('defaultTheme')) ?? DEFAULT_THEME,
                patreonUrl: 'https://www.patreon.com/cw/Aliyyan/membership',
                githubUrl: 'https://github.com/Aliyyan007/max-tune',
                discordUrl: 'https://discord.com/invite/PJrjmmhHBe'
            }
        },
        { headers: { 'Cache-Control': 'public, max-age=30, stale-while-revalidate=120' } }
    );
}
