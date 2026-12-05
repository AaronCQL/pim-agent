import { Caret } from "../ui/Collapsible";
import { Blocks } from "../view/Blocks";
import { RowLabel } from "../view/ToolCard";
import { caretClass } from "../view/tokens";
import type { ToolRow } from "./rows";

/** A bash job's row: opens its output, like a subagent row opens its log. */
export function BashJobRow(props: {
  readonly row: ToolRow;
  readonly onOpen: () => void;
}) {
  return (
    <button
      type="button"
      aria-haspopup="dialog"
      class="relative w-full min-w-0 flow-root pl-2ch text-left opacity-80 focus-visible:opacity-100 hover:opacity-100"
      onClick={() => {
        props.onOpen();
      }}
    >
      <Caret class={caretClass(props.row.isPartial, props.row.isError)} />
      <RowLabel
        label={props.row.view.label ?? "Bash"}
        tone={props.row.view.labelTone}
      />
      <span class="break-words">
        <Blocks blocks={props.row.view.title} />
      </span>
    </button>
  );
}
