# Make a load test of Playwright tests

A Playwright test drives a browser; a load test sends the requests the browser sent. So the test is the easiest way to record: run it once with `recordHar` and import the file ([record-har.md](/docs/record-har.md)). The order of work is in [migrate.md](/docs/migrate.md).

In the project's own configuration the person can turn it on for one run:

```ts
// playwright.config.ts, for the recording only
use: { contextOptions: { recordHar: { path: "shop.har", content: "embed", mode: "full" } } }
```

```bash
npx playwright test checkout.spec.ts --workers 1
capacitylab-load import shop.har --out ./LOAD --pauses 2s-5s --secrets-out .load.env --report ./LOAD/.import-report.json
```

Running the tests is an action on the host in their `baseURL`: ask before it, and record only where orders and letters are allowed.

## What becomes what

| Playwright | `LOAD/` |
|---|---|
| a test, a user journey | a workflow |
| `page.goto`, `click`, `fill` + submit | the requests they sent: steps |
| `test.step("Add to cart", …)` | a block of steps, or the name of a page in the recording |
| `request.post("/api/orders")` of an API test | a step, written directly without a recording |
| `expect(response).toBeOK()` | `successCriteria` |
| `expect(page.getByText("Thank you")).toBeVisible()` | a check of the answer that carries the text or the order's state |
| `storageState` | the sign-in as steps, or a session taken in `setup`: never the recorded cookie |
| fixtures, test data | `data` and an input of `kind: row` |
| `baseURL` | `--target` |

## Load

The tests have none. `--workers 8` is parallel testing on one machine, not 8 users. Take the rate and the shares from measured traffic ([workload-profile.md](/docs/workload-profile.md)) and ask the person to confirm them.

An Artillery test with `engine: playwright` does have phases: move them by [migrate-artillery.md](/docs/migrate-artillery.md) and the requests from the recording.

## Not here

- Rendering, JavaScript of the page, Web Vitals, screenshots. Keep one or two browser tests running beside the load to see what a person sees.
- Requests that the page decides about at run time, except by blocks and conditions you write.

## Traps

- A test waits for elements, so its pauses are those of a robot: always `--pauses`.
- Mocked routes (`page.route`) are not in the traffic of the service: turn the mocks off before recording, or the steps are missing.
- A test that creates its data through the API in `beforeEach` shows up as the first requests: move them to `setup` or drop them with the person.
- The same account in every test means one user in the recording: put accounts into a table before the first real run.
