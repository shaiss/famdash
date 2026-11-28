import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";

// Node runs this file directly (type stripping), so the import needs `.ts`.
// @ts-expect-error TS5097: .ts extension is only needed for the node runner
import { fetchBukzSnapshot, formatBukzDate, formatBukzUpdated } from "./bukz.ts";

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

async function project(
  items: unknown[],
  limit = 10,
  extra: Record<string, unknown> = {},
) {
  process.env.BUKZ_API_BASE_URL = "https://bukz.example.invalid";
  process.env.BUKZ_API_KEY = "test-placeholder";
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ items, ...extra }), { status: 200 })) as typeof fetch;
  return fetchBukzSnapshot({ limit });
}

async function projectItems(
  items: unknown[],
  limit = 10,
  extra: Record<string, unknown> = {},
) {
  const snapshot = await project(items, limit, extra);
  return snapshot.items;
}

async function one(item: unknown) {
  const items = await projectItems([item]);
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
    const items = await projectItems([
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

  it("drops unknown meta keys, including group names", async () => {
    const item = await one(
      raw("variance_flag", {
        title: "Example Living is over",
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
    assert.equal(item.meta?.direction, "over");
    assert.equal(item.meta?.group, undefined);
    assert.equal(item.meta?.windowDays, undefined);
    assert.equal(item.meta?.cacheAge, undefined);
    assert.equal(item.meta?.category, undefined);
    assert.equal(item.meta?.payee, undefined);
    const serialized = JSON.stringify(item);
    assert.ok(!serialized.includes("Living"));
    assert.ok(!serialized.includes("Groceries"));
    assert.ok(!serialized.includes("Payee"));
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

describe("count copy from validated meta", () => {
  it("renders uncategorized count as N uncategorized", async () => {
    const item = await one(
      raw("uncategorized", {
        title: "Transactions are missing a category",
        summary: "Rows in the focus month with no category.",
        meta: { count: "3", month: "2026-11" },
      }),
    );
    assert.equal(item.title, "3 uncategorized");
    assert.equal(item.summary, "Rows in the focus month with no category.");
    assert.equal(item.meta?.count, "3");
    assert.equal(item.meta?.month, "2026-11");
    const zero = await one(raw("uncategorized", { meta: { count: 0 } }));
    assert.equal(zero.title, "0 uncategorized");
  });

  it("prefers validated meta over producer count text", async () => {
    const item = await one(
      raw("uncategorized", {
        title: "3 uncategorized",
        meta: { count: "5" },
      }),
    );
    assert.equal(item.title, "5 uncategorized");
  });

  it("renders bill coverage counts as N covered, M at risk", async () => {
    const item = await one(
      raw("bill_coverage", {
        title: "Bill coverage is tight",
        summary: "Scheduled-bill coverage for the window.",
        meta: { coverage: "short", coveredCount: "2", atRiskCount: "1" },
      }),
    );
    assert.equal(item.title, "Bill coverage is tight");
    assert.equal(item.summary, "2 covered, 1 at risk");
    assert.equal(item.meta?.coverage, "short");
  });

  it("renders funding group tallies as N over, M under, K on plan", async () => {
    const item = await one(
      raw("budget_funding", {
        title: "Month-ahead funding is partial",
        summary: "Month-ahead funding band.",
        meta: { band: "partial", overGroups: "2", underGroups: "1", onGroups: "1" },
      }),
    );
    assert.equal(item.title, "Month-ahead funding is partial");
    assert.equal(item.summary, "2 over, 1 under, 1 on plan");
    assert.equal(item.meta?.band, "partial");
  });

  it("renders variance direction as Over or Under, never a group name", async () => {
    const over = await one(
      raw("variance_flag", {
        title: "Example Living is over",
        summary: "Category group compared with its plan.",
        meta: { direction: "over", group: "Example Living" },
      }),
    );
    assert.equal(over.title, "Over");
    assert.equal(over.summary, "Category group compared with its plan.");
    assert.equal(over.meta?.direction, "over");
    assert.equal(over.meta?.group, undefined);
    assert.ok(!JSON.stringify(over).includes("Living"));

    const under = await one(raw("variance_flag", { meta: { direction: "under" } }));
    assert.equal(under.title, "Under");
  });

  it("does not invent a count template when a required key is missing", async () => {
    const bills = await one(
      raw("bill_coverage", {
        summary: "Scheduled-bill coverage for the window.",
        meta: { coveredCount: "2" },
      }),
    );
    assert.equal(bills.summary, "Scheduled-bill coverage for the window.");
    assert.equal(bills.meta?.coveredCount, "2");
    assert.equal(bills.meta?.atRiskCount, undefined);

    const funding = await one(
      raw("budget_funding", {
        summary: "Month-ahead funding band.",
        meta: { overGroups: "2", underGroups: "1" },
      }),
    );
    assert.equal(funding.summary, "Month-ahead funding band.");
  });

  it("drops decimals, currency, negatives, and oversized count values", async () => {
    const bad = ["$2", "2.5", "-1", "1,000", "1234567", "2 apples"];
    for (const value of bad) {
      const item = await one(
        raw("bill_coverage", {
          summary: "Scheduled-bill coverage for the window.",
          meta: { coveredCount: value, atRiskCount: "1" },
        }),
      );
      assert.equal(item.meta?.coveredCount, undefined, String(value));
      assert.equal(item.summary, "Scheduled-bill coverage for the window.", String(value));
    }
    const funding = await one(
      raw("budget_funding", {
        summary: "Month-ahead funding band.",
        meta: { overGroups: "2.0", underGroups: "-1", onGroups: "$3" },
      }),
    );
    assert.equal(funding.meta?.overGroups, undefined);
    assert.equal(funding.meta?.underGroups, undefined);
    assert.equal(funding.meta?.onGroups, undefined);
    assert.equal(funding.summary, "Month-ahead funding band.");
  });

  it("drops a string direction outside the enum and does not render it", async () => {
    for (const direction of ["on", "sideways", "OVER", "over plan"]) {
      const item = await one(
        raw("variance_flag", {
          title: "Example Living is over",
          meta: { direction, group: "Example Living" },
        }),
      );
      assert.equal(item.meta?.direction, undefined, String(direction));
      assert.equal(item.title, "Variance flag", String(direction));
      assert.ok(!JSON.stringify(item).includes("Living"));
    }
  });
});

describe("formatBukzUpdated / pulledAt", () => {
  it("appends Updated <time> ET for a valid ISO pulledAt", async () => {
    assert.equal(formatBukzUpdated("2026-11-28T22:07:00.000Z"), "Updated 5:07 PM ET");
    const snapshot = await project(
      [raw("cash_outlook", { title: "Cash outlook" })],
      10,
      { pulledAt: "2026-11-28T22:07:00.000Z" },
    );
    assert.equal(snapshot.note, "Live Bukz feed for this week. Updated 5:07 PM ET");
    assert.equal(snapshot.items[0]?.title, "Cash outlook");
  });

  it("shows nothing when pulledAt is absent or invalid", async () => {
    const absent = await project([raw("cash_outlook")]);
    assert.equal(absent.note, "Live Bukz feed for this week.");
    const bad = [
      "not-a-date",
      "2026-11-28",
      "",
      "2026-13-01T00:00:00.000Z",
      "November 28, 2026 5:07 PM",
    ];
    for (const pulledAt of bad) {
      assert.equal(formatBukzUpdated(pulledAt), undefined, pulledAt);
      const snapshot = await project([raw("cash_outlook")], 10, { pulledAt });
      assert.equal(snapshot.note, "Live Bukz feed for this week.", pulledAt);
    }
    assert.equal(formatBukzUpdated(123), undefined);
    assert.equal(formatBukzUpdated(undefined), undefined);
  });
});

