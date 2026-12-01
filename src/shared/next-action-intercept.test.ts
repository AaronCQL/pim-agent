import { afterEach, describe, expect, test } from "bun:test";
import { NextActionLine } from "./NextActionLine";
import { AmpEditor } from "../extensions/footer/AmpEditor";

describe("editor intercept of option keys", () => {
  afterEach(() => {
    NextActionLine.resetForTests();
  });

  function freshEditor(): AmpEditor {
    const tui = { requestRender: () => {} };
    const keybindings = {
      getKeys: () => [] as string[],
      matches: () => false,
    };
    const options = { initialHistory: [] as string[] };
    return new AmpEditor(
      tui as never,
      {} as never,
      keybindings as never,
      options as never
    );
  }

  test("tab cycles instead of triggering autocomplete when options active and editor empty", () => {
    const editor = freshEditor();
    NextActionLine.offer(["a", "b", "c"], "q");
    editor.handleInput("\t");
    expect(NextActionLine.index()).toBe(1);
    editor.handleInput("\t");
    expect(NextActionLine.index()).toBe(2);
  });

  test("shift+tab cycles backward", () => {
    const editor = freshEditor();
    NextActionLine.offer(["a", "b", "c"], "q");
    editor.handleInput("\x1b[Z");
    expect(NextActionLine.index()).toBe(2);
  });

  test("enter accepts the highlighted option instead of submitting empty input", () => {
    const editor = freshEditor();
    const sent: string[] = [];
    NextActionLine.setOnSend((text) => {
      sent.push(text);
    });
    NextActionLine.offer(["a", "b"], "q");
    editor.handleInput("\r");
    expect(sent).toEqual(["a"]);
  });

  test("keys pass through when no options are active", () => {
    const editor = freshEditor();
    editor.handleInput("a");
    expect(editor.getText()).toBe("a");
  });

  test("keys pass through when editor already has text", () => {
    const editor = freshEditor();
    editor.handleInput("x");
    NextActionLine.offer(["a", "b"], "q");
    const sent: string[] = [];
    NextActionLine.setOnSend((text) => {
      sent.push(text);
    });
    editor.handleInput("\r");
    expect(sent).toEqual([]);
  });

  test("inactive state does not swallow tab", () => {
    const editor = freshEditor();
    NextActionLine.clear();
    editor.handleInput("\t");
    // Tab reached normal editing: autocomplete attempt (no slash commands in
    // this harness, so text stays empty — the point is it did not throw or
    // cycle).
    expect(NextActionLine.index()).toBe(0);
  });
});
