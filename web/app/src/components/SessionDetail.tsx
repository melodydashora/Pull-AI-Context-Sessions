// One session (docs/design.md 4.5.5, 4.6.4): a toolbar with the context pack actions, the
// header of the session, and its transcript.

import {
  fileSystemSafe,
  sessionContextPack,
  sessionTranscriptMarkdown,
  type VaultSession,
} from "@sessionvault/core";
import { ChevronLeft, Download, Link as LinkIcon, MessageSquareText, Printer } from "lucide-react";
import { useEffect, useState } from "react";
import { flushSync } from "react-dom";
import { downloadText } from "../clipboard.ts";
import { mediumDate, providerId, safeHttpLink, shownTitle, turnsLabel } from "../format.ts";
import { appHref } from "../route.ts";
import { CopyButton, EmptyState, IconButton, ProviderChip } from "./controls.tsx";
import { DiscussTranscript } from "./DiscussTranscript.tsx";
import { MessageBubble, TextBlocks } from "./Message.tsx";
import { SecureOutputs } from "./SecureOutputs.tsx";

/** design.md 4.7.5: mount the first messages at once and the rest while the browser is idle. */
const FIRST_MESSAGES = 40;
const MESSAGES_PER_BATCH = 200;

function whenIdle(run: () => void): () => void {
  if (typeof window.requestIdleCallback === "function") {
    const handle = window.requestIdleCallback(run, { timeout: 500 });
    return () => window.cancelIdleCallback(handle);
  }
  const handle = window.setTimeout(run, 50);
  return () => window.clearTimeout(handle);
}

function Transcript({
  session,
  sourceMessageId,
  records,
  showAll,
  onCopyFailed,
}: {
  session: VaultSession;
  sourceMessageId: string | null;
  records: boolean;
  showAll: boolean;
  onCopyFailed: () => void;
}) {
  const total = session.messages.length;
  const [mounted, setMounted] = useState(() => Math.min(total, FIRST_MESSAGES));
  const targetIndex = sourceMessageId
    ? session.messages.findIndex((message) => message.id === sourceMessageId)
    : -1;
  const visible = showAll ? total : Math.max(mounted, targetIndex + 1);
  useEffect(() => {
    if (sourceMessageId && targetIndex >= 0) {
      const target = document.getElementById(`message-${sourceMessageId}`);
      target?.focus({ preventScroll: true });
      target?.scrollIntoView({ block: "center" });
    }
  }, [sourceMessageId, targetIndex]);
  useEffect(() => {
    if (mounted >= total) return;
    return whenIdle(() => setMounted((count) => Math.min(total, count + MESSAGES_PER_BATCH)));
  }, [mounted, total]);

  if (total === 0) {
    return (
      <EmptyState
        icon={MessageSquareText}
        title="No Transcript"
        description="This session has no captured messages. Recapture the link or re-import the file."
      />
    );
  }
  return (
    <div className="transcript" aria-busy={visible < total}>
      {sourceMessageId && targetIndex < 0 ? (
        <p role="status">The linked message is missing from this copy of the session.</p>
      ) : null}
      {session.messages.slice(0, visible).map((message) => (
        <MessageBubble
          key={message.id}
          message={message}
          attachments={session.attachments}
          records={records || (!showAll && message.id === sourceMessageId)}
          onCopyFailed={onCopyFailed}
        />
      ))}
    </div>
  );
}

/** The time zone of the viewer: it decides the calendar day a context pack prints (data-model.md 8.3). */
function viewerTimeZone(): string {
  return new Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

export function SessionDetail({
  session,
  sourceMessageId = null,
  fromContinuity = false,
  onSaveDiscussion,
  onBack,
  onCopyFailed,
}: {
  session: VaultSession;
  sourceMessageId?: string | null;
  fromContinuity?: boolean;
  onSaveDiscussion?: (text: string) => Promise<void>;
  onBack: () => void;
  onCopyFailed: () => void;
}) {
  // The pack is built in the browser from the loaded session, inside the click, so that no
  // request sits between the click and the write (design.md 4.6.4; web-platform.md 6.1).
  const contextPack = (): string =>
    sessionContextPack(session, { timeZone: viewerTimeZone(), preserveRecords: true });
  const [records, setRecords] = useState(false);
  const [printing, setPrinting] = useState(false);
  useEffect(() => {
    const before = () => flushSync(() => setPrinting(true));
    const after = () => setPrinting(false);
    window.addEventListener("beforeprint", before);
    window.addEventListener("afterprint", after);
    return () => {
      window.removeEventListener("beforeprint", before);
      window.removeEventListener("afterprint", after);
    };
  }, []);
  const cleanText = () => sessionTranscriptMarkdown(session);
  const sourceLink = safeHttpLink(session.source_url);
  const metadata = session.extra.x_capture;
  const capture =
    metadata !== null && typeof metadata === "object" && !Array.isArray(metadata) ? metadata : null;
  return (
    <section className="detail" aria-label="Session">
      <div className="toolbar">
        <a
          className="toolbar__back"
          href={appHref(fromContinuity ? "/continuity" : "/sessions")}
          aria-label={fromContinuity ? "Continuity Table" : "All Sessions"}
          onClick={(event) => {
            if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
            event.preventDefault();
            onBack();
          }}
        >
          <ChevronLeft size={20} aria-hidden="true" />
          <span className="toolbar__back-label">{fromContinuity ? "Continuity Table" : "All Sessions"}</span>
        </a>
        <div className="toolbar__actions">
          <CopyButton
            getText={cleanText}
            label="Copy transcript"
            copiedLabel="Copied!"
            variant="toolbar"
            holdMs={2000}
            onFailed={onCopyFailed}
          />
          <IconButton
            label="Download transcript Markdown"
            icon={Download}
            onClick={() =>
              downloadText(`${fileSystemSafe(session.title)}.md`, cleanText(), "text/markdown;charset=utf-8")
            }
          />
          <IconButton label="Print transcript" icon={Printer} onClick={() => window.print()} />
        </div>
      </div>
      <div className="detail__content">
        <header className="session-header">
          <h1 className="session-header__title" dir="auto">
            {shownTitle(session.title)}
          </h1>
          <p className="session-header__line">
            <ProviderChip provider={providerId(session.provider)} />
            {session.model !== "" ? (
              <span className="session-header__model" dir="auto">
                {session.model}
              </span>
            ) : null}
          </p>
          {session.tags.length > 0 ? (
            <p className="session-header__tags" dir="auto">
              {session.tags.map((tag) => `#${tag}`).join("  ")}
            </p>
          ) : null}
          {session.summary !== "" ? (
            <div className="session-header__summary">
              <h2 className="field-label">Summary</h2>
              <TextBlocks text={session.summary} onCopyFailed={onCopyFailed} />
            </div>
          ) : null}
          {sourceLink !== null ? (
            <a className="session-header__link" href={sourceLink} target="_blank" rel="noopener noreferrer">
              <LinkIcon size={16} aria-hidden="true" />
              <span className="session-header__link-text">{sourceLink}</span>
            </a>
          ) : null}
          <p className="session-header__meta">
            {capture === null ? `Original date ${mediumDate(session.created_at)} · ` : ""}
            {`Imported ${mediumDate(session.imported_at)} · ${turnsLabel(session.message_count)}`}
          </p>
          {capture !== null ? (
            <aside className="notice" aria-label="Capture coverage">
              <div>
                <p>
                  {"partial" in capture && capture.partial === true
                    ? "Partial capture of the available page content."
                    : "Captured from the public page."}
                </p>
                {"coverage" in capture && typeof capture.coverage === "string" ? (
                  <p>{capture.coverage}</p>
                ) : null}
                {"warnings" in capture && Array.isArray(capture.warnings)
                  ? capture.warnings
                      .filter((item): item is string => typeof item === "string")
                      .map((warning, index) => <p key={String(index)}>{warning}</p>)
                  : null}
              </div>
            </aside>
          ) : null}
        </header>
        <DiscussTranscript session={session} {...(onSaveDiscussion ? { onSaveDiscussion } : {})} />
        <details className="record-exports">
          <summary>Original records and exports</summary>
          <label>
            <input type="checkbox" checked={records} onChange={(event) => setRecords(event.target.checked)} />{" "}
            Show original records in transcript
          </label>
          <div className="button-row">
            <CopyButton
              getText={contextPack}
              label="Copy Context Pack"
              copiedLabel="Copied!"
              variant="small"
              holdMs={2000}
              onFailed={onCopyFailed}
            />
            <button
              type="button"
              className="button"
              onClick={() =>
                downloadText(
                  `${fileSystemSafe(session.title)}-records.md`,
                  contextPack(),
                  "text/markdown;charset=utf-8",
                )
              }
            >
              Download Context Pack
            </button>
          </div>
          <SecureOutputs key={session.id} session={session} />
        </details>
        <Transcript
          session={session}
          sourceMessageId={sourceMessageId}
          records={records && !printing}
          showAll={printing}
          onCopyFailed={onCopyFailed}
        />
      </div>
    </section>
  );
}
