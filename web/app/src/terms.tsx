declare const __TERMS_TEXT__: string;

export { TERMS_VERSION } from "../../core/src/terms-version.ts";
export const termsText = typeof __TERMS_TEXT__ === "string" ? __TERMS_TEXT__ : "";

/** Render trusted bundled text as text, never as imported HTML. Provider links remain usable. */
export function TermsText() {
  const pieces = termsText.split(/(https:\/\/[^\s)]+[^\s).])/g);
  return (
    <div className="secure-terms">
      {pieces.map((piece) =>
        piece.startsWith("https://") ? (
          <a key={piece} href={piece} rel="noopener noreferrer" target="_blank">
            {piece}
          </a>
        ) : (
          piece
        ),
      )}
    </div>
  );
}
