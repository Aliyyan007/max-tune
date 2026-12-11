'use client';

import axios from 'axios';
import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import ReleaseCard from '@/components/release-card';
import SearchBar from '@/components/search-bar/search-bar';
import { Button } from '@/components/ui/button';
import { Disc3Icon, DiscAlbumIcon, UsersIcon } from 'lucide-react';
import { DropdownMenu, DropdownMenuContent, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { FilterDataType, filterExplicit, QobuzAlbum, QobuzArtist, QobuzSearchFilters, QobuzSearchResults, QobuzTrack } from '@/lib/qobuz-dl';
import { getTailwindBreakpoint } from '@/lib/utils';
import { motion, useAnimation } from 'motion/react';
import { Skeleton } from '@/components/ui/skeleton';
import { useInView } from 'react-intersection-observer';
import { useSettings } from '@/lib/settings-provider';
import { useTheme } from 'next-themes';
import { useCountry } from '@/lib/country-provider';
import PlatformPicker from '@/components/platform-picker';
import SiteNotice from '@/components/site-notice';
import AccountStatusPanel from '@/components/account-status-panel';
import RecentDownloads from '@/components/recent-downloads';
import { usePlatform } from '@/lib/platform-provider';
import { serviceHeaders } from '@/lib/service-tokens';

const APP_NAME = process.env.NEXT_PUBLIC_APPLICATION_NAME || 'Max Tune';

export const filterData: FilterDataType = [
    {
        label: 'Albums',
        value: 'albums',
        icon: DiscAlbumIcon
    },
    {
        label: 'Tracks',
        value: 'tracks',
        icon: Disc3Icon
    },
    {
        label: 'Artists',
        value: 'artists',
        icon: UsersIcon
    }
];

function withEmptySections(data: QobuzSearchResults): QobuzSearchResults {
    const next = { ...data } as any;
    for (const filter of filterData) {
        if (!next[filter.value]) next[filter.value] = { total: 0, offset: 0, limit: 0, items: [] };
    }
    return next;
}

function mergeEnrichedResults(previous: QobuzSearchResults | null, incoming: QobuzSearchResults): QobuzSearchResults {
    if (!previous || previous.query !== incoming.query) return incoming;
    const merged = { ...incoming } as any;
    for (const filter of filterData) {
        const priorItems = (previous as any)[filter.value]?.items ?? [];
        const freshItems = (incoming as any)[filter.value]?.items ?? [];
        if (priorItems.length > freshItems.length) {
            merged[filter.value] = {
                ...(incoming as any)[filter.value],
                items: [...freshItems, ...priorItems.slice(freshItems.length)]
            };
        }
    }
    return merged;
}

const SearchView = () => {
    const { resolvedTheme } = useTheme();
    const [results, setResults] = useState<QobuzSearchResults | null>(null);
    const [searchField, setSearchField] = useState<QobuzSearchFilters>('albums');
    const [query, setQuery] = useState<string>('');
    const [loading, setLoading] = useState<boolean>(false);
    const [searching, setSearching] = useState<boolean>(false);
    const [searchError, setSearchError] = useState<string>('');
    const searchSeq = useRef(0);
    const searchAbort = useRef<AbortController | null>(null);
    const { settings } = useSettings();
    const { country } = useCountry();
    const { platform } = usePlatform();

    useEffect(() => {
        console.log(`%c${process.env.NEXT_PUBLIC_APPLICATION_NAME}`, 'font-size: 25px; font-weight: bold;');
        if (process.env.NEXT_PUBLIC_DISCORD) {
            console.log(`Discord: ${process.env.NEXT_PUBLIC_DISCORD}`);
        }
        if (process.env.NEXT_PUBLIC_GITHUB) {
            console.log(`GitHub: ${process.env.NEXT_PUBLIC_GITHUB}`);
        }
    }, []);

    const FilterIcon = filterData.find((fd) => fd.value == searchField)?.icon || Disc3Icon;

    const [scrollTrigger, isInView] = useInView();

    const fetchMore = async () => {
        if (loading || !results) return;
        const currentResults = results;
        const currentSection = currentResults[searchField];
        if (!currentSection) return;
        setLoading(true);
        const filter = filterData.find((fd) => fd.value == searchField) || filterData[0];
        const route = filter.searchRoute || 'get-music';
        try {
            const response = await axios.get(`/api/${route}?q=${encodeURIComponent(query)}&offset=${currentSection.items.length}&source=${platform}`, {
                headers: { 'Token-Country': country, ...serviceHeaders() }
            });
            if (response.status !== 200) return;
            const incomingSection = response.data?.data?.[searchField];
            if (!Array.isArray(incomingSection?.items)) return;
            setResults((previous) => {
                // Pagination responses are only valid for the exact result object
                // that requested them. Platform switches clear that object while
                // older provider requests are still in flight.
                if (previous !== currentResults) return previous;
                const previousSection = previous[searchField];
                if (!previousSection) return previous;
                return {
                    ...previous,
                    [searchField]: {
                        ...previousSection,
                        ...incomingSection,
                        items: [...previousSection.items, ...incomingSection.items].filter(Boolean)
                    }
                };
            });
        } catch {
            // A failed page must not wedge infinite scroll; the sentinel remains
            // visible and the user can retry by scrolling or searching again.
        } finally {
            setLoading(false);
        }
    };

    useEffect(() => {
        if (searching) return;
        const section = results?.[searchField];
        if (isInView && section && section.total > section.items.length && !loading) fetchMore();
        if (results?.switchTo) {
            setSearchField(results.switchTo);
        }
    }, [isInView, results, loading, searchField]);

    const cardRef = useRef<HTMLDivElement | null>(null);
    const [cardHeight, setCardHeight] = useState<number>(0);

    useEffect(() => {
        const element = cardRef.current;

        if (!element) {
            return;
        }

        const resizeObserver = new ResizeObserver((entries) => {
            for (const entry of entries) {
                if (entry.target === element) {
                    setCardHeight(entry.contentRect.height);
                }
            }
        });

        resizeObserver.observe(element);

        return () => {
            resizeObserver.disconnect();
        };
    }, [results, settings.explicitContent, searchField]);

    useLayoutEffect(() => {
        const handleResize = () => {
            if (typeof window !== 'undefined') {
                setNumRows(rowsMap[getTailwindBreakpoint(window.innerWidth)]);
            }
        };

        handleResize();

        window.addEventListener('resize', handleResize);

        return () => {
            window.removeEventListener('resize', handleResize);
        };
    }, []);

    const rowsMap = {
        sm: 3,
        md: 5,
        lg: 6,
        xl: 7,
        '2xl': 7,
        base: 2
    };

    const [numRows, setNumRows] = useState(0);

    const [mounted, setMounted] = useState(false);

    useEffect(() => {
        setMounted(true);
    }, []);

    const logoAnimationControls = useAnimation();
    useEffect(() => {
        if (mounted)
            setTimeout(
                () =>
                    logoAnimationControls.start({
                        opacity: 1,
                        y: 0,
                        transition: { duration: 0.5, type: 'spring' }
                    }),
                100
            );
    }, [logoAnimationControls, mounted]);

    const onSearch = async (query: string, searchFieldInput: string = searchField) => {
        const seq = ++searchSeq.current;
        searchAbort.current?.abort();
        const controller = new AbortController();
        searchAbort.current = controller;
        setQuery(query);
        setSearchError('');
        const filter = filterData.find((filter) => filter.value === searchFieldInput) || filterData[0];
        const headers = {
            'Token-Country': country,
            ...serviceHeaders()
        };
        const url = `/api/${filter.searchRoute ? filter.searchRoute : 'get-music'}?q=${encodeURIComponent(query)}&offset=0&source=${platform}`;
        // Render the light catalog response as soon as it lands, then replace it
        // with the fully enriched rows in-place. Detail enrichment can legitimately
        // take several seconds on some providers and should not leave the page blank.
        // Superseded searches are aborted too — sequence guards alone stop stale
        // UI writes, but they do not stop the server/provider work behind them.
        const fullRequest = axios.get(url, { headers, signal: controller.signal });
        fullRequest.catch(() => {}); // a superseded search must not surface as an unhandled rejection
        let quickSet = false;
        try {
            if (!filter.searchRoute) {
                try {
                    const quickResponse = await axios.get(`${url}&light=1`, { headers, signal: controller.signal });
                    if (seq !== searchSeq.current) return;
                    if (quickResponse.status === 200) {
                        quickSet = true;
                        setLoading(false);
                        if (searchField !== searchFieldInput) setSearchField(searchFieldInput as QobuzSearchFilters);
                        setResults(withEmptySections(quickResponse.data.data));
                        setSearching(false);
                    }
                } catch {}
            }
            const response = await fullRequest;
            if (seq !== searchSeq.current) return;
            if (response.status === 200) {
                setLoading(false);
                if (searchField !== searchFieldInput) setSearchField(searchFieldInput as QobuzSearchFilters);
                const enriched = withEmptySections(response.data.data);
                setResults((previous) => mergeEnrichedResults(previous, enriched));
            }
        } catch (error: any) {
            if (seq === searchSeq.current && !quickSet && error?.code !== 'ERR_CANCELED') setSearchError(error?.response.data?.error || error.message || 'An error occurred.');
        }
        if (seq === searchSeq.current) setSearching(false);
    };

    useEffect(() => {
        return () => searchAbort.current?.abort();
    }, []);

    useEffect(() => {
        if (country && query) onSearch(query);
    }, [country]);

    useEffect(() => {
        setResults(null);
        if (query) onSearch(query);
    }, [platform]);

    const filteredResults = useMemo(() => (results ? filterExplicit(results, settings.explicitContent) : null), [results, settings.explicitContent]);
    const visibleItems = filteredResults?.[searchField]?.items ?? [];
    const activeSection = results?.[searchField];

    return (
        <>
            <div className='w-full max-w-[720px] space-y-4'>
                {!query && !results && <SiteNotice />}
                <motion.div
                    className='flex flex-col select-none cursor-pointer'
                    onClick={() => {
                        logoAnimationControls.start({
                            scale: [1, 1.1, 1],
                            transition: { duration: 0.4, ease: 'easeInOut' }
                        });
                        searchSeq.current++;
                        searchAbort.current?.abort();
                        setQuery('');
                        setResults(null);
                        setSearchField('albums');
                        setLoading(false);
                    }}
                    initial={{ opacity: 0, y: -25 }}
                    animate={logoAnimationControls}
                    transition={{ duration: 0.5 }}
                >
                    {mounted ? (
                        <img
                            src='/logo/maxtune-wordmark.png'
                            alt={APP_NAME}
                            width={340}
                            height={110}
                            className={`mx-auto h-auto w-[min(340px,100%)] z-[5] ${resolvedTheme === 'light' ? 'invert' : ''}`}
                        />
                    ) : (
                        <div className='min-h-[110px] min-w-[10px]' />
                    )}
                </motion.div>
                <div className='flex w-full flex-col items-center justify-center'>
                    <SearchBar onSearch={onSearch} searching={searching} setSearching={setSearching} query={query} />

                    <div className='flex w-full max-w-[652px] items-center justify-start'>
                        <div className='flex items-center justify-start gap-2'>
                            <PlatformPicker />
                            <DropdownMenu>
                            <DropdownMenuTrigger asChild>
                                <Button
                                    variant='outline'
                                    className='my-2 flex gap-2 focus-visible:outline-none focus-visible:ring-transparent select-none shadow-none outline-none !z-[99]'
                                >
                                    <FilterIcon />
                                    <span className='capitalize'>{searchField}</span>
                                </Button>
                            </DropdownMenuTrigger>
                            <DropdownMenuContent>
                                <DropdownMenuRadioGroup value={searchField} onValueChange={setSearchField as React.Dispatch<React.SetStateAction<string>>}>
                                    {filterData.map((type, index) => (
                                        <DropdownMenuRadioItem key={index} value={type.value}>
                                            {type.label}
                                        </DropdownMenuRadioItem>
                                    ))}
                                </DropdownMenuRadioGroup>
                            </DropdownMenuContent>
                            </DropdownMenu>
                        </div>
                    </div>
                    <AccountStatusPanel expanded={!query && !results} />
                    {searchError && (
                        <p className='text-destructive w-full text-center font-semibold'>
                            {typeof searchError === 'object' ? JSON.stringify(searchError) : searchError}
                        </p>
                    )}
                </div>
            </div>

            {!query && !results && <RecentDownloads />}

            <div>
                {results && (
                    <div className='my-6 w-screen mx-auto max-w-[1600px] pb-20'>
                        <div
                            className='grid grid-cols-2 sm:grid-cols-3 md:grid-cols-5 lg:grid-cols-6 xl:grid-cols-7 gap-4 w-full px-6 overflow-visible'
                            style={{
                                maxHeight: `${(Math.ceil(visibleItems.length / numRows) + 2) * (cardHeight + 16)}px`
                            }}
                        >
                            {visibleItems.map(
                                (result: QobuzAlbum | QobuzTrack | QobuzArtist, index: number) => {
                                    if (!result) return null;
                                    return (
                                        <ReleaseCard
                                            key={`${index}-${result.id}-${searchField}`}
                                            result={result}
                                            resolvedTheme={String(resolvedTheme)}
                                            ref={index === 0 ? cardRef : null}
                                        />
                                    );
                                }
                            )}
                            {activeSection &&
                                activeSection.items.length < activeSection.total &&
                                [
                                    ...Array(
                                        activeSection.total > activeSection.items.length + 30
                                            ? 30
                                            : activeSection.total - activeSection.items.length
                                    )
                                ].map((_, index) => {
                                    return (
                                        <div key={index} className='relative w-full'>
                                            <Skeleton
                                                className='relative w-full aspect-square group select-none rounded-sm overflow-hidden'
                                                ref={index === 0 ? scrollTrigger : null}
                                            />
                                            <div className='h-[40px]'></div>
                                        </div>
                                    );
                                })}
                        </div>
                        {activeSection && activeSection.items.length >= activeSection.total && (
                            <div className='w-full h-[40px] text-lg flex items-center justify-center font-semibold pt-8'>No more {searchField} to show.</div>
                        )}
                    </div>
                )}
            </div>
        </>
    );
};

export default SearchView;
