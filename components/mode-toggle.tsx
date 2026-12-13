'use client';

import * as React from 'react';
import { useTheme } from 'next-themes';
import { themeGroups as themes } from '@/lib/theme-options';
import { markUserThemeChoice } from './theme-provider';

import { Button } from '@/components/ui/button';
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuLabel,
    DropdownMenuRadioGroup,
    DropdownMenuRadioItem,
    DropdownMenuTrigger
} from '@/components/ui/dropdown-menu';
import { ChevronDownIcon } from 'lucide-react';
import { useEffect, useState } from 'react';

export const getHex = (themeValue: string, resolvedTheme: string | undefined): string => {
    if (themeValue === 'auto') {
        return resolvedTheme === 'light' ? '#000000' : '#FFFFFF';
    }

    return themes.flatMap((group) => group.themes).find((theme) => theme.value.toLowerCase() === themeValue.toLowerCase())?.hex || '#FFFFFFF';
};

export { themes };

export function ModeToggle() {
    const { setTheme, theme } = useTheme();
    const [position, setPosition] = useState<string>(theme!);

    const chooseTheme = (value: string) => {
        markUserThemeChoice();
        setPosition(value);
        setTheme(value);
    };

    useEffect(() => {
        if (theme) setPosition(theme);
    }, [theme]);

    return (
        <DropdownMenu>
            <DropdownMenuTrigger asChild>
                <Button variant='outline' className='flex gap-2 items-center'>
                    <p className='capitalize'>{position}</p>
                    <ChevronDownIcon />
                </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align='start'>
                <DropdownMenuRadioGroup
                    value={position}
                    onValueChange={chooseTheme}
                >
                    {themes.map((theme) => (
                        <DropdownMenuRadioGroup key={theme.group} value={position}>
                            <DropdownMenuLabel className='capitalize'>{theme.group}</DropdownMenuLabel>
                            {theme.themes.map((theme) => (
                                <DropdownMenuRadioItem
                                    key={theme.value}
                                    value={theme.value}
                                    className='capitalize'
                                    onClick={() => chooseTheme(theme.value)}
                                >
                                    {theme.label}
                                </DropdownMenuRadioItem>
                            ))}
                        </DropdownMenuRadioGroup>
                    ))}
                </DropdownMenuRadioGroup>
            </DropdownMenuContent>
        </DropdownMenu>
    );
}
