import type { MetadataRoute } from 'next';

export default function manifest(): MetadataRoute.Manifest {
    const appName = process.env.NEXT_PUBLIC_APPLICATION_NAME || 'Max Tune';
    return {
        name: appName,
        short_name: appName,
        description: 'A multi-platform music downloader for high-quality audio, built and maintained by Aliyyan.',
        start_url: '/',
        scope: '/',
        display: 'standalone',
        background_color: '#090711',
        theme_color: '#151225',
        orientation: 'portrait',
        categories: ['music', 'entertainment', 'utilities'],
        icons: [
            {
                src: '/icons/maxtune-192.png',
                sizes: '192x192',
                type: 'image/png',
                purpose: 'any'
            },
            {
                src: '/icons/maxtune-512.png',
                sizes: '512x512',
                type: 'image/png',
                purpose: 'any'
            },
            {
                src: '/icons/maxtune-maskable-512.png',
                sizes: '512x512',
                type: 'image/png',
                purpose: 'maskable'
            }
        ]
    };
}
