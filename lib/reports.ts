import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { cmd, kvGet, kvSet, queueEnabled } from './queue';

export type ReportStatus = 'open' | 'resolved';

export type UserReport = {
    id: string;
    at: number;
    category: string;
    platform: string;
    subject: string;
    details: string;
    contact: string;
    page: string;
    userAgent: string;
    ipHash: string;
    status: ReportStatus;
    statusAt?: number;
};

const REPORT_INDEX_KEY = 'reports:index';
const reportKey = (id: string) => `report:${id}`;
const localFile = () => path.join(process.cwd(), 'data', 'user-reports.jsonl');

function appendLocalReport(record: UserReport) {
    try {
        const file = localFile();
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.appendFileSync(file, JSON.stringify(record) + '\n', { mode: 0o600 });
    } catch {}
}

function readLocalReports(): UserReport[] {
    try {
        const file = localFile();
        if (!fs.existsSync(file)) return [];
        const byId = new Map<string, UserReport>();
        for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
            if (!line.trim()) continue;
            try {
                const report = JSON.parse(line) as UserReport;
                if (report?.id) byId.set(report.id, report);
            } catch {}
        }
        return [...byId.values()];
    } catch {
        return [];
    }
}

function sortReports(reports: UserReport[]) {
    const rank = (report: UserReport) => (report.status === 'open' ? 0 : 1);
    return reports.sort((a, b) => rank(a) - rank(b) || b.at - a.at);
}

export async function createUserReport(input: Omit<UserReport, 'id' | 'at' | 'status'>): Promise<UserReport> {
    const record: UserReport = {
        ...input,
        id: crypto.randomUUID(),
        at: Date.now(),
        status: 'open'
    };
    if (queueEnabled()) {
        try {
            await kvSet(reportKey(record.id), JSON.stringify(record));
            await cmd('LPUSH', REPORT_INDEX_KEY, record.id);
            await cmd('LTRIM', REPORT_INDEX_KEY, 0, 199);
        } catch {}
    }
    appendLocalReport(record);
    return record;
}

export async function listUserReports(limit = 80): Promise<UserReport[]> {
    const byId = new Map<string, UserReport>();
    for (const report of readLocalReports()) byId.set(report.id, report);
    if (queueEnabled()) {
        try {
            const ids = await cmd('LRANGE', REPORT_INDEX_KEY, 0, Math.max(limit - 1, 0));
            if (Array.isArray(ids)) {
                const rows = await Promise.all(ids.map((id) => kvGet(reportKey(String(id))).catch(() => null)));
                for (const row of rows) {
                    if (!row) continue;
                    try {
                        const report = JSON.parse(row) as UserReport;
                        if (report?.id) byId.set(report.id, report);
                    } catch {}
                }
            }
        } catch {}
    }
    return sortReports([...byId.values()]).slice(0, limit);
}

export async function updateUserReportStatus(id: string, status: ReportStatus): Promise<UserReport | null> {
    const existing = (await listUserReports(200)).find((report) => report.id === id);
    if (!existing) return null;
    const next: UserReport = { ...existing, status, statusAt: Date.now() };
    if (queueEnabled()) await kvSet(reportKey(id), JSON.stringify(next)).catch(() => {});
    appendLocalReport(next);
    return next;
}

function removeLocalReport(id: string) {
    try {
        const file = localFile();
        if (!fs.existsSync(file)) return;
        const kept: string[] = [];
        for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
            if (!line.trim()) continue;
            try {
                if ((JSON.parse(line) as UserReport)?.id !== id) kept.push(line);
            } catch {
                kept.push(line);
            }
        }
        fs.writeFileSync(file, kept.length ? `${kept.join('\n')}\n` : '', { mode: 0o600 });
    } catch {}
}

export async function deleteUserReport(id: string): Promise<boolean> {
    const existing = (await listUserReports(200)).find((report) => report.id === id);
    if (!existing) return false;
    if (queueEnabled()) {
        await Promise.all([cmd('LREM', REPORT_INDEX_KEY, 0, id).catch(() => null), cmd('DEL', reportKey(id)).catch(() => null)]);
    }
    removeLocalReport(id);
    return true;
}
