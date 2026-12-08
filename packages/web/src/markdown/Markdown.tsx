import { render } from "@solidjs/web";
import {
  createEffect,
  getOwner,
  onCleanup,
  runWithOwner,
  untrack,
} from "solid-js";
import * as smd from "streaming-markdown";

import { Languages } from "#core/shared/Languages";
import { copyText } from "../ui/clipboard";
import { CopyButton } from "../ui/CopyButton";
import { Highlight } from "../view/highlight";
import { syntaxClass } from "../view/tokens";
import { Diagrams } from "./Diagrams";

// The `<pre>` the parser may still append to.
function openBlock(host: HTMLElement): Element | undefined {
  let node = host.lastElementChild;
  while (node !== null) {
    if (node.tagName === "PRE") {
      return node;
    }
    node = node.lastElementChild;
  }
  return undefined;
}

function markerText(item: Element): string {
  const list = item.parentElement;
  if (list?.tagName !== "OL") {
    return "- ";
  }
  const start = Number.parseInt(list.getAttribute("start") ?? "1", 10);
  return `${start + list.children.length - 1}. `;
}

function addTask(data: smd.Default_Renderer_Data): void {
  const item = data.nodes[data.index];
  const task = document.createElement("span");
  task.className = "pim-task";
  task.textContent = "[ ]";
  item?.setAttribute("data-task", "");
  item?.append(task);
  data.nodes[++data.index] = task;
}

// The parser opens a link at `[` before it can know one follows, and closes
// one never given a URL as an `<a>` without `href`; that is the text it was.
// Only a `]` that closed it is put back: one the block's end closed had none.
function unwrapBareLink(node: Element, closedByBracket: boolean): void {
  node.replaceWith("[", ...node.childNodes, closedByBracket ? "]" : "");
}

function renderer(
  host: HTMLElement,
  parser: () => smd.Parser | undefined
): smd.Default_Renderer {
  const base = smd.default_renderer(host);
  return {
    ...base,
    end_token: (data) => {
      const node = data.nodes[data.index];
      if (node?.tagName === "A" && !node.hasAttribute("href")) {
        unwrapBareLink(node, parser()?.pending === "]");
      }
      base.end_token(data);
    },
    set_attr: (data, type, value) => {
      const node = data.nodes[data.index];
      if (node?.className === "pim-task" && type === smd.CHECKED) {
        node.textContent = "[x]";
        node.setAttribute("data-checked", "");
        return;
      }
      base.set_attr(data, type, value);
    },
    add_token: (data, type) => {
      if (type === smd.CHECKBOX) {
        addTask(data);
        return;
      }
      base.add_token(data, type);
      const node = data.nodes[data.index];
      if (node?.tagName === "A") {
        node.setAttribute("target", "_blank");
        node.setAttribute("rel", "noopener");
      }
      if (node?.tagName === "LI") {
        const marker = document.createElement("span");
        marker.className = "pim-marker";
        marker.textContent = markerText(node);
        node.append(marker);
      }
    },
  };
}

// `innerText` for a quote: it keeps the breaks between its paragraphs and
// list items, and skips a diagram's hidden source. Inline code keeps its spaces.
async function copyBlock(block: HTMLElement): Promise<void> {
  const text = block.tagName === "CODE" ? block.textContent : block.innerText;
  if (!(await copyText(text ?? ""))) {
    return;
  }
  block.removeAttribute("data-copied");
  // Force layout so a second click on a still-lit block replays the flash.
  block.getBoundingClientRect();
  block.addEventListener(
    "animationend",
    () => {
      block.removeAttribute("data-copied");
    },
    { once: true }
  );
  block.setAttribute("data-copied", "");
}

// Delegated: the parser owns and rewrites this DOM.
function onCopyClick(event: MouseEvent): void {
  const from = event.target;
  if (!(from instanceof Element)) {
    return;
  }
  // Links and fences (with their buttons and diagrams) answer clicks themselves.
  if (from.closest("a, pre, .pim-fence") !== null) {
    return;
  }
  const block = from.closest<HTMLElement>("code, blockquote");
  if (block === null) {
    return;
  }
  // A click that ends a drag is a selection.
  if (window.getSelection()?.isCollapsed === false) {
    return;
  }
  void copyBlock(block);
}

// Wrapped because a button inside the scrolling `<pre>` would scroll with the code.
function mountCopyButtons(
  host: HTMLElement,
  open: Element | undefined,
  disposers: (() => void)[]
): void {
  for (const pre of host.querySelectorAll("pre:not([data-copy])")) {
    if (pre === open) {
      continue;
    }
    pre.setAttribute("data-copy", "");
    const wrapper = document.createElement("div");
    wrapper.className = "pim-fence relative";
    pre.replaceWith(wrapper);
    wrapper.append(pre);
    disposers.push(
      render(
        () => (
          <CopyButton
            text={() => pre.textContent ?? ""}
            label="Copy code"
            class="absolute right-0 top-0"
          />
        ),
        wrapper
      )
    );
  }
}

// `data-hl`, not a class: the class carries the fence language.
function highlightFences(host: HTMLElement, open: Element | undefined): void {
  for (const code of host.querySelectorAll("pre > code:not([data-hl])")) {
    if (code.parentElement === open) {
      continue;
    }

    const lang = Languages.resolve(code.className);
    const lines = untrack(() =>
      Highlight.tokenize(code.textContent ?? "", lang)
    );
    code.setAttribute("data-hl", "");
    code.replaceChildren(
      ...lines.flatMap((tokens, index) => {
        const spans = tokens.map((token) => {
          const span = document.createElement("span");
          span.className = syntaxClass(token.role);
          span.textContent = token.text;
          return span;
        });
        return index === 0 ? spans : [document.createTextNode("\n"), ...spans];
      })
    );
  }
}

/** Streams appended text into the parser; text that diverges rebuilds from scratch. */
export function Markdown(props: {
  readonly text: string;
  readonly complete?: boolean;
  /** Replaces the default `break-words`; two wrap utilities on one element would conflict. */
  readonly wrap?: string;
}) {
  const owner = getOwner();
  let host!: HTMLDivElement;
  let written = "";
  let parser: smd.Parser | undefined;
  const disposers: (() => void)[] = [];
  const disposeButtons = (): void => {
    for (const dispose of disposers) {
      dispose();
    }
    disposers.length = 0;
  };
  let painted = untrack(Highlight.version);
  let alive = true;
  const live = (pre: HTMLElement): boolean => alive && host.contains(pre);

  onCleanup(() => {
    alive = false;
    disposeButtons();
  });

  createEffect(
    () => ({
      text: props.text,
      complete: props.complete !== false,
      // A newly loaded grammar repaints fences painted without it.
      grammars: Highlight.version(),
    }),
    ({ text, complete, grammars }) => {
      // An ended parser takes no more text, but the text it ended on needs none.
      const diverged =
        parser === undefined ? text !== written : !text.startsWith(written);
      if (diverged) {
        disposeButtons();
        host.replaceChildren();
        parser = smd.parser(renderer(host, () => parser));
        written = "";
      }
      if (parser !== undefined) {
        smd.parser_write(parser, text.slice(written.length));
        written = text;
        if (complete) {
          smd.parser_end(parser);
          parser = undefined;
          // The parser never closes a link left open at the end.
          for (const link of host.querySelectorAll("a:not([href])")) {
            unwrapBareLink(link, false);
          }
        }
      }
      if (grammars !== painted) {
        painted = grammars;
        for (const code of host.querySelectorAll("code[data-hl]")) {
          code.removeAttribute("data-hl");
        }
      }
      const open = complete ? undefined : openBlock(host);
      highlightFences(host, open);
      runWithOwner(owner, () => mountCopyButtons(host, open, disposers));
      Diagrams.draw(host, open, disposers, live);
    }
  );

  return (
    <div
      ref={(element) => {
        host = element;
      }}
      onClick={onCopyClick}
      class={`pim-markdown min-w-0 ${props.wrap ?? "break-words"}`}
    />
  );
}
