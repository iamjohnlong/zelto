import { describe, expect, it } from "vitest";
import { htmlToRichText, markdownToRichText } from "./richText";
import { Warnings } from "./values";

const text = (value: string, marks?: { type: string; attrs?: Record<string, unknown> }[]) => ({
  type: "text",
  text: value,
  ...(marks ? { marks } : {}),
});
const item = (value: string) => ({
  type: "listItem",
  content: [{ type: "paragraph", content: [text(value)] }],
});

describe("markdownToRichText", () => {
  it("makes lists of exactly the items written, tight or loose", () => {
    const expected = {
      type: "doc",
      content: [{ type: "bulletList", content: [item("one"), item("two")] }],
    };
    expect(markdownToRichText("- one\n- two")).toEqual(expected);
    expect(markdownToRichText("- one\n\n- two")).toEqual(expected);
    expect(markdownToRichText("3. a\n4. b")).toEqual({
      type: "doc",
      content: [{ type: "orderedList", attrs: { start: 3 }, content: [item("a"), item("b")] }],
    });
  });

  it("keeps headings, marks, links and code; drops unsafe links and images", () => {
    const warnings = new Warnings();
    const document = markdownToRichText(
      "## Hi\n\n**Bold**, *it*, `x` and [docs](https://zelto.dev) [bad](javascript:alert(1))\n\n![a](https://x.test/a.png)\n\n```ts\nif (a > b) {}\n```",
      warnings,
    );
    expect(document).toEqual({
      type: "doc",
      content: [
        { type: "heading", attrs: { level: 2 }, content: [text("Hi")] },
        {
          type: "paragraph",
          content: [
            text("Bold", [{ type: "bold" }]),
            text(", "),
            text("it", [{ type: "italic" }]),
            text(", "),
            text("x", [{ type: "code" }]),
            text(" and "),
            text("docs", [{ type: "link", attrs: { href: "https://zelto.dev" } }]),
            text(" bad"),
          ],
        },
        {
          type: "codeBlock",
          attrs: { language: "ts" },
          content: [text("if (a > b) {}")],
        },
      ],
    });
    expect(warnings.list()).toEqual(["Dropped an image in rich text"]);
  });

  it("is undefined without content", () => {
    expect(markdownToRichText("   \n")).toBeUndefined();
  });
});

describe("htmlToRichText", () => {
  it("ignores the whitespace between list items", () => {
    expect(htmlToRichText("<ul>\n  <li>one</li>\n  <li>two</li>\n</ul>")).toEqual({
      type: "doc",
      content: [{ type: "bulletList", content: [item("one"), item("two")] }],
    });
  });
});
