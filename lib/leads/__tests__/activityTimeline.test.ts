import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
    buildTimelineRows,
    dropLateCampaignLinks,
    dropRepeatedStatusEvents,
    minorEventKind,
    type TimelineEvent,
} from "../activityTimeline.ts";

const START = Date.parse("2026-01-05T10:00:00Z");
function ev(id: string, type: string, seconds: number, extra: Partial<TimelineEvent> & { message_text?: string } = {}) {
    return {
        id,
        event_type: type,
        event_timestamp: new Date(START + seconds * 1000).toISOString(),
        campaign_name: "Campaign",
        lead_email: "lead@example.com",
        source: "webhook",
        ...extra,
    };
}
const ids = (events: Array<{ id: string }>) => events.map((event) => event.id);
const ours = { source: "interested_autoresponder" };
const synthetic = (displayLabel: string) => ({ source: "instantly", synthetic: true, displayLabel });

describe("dropRepeatedStatusEvents", () => {
    it("keeps only our record of a warm follow up we set", () => {
        const events = [
            ev("ours", "Warm Follow Up", 0, ours),
            ev("current", "interest_change", 0.4, synthetic("Warm Follow Up")),
            ev("echo", "Warm Follow Up", 0.8),
        ];
        assert.deepEqual(ids(dropRepeatedStatusEvents(events)), ["ours"]);
    });

    it("prefers our record even when the echo is stamped first", () => {
        const events = [ev("echo", "Warm Follow Up", 0), ev("ours", "Warm Follow Up", 1, ours)];
        assert.deepEqual(ids(dropRepeatedStatusEvents(events)), ["ours"]);
    });

    it("matches a status set by hand with Instantly's echo", () => {
        const events = [
            ev("manual", "interest_status_set", 0, { source: "manual", displayLabel: "Bad Fit" }),
            ev("echo", "Bad Fit", 2),
        ];
        assert.deepEqual(ids(dropRepeatedStatusEvents(events)), ["manual"]);
    });

    it("keeps a repeated status after a new reply", () => {
        const events = [
            ev("i1", "lead_interested", 0),
            ev("r2", "reply_received", 60),
            ev("i2", "lead_interested", 70),
        ];
        assert.equal(dropRepeatedStatusEvents(events).length, 3);
    });

    it("keeps a repeated status after a different one, in another campaign, or much later", () => {
        assert.equal(dropRepeatedStatusEvents([
            ev("w1", "Warm Follow Up", 0), ev("i", "lead_interested", 60), ev("w2", "Warm Follow Up", 120),
        ]).length, 3);
        assert.equal(dropRepeatedStatusEvents([
            ev("a", "Warm Follow Up", 0), ev("b", "Warm Follow Up", 1, { campaign_name: "Other" }),
        ]).length, 2);
        assert.equal(dropRepeatedStatusEvents([
            ev("a", "Warm Follow Up", 0), ev("b", "Warm Follow Up", 3600),
        ]).length, 2);
    });

    it("keeps the current status when no stored event shows it", () => {
        assert.deepEqual(ids(dropRepeatedStatusEvents([ev("current", "interest_change", 0, synthetic("Lost"))])), ["current"]);
    });
});

describe("dropLateCampaignLinks", () => {
    const link = { message_text: "Added to campaign via instantly webhook" };
    it("hides a webhook link stamped after the first email only", () => {
        assert.deepEqual(ids(dropLateCampaignLinks([ev("s", "email_sent", 0), ev("l", "added_to_campaign", 90, link)])), ["s"]);
        assert.equal(dropLateCampaignLinks([ev("l", "added_to_campaign", 0, link), ev("s", "email_sent", 90)]).length, 2);
        assert.equal(dropLateCampaignLinks([
            ev("s", "email_sent", 0), ev("l", "added_to_campaign", 90, { message_text: "Added to campaign via csv" }),
        ]).length, 2);
    });
});

describe("buildTimelineRows", () => {
    it("groups neighbouring routine events and leaves replies on their own", () => {
        const rows = buildTimelineRows([
            ev("reply", "reply_received", 50),
            ev("s2", "email_sent", 40),
            ev("o1", "email_opened", 30),
            ev("s1", "email_sent", 20),
            ev("line", "first_line_written", 10),
            ev("verified", "email_verified", 5),
        ]);
        assert.deepEqual(rows.map((row) => row.type === "group" ? row.label : row.event.id), [
            "reply", "2 emails sent · 1 open", "2 lead prep steps",
        ]);
    });

    it("does not group a single routine event", () => {
        const [row] = buildTimelineRows([ev("s", "email_sent", 0)]);
        assert.equal(row.type, "event");
    });

    it("keeps signals and failures prominent", () => {
        for (const type of ["reply_received", "lead_interested", "email_bounced", "email_link_clicked", "interested_reply_sent", "manual_reply_sent", "warm_follow_up_label_failed", "lead_unsubscribed"]) {
            assert.equal(minorEventKind(ev("x", type, 0)), null, type);
        }
    });
});
