/**
 * Rules for a readable lead activity feed: one row per status change, and
 * routine events (sends, verification, first lines) kept small and grouped.
 */

export type TimelineEvent = {
    id: string;
    event_type: string;
    event_timestamp: string;
    campaign_name?: string | null;
    lead_email?: string | null;
    displayLabel?: string | null;
    source?: string | null;
    synthetic?: boolean;
};

/** "prep" and "email" runs are grouped; "status" rows are only made compact. */
export type MinorEventKind = "prep" | "email" | "status";

export type TimelineRow<T> =
    | { type: "event"; event: T; minor: MinorEventKind | null }
    | { type: "group"; id: string; kind: MinorEventKind; label: string; events: T[] };

/** Instantly echoes a status we set back to us, usually within a second. */
const STATUS_ECHO_WINDOW_MS = 10 * 60 * 1000;

const STATUS_ALIASES: Record<string, string> = {
    "closed won": "won",
    closed: "won",
};

const STATUS_EVENT_TYPES = new Set([
    "lead_interested",
    "lead_meeting_booked",
    "lead_meeting_completed",
    "lead_closed",
    "lead_not_interested",
    "lead_wrong_person",
    "lead_neutral",
    "lead_no_show",
    "lead_out_of_office",
]);

const REPLY_EVENT_TYPES = new Set(["reply_received", "reply", "replied"]);

const PREP_EVENT_TYPES = new Set([
    "email_found",
    "email_not_found",
    "email_verified",
    "first_line_written",
    "added_to_campaign",
]);

const EMAIL_EVENT_TYPES = new Set(["email_sent", "email_opened"]);

function normalize(value?: string | null) {
    return String(value || "").toLowerCase().replace(/[_\s]+/g, " ").trim();
}

function timeMs(event: TimelineEvent) {
    const ms = new Date(event.event_timestamp).getTime();
    return Number.isNaN(ms) ? null : ms;
}

function campaignKey(event: TimelineEvent) {
    return `${normalize(event.lead_email)}::${normalize(event.campaign_name)}`;
}

/** The status an event sets ("interested", "warm follow up"), or null if it sets none. */
export function statusKey(event: TimelineEvent): string | null {
    const rawType = String(event.event_type || "").trim();
    const type = rawType.toLowerCase();
    let key: string;
    if (type === "interest_status_set" || type === "interest_change") {
        key = normalize(event.displayLabel).replace(/^marked as /, "").replace(/^lead /, "");
        if (!key || key === "interest status set") return null;
    } else if (STATUS_EVENT_TYPES.has(type)) {
        key = normalize(type).replace(/^lead /, "");
    } else if (/[A-Z\s]/.test(rawType)) {
        // Custom Instantly labels arrive under their own name, e.g. "Warm Follow Up".
        key = normalize(rawType);
    } else {
        return null;
    }
    return STATUS_ALIASES[key] || key;
}

/** Lower wins: our own record, then Instantly's echo, then the row built from current state. */
function sourceRank(event: TimelineEvent) {
    if (event.synthetic) return 2;
    return event.source === "webhook" ? 1 : 0;
}

/**
 * Keep one row when the same status is recorded more than once for the same
 * change. A new reply or a different status in between makes it a new change.
 */
export function dropRepeatedStatusEvents<T extends TimelineEvent>(events: T[]): T[] {
    const dropped = new Set<T>();
    const byCampaign = new Map<string, T[]>();
    for (const event of events) {
        if (timeMs(event) === null) continue;
        const key = campaignKey(event);
        byCampaign.set(key, [...(byCampaign.get(key) || []), event]);
    }

    for (const group of byCampaign.values()) {
        const ordered = [...group].sort((a, b) => timeMs(a)! - timeMs(b)!);
        let kept: T | null = null;
        let replied = false;
        for (const event of ordered) {
            if (REPLY_EVENT_TYPES.has(event.event_type.toLowerCase())) {
                replied = true;
                continue;
            }
            const status = statusKey(event);
            if (!status) continue;

            const sameStatus = kept !== null && statusKey(kept) === status;
            const isEcho = sameStatus && !replied
                && timeMs(event)! - timeMs(kept!)! <= STATUS_ECHO_WINDOW_MS;
            // A synthetic row only restates the current status, so it adds nothing
            // once a stored event already shows it.
            const isRestated = sameStatus && Boolean(event.synthetic);
            if (isEcho || isRestated) {
                if (sourceRank(event) < sourceRank(kept!)) {
                    dropped.add(kept!);
                    kept = event;
                } else {
                    dropped.add(event);
                }
                continue;
            }
            kept = event;
            replied = false;
        }
    }
    return events.filter((event) => !dropped.has(event));
}

/**
 * "Added to campaign via instantly webhook" is stamped when we first hear about
 * the lead, so it can land after the first email. Hide it when it does.
 */
export function dropLateCampaignLinks<T extends TimelineEvent & { message_text?: string | null }>(events: T[]): T[] {
    return events.filter((event) => {
        if (event.event_type !== "added_to_campaign") return true;
        if (!/via instantly webhook/i.test(event.message_text || "")) return true;
        const linkedAt = timeMs(event);
        if (linkedAt === null) return true;
        return !events.some((other) => {
            const at = timeMs(other);
            return other.event_type === "email_sent"
                && campaignKey(other) === campaignKey(event)
                && at !== null
                && at <= linkedAt;
        });
    });
}

export function minorEventKind(event: TimelineEvent): MinorEventKind | null {
    const type = String(event.event_type || "").toLowerCase();
    if (PREP_EVENT_TYPES.has(type)) return "prep";
    if (EMAIL_EVENT_TYPES.has(type)) return "email";
    if (type === "state_sync" || type.replace(/_/g, " ").startsWith("campaign completed")) return "status";
    return statusKey(event) === "warm follow up" ? "status" : null;
}

function groupLabel(kind: MinorEventKind, events: TimelineEvent[]) {
    if (kind === "email") {
        const sent = events.filter((event) => event.event_type.toLowerCase() === "email_sent").length;
        const opened = events.length - sent;
        return [
            sent ? `${sent} email${sent === 1 ? "" : "s"} sent` : null,
            opened ? `${opened} open${opened === 1 ? "" : "s"}` : null,
        ].filter(Boolean).join(" · ");
    }
    return `${events.length} lead prep steps`;
}

/** Group neighbouring routine events of the same kind. Expects display order. */
export function buildTimelineRows<T extends TimelineEvent>(events: T[]): Array<TimelineRow<T>> {
    const rows: Array<TimelineRow<T>> = [];
    let index = 0;
    while (index < events.length) {
        const event = events[index];
        const kind = minorEventKind(event);
        let end = index + 1;
        if (kind === "prep" || kind === "email") {
            while (end < events.length && minorEventKind(events[end]) === kind) end += 1;
        }
        const run = events.slice(index, end);
        if (kind && run.length > 1) {
            // Keyed on the oldest event, so a new one joining keeps the group open.
            rows.push({
                type: "group",
                id: `group:${run[run.length - 1].id}`,
                kind,
                label: groupLabel(kind, run),
                events: run,
            });
        } else {
            rows.push({ type: "event", event, minor: kind });
        }
        index = end;
    }
    return rows;
}
