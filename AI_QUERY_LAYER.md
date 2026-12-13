# AI Query Layer — Design (read-only)

Status: **design only.** PRD module M: "Read-only query layer designed only"; PRD out-of-scope: "AI API calls". Nothing here is enabled, no model is called, and no cost is incurred. Implementing it later needs your approval (external service and cost).

## Goal
Let the Owner ask questions in plain language ("Which products ran out most often last month?", "How much does Ravi owe?") and get answers built **only** from the same permission-checked data the screens use.

## Principles
1. **Read-only.** The AI can call only an allow-list of typed read functions. It cannot call `apply_operation` or any other write. A suggested action (e.g. "order 40 units") is shown as a proposal that the person opens in the normal screen and saves themselves (ARCHITECTURE.md: "Writes are proposals a person approves").
2. **Runs as the asking user.** Every function call is made with that person's own Supabase session, so RLS and permission checks apply unchanged. Cost and profit tools exist only for users with `cost.view` / `finance.view` (D7); a sales user's assistant has no such tools at all.
3. **Online only.** It never reads IndexedDB and never sees the encrypted cost vault.
4. **No free SQL.** The model chooses a function and fills typed, validated parameters (Zod schemas). Dates are bounded (max 366 days), limits capped (max 200 rows).
5. **Minimal data to the model provider.** Only the function results needed for the answer are sent; customer phone numbers, addresses and GSTINs are removed before sending. The organization must opt in; the provider must not train on the data.
6. **Audited.** Each question, the functions called and their parameters are written to the audit log (no results stored).

## Tools (each maps to an existing, tested server function)
| Tool | Server function | Permission |
|---|---|---|
| `sales_by_day(from, to)` | `report_sales_daily` | `report.view` |
| `top_products(from, to, limit)` | `report_top_products` | `report.view` |
| `item_history(variant, limit)` | `report_item_history` | `report.view` |
| `customer_dues()` | `report_dues` | `finance.view` |
| `cash_flow(from, to)` | `report_cash_flow` | `finance.view` |
| `profit(from, to)` | `report_profit` | `cost.view` + `finance.view` |
| `stock_value()` | `report_stock_valuation` | `cost.view` |
| `staff_activity(from, to)` | `report_staff_activity` | `audit.view` |
| `find_product(text)` | `products`/`product_variants` select (RLS) | any member of the organization |
| `stock_on_hand(variant)` | `inventory_balances` select (RLS) | any member of the organization |
| `open_alerts()` | computed as on the Alerts screen (new read function needed) | any member of the organization |

New read functions follow the same pattern: `security definer`, a permission check first, the shop or organization from the caller's membership, and a bounded result.

## Flow
1. The browser sends the question to a server route `/api/ask` with the user's access token.
2. The route builds the tool list from the user's permissions, calls the model with the question and the tool schemas, and executes requested tools **with the user's token** (never the secret key).
3. Results are filtered (PII removed), returned to the model, and the final answer goes to the browser with the list of tools used ("Based on: Sales by day, 1–30 Nov").
4. Numbers in the answer come from tool results; the UI shows the source table next to the answer, so the person can check it.

## Risks and mitigations
| Risk | Mitigation |
|---|---|
| Prompt injection via product or customer names | Tool results are data, never instructions; no write tools exist; answers show their sources |
| Leaking cost to staff | Cost tools are not offered without permission; server functions check again |
| Wrong or invented numbers | Answers must cite tool output; the screen links to the report for verification |
| Data sent to a third party | Opt-in per organization, PII stripped, provider without training on data |
| Cost | Per-organization monthly cap; disabled by default |

## Tests required before enabling
- A user without `cost.view` cannot obtain cost through any question (tools absent; direct call refused).
- Every tool refuses another organization's ids.
- No tool can change data (no write functions are reachable from the route).
- Injection strings in product names do not cause extra tool calls.
