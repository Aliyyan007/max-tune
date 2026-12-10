'use client';

import dynamic from 'next/dynamic';
import { useSettings } from '@/lib/settings-provider';
import { cn } from '@/lib/utils';

const ParticlesComponent = dynamic(() => import('./particles'), { ssr: false });

export default function ParticlesLoader({ className }: { className: string }) {
    const { settings } = useSettings();
    if (!settings.particles) return <div className={cn(className, 'bg-background')} />;
    return <ParticlesComponent className={className} />;
}
