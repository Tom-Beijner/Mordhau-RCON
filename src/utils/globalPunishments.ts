export type GlobalPunishmentStatus =
    | "applied"
    | "already-banned"
    | "skipped"
    | "unavailable"
    | "failed";

export interface GlobalPunishmentResult {
    name: string;
    status: GlobalPunishmentStatus;
    result: string;
}

export interface GlobalPunishmentSummary {
    total: number;
    applied: number;
    alreadyBanned: number;
    skipped: number;
    unavailable: number;
    failed: number;
}

export const GLOBAL_PUNISHMENT_CONCURRENCY = 4;
export const GLOBAL_PUNISHMENT_OPERATION_TIMEOUT_MS = 10000;

export interface GlobalBanServer {
    options: { ignoreGlobalPunishments: boolean };
    connected: boolean;
    authenticated: boolean;
    getBannedPlayer(
        id: string
    ): Promise<{ duration: { isEqualTo(value: number): boolean } } | null>;
    send(command: string): Promise<string>;
    say(message: string): Promise<unknown>;
}

/**
 * Apply a global ban on one server. Never throws: every outcome, including an
 * RCON error or timeout, is returned as a classified result so the caller can
 * continue with the remaining servers.
 */
export async function banPlayerOnServer(
    server: GlobalBanServer,
    player: { id: string; name?: string },
    duration?: { toString(): string },
    reason?: string,
    timeoutMs: number = GLOBAL_PUNISHMENT_OPERATION_TIMEOUT_MS
): Promise<Omit<GlobalPunishmentResult, "name">> {
    const playerId = player.id;
    if (server.options.ignoreGlobalPunishments) {
        return { status: "skipped", result: "Ignores global punishments" };
    }

    if (!server.connected || !server.authenticated) {
        return {
            status: "unavailable",
            result: `Not ${
                !server.connected ? "connected" : "authenticated"
            } to server`,
        };
    }

    const bannedPlayer = await withTimeout(
        server.getBannedPlayer(playerId),
        timeoutMs,
        "Reading banlist"
    );

    if (bannedPlayer?.duration.isEqualTo(0)) {
        return {
            status: "already-banned",
            result: "Player is currently permanently banned",
        };
    }

    if (bannedPlayer) {
        await withTimeout(
            server.send(`unban ${playerId}`),
            timeoutMs,
            "Unbanning player"
        );
    }

    let result = await withTimeout(
        server.send(
            `ban ${playerId} ${duration || 0} ${reason || "None given"}`
        ),
        timeoutMs,
        "Banning player"
    );
    result = result.split("\n")[0].trim();

    if (!result.includes("processed successfully")) {
        return { status: "failed", result };
    }

    try {
        Promise.resolve(
            server.say(`${player.name} has been globally banned by an admin.`)
        ).catch(() => undefined);
    } catch {
        // The ban is already applied; a failed announcement is not a failure.
    }

    return { status: "applied", result };
}

/**
 * Reject when an operation does not settle within the given time. The wrapped
 * promise still gets handlers attached so a late rejection is not unhandled.
 */
export function withTimeout<T>(
    promise: Promise<T>,
    ms: number,
    label: string
): Promise<T> {
    return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(
            () => reject(new Error(`${label} timed out after ${ms}ms`)),
            ms
        );

        promise.then(
            (value) => {
                clearTimeout(timer);
                resolve(value);
            },
            (error) => {
                clearTimeout(timer);
                reject(error);
            }
        );
    });
}

/**
 * Run a worker over every item with a bounded number of concurrent workers.
 * Results keep input order. The worker is expected to handle its own errors.
 */
export async function mapWithConcurrency<T, R>(
    items: T[],
    limit: number,
    worker: (item: T) => Promise<R>
): Promise<R[]> {
    const results: R[] = new Array(items.length);
    const concurrency = Math.max(1, Math.min(limit, items.length));
    let nextIndex = 0;

    const run = async () => {
        while (nextIndex < items.length) {
            const index = nextIndex++;
            results[index] = await worker(items[index]);
        }
    };

    await Promise.all(
        Array.from({ length: concurrency }, () => run())
    );

    return results;
}

/**
 * Run one isolated task per server. A throwing task becomes that server's
 * failed result instead of aborting the other servers.
 */
export async function runGlobalPunishments(
    serverNames: string[],
    concurrency: number,
    worker: (serverName: string) => Promise<Omit<GlobalPunishmentResult, "name">>
): Promise<GlobalPunishmentResult[]> {
    return mapWithConcurrency(serverNames, concurrency, async (name) => {
        try {
            return { name, ...(await worker(name)) };
        } catch (error) {
            return {
                name,
                status: "failed",
                result: `${error?.message || error}`,
            };
        }
    });
}

export function summarizeGlobalPunishments(
    results: GlobalPunishmentResult[]
): GlobalPunishmentSummary {
    const summary: GlobalPunishmentSummary = {
        total: results.length,
        applied: 0,
        alreadyBanned: 0,
        skipped: 0,
        unavailable: 0,
        failed: 0,
    };

    for (const result of results) {
        switch (result.status) {
            case "applied":
                summary.applied++;
                break;
            case "already-banned":
                summary.alreadyBanned++;
                break;
            case "skipped":
                summary.skipped++;
                break;
            case "unavailable":
                summary.unavailable++;
                break;
            case "failed":
                summary.failed++;
                break;
        }
    }

    return summary;
}

export function buildGlobalPunishmentFields(
    results: GlobalPunishmentResult[]
): { name: string; value: string }[] {
    const groups: [string, GlobalPunishmentStatus][] = [
        ["Applied servers", "applied"],
        ["Failed servers", "failed"],
        ["Skipped servers (ignore global punishments)", "skipped"],
        ["Unavailable servers", "unavailable"],
        ["Already permanently banned", "already-banned"],
    ];

    return groups
        .map(([name, status]) => ({
            name,
            results: results.filter((result) => result.status === status),
        }))
        .filter((group) => group.results.length)
        .map((group) => ({
            name: group.name,
            value: group.results
                .map((result) => `${result.name} (${result.result})`)
                .join("\n"),
        }));
}

export function describeGlobalPunishmentSummary(
    summary: GlobalPunishmentSummary
): string {
    const details = [
        ["skipped by opt-out", summary.skipped],
        ["unavailable", summary.unavailable],
        ["already permanently banned", summary.alreadyBanned],
        ["failed", summary.failed],
    ]
        .filter(([, count]) => (count as number) > 0)
        .map(([label, count]) => `${count} ${label}`);

    const base = `Applied on ${summary.applied} of ${summary.total} servers`;

    return details.length ? `${base} (${details.join(", ")}).` : `${base}.`;
}

