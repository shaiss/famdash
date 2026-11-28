import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";

// Node runs this file directly (type stripping), so the import needs `.ts`.
// @ts-expect-error TS5097: .ts extension is only needed for the node runner
import { fetchBukzSnapshot, formatBukzDate } from "./bukz.ts";

// Synthetic fixtures only: no real budget data, names, emails, or secrets.
const realFetch = globalThis.fetch;
const realInfo = console.info;
const realEnv = {
  base: process.env.BUKZ_API_BASE_URL,
  key: process.env.BUKZ_API_KEY,
};

function raw(kind: string, fields: Record<string, unknown> = {}) {
  return {
    id: `bukz:${kind}:2026-11`,
    kind,
    occurredAt: "2026-11-28T00:00:00.000Z",
    status: "ok",
    ...fields,
  };
}

async function project(items: unknown[], limit = 10) {
  process.env.BUKZ_API_BASE_URL = "https://bukz.example.invalid";
  process.env.BUKZ_API_KEY = "test-placeholder";
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ items }), { status: 200 })) as typeof fetch;
  const snapshot = await fetchBukzSnapshot({ limit });
  return snapshot.items;
}

async function one(item: unknown) {
  const items = await project([item]);
  assert.equal(items.length, 1);
  return items[0];
}

beforeEach(() => {
  console.info = () => {};
});

afterEach(() => {
  globalThis.fetch = realFetch;
  console.info = realInfo;
  for (const [name, value] of [
    ["BUKZ_API_BASE_URL", realEnv.base],
    ["BUKZ_API_KEY", realEnv.key],
  ] as const) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

describe("locked producer copy", () => {
  const locked: [string, string, string][] = [
    ["cash_outlook", "Cash outlook", "Overall light is green."],
    ["cash_outlook", "Cash outlook", "Overall light is yellow."],
    ["cash_outlook", "Cash outlook", "Overall light is red."],
    [
      "uncategorized",
      "Transactions are missing a category",
      "Rows in the focus month with no category.",
    ],
    [
      "bill_coverage",
      "Scheduled bills look covered",
      "Scheduled-bill coverage for the window.",
    ],
    ["bill_coverage", "Bill coverage needs a look", "Scheduled-bill coverage for the window."],
    ["bill_coverage", "Bill coverage is tight", "Scheduled-bill coverage for the window."],
    ["budget_funding", "Month-ahead funding is on hold", "Month-ahead funding band."],
    ["budget_funding", "Month-ahead funding is partial", "Month-ahead funding band."],
    ["budget_funding", "Month-ahead funding is in place", "Month-ahead funding band."],
    ["variance_flag", "Variance flag", "Category group compared with its plan."],
  ];

  for (const [kind, title, summary] of locked) {
    it(`keeps ${kind}: ${title} / ${summary}`, async () => {
      const item = await one(raw(kind, { title, summary }));
      assert.equal(item.title, title);
      assert.equal(item.summary, summary);
    });
  }

  it("keeps integer-count uncategorized templates", async () => {
    const item = await one(
      raw("uncategorized", {
        title: "3 uncategorized",
        summary: "3 rows in 2026-11 still need a category.",
      }),
    );
    assert.equal(item.title, "3 uncategorized");
    assert.equal(item.summary, "3 rows in 2026-11 still need a category.");
    const zero = await one(
      raw("uncategorized", {
        title: "0 uncategorized",
        summary: "No uncategorized rows in 2026-11.",
      }),
    );
    assert.equal(zero.title, "0 uncategorized");
    assert.equal(zero.summary, "No uncategorized rows in 2026-11.");
  });

  it("drops a variance title that carries a group label", async () => {
    const item = await one(
      raw("variance_flag", { title: "Example Living is over", summary: "x" }),
    );
    assert.equal(item.title, "Variance flag");
    assert.equal(item.meta?.group, undefined);
    assert.equal(item.meta?.direction, undefined);
  });
});

describe("copy sanitizer still strips", () => {
  it("drops currency and decimals around locked copy", async () => {
    const cases = [
      "Overall light is green. $120",
      "Overall light is green. 12.5",
      "Overall light is green. 1,200",
      "$3 uncategorized",
      "3.5 uncategorized",
      "-3 uncategorized",
      "3 uncategorized $4.00",
      "3 rows in 2026-11 still need a category. $9",
    ];
    for (const text of cases) {
      const item = await one(raw("cash_outlook", { title: text, summary: text }));
      for (const out of [item.title, item.summary ?? ""]) {
        assert.ok(!/[$\d]/.test(out), `${text} -> ${out}`);
      }
    }
  });

  it("drops non-allowlisted copy, including near-misses", async () => {
    const cases = [
      "overall light is green.",
      "Overall light is green",
      "Overall light is purple.",
      "Overall light is green. Extra words",
      "Month-ahead funding is partial and growing",
      "Rows in the focus month with no category",
      "1234567 uncategorized",
      "3 rows in 2026-13 still need a category.",
      "3 rows in 2026-11 still need a category. 5 more",
    ];
    for (const text of cases) {
      const item = await one(raw("cash_outlook", { title: text, summary: text }));
      assert.notEqual(item.title, text, text);
      assert.notEqual(item.summary, text, text);
    }
  });

  it("still strips digits from copy outside the count templates", async () => {
    const item = await one(
      raw("bill_coverage", {
        title: "Bill coverage is tight",
        summary: "Scheduled-bill coverage for 14 days.",
      }),
    );
    assert.equal(item.title, "Bill coverage is tight");
    assert.ok(!/\d/.test(item.summary ?? ""), item.summary);
  });

  it("drops category names, emails, and liability prose", async () => {
    const item = await one(
      raw("uncategorized", {
        title: "3 uncategorized: Example Groceries, Example Fuel",
        summary: "owner@example.invalid has a liability watch.",
      }),
    );
    assert.ok(!/\d/.test(item.title), item.title);
    assert.equal(item.summary, undefined);
    assert.ok(!JSON.stringify(item).includes("Groceries"));
    assert.ok(!JSON.stringify(item).includes("Fuel"));
    assert.ok(!JSON.stringify(item).includes("example.invalid"));
  });
});

describe("meta pass-through", () => {
  it("keeps count, month, light, band, coverage on their own kind", async () => {
    const items = await project([
      raw("uncategorized", { meta: { count: "3", month: "2026-11" } }),
      raw("cash_outlook", { meta: { light: "yellow" } }),
      raw("budget_funding", { meta: { band: "partial" } }),
      raw("bill_coverage", { meta: { coverage: "short" } }),
    ]);
    const byKind = Object.fromEntries(items.map((i) => [i.meta?.kind, i.meta]));
    assert.equal(byKind.uncategorized?.count, "3");
    assert.equal(byKind.uncategorized?.month, "2026-11");
    assert.equal(byKind.cash_outlook?.light, "yellow");
    assert.equal(byKind.budget_funding?.band, "partial");
    assert.equal(byKind.bill_coverage?.coverage, "short");
  });

  it("accepts a numeric integer count and normalizes it to a string", async () => {
    const item = await one(raw("uncategorized", { meta: { count: 7 } }));
    assert.equal(item.meta?.count, "7");
  });

  it("drops unknown meta keys, including group and direction", async () => {
    const item = await one(
      raw("variance_flag", {
        meta: {
          group: "Example Living",
          direction: "over",
          windowDays: "14",
          cacheAge: "120",
          category: "Example Groceries",
          payee: "Example Payee",
          note: "anything",
        },
      }),
    );
    assert.deepEqual(item.meta, {
      integration: "bukz",
      mode: "live",
      kind: "variance_flag",
    });
  });

  it("drops a key sent on the wrong kind", async () => {
    const item = await one(raw("cash_outlook", { meta: { count: "3", band: "hold" } }));
    assert.equal(item.meta?.count, undefined);
    assert.equal(item.meta?.band, undefined);
  });

  it("drops values with $, decimals, negatives, names, or bad enums", async () => {
    const bad = [
      { count: "$3" },
      { count: "3.5" },
      { count: "-3" },
      { count: "1,000" },
      { count: "3 apples" },
      { count: 3.5 },
      { count: 1e21 },
      { count: "" },
      { count: "1234567" },
      { month: "2026-13" },
      { month: "Example Groceries" },
    ];
    for (const meta of bad) {
      const item = await one(raw("uncategorized", { meta }));
      assert.equal(item.meta?.count, undefined, JSON.stringify(meta));
      assert.equal(item.meta?.month, undefined, JSON.stringify(meta));
    }
    const badEnums: [string, Record<string, unknown>][] = [
      ["cash_outlook", { light: "purple" }],
      ["budget_funding", { band: "Example Funding" }],
      ["bill_coverage", { coverage: "$5" }],
    ];
    for (const [kind, meta] of badEnums) {
      const item = await one(raw(kind, { meta }));
      assert.deepEqual(Object.keys(item.meta ?? {}).sort(), ["integration", "kind", "mode"]);
    }
  });

  it("does not let meta override kind, integration, or mode", async () => {
    const item = await one(
      raw("cash_outlook", { meta: { integration: "x", mode: "stub", kind: "variance_flag" } }),
    );
    assert.equal(item.meta?.integration, "bukz");
    assert.equal(item.meta?.mode, "live");
    assert.equal(item.meta?.kind, "cash_outlook");
  });
});

describe("limit and order", () => {
  it("asks upstream for the limit and keeps variance_flag after priority kinds", async () => {
    let requested = "";
    process.env.BUKZ_API_BASE_URL = "https://bukz.example.invalid";
    process.env.BUKZ_API_KEY = "test-placeholder";
    globalThis.fetch = (async (url: URL) => {
      requested = String(url);
      return new Response(
        JSON.stringify({
          items: [
            raw("variance_flag", { id: "v1" }),
            raw("cash_outlook"),
            raw("bill_coverage"),
            raw("budget_funding"),
            raw("uncategorized"),
          ],
        }),
        { status: 200 },
      );
    }) as typeof fetch;
    const snapshot = await fetchBukzSnapshot({ limit: 10 });
    assert.ok(requested.endsWith("limit=10"));
    assert.deepEqual(
      snapshot.items.map((i) => i.meta?.kind),
      ["uncategorized", "budget_funding", "cash_outlook", "bill_coverage", "variance_flag"],
    );
  });
});

describe("formatBukzDate", () => {
  it("shows a date-only value as that calendar date with no time", () => {
    assert.equal(formatBukzDate("2026-11-28T00:00:00.000Z"), "Nov 28");
    assert.equal(formatBukzDate("2026-11-28T00:00:00Z"), "Nov 28");
  });

  it("shows other instants as the America/New_York date", () => {
    assert.equal(formatBukzDate("2026-11-29T03:30:00.000Z"), "Nov 28");
    assert.equal(formatBukzDate("2026-07-04T02:00:00.000Z"), "Jul 3");
  });

  it("returns the input for an unparseable value", () => {
    assert.equal(formatBukzDate("not-a-date"), "not-a-date");
  });
});
