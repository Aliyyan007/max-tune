import AdminPanel from '@/components/admin-panel';
import DownloadResumer from '@/components/download-resumer';
import PushManager from '@/components/push-manager';
import PlayerVolume from '@/components/player-volume';
import ParticlesLoader from '@/components/particles-loader';
import RecentPlayer from '@/components/recent-player';
import SettingsForm from '@/components/ui/settings-form';
import StatusBarContainer from '@/components/status-bar/container';
import SiteActions from '@/components/site-actions';
import AccountModals from '@/components/account-modals';
import { PlatformProvider } from '@/lib/platform-provider';
import { Inter } from 'next/font/google';
import type { Metadata } from 'next';
import { SettingsProvider } from '@/lib/settings-provider';
import { StatusBarProvider } from '@/lib/status-bar/context';
import { ThemeProvider } from '@/components/theme-provider';
import { Toaster } from '@/components/ui/toaster';
import { CountryProvider } from '@/lib/country-provider';
import { themeClassValues } from '@/lib/theme-options';
import './globals.css';

const inter = Inter({
    subsets: ['latin'],
    display: 'swap'
});

const APP_NAME = process.env.NEXT_PUBLIC_APPLICATION_NAME || 'Max Tune';

export const metadata: Metadata = {
    metadataBase: new URL('https://max-tune.onrender.com/'), // Site URL
    applicationName: APP_NAME,
    title: {
        default: `${APP_NAME} — max-quality music downloads`,
        template: `%s — ${APP_NAME}`
    },
    description: 'Max Tune is a multi-platform music downloader for high-quality audio, built and maintained by Aliyyan.',
    creator: 'Aliyyan',
    authors: [{ name: 'Aliyyan' }],
    openGraph: {
        title: `${APP_NAME} — max-quality music downloads`,
        description: 'Download high-quality music across supported platforms with a clean, fleet-powered downloader.',
        siteName: APP_NAME,
        images: [{ url: '/logo/maxtune-wordmark.png', width: 1080, height: 349, alt: 'Max Tune logo' }]
    },
    keywords: [
        APP_NAME,
        'MaxTune',
        'music downloader',
        'hi-res audio',
        'lossless music',
        'qobuz',
        'deezer',
        'tidal',
        'spotify',
        'apple music',
        'amazon music',
        'flac',
        'alac',
        'mp3',
        'aac',
        'opus',
        'wav'
    ]
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
    return (
        <html lang='en' suppressHydrationWarning>
            <body className={`${inter.className} antialiased`} suppressHydrationWarning>
                <CountryProvider>
                    <PlatformProvider>
                        <StatusBarProvider>
                            <SettingsProvider>
                                <ThemeProvider attribute='class' defaultTheme='dark' enableSystem themes={themeClassValues}>
                                    <ParticlesLoader className='z-[-1] h-full w-full fixed' />
                                    <div className='fixed justify-between items-start flex w-full max-w-screen p-4 z-[10]'>
                                        <div className='flex flex-col gap-2'>
                                            <SettingsForm />
                                            <PlayerVolume />
                                        </div>
                                        <SiteActions />
                                    </div>
                                    <div className='flex flex-col min-h-screen'>
                                        <main className='px-6 pb-12 pt-32 md:pt-24 2xl:pt-60 min-h-full flex-1 flex flex-col items-center justify-center gap-2 z-[2] overflow-x-hidden max-w-screen overflow-y-hidden'>
                                            {children}
                                        </main>
                                        <Toaster />
                                        <RecentPlayer />
                                        <StatusBarContainer />
                                        <DownloadResumer />
                                        <PushManager />
                                        <AccountModals />
                                        <AdminPanel />
                                    </div>
                                </ThemeProvider>
                            </SettingsProvider>
                        </StatusBarProvider>
                    </PlatformProvider>
                </CountryProvider>
            </body>
        </html>
    );
}
