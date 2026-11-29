import type { VaultMessage, VaultSession } from "@sessionvault/core";
import { ChevronLeft } from "lucide-react";
import { type FormEvent, type MouseEvent, useEffect, useMemo, useRef, useState } from "react";
import { type Handoff, sessionHandoffs } from "../continuity.ts";
import { roleName, shownTitle } from "../format.ts";
import { appHref } from "../route.ts";
import "./continuity-table.css";

interface Props {
  sessions: readonly VaultSession[];
  saving: boolean;
  onSave: (sessionId: string, value: Handoff, previous: Handoff | null) => Promise<void>;
  onOpen: (sessionId: string, messageId?: string) => void;
  onBack: () => void;
  onImport: () => void;
}

function follow(event: MouseEvent<HTMLAnchorElement>, open: () => void) {
  if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  event.preventDefault();
  open();
}

function turnLabel(message: VaultMessage): string {
  const sample = message.text.slice(0, 120).replace(/\s+/g, " ").trim();
  const excerpt = sample.length > 56 ? `${sample.slice(0, 55)}…` : sample;
  return [`Turn ${message.position + 1}`, roleName(message.role), excerpt].filter(Boolean).join(" · ");
}

interface Draft {
  sessionId: string;
  value: Handoff;
  previous: Handoff | null;
}

function HandoffEditor({
  initial,
  sessions,
  saving,
  onSave,
  onClose,
}: Pick<Props, "sessions" | "saving" | "onSave"> & {
  initial: Draft;
  onClose: (saved: boolean) => void;
}) {
  const [draft, setDraft] = useState(initial);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => heading.current?.focus(), []);
  const { value, previous } = draft;
  const session = sessions.find((item) => item.id === draft.sessionId);
  const busy = saving || submitting;
  const setValue = (change: Partial<Handoff>) => {
    setDraft((current) => ({ ...current, value: { ...current.value, ...change } }));
  };
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    if (!value.note.trim() && !value.nextStep.trim()) {
      setError("Enter a decision, open work, or a next step to save this handoff.");
      return;
    }
    setSubmitting(true);
    setError("");
    try {
      await onSave(
        draft.sessionId,
        { ...value, note: value.note.trim(), nextStep: value.nextStep.trim() },
        previous,
      );
      onClose(true);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Couldn’t save this handoff. Try again.");
    } finally {
      setSubmitting(false);
    }
  };
  return (
    <form
      className="handoff-editor"
      onSubmit={(event) => void submit(event)}
      aria-labelledby="handoff-editor-title"
    >
      <h2 id="handoff-editor-title" ref={heading} tabIndex={-1}>
        {previous ? "Edit handoff" : "Add handoff"}
      </h2>
      <fieldset disabled={busy}>
        <div className="handoff-editor__sources">
          <label>
            <span id="handoff-session-label">Source session</span>
            <select
              aria-labelledby="handoff-session-label"
              required
              disabled={previous !== null}
              value={draft.sessionId}
              onChange={(event) =>
                setDraft({ ...draft, sessionId: event.target.value, value: { ...value, messageId: null } })
              }
            >
              {sessions.map((item) => (
                <option key={item.id} value={item.id}>
                  {shownTitle(item.title)}
                </option>
              ))}
            </select>
          </label>
          <label>
            <span id="handoff-turn-label">Source turn</span>
            <select
              aria-labelledby="handoff-turn-label"
              value={value.messageId ?? ""}
              onChange={(event) => setValue({ messageId: event.target.value || null })}
            >
              <option value="">Whole session</option>
              {session?.messages.map((message) => (
                <option key={message.id} value={message.id}>
                  {turnLabel(message)}
                </option>
              ))}
            </select>
          </label>
        </div>
        <label>
          <span id="handoff-note-label">Decision or open work</span>
          <textarea
            aria-labelledby="handoff-note-label"
            dir="auto"
            rows={3}
            value={value.note}
            onChange={(event) => setValue({ note: event.target.value })}
          />
        </label>
        <label>
          <span id="handoff-step-label">Next step</span>
          <textarea
            aria-labelledby="handoff-step-label"
            dir="auto"
            rows={2}
            value={value.nextStep}
            onChange={(event) => setValue({ nextStep: event.target.value })}
          />
        </label>
        {error && (
          <p className="handoff-editor__error" role="alert">
            {error}
          </p>
        )}
        <div className="button-row">
          <button type="submit" className="button button--primary" disabled={!session}>
            {submitting ? "Saving…" : "Save handoff"}
          </button>
          <button type="button" className="button" onClick={() => onClose(false)}>
            Cancel
          </button>
        </div>
      </fieldset>
    </form>
  );
}

export function ContinuityTable({ sessions, saving, onSave, onOpen, onBack, onImport }: Props) {
  const [editing, setEditing] = useState<Draft | null>(null);
  const [status, setStatus] = useState("");
  const opener = useRef<HTMLButtonElement | null>(null);
  const rows = useMemo(
    () =>
      sessions.flatMap((session) =>
        sessionHandoffs(session).map((value) => ({
          session,
          value,
          message: value.messageId ? session.messages.find((item) => item.id === value.messageId) : undefined,
        })),
      ),
    [sessions],
  );
  const begin = (session: VaultSession, previous: Handoff | null, trigger: HTMLButtonElement) => {
    opener.current = trigger;
    setStatus("");
    setEditing({
      sessionId: session.id,
      value: previous ?? { id: crypto.randomUUID(), note: "", nextStep: "", messageId: null },
      previous,
    });
  };
  const close = (saved: boolean) => {
    setEditing(null);
    setStatus(saved ? "Handoff saved." : "");
    requestAnimationFrame(() => opener.current?.focus());
  };
  const first = sessions[0];
  return (
    <section className="continuity" aria-labelledby="continuity-title">
      <a className="continuity__back" href={appHref("/sessions")} onClick={(event) => follow(event, onBack)}>
        <ChevronLeft size={17} aria-hidden="true" /> All Sessions
      </a>
      <header className="continuity__heading">
        <h1 id="continuity-title">Continuity Table</h1>
        {first && (
          <button
            type="button"
            className="button button--primary"
            disabled={editing !== null || saving}
            onClick={(event) => begin(first, null, event.currentTarget)}
          >
            Add handoff
          </button>
        )}
      </header>
      {editing && (
        <HandoffEditor
          initial={editing}
          sessions={sessions}
          saving={saving}
          onSave={onSave}
          onClose={close}
        />
      )}
      {/* biome-ignore lint/a11y/noNoninteractiveTabindex: Keyboard users can scroll the table horizontally on a narrow screen. */}
      <section className="continuity__scroll" aria-label="Session handoffs" tabIndex={0}>
        <table>
          <caption className="visually-hidden">Saved handoffs across sessions</caption>
          <thead>
            <tr>
              <th scope="col">Source</th>
              <th scope="col">Decision or open work</th>
              <th scope="col">Next step</th>
              <th scope="col">
                <span className="visually-hidden">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map(({ session, value, message }) => {
              const href = `/sessions/${session.id}`;
              return (
                <tr key={`${session.id}/${value.id}`}>
                  <td>
                    <a
                      dir="auto"
                      href={appHref(href)}
                      onClick={(event) => follow(event, () => onOpen(session.id))}
                    >
                      {shownTitle(session.title)}
                    </a>
                    {message && (
                      <a
                        className="continuity__turn"
                        href={appHref(`${href}/messages/${message.id}`)}
                        onClick={(event) => follow(event, () => onOpen(session.id, message.id))}
                      >
                        Turn {message.position + 1}
                      </a>
                    )}
                    {value.messageId && !message && (
                      <span className="continuity__turn">Source turn unavailable</span>
                    )}
                  </td>
                  <td>
                    <span className="continuity__mobile-label" aria-hidden="true">
                      Decision or open work
                    </span>
                    <span dir="auto">{value.note || "—"}</span>
                  </td>
                  <td>
                    <span className="continuity__mobile-label" aria-hidden="true">
                      Next step
                    </span>
                    <span dir="auto">{value.nextStep || "—"}</span>
                  </td>
                  <td>
                    <button
                      type="button"
                      className="button button--plain"
                      disabled={editing !== null || saving}
                      aria-label={`Edit handoff: ${value.note || value.nextStep}`}
                      onClick={(event) => begin(session, value, event.currentTarget)}
                    >
                      Edit
                    </button>
                  </td>
                </tr>
              );
            })}
            {rows.length === 0 && (
              <tr>
                <td colSpan={4} className="continuity__empty">
                  {first
                    ? "No handoffs yet. Add one to record where to pick up."
                    : "Import a session to add your first handoff."}
                  {!first && (
                    <button type="button" className="button" onClick={onImport}>
                      Import session
                    </button>
                  )}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </section>
      <p className="visually-hidden" role="status">
        {status}
      </p>
    </section>
  );
}
