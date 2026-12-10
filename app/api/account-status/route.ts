import { NextResponse } from 'next/server';
import { accountStatusSnapshot } from '@/lib/account-status';

export const runtime = 'nodejs';

// Public-safe account capability summary. It exposes counts/tier evidence only —
// never token values, labels, emails, or credential metadata.
export async function GET() {
    const data = await accountStatusSnapshot();
    return NextResponse.json(
        { success: true, data },
        {
            headers: {
                // The server already refreshes evidence hourly. A short client/shared
                // cache avoids a request storm while still feeling live to users.
                'Cache-Control': 'public, max-age=60, stale-while-revalidate=300'
            }
        }
    );
}
