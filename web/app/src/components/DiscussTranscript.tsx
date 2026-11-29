import { fileSystemSafe, sessionTranscriptMarkdown, type VaultSession } from "@sessionvault/core";
import { useEffect, useMemo, useRef, useState } from "react";
import { browserOnly } from "../browser-mode.ts";
import { copyText, downloadText } from "../clipboard.ts";
import {
  askClaude,
  type Exchange,
  quotedRequirements,
  requirementsQuestion,
  transcriptPrompt,
} from "../discussion.ts";
import { TextBlocks } from "./Message.tsx";
import "./discussion.css";

interface Props {
  session: VaultSession;
  onSaveDiscussion?: (text: string) => Promise<void>;
}

export function DiscussTranscript(props: Props) {
  return <TranscriptTools key={props.session.id} {...props} />;
}

function TranscriptTools({ session, onSaveDiscussion }: Props) {
  const [mode, setMode] = useState<"requirements" | "discuss" | null>(null);
  const [question, setQuestion] = useState("");
  const [key, setKey] = useState("");
  const [model, setModel] = useState("claude-haiku-4-5");
  const [history, setHistory] = useState<Exchange[]>([]);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => active.current?.abort(), []);
  const rows = useMemo(() => (mode === "requirements" ? quotedRequirements(session) : []), [mode, session]);
  const questionText =
    question.trim() ||
    "Discuss the ideas in this conversation. Summarize its decisions and open questions, then help me continue from the final turn.";
  const prompt = () => transcriptPrompt(sessionTranscriptMarkdown(session), history, questionText);
  const topic = session.title || "Untitled session";
  const notes = () =>
    "# " +
    topic +
    " — discussion\n\n" +
    history.map((item) => `## You\n\n${item.question}\n\n## Claude\n\n${item.answer}`).join("\n\n");
  async function send() {
    if (active.current || !key.trim() || !model.trim()) return;
    const controller = new AbortController();
    active.current = controller;
    setBusy(true);
    setNotice("");
    try {
      const answer = await askClaude(key.trim(), model.trim(), prompt(), controller.signal);
      if (!controller.signal.aborted) {
        setHistory((previous) => [...previous, { question: questionText, answer }]);
        setQuestion("");
      }
    } catch (error) {
      if (!controller.signal.aborted)
        setNotice(
          error instanceof TypeError
            ? "Could not reach Claude. You can copy the transcript and question into another model."
            : error instanceof Error
              ? error.message
              : "The request failed.",
        );
    } finally {
      if (!controller.signal.aborted) setBusy(false);
      active.current = null;
    }
  }
  function toggle(next: "requirements" | "discuss") {
    setMode((current) => (current === next ? null : next));
    setNotice("");
  }
  return (
    <section className="transcript-tools" aria-label="Work with transcript">
      <div className="transcript-tools__actions">
        <button type="button" aria-expanded={mode === "discuss"} onClick={() => toggle("discuss")}>
          Discuss transcript
        </button>
        <button type="button" aria-expanded={mode === "requirements"} onClick={() => toggle("requirements")}>
          Find requirements
        </button>
      </div>
      {mode === "requirements" && (
        <div className="transcript-tools__panel">
          <h3>Requirements in your words</h3>
          <p>These excerpts match request or decision language in user turns. Review them in context.</p>
          {rows.length ? (
            <ol>
              {rows.map((row) => (
                <li key={row.key}>
                  <strong>Turn {row.position}</strong>
                  <blockquote>{row.quote}</blockquote>
                </li>
              ))}
            </ol>
          ) : (
            <p>No explicit requirement phrases matched in the user turns.</p>
          )}
          <div className="transcript-tools__actions">
            {rows.length > 0 && (
              <button
                type="button"
                onClick={() =>
                  downloadText(
                    `${fileSystemSafe(topic)}-requirements.md`,
                    "# " +
                      topic +
                      " — requirement candidates\n\n" +
                      rows
                        .map(
                          (row) =>
                            "- User, turn " +
                            row.position +
                            "\n" +
                            row.quote
                              .split("\n")
                              .map((line) => `  > ${line}`)
                              .join("\n"),
                        )
                        .join("\n\n"),
                    "text/markdown",
                  )
                }
              >
                Download excerpts
              </button>
            )}
            <button
              type="button"
              onClick={() => {
                setMode("discuss");
                setQuestion(requirementsQuestion);
              }}
            >
              Analyze with a model
            </button>
          </div>
        </div>
      )}
      {mode === "discuss" && (
        <div className="transcript-tools__panel">
          <h3>Discuss this transcript</h3>
          {history.map((item, index) => (
            <article key={String(index)}>
              <strong>Your question</strong>
              <p>{item.question}</p>
              <strong>Claude</strong>
              <TextBlocks text={item.answer} onCopyFailed={() => setNotice("Clipboard unavailable.")} />
            </article>
          ))}
          <label>
            Your question
            <textarea
              rows={3}
              value={question}
              disabled={busy}
              onChange={(event) => setQuestion(event.target.value)}
              placeholder="Which decisions did we reach, and what is still open?"
            />
          </label>
          <button
            type="button"
            onClick={async () =>
              setNotice(
                (await copyText(prompt()))
                  ? "Copied the question and full transcript. Paste them into your model of choice."
                  : "Clipboard unavailable. Download the prompt instead.",
              )
            }
          >
            Copy for another model
          </button>
          <button
            type="button"
            onClick={() => downloadText(`${fileSystemSafe(topic)}-prompt.md`, prompt(), "text/markdown")}
          >
            Download prompt
          </button>
          {browserOnly && (
            <details>
              <summary>Ask Claude here</summary>
              <p>
                Sending shares this transcript, your question and earlier answers with Anthropic using your
                API account. Your key stays in this tab and goes directly to Anthropic.
              </p>
              <label>
                Anthropic API key
                <input
                  type="password"
                  autoComplete="off"
                  value={key}
                  onChange={(event) => setKey(event.target.value)}
                />
              </label>
              <label>
                Model ID
                <input value={model} onChange={(event) => setModel(event.target.value)} />
              </label>
              <button
                type="button"
                disabled={busy || !key.trim() || !model.trim()}
                onClick={() => void send()}
              >
                {busy ? "Waiting for Claude…" : "Send to Claude"}
              </button>
            </details>
          )}
          {history.length > 0 && (
            <div>
              <p>Save the discussion before leaving this transcript.</p>
              {onSaveDiscussion && (
                <button
                  type="button"
                  onClick={async () => {
                    try {
                      await onSaveDiscussion(notes());
                      setNotice("Discussion saved to the vault.");
                    } catch {
                      setNotice("Could not save the discussion. Download it as Markdown.");
                    }
                  }}
                >
                  Save discussion to vault
                </button>
              )}
              <button
                type="button"
                onClick={() =>
                  downloadText(`${fileSystemSafe(topic)}-discussion.md`, notes(), "text/markdown")
                }
              >
                Download discussion
              </button>
            </div>
          )}
        </div>
      )}
      {notice && <p role="status">{notice}</p>}
    </section>
  );
}
