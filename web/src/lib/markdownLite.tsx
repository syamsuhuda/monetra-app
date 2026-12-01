import type { ReactNode } from "react";

function renderInline(text: string, keyPrefix: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  const tokenRegex =
    /(`[^`\n]+`|\*\*[^*\n]+\*\*|(?<!\w)\*(?!\s)([^*\n]+?)(?<!\s)\*(?!\w)|(?<!\w)_(?!\s)([^_\n]+?)(?<!\s)_(?!\w))/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let idx = 0;

  while ((match = tokenRegex.exec(text)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(text.slice(lastIndex, match.index));
    }

    const token = match[0];
    const key = `${keyPrefix}-${idx++}`;

    if (token.startsWith("`") && token.endsWith("`")) {
      nodes.push(
        <code
          key={key}
          className="rounded-md bg-slate-100 px-1.5 py-0.5 font-mono text-[0.84em] font-medium text-emerald-700 dark:bg-slate-800 dark:text-emerald-300"
        >
          {token.slice(1, -1)}
        </code>,
      );
    } else if (token.startsWith("**") && token.endsWith("**")) {
      nodes.push(
        <strong key={key} className="font-semibold">
          {token.slice(2, -2)}
        </strong>,
      );
    } else if (
      (token.startsWith("*") && token.endsWith("*")) ||
      (token.startsWith("_") && token.endsWith("_"))
    ) {
      nodes.push(
        <em key={key} className="italic">
          {token.slice(1, -1)}
        </em>,
      );
    } else {
      nodes.push(token);
    }

    lastIndex = match.index + token.length;
  }

  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex));
  }

  return nodes;
}

export function MarkdownLite({ text }: { text: string }) {
  const lines = text.replace(/\r\n/g, "\n").trimEnd().split("\n");
  const blocks: ReactNode[] = [];
  let listItems: string[] = [];

  const flushList = (keySuffix: number) => {
    if (listItems.length === 0) return;
    blocks.push(
      <ul key={`list-${keySuffix}`} className="my-1 space-y-1 pl-1">
        {listItems.map((item, idx) => (
          <li key={`li-${keySuffix}-${idx}`} className="flex items-start gap-2">
            <span
              aria-hidden="true"
              className="mt-[0.45rem] h-1.5 w-1.5 shrink-0 rounded-full bg-emerald-500 dark:bg-emerald-400"
            />
            <span className="min-w-0 flex-1 leading-[1.5]">
              {renderInline(item, `li-${keySuffix}-${idx}`)}
            </span>
          </li>
        ))}
      </ul>,
    );
    listItems = [];
  };

  let prevWasBlank = false;

  lines.forEach((line, index) => {
    const trimmed = line.trim();
    const bulletMatch = trimmed.match(/^(?:[-*•])\s+(.+)$/);

    if (bulletMatch) {
      prevWasBlank = false;
      listItems.push(bulletMatch[1]);
      return;
    }

    flushList(index);

    if (trimmed === "") {
      if (blocks.length > 0 && !prevWasBlank) {
        blocks.push(<div key={`sp-${index}`} className="h-2.5" />);
        prevWasBlank = true;
      }
      return;
    }

    prevWasBlank = false;
    blocks.push(
      <p key={`p-${index}`} className="leading-[1.5]">
        {renderInline(line, `p-${index}`)}
      </p>,
    );
  });

  flushList(lines.length);

  return (
    <div className="space-y-0.5 whitespace-pre-wrap break-words [overflow-wrap:anywhere] text-[14.5px] leading-[1.5] tabular-nums">
      {blocks}
    </div>
  );
}
