'use client';

import React from 'react';
import { Button } from './ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from './ui/dialog';
import { HeartIcon, ExternalLinkIcon, HandHeartIcon, MessagesSquareIcon } from 'lucide-react';
import { FaDiscord } from '@react-icons/all-files/fa/FaDiscord';
import { FaGithub } from '@react-icons/all-files/fa/FaGithub';

const PATREON_URL = 'https://www.patreon.com/cw/Aliyyan/membership';
const GITHUB_URL = 'https://github.com/Aliyyan007/max-tune';
const DISCORD_URL = 'https://discord.com/invite/PJrjmmhHBe';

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
                    <HandHeartIcon className='size-4' />
                </a>
            </Button>
            <Dialog>
                <DialogTrigger asChild>
                    <Button variant='outline' size='icon' title='Community and source code' aria-label='Community and source code' className='h-9 w-9 rounded-full bg-background/70 backdrop-blur-sm'>
                        <MessagesSquareIcon className='size-4' />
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
