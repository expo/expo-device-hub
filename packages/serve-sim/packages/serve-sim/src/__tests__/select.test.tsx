import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import {
  Select,
  filterSelectOptions,
  fitPopup,
  focusOpenedPopup,
} from "../client/components/select";

const options = [
  { value: "host", label: "Host default" },
  { value: "America/Los_Angeles", label: "America/Los Angeles (GMT-7)" },
  { value: "Asia/Tokyo", label: "Asia/Tokyo (GMT+9)" },
];

const values = (query: string) => filterSelectOptions(options, query).map((o) => o.value);

describe("filterSelectOptions", () => {
  test("returns the same array for an empty or blank query", () => {
    expect(filterSelectOptions(options, "")).toBe(options);
    expect(filterSelectOptions(options, "   ")).toBe(options);
  });

  test("matches label or value, ignoring case", () => {
    expect(values("tokyo")).toEqual(["Asia/Tokyo"]);
    expect(values("HOST")).toEqual(["host"]);
    expect(values("GMT+9")).toEqual(["Asia/Tokyo"]);
  });

  test("treats underscores and spaces as the same separator", () => {
    expect(values("los angeles")).toEqual(["America/Los_Angeles"]);
    expect(values("los_angeles")).toEqual(["America/Los_Angeles"]);
  });

  test("returns nothing when no option matches", () => {
    expect(values("zzzz")).toEqual([]);
  });

  test("also matches an option's keywords", () => {
    const renamed = [
      ...options,
      { value: "Asia/Calcutta", label: "Asia/Calcutta", keywords: "Asia/Kolkata" },
    ];
    expect(filterSelectOptions(renamed, "kolkata").map((o) => o.value)).toEqual(["Asia/Calcutta"]);
  });
});

describe("fitPopup", () => {
  const viewport = { width: 800, height: 600 };
  const below = { top: 534, left: 100, minWidth: 120 };

  test("keeps a list that fits below its trigger", () => {
    const next = fitPopup({ ...below, top: 100 }, 70, { width: 200, height: 300 }, viewport);
    expect(next).toEqual({ ...below, top: 100, bottom: undefined });
  });

  test("holds a list above its trigger by its bottom edge, so filtering keeps it there", () => {
    // Trigger top at 504: the popup's bottom sits 4px above it whatever the list's height.
    const next = fitPopup(below, 504, { width: 200, height: 360 }, viewport);
    expect(next.bottom).toBe(600 - 504 + 4);
    expect(next.left).toBe(100);
  });

  test("pins a list that fits neither way to the viewport, and pulls it in from the right", () => {
    const next = fitPopup({ ...below, left: 700 }, 200, { width: 200, height: 360 }, viewport);
    expect(next).toEqual({ ...below, top: 600 - 360 - 8, left: 800 - 200 - 8, bottom: undefined });
  });
});

describe("focusOpenedPopup", () => {
  type Calls = string[];
  const option = (calls: Calls, name: string, selected = false) => ({
    getAttribute: (attr: string) => (attr === "aria-selected" ? String(selected) : null),
    focus: () => calls.push(`focus ${name}`),
    scrollIntoView: (arg: ScrollIntoViewOptions) => calls.push(`scroll ${name} ${arg.block}`),
  });
  const popup = (calls: Calls, withSearch: boolean, selected: number | null) => {
    const items = ["a", "b", "c"].map((name, i) => option(calls, name, i === selected));
    const search = { focus: () => calls.push("focus search") };
    return {
      querySelector: (sel: string) => (sel === "input[type=search]" && withSearch ? search : null),
      querySelectorAll: (sel: string) => (sel === "[role=option]" ? items : []),
    } as unknown as Parameters<typeof focusOpenedPopup>[0];
  };

  test("keeps focus in the search box and scrolls the selected option into view", () => {
    const calls: Calls = [];
    expect(focusOpenedPopup(popup(calls, true, 2))).toBe(true);
    expect(calls).toEqual(["focus search", "scroll c nearest"]);
  });

  test("with a search box and nothing selected, only focuses the search box", () => {
    const calls: Calls = [];
    expect(focusOpenedPopup(popup(calls, true, null))).toBe(true);
    expect(calls).toEqual(["focus search"]);
  });

  test("without a search box, focuses the selected option, else the first", () => {
    const calls: Calls = [];
    focusOpenedPopup(popup(calls, false, 1));
    focusOpenedPopup(popup(calls, false, null));
    focusOpenedPopup(popup(calls, false, 1), true);
    expect(calls).toEqual(["focus b", "focus a", "focus a"]);
  });
});

describe("Select", () => {
  const render = (props: Partial<Parameters<typeof Select>[0]> = {}) =>
    renderToStaticMarkup(
      <Select
        label="Time Zone"
        value="Asia/Tokyo"
        options={options}
        onChange={() => {}}
        {...props}
      />,
    );

  test("shows the selected option on the closed trigger", () => {
    const html = render();
    expect(html).toContain('aria-label="Time Zone"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain("Asia/Tokyo (GMT+9)");
  });

  test("falls back to the raw value when it is not among the options", () => {
    expect(render({ value: "Asia/Calcutta" })).toContain("Asia/Calcutta");
  });

  test("renders disabled when asked", () => {
    expect(render({ disabled: true })).toMatch(/<button[^>]* disabled=""/);
    expect(render()).not.toMatch(/<button[^>]* disabled=""/);
  });
});
