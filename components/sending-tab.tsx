"use client";

import { useCallback, useEffect, useMemo, useState, type CSSProperties } from "react";
import { RefreshCw } from "lucide-react";
import { apiJson } from "@/lib/api/http";
import { useConfirm } from "@/components/confirm-dialog";
import { InstantlyCleanupSettings } from "@/components/instantly-cleanup-settings";
import { InstantlyRefillSettings } from "@/components/instantly-refill-settings";
import { SendingRunwayCard } from "@/components/sending-runway-card";

type ListStats = {
  total: number;
  ready: number;
  sent: number;
  inInstantly: number;
  finished: number;
  busy: number;
  skipped: number;
  skippedBreakdown: { sameCompany: number; blocked: number; noValidEmail: number; notReady: number };
};

type FeedRun = {
  status: "running" | "completed" | "failed";
  trigger_source: string;
  started_at: string;
  completed_at: string | null;
  error: string | null;
  summary: {
    skipped?: string;
    backlog?: number;
    target?: number;
    need?: number;
    added?: number;
    failed?: number;
    lastError?: string | null;
    capacity?: { planned?: boolean };
    reverify?: { checked: number; valid: number; invalid: number; risky: number; unknown: number; error: string | null };
  };
};

type Feed = {
  id: number;
  campaignId: string;
  campaignName: string;
  campaignStatus: number | null;
  leadListId: number | null;
  leadListName: string | null;
  enabled: boolean;
  backlogDays: number;
  lastRunAt: string | null;
  list: ListStats | null;
  listCountedAt: string | null;
  listCounting: boolean;
  backlog: number;
  rate: { newLeadsPerDay: number; steps: number; active: boolean; planned: boolean; limitedBy: string | null } | null;
  daysLeft: number | null;
  runsOutOn: string | null;
  footprint: number | null;
  lastRun: FeedRun | null;
  refillConflict: boolean;
};

type CampaignCount = { id: string; name: string; status: number | null; total: number; waiting: number; in_sequence: number; finished: number };

type Overview = {
  hasInstantlyKey: boolean;
  allowance: { planName: string | null; limit: number; used: number; checkedAt: string } | { error: string } | null;
  workspace: { inDb: number; byCampaign: CampaignCount[]; plannedFootprint: number };
  cleanup: { enabled: boolean; days: number };
  refill: { enabled: boolean; campaignId: string | null } | null;
  campaigns: Array<{ id: string; name: string; status: number | null }>;
  leadLists: Array<{ id: number; name: string; memberCount: number }>;
  feeds: Feed[];
  warnings: string[];
  computedAt: string;
};

const n = (value: number | null | undefined) => Math.round(value ?? 0).toLocaleString();

const CAMPAIGN_STATUS: Record<string, string> = {
  "0": "Draft",
  "1": "Active",
  "2": "Paused",
  "3": "Completed",
  "4": "Running subsequences",
  "-1": "Accounts unhealthy",
  "-2": "Bounce protect",
  "-99": "Suspended",
};

// One colour per campaign in the workspace bar; the rest share the last one.
const SEGMENT_COLORS = ["#4f7cff", "#22a06b", "#e2a400", "#c9372c", "#8f7ee7", "#2898bd"];

const card: CSSProperties = {
  padding: "1.35rem 1.2rem",
  borderRadius: "16px",
  border: "1px solid var(--app-border-mid)",
  display: "flex",
  flexDirection: "column",
  gap: "0.9rem",
};
const cardTitle: CSSProperties = { margin: 0, fontSize: "0.86rem", color: "var(--app-text-muted)" };
const barTrack: CSSProperties = {
  display: "flex",
  height: "12px",
  borderRadius: "999px",
  overflow: "hidden",
  background: "var(--app-surface-3)",
};

function formatDay(isoDate: string | null) {
  if (!isoDate) return "—";
  return new Date(`${isoDate}T12:00:00Z`).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short" });
}

function ago(iso: string | null) {
  if (!iso) return "never";
  const minutes = Math.round((Date.now() - new Date(iso).getTime()) / 60000);
  if (minutes < 1) return "just now";
  if (minutes < 90) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  return hours < 36 ? `${hours} h ago` : new Date(iso).toLocaleDateString();
}

function describeRun(run: FeedRun) {
  if (run.status === "running") return "in progress…";
  if (run.status === "failed") return `failed — ${run.error || "unknown error"}`;
  const s = run.summary;
  if (s.skipped) return `nothing added (${s.skipped}).`;
  if (!s.need) return `${n(s.backlog)} already waiting, which meets the target of ${n(s.target)}.`;
  const parts = [`added ${n(s.added)} of ${n(s.need)} needed (${n(s.backlog)} were waiting, target ${n(s.target)})`];
  if (s.reverify?.checked) {
    parts.push(
      `re-verified ${n(s.reverify.checked)}: ${n(s.reverify.valid)} valid, ${n(s.reverify.invalid)} invalid, ${n((s.reverify.risky || 0) + (s.reverify.unknown || 0))} risky/unknown`,
    );
  }
  if (s.reverify?.error) parts.push(`verification: ${s.reverify.error}`);
  if (s.failed) parts.push(`${n(s.failed)} failed to add (${s.lastError || "Instantly error"})`);
  return `${parts.join(" · ")}.`;
}

/**
 * Client Sending tab: how full the Instantly workspace is, each campaign fed
 * from its own lead list, plus cleanup, runway and the lead bank refill.
 * Server: /api/clients/:clientId/sending (services/instantlyCampaignFeeds.js).
 */
export function SendingTab({ clientId }: { clientId: string }) {
  const [data, setData] = useState<Overview | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busyFeed, setBusyFeed] = useState<number | null>(null);
  const [draft, setDraft] = useState<{ campaignId: string; leadListId: string; backlogDays: number }>({
    campaignId: "",
    leadListId: "",
    backlogDays: 1,
  });
  const [adding, setAdding] = useState(false);
  const [confirm, confirmDialog] = useConfirm();
  const base = `/api/clients/${encodeURIComponent(clientId)}/sending`;

  const load = useCallback(
    async (refresh = false) => {
      setLoading(true);
      try {
        setData(await apiJson<Overview>(`${base}${refresh ? "?refresh=1" : ""}`));
        setError(null);
      } catch (err) {
        setError(err instanceof Error ? err.message : "Failed to load the Sending tab.");
      } finally {
        setLoading(false);
      }
    },
    [base],
  );

  useEffect(() => {
    void load();
  }, [load]);

  // Poll while a list is being counted or a feed run is under way.
  const waiting = data?.feeds.some((f) => f.listCounting || f.lastRun?.status === "running") ?? false;
  useEffect(() => {
    if (!waiting) return;
    const id = window.setInterval(() => void load(), 10_000);
    return () => window.clearInterval(id);
  }, [waiting, load]);

  const call = async (feedId: number | null, path: string, method: "POST" | "PUT" | "DELETE", body?: unknown) => {
    if (feedId !== null) setBusyFeed(feedId);
    try {
      await apiJson(`${base}${path}`, { method, body: body === undefined ? undefined : JSON.stringify(body) });
      setError(null);
      await load();
      return true;
    } catch (err) {
      setError(err instanceof Error ? err.message : "Request failed.");
      return false;
    } finally {
      if (feedId !== null) setBusyFeed(null);
    }
  };

  const updateFeed = (feed: Feed, patch: Record<string, unknown>) => call(feed.id, `/feeds/${feed.id}`, "PUT", patch);

  // Both directions confirmed: a click landing as the tab finishes loading must not flip a feed silently.
  const toggleFeed = async (feed: Feed, enabled: boolean) => {
    const ok = enabled
      ? await confirm({
          title: `Turn on the feed for ${feed.campaignName}?`,
          message: `Every few hours it adds leads from “${feed.leadListName}”, in list order, keeping ${feed.backlogDays} day${feed.backlogDays === 1 ? "" : "s"} of new leads waiting in the campaign. Emails verified more than 90 days ago are re-verified with TryKitt first. Leads it adds will be emailed${feed.campaignStatus === 0 ? " once you launch the campaign" : ""}.`,
          confirmLabel: "Turn on feed",
          tone: "default",
        })
      : await confirm({
          title: `Turn off the feed for ${feed.campaignName}?`,
          message: "The campaign stops getting new leads from the list. Leads already in Instantly carry on with their sequence.",
          confirmLabel: "Turn off feed",
        });
    if (ok) await updateFeed(feed, { enabled });
  };

  const runFeed = async (feed: Feed) => {
    const ok = await confirm({
      title: `Fill ${feed.campaignName} now?`,
      message: `Tops the campaign up to ${feed.backlogDays} day${feed.backlogDays === 1 ? "" : "s"} of new leads from the list, even if the feed is off. Leads it adds will be emailed.`,
      confirmLabel: "Run now",
      tone: "default",
    });
    if (ok) await call(feed.id, `/feeds/${feed.id}/run`, "POST");
  };

  const removeFeed = async (feed: Feed) => {
    const ok = await confirm({
      title: `Remove the feed for ${feed.campaignName}?`,
      message: "Leads already added stay in Instantly and the list isn't changed. Only the feed and its run history go.",
      confirmLabel: "Remove feed",
    });
    if (ok) await call(feed.id, `/feeds/${feed.id}`, "DELETE");
  };

  const addFeed = async () => {
    if (!draft.campaignId) return;
    setAdding(true);
    const ok = await call(null, "/feeds", "POST", {
      campaignId: draft.campaignId,
      leadListId: draft.leadListId ? Number(draft.leadListId) : null,
      backlogDays: draft.backlogDays,
    });
    setAdding(false);
    if (ok) setDraft({ campaignId: "", leadListId: "", backlogDays: 1 });
  };

  const fedCampaigns = useMemo(() => new Set(data?.feeds.map((f) => f.campaignId)), [data]);
  const openCampaigns = (data?.campaigns ?? []).filter((c) => !fedCampaigns.has(c.id));

  return (
    <div style={{ marginTop: "2rem", display: "flex", flexDirection: "column", gap: "1.5rem", maxWidth: "960px" }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "1rem" }}>
        <p className="eyebrow eyebrow--muted" style={{ margin: 0 }}>
          Sending
        </p>
        <div style={{ display: "flex", alignItems: "center", gap: "0.6rem", fontSize: "0.75rem", color: "var(--app-text-ghost)" }}>
          {data && !loading && <span>Updated {ago(data.computedAt)}</span>}
          <button
            type="button"
            className="secondary-button"
            onClick={() => void load(true)}
            disabled={loading}
            aria-label="Refresh"
            style={{ padding: "0.3rem 0.5rem", display: "inline-flex", alignItems: "center" }}
          >
            <RefreshCw size={14} />
          </button>
        </div>
      </div>

      {error && (
        <p className="form-error" role="alert" style={{ margin: 0 }}>
          {error}
        </p>
      )}
      {loading && !data && <div className="analytics-skeleton" style={{ width: "100%", height: "160px" }} />}
      {data && !data.hasInstantlyKey && (
        <p className="instantly-cleanup__line">Add an Instantly API key to this client on the Info tab first.</p>
      )}

      {data && <WorkspaceCard data={data} />}

      {data && (
        <div style={card}>
          <div>
            <p style={cardTitle}>Campaign feeds</p>
            <p className="instantly-cleanup__line" style={{ marginTop: "0.35rem" }}>
              Each campaign gets its own lead list in Shields. Every few hours the feed adds the next leads on the
              list, keeping only a day or two of new leads waiting in Instantly, so the workspace stays under its
              limit. It skips anyone already in the campaign (and their company), anyone bounced, unsubscribed, won
              or on a blocked domain, and leads without a valid email, name or first line. Leads waiting or mid-sequence
              in another campaign wait their turn.
            </p>
          </div>

          {data.feeds.length === 0 && <p className="instantly-cleanup__line">No campaign feeds yet. Add one below.</p>}

          {data.feeds.map((feed) => (
            <FeedBlock
              key={feed.id}
              feed={feed}
              leadLists={data.leadLists}
              busy={busyFeed === feed.id}
              disabled={!data.hasInstantlyKey}
              onToggle={(enabled) => void toggleFeed(feed, enabled)}
              onChange={(patch) => void updateFeed(feed, patch)}
              onRun={() => void runFeed(feed)}
              onRemove={() => void removeFeed(feed)}
            />
          ))}

          <div className="settings-field" style={{ borderTop: "1px solid var(--app-border)", paddingTop: "0.9rem" }}>
            <span className="settings-field__label">Add a campaign</span>
            <div className="instantly-cleanup__controls">
              <select
                className="instantly-refill__select"
                value={draft.campaignId}
                onChange={(e) => setDraft((d) => ({ ...d, campaignId: e.target.value }))}
                disabled={!data.hasInstantlyKey || adding}
              >
                <option value="">Campaign…</option>
                {openCampaigns.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name} ({CAMPAIGN_STATUS[String(c.status)] ?? "unknown"})
                  </option>
                ))}
              </select>
              <select
                className="instantly-refill__select"
                value={draft.leadListId}
                onChange={(e) => setDraft((d) => ({ ...d, leadListId: e.target.value }))}
                disabled={!data.hasInstantlyKey || adding}
              >
                <option value="">Lead list…</option>
                {data.leadLists.map((l) => (
                  <option key={l.id} value={l.id}>
                    {l.name} ({n(l.memberCount)})
                  </option>
                ))}
              </select>
              <button
                type="button"
                className="primary-button"
                disabled={!draft.campaignId || adding || !data.hasInstantlyKey}
                onClick={() => void addFeed()}
              >
                {adding ? "Adding…" : "Add"}
              </button>
            </div>
            <span className="settings-field__hint">
              Feeds start off. Make lead lists on All Leads (filter, select, then “Add to list”).
            </span>
          </div>
        </div>
      )}

      <div style={card}>
        <InstantlyCleanupSettings clientId={clientId} />
      </div>

      <SendingRunwayCard clientId={clientId} />

      <div style={card}>
        <InstantlyRefillSettings clientId={clientId} />
      </div>

      {confirmDialog}
    </div>
  );
}

function WorkspaceCard({ data }: { data: Overview }) {
  const allowance = data.allowance && "limit" in data.allowance ? data.allowance : null;
  const allowanceError = data.allowance && "error" in data.allowance ? data.allowance.error : null;
  const limit = allowance?.limit || 0;
  const used = allowance ? allowance.used : data.workspace.inDb;
  const byCampaign = data.workspace.byCampaign;
  const other = Math.max(0, used - data.workspace.inDb);
  const scale = Math.max(limit, used, 1);
  const planned = data.workspace.plannedFootprint;

  return (
    <div style={card}>
      <p style={cardTitle}>Instantly workspace</p>
      <div style={{ display: "flex", alignItems: "baseline", gap: "0.75rem", flexWrap: "wrap" }}>
        <p style={{ margin: 0, fontSize: "3rem", lineHeight: 1, fontWeight: 700 }}>{n(used)}</p>
        <p style={{ margin: 0, fontSize: "1.2rem", fontWeight: 300, color: "var(--app-text-muted)" }}>
          {limit ? `of ${n(limit)} leads` : "leads"}
          {allowance?.planName && (
            <span style={{ marginLeft: "0.4rem", fontSize: "0.9rem", color: "var(--app-text-ghost)" }}>
              · {allowance.planName} plan
            </span>
          )}
        </p>
      </div>

      <div style={barTrack} aria-label={`${n(used)} of ${n(limit)} leads used`}>
        {byCampaign.map((c, i) => (
          <div
            key={c.id}
            title={`${c.name}: ${n(c.total)}`}
            style={{ width: `${(c.total / scale) * 100}%`, background: SEGMENT_COLORS[Math.min(i, SEGMENT_COLORS.length - 1)] }}
          />
        ))}
        {other > 0 && (
          <div title={`Not in a synced campaign: ${n(other)}`} style={{ width: `${(other / scale) * 100}%`, background: "var(--app-text-ghost)" }} />
        )}
      </div>

      {byCampaign.length > 0 && (
        <table style={{ borderCollapse: "collapse", fontSize: "0.8125rem", fontVariantNumeric: "tabular-nums" }}>
          <thead>
            <tr style={{ color: "var(--app-text-faint)", fontSize: "0.75rem", textAlign: "left" }}>
              <th style={{ padding: "0.3rem 0.6rem 0.3rem 0", fontWeight: 600 }}>Campaign</th>
              <th style={{ padding: "0.3rem 0.6rem", fontWeight: 600, textAlign: "right" }}>Waiting</th>
              <th style={{ padding: "0.3rem 0.6rem", fontWeight: 600, textAlign: "right" }}>In sequence</th>
              <th style={{ padding: "0.3rem 0.6rem", fontWeight: 600, textAlign: "right" }}>Finished, not cleaned up</th>
              <th style={{ padding: "0.3rem 0 0.3rem 0.6rem", fontWeight: 600, textAlign: "right" }}>Total</th>
            </tr>
          </thead>
          <tbody>
            {byCampaign.map((c, i) => (
              <tr key={c.id} style={{ borderTop: "1px solid var(--app-border)" }}>
                <td style={{ padding: "0.35rem 0.6rem 0.35rem 0" }}>
                  <span
                    style={{
                      display: "inline-block",
                      width: 8,
                      height: 8,
                      borderRadius: 2,
                      marginRight: 6,
                      background: SEGMENT_COLORS[Math.min(i, SEGMENT_COLORS.length - 1)],
                    }}
                  />
                  {c.name}
                </td>
                <td style={{ padding: "0.35rem 0.6rem", textAlign: "right" }}>{n(c.waiting)}</td>
                <td style={{ padding: "0.35rem 0.6rem", textAlign: "right" }}>{n(c.in_sequence)}</td>
                <td style={{ padding: "0.35rem 0.6rem", textAlign: "right" }}>{n(c.finished)}</td>
                <td style={{ padding: "0.35rem 0 0.35rem 0.6rem", textAlign: "right" }}>{n(c.total)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      <p className="instantly-cleanup__line">
        {allowance
          ? `Live from Instantly, checked ${ago(allowance.checkedAt)}. The per-campaign split is from the last sync (${n(data.workspace.inDb)} leads).`
          : `Couldn't read the plan's lead limit from Instantly${allowanceError ? ` (${allowanceError})` : ""}, so this shows the leads from the last sync.`}{" "}
        Lead cleanup is <strong>{data.cleanup.enabled ? `on, ${data.cleanup.days} day${data.cleanup.days === 1 ? "" : "s"} after the last email` : "off"}</strong>.
        {planned > 0 && (
          <>
            {" "}
            The feeds that are on will hold about <strong>{n(planned)}</strong> leads once they run steadily
            {limit ? ` (${Math.round((planned / limit) * 100)}% of the limit)` : ""}.
          </>
        )}
      </p>

      {data.warnings.map((w) => (
        <p key={w} className="instantly-cleanup__error">
          {w}
        </p>
      ))}
    </div>
  );
}

function FeedBlock({
  feed,
  leadLists,
  busy,
  disabled,
  onToggle,
  onChange,
  onRun,
  onRemove,
}: {
  feed: Feed;
  leadLists: Overview["leadLists"];
  busy: boolean;
  disabled: boolean;
  onToggle: (enabled: boolean) => void;
  onChange: (patch: Record<string, unknown>) => void;
  onRun: () => void;
  onRemove: () => void;
}) {
  const list = feed.list;
  const running = feed.lastRun?.status === "running";
  const total = Math.max(list?.total ?? 0, 1);
  const status = CAMPAIGN_STATUS[String(feed.campaignStatus)] ?? "Not synced";
  const controlsOff = disabled || busy;

  return (
    <div className="settings-field instantly-cleanup" style={{ borderTop: "1px solid var(--app-border)", paddingTop: "0.9rem" }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "1rem", flexWrap: "wrap" }}>
        <span className="settings-field__label" style={{ margin: 0 }}>
          {feed.campaignName}
          <span style={{ marginLeft: "0.5rem", fontWeight: 400, fontSize: "0.75rem", color: "var(--app-text-ghost)" }}>{status}</span>
        </span>
        <label className="instantly-cleanup__toggle">
          <input
            type="checkbox"
            checked={feed.enabled}
            disabled={controlsOff || (!feed.enabled && !feed.leadListId)}
            onChange={(e) => onToggle(e.target.checked)}
          />
          <span>{busy ? "Saving…" : feed.enabled ? "On" : "Off"}</span>
        </label>
      </div>

      <div className="instantly-cleanup__controls">
        <label className="instantly-cleanup__days">
          <span>List</span>
          <select
            className="instantly-refill__select"
            value={feed.leadListId ?? ""}
            disabled={controlsOff}
            onChange={(e) => onChange({ leadListId: e.target.value ? Number(e.target.value) : null })}
          >
            <option value="">Pick a lead list…</option>
            {leadLists.map((l) => (
              <option key={l.id} value={l.id}>
                {l.name} ({n(l.memberCount)})
              </option>
            ))}
          </select>
        </label>
        <label className="instantly-cleanup__days">
          <span>Keep</span>
          <select
            className="instantly-refill__select"
            value={feed.backlogDays}
            disabled={controlsOff}
            onChange={(e) => onChange({ backlogDays: Number(e.target.value) })}
          >
            {[1, 2, 3, 4, 5].map((d) => (
              <option key={d} value={d}>
                {d} day{d === 1 ? "" : "s"}
              </option>
            ))}
          </select>
          <span>of new leads waiting</span>
        </label>
        <button type="button" className="secondary-button" disabled={controlsOff || running || !feed.leadListId} onClick={onRun}>
          {running ? "Running…" : "Run now"}
        </button>
        <button type="button" className="secondary-button" disabled={controlsOff || running} onClick={onRemove}>
          Remove
        </button>
      </div>

      {feed.refillConflict && (
        <p className="instantly-cleanup__error">The lead bank refill below also fills this campaign. Turn one of them off.</p>
      )}

      {feed.leadListId && !list && (
        <p className="instantly-cleanup__line">Counting the list against this campaign… (big lists take up to a minute)</p>
      )}

      {list && (
        <>
          <div style={barTrack} aria-label={`${n(list.sent)} sent, ${n(list.ready)} to send, ${n(list.skipped)} skipped`}>
            <div title={`In Instantly: ${n(list.inInstantly)}`} style={{ width: `${(list.inInstantly / total) * 100}%`, background: SEGMENT_COLORS[0] }} />
            <div title={`Finished and cleaned up: ${n(list.finished)}`} style={{ width: `${(list.finished / total) * 100}%`, background: "#2a4fbf" }} />
            <div title={`To send: ${n(list.ready + list.busy)}`} style={{ width: `${((list.ready + list.busy) / total) * 100}%`, background: SEGMENT_COLORS[1], opacity: 0.45 }} />
          </div>
          <p className="instantly-cleanup__line">
            <strong>{n(list.sent)}</strong> of {n(list.total)} sent ({n(list.inInstantly)} in Instantly now) ·{" "}
            <strong>{n(list.ready)}</strong> to send
            {list.busy ? `, plus ${n(list.busy)} waiting on another campaign` : ""} · {n(list.skipped)} skipped
            {list.skipped > 0 &&
              ` (${[
                list.skippedBreakdown.noValidEmail && `${n(list.skippedBreakdown.noValidEmail)} no valid email`,
                list.skippedBreakdown.notReady && `${n(list.skippedBreakdown.notReady)} missing a name or first line`,
                list.skippedBreakdown.blocked && `${n(list.skippedBreakdown.blocked)} bounced, unsubscribed, won or blocked domain`,
                list.skippedBreakdown.sameCompany && `${n(list.skippedBreakdown.sameCompany)} same company`,
              ]
                .filter(Boolean)
                .join(", ")})`}
            .{" "}
            <span style={{ color: "var(--app-text-ghost)" }}>
              Counted {ago(feed.listCountedAt)}
              {feed.listCounting ? ", recounting…" : ""}
            </span>
          </p>
        </>
      )}

      {feed.rate && (
        <p className="instantly-cleanup__line">
          {feed.rate.newLeadsPerDay > 0 ? (
            <>
              <strong>{n(feed.rate.newLeadsPerDay)}</strong> new leads/day
              {feed.rate.planned ? " once launched (from the campaign's own limits)" : ""} · {n(feed.backlog)} waiting
              in the campaign
              {feed.daysLeft !== null && (
                <>
                  {" "}
                  · the list lasts <strong>{feed.daysLeft.toLocaleString(undefined, { maximumFractionDigits: 1 })}</strong>{" "}
                  sending days{feed.rate.planned ? " after launch" : ""}
                  {!feed.rate.planned && feed.runsOutOn ? `, until ${formatDay(feed.runsOutOn)}` : ""}
                </>
              )}
              {feed.footprint !== null && (
                <>
                  {" "}
                  · takes about <strong>{n(feed.footprint)}</strong> leads in the workspace
                </>
              )}
              .
            </>
          ) : (
            <>The campaign isn&apos;t sending, so nothing will be added until it&apos;s resumed.</>
          )}
        </p>
      )}

      {feed.lastRun && (
        <p className="instantly-cleanup__line">
          Last run {new Date(feed.lastRun.started_at).toLocaleString()}: {describeRun(feed.lastRun)}
        </p>
      )}
    </div>
  );
}
