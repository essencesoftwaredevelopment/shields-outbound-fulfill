"use client";

import { useCallback, useEffect, useState } from "react";
import { getAccessToken } from "@/lib/supabase/session";
import { getPipelineBaseUrl } from "@/lib/pipeline/client";
import { useAuth } from "@/hooks/use-auth";
import { useConfirm } from "@/components/confirm-dialog";

type Step = { key?: string; minutes_before: number; subject: string; body: string };

type ReminderState = {
  enabled: boolean;
  steps: Step[];
  has_instantly_key: boolean;
  upcoming_calls: number;
  recent_sends: {
    id: string;
    to_email: string;
    eaccount: string | null;
    subject: string | null;
    status: "pending" | "sent" | "failed" | "unknown" | "skipped";
    error_message: string | null;
    updated_at: string;
  }[];
};

const UNITS = { minutes: 1, hours: 60, days: 1440 } as const;
type Unit = keyof typeof UNITS;

/** `amount` stays text while it is being typed. `id` is only for React. */
type Draft = { id: string; key?: string; amount: string; unit: Unit; subject: string; body: string };

type Preview = { eaccount: string | null; sample_name: string; subject: string; html: string };

const PLACEHOLDERS: [string, string][] = [
  ["{{name}}", "first name, or title and last name"],
  ["{{call_day}}", "tomorrow"],
  ["{{call_time}}", "tomorrow at 2:00 PM CST"],
  ["{{call_clock}}", "2:00 PM CST"],
  ["{{join_link}}", "meeting link, body only"],
  ["{{reschedule_link}}", "Reschedule here, body only"],
];

const SEND_STATUS: Record<ReminderState["recent_sends"][number]["status"], string> = {
  pending: "Sending",
  sent: "Sent",
  failed: "Failed",
  unknown: "Not confirmed by Instantly",
  skipped: "Skipped",
};

const SKIP_REASON: Record<string, string> = {
  do_not_email: "lead is on the do-not-email list",
  unsubscribed: "lead unsubscribed",
  no_sending_account: "no inbox has emailed this lead",
};

let draftCount = 0;
const newId = () => `draft-${(draftCount += 1)}`;

function toDraft(step: Step): Draft {
  const unit: Unit =
    step.minutes_before % 1440 === 0 && step.minutes_before > 1440
      ? "days"
      : step.minutes_before % 60 === 0
        ? "hours"
        : "minutes";
  return {
    id: step.key || newId(),
    key: step.key,
    amount: String(step.minutes_before / UNITS[unit]),
    unit,
    subject: step.subject,
    body: step.body,
  };
}

/** An empty or odd amount becomes NaN, which JSON sends as null and the server explains. */
const toStep = ({ key, amount, unit, subject, body }: Draft): Step => ({
  key,
  minutes_before: amount.trim() ? Number(amount) * UNITS[unit] : NaN,
  subject,
  body,
});

const serialize = (steps: Step[]) => JSON.stringify(steps);
const message = (err: unknown, fallback: string) => (err instanceof Error ? err.message : fallback);

/**
 * Follow-ups tab: emails before a booked Calendly call.
 * Server: /api/clients/:clientId/pre-call-reminders (services/preCallReminders.js).
 */
export function PreCallReminderSettings({ clientId }: { clientId: string }) {
  const { user } = useAuth();
  const [state, setState] = useState<ReminderState | null>(null);
  const [drafts, setDrafts] = useState<Draft[]>([]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [preview, setPreview] = useState<{ draft: Draft; data: Preview } | null>(null);
  const [previewingId, setPreviewingId] = useState<string | null>(null);
  const [testTo, setTestTo] = useState<string | null>(null);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<{ ok: boolean; text: string } | null>(null);
  const [confirm, confirmDialog] = useConfirm();

  const request = useCallback(
    async <T,>(method: "GET" | "PUT" | "POST", path = "", body?: Record<string, unknown>): Promise<T> => {
      const token = await getAccessToken();
      if (!token) throw new Error("Session expired. Sign in again.");
      const res = await fetch(
        `${getPipelineBaseUrl()}/api/clients/${encodeURIComponent(clientId)}/pre-call-reminders${path}`,
        {
          method,
          headers: {
            Authorization: `Bearer ${token}`,
            ...(body ? { "Content-Type": "application/json" } : {}),
          },
          body: body ? JSON.stringify(body) : undefined,
        },
      );
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data?.error || `Request failed (${res.status})`);
      return data as T;
    },
    [clientId],
  );

  const load = useCallback(async () => {
    try {
      const data = await request<ReminderState>("GET");
      setState(data);
      setDrafts(data.steps.map(toDraft));
      setError(null);
    } catch (err) {
      setError(message(err, "Failed to load pre-call reminders."));
    }
  }, [request]);

  useEffect(() => {
    void load();
  }, [load]);

  const previewOpen = preview !== null;
  useEffect(() => {
    if (!previewOpen) return;
    // On the document: focus leaves the dialog when "Send test" disables itself.
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setPreview(null);
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [previewOpen]);

  const dirty = state !== null && serialize(drafts.map(toStep)) !== serialize(state.steps.map(toDraft).map(toStep));

  const save = async (patch: { enabled?: boolean; steps?: Step[] }) => {
    setSaving(true);
    try {
      const data = await request<ReminderState>("PUT", "", patch);
      setState(data);
      // Flipping the switch must not throw away edits in progress.
      if (patch.steps) setDrafts(data.steps.map(toDraft));
      setError(null);
    } catch (err) {
      setError(message(err, "Failed to save."));
    } finally {
      setSaving(false);
    }
  };

  const onToggle = async (enabled: boolean) => {
    const calls = state?.upcoming_calls ?? 0;
    const ok = await confirm(
      enabled
        ? {
            title: "Turn on pre-call reminders?",
            message: `Leads who book a call get these emails from the inbox that was talking to them. ${
              calls === 1 ? "1 upcoming call is" : `${calls} upcoming calls are`
            } already booked and will get any reminder still due.`,
            confirmLabel: "Turn on reminders",
            tone: "default",
          }
        : {
            title: "Turn off pre-call reminders?",
            message: "Leads with a booked call will stop getting these emails.",
            confirmLabel: "Turn off reminders",
          },
    );
    if (ok) void save({ enabled });
  };

  const patchDraft = (id: string, patch: Partial<Draft>) =>
    setDrafts((current) => current.map((draft) => (draft.id === id ? { ...draft, ...patch } : draft)));

  const openPreview = async (draft: Draft) => {
    setPreviewingId(draft.id);
    try {
      const data = await request<Preview>("POST", "/preview", { step: toStep(draft) });
      setPreview({ draft, data });
      setTestResult(null);
      setError(null);
    } catch (err) {
      setError(message(err, "Failed to preview."));
    } finally {
      setPreviewingId(null);
    }
  };

  const testAddress = testTo ?? user?.email ?? "";

  const sendTest = async () => {
    if (!preview) return;
    setTesting(true);
    setTestResult(null);
    try {
      const sent = await request<{ to: string; eaccount: string }>("POST", "/test", {
        step: toStep(preview.draft),
        to: testAddress,
      });
      setTestResult({ ok: true, text: `Sent to ${sent.to} from ${sent.eaccount}.` });
    } catch (err) {
      setTestResult({ ok: false, text: message(err, "Failed to send the test.") });
    } finally {
      setTesting(false);
    }
  };

  const enabled = state?.enabled === true;

  return (
    <section className="pre-call-reminders" aria-labelledby="pre-call-reminders-title">
      <div className="pre-call-reminders__header">
        <div>
          <p className="eyebrow eyebrow--muted" id="pre-call-reminders-title">Pre-Call Reminders</p>
          <p className="pre-call-reminders__intro">
            Starts when a call is booked in Calendly. Each email opens a new thread from the inbox that was talking to
            the lead. If a lead books after a reminder was due, they don&apos;t get that one.
          </p>
        </div>
        <label className="instantly-cleanup__toggle">
          <input
            type="checkbox"
            checked={enabled}
            disabled={!state || saving || (!enabled && (!state.has_instantly_key || state.steps.length === 0))}
            onChange={(event) => void onToggle(event.target.checked)}
          />
          <span>{!state ? (error ? "Unavailable" : "Loading…") : enabled ? "On" : "Off"}</span>
        </label>
      </div>

      {state && !state.has_instantly_key ? (
        <p className="instantly-cleanup__line">Add this client&apos;s Instantly API key to turn reminders on.</p>
      ) : null}

      {state ? (
        <>
          {drafts.length === 0 ? (
            <p className="instantly-cleanup__line">No reminders yet. Add one, then save it to turn reminders on.</p>
          ) : null}

          {drafts.map((draft, index) => (
            <fieldset key={draft.id} className="pre-call-reminders__step" disabled={saving}>
              <legend className="sr-only">Reminder {index + 1}</legend>
              <div className="pre-call-reminders__timing settings-field">
                <input
                  type="number"
                  min={1}
                  value={draft.amount}
                  aria-label={`Reminder ${index + 1}: how long before the call`}
                  onChange={(event) => patchDraft(draft.id, { amount: event.target.value })}
                />
                <select
                  value={draft.unit}
                  aria-label={`Reminder ${index + 1}: unit of time`}
                  onChange={(event) => patchDraft(draft.id, { unit: event.target.value as Unit })}
                >
                  {Object.keys(UNITS).map((unit) => (
                    <option key={unit} value={unit}>{unit}</option>
                  ))}
                </select>
                <span>before the call</span>
              </div>
              <label className="settings-field">
                <span className="settings-field__label">Subject</span>
                <input
                  type="text"
                  value={draft.subject}
                  onChange={(event) => patchDraft(draft.id, { subject: event.target.value })}
                />
              </label>
              <label className="settings-field">
                <span className="settings-field__label">Body</span>
                <textarea
                  className="ar-textarea"
                  rows={10}
                  value={draft.body}
                  onChange={(event) => patchDraft(draft.id, { body: event.target.value })}
                />
              </label>
              <div className="pre-call-reminders__actions">
                <button
                  type="button"
                  className="secondary-button secondary-button--compact"
                  disabled={previewingId !== null}
                  onClick={() => void openPreview(draft)}
                >
                  {previewingId === draft.id ? "Loading…" : "Preview and test"}
                </button>
                <button
                  type="button"
                  className="secondary-button secondary-button--compact"
                  onClick={() => setDrafts((current) => current.filter((item) => item.id !== draft.id))}
                >
                  Remove
                </button>
              </div>
            </fieldset>
          ))}

          <p className="settings-field__hint">
            The inbox&apos;s signature is added for you. Times use the lead&apos;s time zone. You can use{" "}
            {PLACEHOLDERS.map(([token, example], index) => (
              <span key={token}>
                {index ? ", " : ""}
                <code>{token}</code> ({example})
              </span>
            ))}
            .
          </p>

          <div className="pre-call-reminders__actions">
            <button
              type="button"
              className="secondary-button secondary-button--compact"
              disabled={saving || drafts.length >= 10}
              onClick={() =>
                setDrafts((current) => [...current, { id: newId(), amount: "", unit: "hours", subject: "", body: "" }])
              }
            >
              + Add reminder
            </button>
            <button
              type="button"
              className="primary-button primary-button--compact"
              disabled={!dirty || saving}
              onClick={() => void save({ steps: drafts.map(toStep) })}
            >
              {saving ? "Saving…" : "Save reminders"}
            </button>
            {dirty && !saving ? <span className="instantly-cleanup__line">Unsaved changes</span> : null}
          </div>
        </>
      ) : null}

      {error ? (
        <p className="instantly-cleanup__error" role="alert">{error}</p>
      ) : null}

      {state?.recent_sends.length ? (
        <div>
          <span className="settings-field__label">Latest reminders</span>
          <ul className="pre-call-reminders__sends">
            {state.recent_sends.map((send) => (
              <li key={send.id} className="instantly-cleanup__line">
                <strong>{SEND_STATUS[send.status]}</strong> {new Date(send.updated_at).toLocaleString()}: {send.to_email}
                {send.subject ? `, “${send.subject}”` : ""}
                {send.error_message ? ` (${SKIP_REASON[send.error_message] ?? send.error_message})` : ""}
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {preview ? (
        <div className="modal-overlay" onClick={() => setPreview(null)}>
          <div
            className="modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="pre-call-preview-title"
            onClick={(event) => event.stopPropagation()}
          >
            <div className="modal__header">
              <div>
                <p className="eyebrow eyebrow--muted">Preview for {preview.data.sample_name}</p>
                <h2 className="modal__title" id="pre-call-preview-title">{preview.data.subject}</h2>
                <p className="modal__description">
                  {preview.data.eaccount ? `From ${preview.data.eaccount}` : "No sending inbox found for this client."}
                </p>
              </div>
            </div>
            <div className="modal__body">
              <iframe
                title="Email preview"
                className="pre-call-reminders__preview"
                sandbox=""
                srcDoc={`<body style="font:15px/1.5 Arial,sans-serif;color:#222;background:#fff;margin:16px">${preview.data.html}</body>`}
              />
              <form
                className="pre-call-reminders__test"
                onSubmit={(event) => {
                  event.preventDefault();
                  void sendTest();
                }}
              >
                <label className="settings-field">
                  <span className="settings-field__label">Send a test to</span>
                  <input
                    type="email"
                    required
                    autoFocus
                    value={testAddress}
                    onChange={(event) => setTestTo(event.target.value)}
                  />
                </label>
                <button type="submit" className="primary-button" disabled={testing || !preview.data.eaccount}>
                  {testing ? "Sending…" : "Send test"}
                </button>
              </form>
              {testResult ? (
                <p className={testResult.ok ? "instantly-cleanup__line" : "instantly-cleanup__error"} role="status">
                  {testResult.text}
                </p>
              ) : null}
              <div className="modal__actions modal__actions--end">
                <button type="button" className="secondary-button" onClick={() => setPreview(null)}>Close</button>
              </div>
            </div>
          </div>
        </div>
      ) : null}
      {confirmDialog}
    </section>
  );
}
