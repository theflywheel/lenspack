import { renderToStaticMarkup } from "react-dom/server";
import * as React from "react";
import { describe, expect, it } from "vitest";

import "./setup";
import { Markdown, sameOriginHref } from "../src/markdown";
import { TextWidget } from "../src/widgets";

const note = (body: string) => renderToStaticMarkup(<TextWidget widget={{ kind: "text", title: "Note", body } as never} data={undefined as never} />);

describe("links in a text widget", () => {
  it("links a path on this site, in the same tab", () => {
    expect(note("Open [the calls board](/?example=calls&board=all).")).toContain('<a href="/?example=calls&amp;board=all">the calls board</a>');
  });
  it("links an https address on this origin, and nothing off it", () => {
    expect(sameOriginHref("https://dash.example.test/?board=x", "https://dash.example.test")).toBe(true);
    expect(sameOriginHref("https://elsewhere.test/?board=x", "https://dash.example.test")).toBe(false);
    expect(sameOriginHref("http://dash.example.test/", "http://dash.example.test")).toBe(false);
  });
  it("shows any other link as its text", () => {
    for (const href of ["https://elsewhere.test/", "//elsewhere.test/x", "/\\elsewhere.test", "javascript:alert(1)", "mailto:a@b.test", "data:text/html,x"]) {
      const html = note(`[go](${href})`);
      expect(html).not.toContain("<a");
      expect(html).toContain("go");
    }
  });
  it("never renders markup from the text", () => {
    expect(note('[<b>x</b>](/?a="b")')).toContain("&lt;b&gt;x&lt;/b&gt;");
    expect(note("<a href=\"/x\">y</a>")).not.toContain("<a");
  });
  it("leaves chat replies as they were: any http(s) link, in a new tab", () => {
    expect(renderToStaticMarkup(<Markdown text="[x](https://elsewhere.test/)" />)).toContain('target="_blank"');
    expect(renderToStaticMarkup(<Markdown text="[x](/?a=1)" />)).not.toContain("<a");
  });
});
