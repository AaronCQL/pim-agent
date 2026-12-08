import "../test/dom";

import { render } from "@solidjs/web";
import { afterEach, describe, expect, mock, test } from "bun:test";
import { createSignal, flush } from "solid-js";

import { mountPoint } from "../test/dom";
import { until } from "#core/shared/fixtures/wait";
import { SYNTAX_CLASSES } from "../view/tokens";
import { Markdown } from "./Markdown";

// happy-dom lays out no text, which mermaid measures every label with.
void mock.module("mermaid", () => ({
  default: {
    initialize: () => {},
    render: async (id: string, source: string) => {
      if (source.includes("oops")) {
        throw new Error("Parse error on line 2:\n...oops\n---^");
      }
      return {
        svg: `<svg id="${id}" viewBox="0 0 120 50" style="max-width: 120px;"><text>${source.length}</text></svg>`,
      };
    },
  },
}));
Object.defineProperty(document, "fonts", {
  value: { ready: Promise.resolve() },
  configurable: true,
});

// A leftover selection would make later clicks copy nothing.
afterEach(() => {
  window.getSelection()?.removeAllRanges();
});

function mount(initial: string, complete = true) {
  const [text, setText] = createSignal(initial);
  const host = mountPoint();
  render(() => <Markdown text={text()} complete={complete} />, host);
  flush();
  return {
    html: () => host.querySelector(".pim-markdown")?.innerHTML ?? "",
    text: () => host.textContent ?? "",
    find: <T extends Element = Element>(selector: string) =>
      host.querySelector<T>(selector),
    write: (next: string) => {
      setText(next);
      flush();
    },
  };
}

function click(element: Element | null): void {
  element?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
}

// Lets the async copy started by a click settle.
async function settle(): Promise<void> {
  for (let tick = 0; tick < 10; tick += 1) {
    await Promise.resolve();
  }
}

describe("Markdown", () => {
  test("mid-stream the tail is withheld until the message completes", () => {
    const view = mount("Hello", false);
    expect(view.html()).toBe("<p>Hell</p>");
    view.write("Hello world");
    expect(view.html()).toBe("<p>Hello worl</p>");
    expect(mount("Hello").html()).toBe("<p>Hello</p>");
  });

  test("text that diverges rebuilds instead of appending", () => {
    const view = mount("first message");
    view.write("second message");
    expect(view.html()).toContain("second message");
    expect(view.html()).not.toContain("first message");
  });

  test("list markers are text a selection carries", () => {
    const view = mount("- one\n- two\n  - nested\n\n3. three\n4. four");
    const texts = [
      ...(view.find(".pim-markdown")?.querySelectorAll(".pim-marker") ?? []),
    ].map((marker) => marker.textContent);
    expect(texts).toEqual(["- ", "- ", "- ", "3. ", "4. "]);
    expect(view.text()).toContain("- one");
    expect(view.text()).toContain("4. four");
  });

  test("a task list copies back as its Markdown", () => {
    const view = mount("- [x] done\n- [ ] open\n\n1. [ ] first");
    expect(view.find("input")).toBeNull();
    expect(
      view.find("ul > li[data-task] > .pim-task[data-checked]")
    ).not.toBeNull();
    const items = [
      ...(view.find(".pim-markdown")?.querySelectorAll("li") ?? []),
    ].map((item) => item.textContent);
    expect(items).toEqual(["- [x] done", "- [ ] open", "1. [ ] first"]);
  });

  describe("tables", () => {
    function cells(view: ReturnType<typeof mount>): string[][] {
      return [...(view.find("table")?.querySelectorAll("tr") ?? [])].map(
        (row) => [...row.children].map((cell) => cell.textContent!.trim())
      );
    }

    const HEAD = "| a | b | c |\n|---|---|---|\n";

    test("emphasis left open in a cell ends with the cell", () => {
      const view = mount(`${HEAD}| *one | **two | ~~three |\n| 4 | 5 | 6 |\n`);
      expect(cells(view)).toEqual([
        ["a", "b", "c"],
        ["one", "two", "three"],
        ["4", "5", "6"],
      ]);
    });

    test("an underscore inside a word is a letter, not emphasis", () => {
      const view = mount(`${HEAD}| serde_json | size_t | 3 |\n`);
      expect(cells(view)[1]).toEqual(["serde_json", "size_t", "3"]);
      expect(view.find("em")).toBeNull();
      expect(mount("snake_case and _real_ emphasis").html()).toBe(
        "<p>snake_case and <em>real</em> emphasis</p>"
      );
    });

    test("a pipe ends inline code in a cell unless escaped", () => {
      const view = mount(`${HEAD}| \`a \\| b\` | \`c | d |\n`);
      expect(cells(view)[1]).toEqual(["a | b", "c", "d"]);
    });

    test("a row streamed a few characters at a time parses the same", () => {
      const source = `${HEAD}| do ___ 3 | serde_json | *x |\n| 4 | 5 | 6 |\n`;
      const view = mount("", false);
      for (let end = 1; end <= source.length; end += 3) {
        view.write(source.slice(0, end));
      }
      view.write(source);
      expect(cells(view).map((row) => row.length)).toEqual([3, 3, 3]);
      expect(cells(view)[1]?.slice(1)).toEqual(["serde_json", "x"]);
    });
  });

  test("raw HTML never reaches the DOM as markup", () => {
    const view = mount('<img src=x onerror="alert(1)">\n');
    expect(view.html()).not.toContain("<img");
    expect(view.html()).toContain("&lt;img");
  });

  test("a finished code block gets a copy button", () => {
    const view = mount("```ts\nconst a = 1;\n```\n");
    expect(view.html()).toContain('aria-label="Copy code"');
  });

  test("a block still being written gets none", () => {
    const view = mount("```ts\nconst a = 1;", false);
    expect(view.html()).not.toContain("Copy code");
    view.write("```ts\nconst a = 1;\n```\n\nand then prose");
    expect(view.html()).toContain('aria-label="Copy code"');
  });

  test("the button is mounted once, however many writes follow", () => {
    const view = mount("```ts\nconst a = 1;\n```\n\ntext", false);
    view.write("```ts\nconst a = 1;\n```\n\ntext and more");
    expect(view.html().match(/aria-label="Copy code"/gu)).toHaveLength(1);
  });

  test("a finished fence is syntax highlighted once its grammar lands", async () => {
    const view = mount("```ts\nconst a = 1;\n```\n\nprose\n");

    await until(() => {
      flush();
      return view.html().includes(SYNTAX_CLASSES.keyword);
    }, "the ts grammar");

    expect(view.html()).toContain(SYNTAX_CLASSES.keyword);
    expect(view.text()).toContain("const a = 1;");
    expect(view.html()).toContain('class="ts"');
  });

  test("a fence still being written is left plain", () => {
    const view = mount("```ts\nconst a = 1;", false);
    expect(view.html()).not.toContain("data-hl");
  });

  test("links open out of the page and cannot reach back into it", () => {
    const view = mount("See [the docs](https://pi.dev/) for more.\n");
    const link = view.find("a");
    expect(link?.getAttribute("href")).toBe("https://pi.dev/");
    expect(link?.getAttribute("target")).toBe("_blank");
    expect(link?.getAttribute("rel")).toBe("noopener");
  });

  describe("brackets with no URL", () => {
    test.each([
      ["see [asd] here", "see [asd] here"],
      ["see [asd]", "see [asd]"],
      ["a [x] (y) z", "a [x] (y) z"],
      ["**[b]** c", "[b] c"],
      ["a [open", "a [open"],
      ["a [open\n\nnext", "a [opennext"],
    ])("%p stays text", (source, text) => {
      const view = mount(`${source}\n`);
      expect(view.find("a")).toBeNull();
      expect(view.text()).toBe(text);
    });

    test("emphasis inside stays", () => {
      const view = mount("see [**b**] here\n");
      expect(view.html()).toBe("<p>see [<strong>b</strong>] here</p>");
    });

    test("a link with an empty URL is still a link", () => {
      expect(mount("a [x]() b\n").find("a")).not.toBeNull();
    });
  });

  test("a link still being written is marked already", () => {
    const view = mount("See [the docs](https://pi.", false);
    expect(view.find("a")?.getAttribute("target")).toBe("_blank");
  });

  test("clicking inline code copies it and flashes it", async () => {
    const view = mount("Run `bun run check` first.\n");
    const code = view.find("code");

    click(code);
    await settle();

    expect(await navigator.clipboard.readText()).toBe("bun run check");
    expect(code?.hasAttribute("data-copied")).toBe(true);
    expect(view.text()).toContain("Run bun run check first.");
  });

  test("the flash is cleared once it has played", async () => {
    const view = mount("Run `bun run check` first.\n");
    const code = view.find("code");

    click(code);
    await settle();
    code?.dispatchEvent(new Event("animationend"));

    expect(code?.hasAttribute("data-copied")).toBe(false);
  });

  test("code that already answers a click is left alone", async () => {
    await navigator.clipboard.writeText("untouched");
    const view = mount(
      "```ts\nconst a = 1;\n```\n\n[`a link`](https://pi.dev/)\n"
    );

    click(view.find("pre code"));
    click(view.find("a code"));
    await settle();

    expect(await navigator.clipboard.readText()).toBe("untouched");
  });

  test("clicking a quote copies it whole and flashes it", async () => {
    const view = mount("> First line.\n>\n> Second `bit`.\n");
    const quote = view.find("blockquote");

    click(view.find("blockquote p"));
    await settle();

    const copied = await navigator.clipboard.readText();
    expect(copied).toContain("First line.");
    expect(copied).toContain("Second bit.");
    expect(quote?.hasAttribute("data-copied")).toBe(true);
  });

  test("inline code in a quote copies just the code", async () => {
    const view = mount("> Run `bun run check` first.\n");

    click(view.find("blockquote code"));
    await settle();

    expect(await navigator.clipboard.readText()).toBe("bun run check");
    expect(view.find("blockquote")?.hasAttribute("data-copied")).toBe(false);
  });

  test("a link or fence in a quote keeps its own click", async () => {
    await navigator.clipboard.writeText("untouched");
    const view = mount(
      "> See [the docs](https://pi.dev/).\n>\n> ```ts\n> const a = 1;\n> ```\n"
    );

    click(view.find("blockquote a"));
    click(view.find("blockquote pre code"));
    await settle();

    expect(await navigator.clipboard.readText()).toBe("untouched");
  });

  test("a click that finishes a selection copies nothing", async () => {
    await navigator.clipboard.writeText("untouched");
    const view = mount("Run `bun run check` first.\n");
    const code = view.find("code");
    window.getSelection()?.selectAllChildren(code as Node);

    click(code);
    await settle();

    expect(await navigator.clipboard.readText()).toBe("untouched");
    expect(code?.hasAttribute("data-copied")).toBe(false);
  });

  describe("mermaid", () => {
    const FENCE = "```mermaid\ngraph LR\n  a --> b\n```\n";

    async function drawn(view: ReturnType<typeof mount>): Promise<void> {
      await until(() => {
        flush();
        return view.find(".pim-diagram svg") !== null;
      }, "the diagram");
    }

    test("a finished fence is drawn in place of its source", async () => {
      const view = mount(FENCE);
      await drawn(view);
      expect(view.find("pre")?.hasAttribute("hidden")).toBe(true);
      const svg = view.find<SVGSVGElement>(".pim-diagram svg");
      expect(Number.parseFloat(svg?.style.width ?? "")).toBeCloseTo(
        (120 * 11) / 14
      );
      expect(view.html()).toContain('aria-label="Copy code"');
    });

    test("the toggle swaps between the diagram and its source", async () => {
      const view = mount(FENCE);
      await drawn(view);
      click(view.find('[aria-label="Show source"]'));
      flush();
      expect(view.find("pre")?.hasAttribute("hidden")).toBe(false);
      expect(view.find(".pim-diagram")?.hasAttribute("hidden")).toBe(true);
      click(view.find('[aria-label="Show diagram"]'));
      flush();
      expect(view.find("pre")?.hasAttribute("hidden")).toBe(true);
    });

    async function expanded(
      view: ReturnType<typeof mount>
    ): Promise<HTMLDialogElement> {
      await until(() => {
        flush();
        return view.find("dialog svg") !== null;
      }, "the full-screen diagram");
      return view.find<HTMLDialogElement>("dialog")!;
    }

    test("tapping the diagram opens it full screen, drawn afresh", async () => {
      const view = mount(FENCE);
      await drawn(view);
      const inline = view.find<SVGSVGElement>(".pim-diagram svg")!;

      click(inline);
      const dialog = await expanded(view);

      expect(dialog.open).toBe(true);
      expect(dialog.getAttribute("aria-label")).toBe("Diagram");
      const enlarged = dialog.querySelector("svg")!;
      expect(enlarged.id).not.toBe(inline.id);
      expect(inline.isConnected).toBe(true);
      expect(dialog.querySelector("a[download]")).toBeNull();
    });

    test("the expand button opens it too, and closing puts it away", async () => {
      const view = mount(FENCE);
      await drawn(view);

      click(view.find('[aria-label="Expand diagram"]'));
      const dialog = await expanded(view);
      click(dialog.querySelector('[aria-label="Close"]'));
      flush();

      expect(view.find("dialog")).toBeNull();
    });

    test("the expand button steps aside while the source shows", async () => {
      const view = mount(FENCE);
      await drawn(view);
      click(view.find('[aria-label="Show source"]'));
      flush();
      expect(view.find('[aria-label="Expand diagram"]')).toBeNull();
    });

    test("a finished message that re-renders unchanged keeps its diagram", async () => {
      const [row, setRow] = createSignal({ text: FENCE });
      const host = mountPoint();
      render(() => <Markdown text={row().text} />, host);
      flush();
      await until(() => {
        flush();
        return host.querySelector(".pim-diagram svg") !== null;
      }, "the diagram");
      const svg = host.querySelector(".pim-diagram svg");

      // A new row object with the same text, as a durable event landing elsewhere makes.
      setRow({ text: FENCE });
      flush();
      await settle();
      flush();

      expect(host.querySelector(".pim-diagram svg")).toBe(svg);
    });

    test("a fence still being written stays source", async () => {
      const view = mount("```mermaid\ngraph LR\n  a --> b", false);
      await settle();
      flush();
      expect(view.find(".pim-diagram")).toBeNull();
      expect(view.find("pre")?.hasAttribute("hidden")).toBe(false);
    });

    test("a diagram that will not parse keeps its source and says why", async () => {
      const view = mount("```mermaid\ngraph LR\n  oops\n```\n");
      await until(
        () => view.text().includes("mermaid: Parse error"),
        "the note"
      );
      expect(view.find(".pim-diagram")).toBeNull();
      expect(view.find("pre")?.hasAttribute("hidden")).toBe(false);
      expect(view.text()).not.toContain("---^");
    });
  });
});
