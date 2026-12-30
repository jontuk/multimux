import { useMemo, useState } from "react";
import { cleanText } from "./cleanText";

type Props = {
  selection: string;
  onlyIfChanged?: boolean;
};

export default function CopyClean({ selection, onlyIfChanged }: Props) {
  const text = useMemo(() => cleanText(selection), [selection]);
  const [result, setResult] = useState<{ text: string; message: string } | null>(null);
  if (!text || (onlyIfChanged && text === selection)) return null;

  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      setResult({ text, message: "Copied clean" });
    } catch {
      setResult({ text, message: "Copy failed" });
    }
  }

  return (
    <div className="copy-clean">
      <button
        type="button"
        aria-live="polite"
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => void copy()}
      >
        {result?.text === text ? result.message : "Copy clean"}
      </button>
      <pre aria-hidden="true">{text.length > 1000 ? text.slice(0, 1000) + "…" : text}</pre>
    </div>
  );
}
