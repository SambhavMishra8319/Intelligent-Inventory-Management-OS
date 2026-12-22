import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Table } from "@/components/ui";

const rows = (n: number) => Array.from({ length: n }, (_, i) => h("tr", { key: i }, h("td", null, `row-${i}.`)));
const html = (n: number, all?: boolean) => renderToStaticMarkup(h(Table, { head: ["A"], all, children: rows(n) }));

describe("long tables", () => {
  it("draws the first 100 rows and says how many there are", () => {
    const s = html(250);
    expect(s).toContain("row-99.");
    expect(s).not.toContain("row-100.");
    expect(s).toContain("Showing 100 of 250.");
  });
  it("offers nothing more when everything fits", () => {
    expect(html(100)).toContain("row-99.");
    expect(html(100)).not.toContain("Show more");
  });
  it("never hides a row where rows are filled in or approved", () => {
    expect(html(250, true)).toContain("row-249.");
    expect(html(250, true)).not.toContain("Show more");
  });
});
