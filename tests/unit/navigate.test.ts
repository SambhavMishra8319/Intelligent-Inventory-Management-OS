import { describe, expect, it } from "vitest";
import { appAddress, linkTarget } from "@/components/navigate";

const HERE = "http://shop.local/products?id=1";
const click = (href: string | null, p: Record<string, unknown> = {}, a: { target?: string; download?: boolean } = {}) => ({
  button: 0, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, ...p,
  target: { closest: () => (href === null ? null : { href, target: a.target ?? "", hasAttribute: (n: string) => n === "download" && !!a.download }) } as unknown as EventTarget,
});

describe("in-app navigation (D62)", () => {
  it("takes plain clicks on links to other screens", () => {
    expect(linkTarget(click("http://shop.local/purchases"), HERE)).toBe("http://shop.local/purchases");
    expect(linkTarget(click("http://shop.local/products?id=2"), HERE)).toBe("http://shop.local/products?id=2");
  });
  it("leaves every other click to the browser", () => {
    expect(linkTarget(click(null), HERE)).toBeNull();
    expect(linkTarget(click("http://shop.local/products?id=1#prices"), HERE)).toBeNull();
    expect(linkTarget(click("https://example.com/"), HERE)).toBeNull();
    expect(linkTarget(click("http://shop.local/sell", { ctrlKey: true }), HERE)).toBeNull();
    expect(linkTarget(click("http://shop.local/sell", { button: 1 }), HERE)).toBeNull();
    expect(linkTarget(click("http://shop.local/sell", {}, { target: "_blank" }), HERE)).toBeNull();
    expect(linkTarget(click("http://shop.local/f.csv", {}, { download: true }), HERE)).toBeNull();
  });
  it("never opens another site or a script address", () => {
    expect(appAddress("/sales/view?id=9", HERE)).toBe("http://shop.local/sales/view?id=9");
    for (const bad of ["javascript:alert(1)", "//evil.example/x", "https://evil.example/", "data:text/html,x"]) expect(appAddress(bad, HERE)).toBeNull();
  });
});
