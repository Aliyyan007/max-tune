'use client';

import React from 'react';
import { Button } from './ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from './ui/dialog';
import { HeartIcon, ExternalLinkIcon } from 'lucide-react';
import { FaDiscord } from '@react-icons/all-files/fa/FaDiscord';
import { FaGithub } from '@react-icons/all-files/fa/FaGithub';

const PATREON_URL = 'https://www.patreon.com/cw/Aliyyan/membership';
const GITHUB_URL = 'https://github.com/Aliyyan007/max-tune';
const DISCORD_URL = 'https://discord.com/invite/PJrjmmhHBe';

// Patreon's 2023 logomark, inlined so it inherits the button color cleanly.
function PatreonMark({ className }: { className?: string }) {
    return (
        <svg viewBox='0 0 1080 1080' fill='currentColor' aria-hidden='true' className={className}>
            <path d='M1033.05,324.45c-0.19-137.9-107.59-250.92-233.6-291.7c-156.48-50.64-362.86-43.3-512.28,27.2C106.07,145.41,49.18,332.61,47.06,519.31c-1.74,153.5,13.58,557.79,241.62,560.67c169.44,2.15,194.67-216.18,273.07-321.33c55.78-74.81,127.6-95.94,216.01-117.82C929.71,603.22,1033.27,483.3,1033.05,324.45z' />
        </svg>
    );
}

function CommunitySourceMark() {
    return (
        <span className='relative inline-flex size-4 items-center justify-center'>
            <FaGithub className='size-4' />
            <span className='absolute -bottom-1 -right-1 flex size-3 items-center justify-center rounded-full bg-background ring-1 ring-border'>
                <FaDiscord className='size-2 text-[#5865F2]' />
            </span>
        </span>
    );
}

export default function SiteActions() {
    return (
        <div className='flex gap-2 items-center'>
            <Button
                variant='outline'
                size='icon'
                asChild
                title='Support Max Tune on Patreon'
                className='h-9 w-9 rounded-full border-[#FF424D]/20 bg-[#FF424D] px-0 text-white shadow-sm hover:bg-[#f23843] hover:text-white'
            >
                <a href={PATREON_URL} target='_blank' rel='noopener noreferrer' aria-label='Support Max Tune on Patreon' className='flex items-center justify-center'>
                    <PatreonMark className='size-4' />
                </a>
            </Button>
            <Dialog>
                <DialogTrigger asChild>
                    <Button variant='outline' size='icon' title='Community and source code' aria-label='Community and source code' className='h-9 w-9 rounded-full bg-background/70 backdrop-blur-sm'>
                        <CommunitySourceMark />
                    </Button>
                </DialogTrigger>
                <DialogContent className='max-w-md'>
                    <DialogHeader>
                        <DialogTitle>Community & source</DialogTitle>
                        <DialogDescription>
                            Max Tune is built and maintained by Aliyyan. It is open source — use the project channel for help, feedback, deployment questions, and contributor discussion.
                        </DialogDescription>
                    </DialogHeader>
                    <div className='space-y-3'>
                        <a href={DISCORD_URL} target='_blank' rel='noopener noreferrer' className='group flex items-center gap-3 rounded-xl border p-3 transition-colors hover:bg-accent'>
                            <span className='flex size-10 shrink-0 items-center justify-center rounded-lg bg-[#5865F2]/10 text-[#5865F2]'>
                                <FaDiscord className='size-5' />
                            </span>
                            <span className='min-w-0 flex-1'>
                                <span className='flex items-center gap-1.5 font-medium'>
                                    Global Friends Discord
                                    <ExternalLinkIcon className='size-3.5 opacity-50 transition-opacity group-hover:opacity-100' />
                                </span>
                                <span className='block text-sm text-muted-foreground'>Contact the developer and join the community channel.</span>
                            </span>
                        </a>
                        <a href={GITHUB_URL} target='_blank' rel='noopener noreferrer' className='group flex items-center gap-3 rounded-xl border p-3 transition-colors hover:bg-accent'>
                            <span className='flex size-10 shrink-0 items-center justify-center rounded-lg bg-muted'>
                                <FaGithub className='size-5' />
                            </span>
                            <span className='min-w-0 flex-1'>
                                <span className='flex items-center gap-1.5 font-medium'>
                                    GitHub repository
                                    <ExternalLinkIcon className='size-3.5 opacity-50 transition-opacity group-hover:opacity-100' />
                                </span>
                                <span className='block text-sm text-muted-foreground'>Open source — inspect the code, report issues, or contribute.</span>
                            </span>
                        </a>
                        <div className='rounded-lg border border-rose-500/20 bg-rose-500/5 p-3 text-sm text-muted-foreground'>
                            <span className='mb-1 flex items-center gap-2 font-medium text-foreground'>
                                <HeartIcon className='size-4 text-rose-500' />
                                Keep the fleet running
                            </span>
                            Patreon support pays for worker compute, cache storage, and decryptor capacity.
                        </div>
                    </div>
                </DialogContent>
            </Dialog>
        </div>
    );
}
