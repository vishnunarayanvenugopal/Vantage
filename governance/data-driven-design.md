# Vantage: how it is built, and what code may never know

Read this before changing anything under `apps/health-web`. The short rule file `.cursor/rules/data-driven.mdc` and `AGENTS.md` both point here.

## What the product is

A generic data visualisation platform. A person creates any table they like, changes it when they like, sets personal goals, and gets charts built on the spot from their own data.

Food, weight and money are things a person may record. They are never things the code knows.

## The one rule

**Code knows shapes. Data knows subjects.**

| Code may know | Code may never know |
|---|---|
| A table, a field, a field type, a unit | A table name such as Meals or Weight |
| A row and its date | A field name such as `energy_kcal` or `weight` |
| A goal: field or calculation, comparison, target, period | What a good target is |
| A calculation: an arithmetic expression over named inputs | Any formula, constant or factor from a subject |
| A block: a drawing that takes rows and options | Which block suits which subject |
| A profile value: a name, a number, a unit | Which profile values a subject needs |
| English words in text shown to the person | English words used to decide what the code does |

If a change needs a subject word in a condition, a constant, a list, a regular expression or a prompt, the change is wrong. Put that knowledge in stored data instead.

## Where each kind of knowledge lives

All of this is stored per person. All of it is created and changed through chat, with one yes.

| What | Stored in | Read and written by |
|---|---|---|
| A table and its fields, by version | `tracker_contracts` | `trackers.ts` |
| Rows | `tracker_entries` | `trackers.ts`, `table-query.ts` |
| Goals on a field or on a calculation | `table_goals` | `table-goals.ts` |
| Per table: row label, dashboard blocks, calculations, fill rules | `table_settings` | `table-settings.ts`, `table-setup.ts` |
| Profile: five fixed fields and any named values the person adds | `personal_profile` | `profile-read.ts` |
| A change waiting for yes | `conversation_pending` | `conversation-pending.ts`, `pending-stage.ts` |
| Starting tables a person may pick | `table-starters.json` | `journal-to-tracker.ts` |
| Starting calculations a person may pick | `calculation-starters.json` | `table-formulas.ts` |
| The catalog of drawings | `blocks.json` | `blocks.ts`, `public/legos/` |

The two starter files are data. They may name subjects. Code that reads them may not.

## The flow

```
person says what they want
  → model looks it up on the web, or uses what it knows
  → model returns a proposal as data: fields, goals, calculations, blocks
  → server checks the proposal and shows every line, with a worked example
  → person says yes once
  → server stores it on that table
  → every later view is drawn from what is stored
```

- A save or a view never calls the web and never calls the model for numbers.
- The model never does arithmetic that ends up on screen. It supplies the formula and the configuration. The engine works out the number.
- Nothing is stored without the person's yes. An undo is also a change that waits for yes.

## What the model is allowed to produce

Only data in these shapes. Never code, never SQL, never a number it worked out itself.

**A table**

```json
{"name":"Reading","timeField":"on_date","fields":[
  {"name":"on_date","label":"Date","type":"date","required":true},
  {"name":"pages","label":"Pages","type":"number","unit":"pages","required":false}]}
```

**A calculation.** An arithmetic expression over named inputs. Allowed: numbers, `+ - * /`, brackets, `min`, `max`, `round`. Each input is one of three things.

```json
{"name":"Pages left","unit":"pages","expression":"total - read",
 "inputs":{
   "total":{"profile":"book length"},
   "read":{"table":"Reading","field":"pages","aggregate":"sum","period":"all"}},
 "source":"https://…"}
```

| Input kind | Meaning |
|---|---|
| `{"table","field","aggregate","period"}` | A field of **any** table the person has. This is how tables are linked. |
| `{"profile":"name"}` | A value from the profile |
| `{"constant":n}` | A number that came with the formula |

Aggregates: `sum`, `average`, `latest`, `first`, `count`, `days`, `changePerWeek`, `dayRun`. Periods: `day`, `week`, `month`, `all`.

- A formula from the web carries the address of the page it came from.
- A missing input is reported by name. It is never guessed or defaulted.
- A formula that cannot be written as one expression is split into several, or needs a new generic aggregate. It does not get a special case in code.

**A goal.** On a number field, or on a calculation. A goal on a calculation that reads several tables is a goal across those tables.

**A block.** Which drawing, what it shows (a field with an aggregate, a calculation, or a goal), and for which period.

```json
{"lego":"ui.kpi@1","shows":{"calculation":"Pages left"},"period":"all","title":"Pages left"}
```

## Linking tables

There is no separate link object. A link is a calculation whose inputs read more than one table. From that one idea come:

- a number on one table's dashboard that depends on another table,
- a goal across tables,
- a chart drawn from a calculation over several tables.

When the linked table does not exist yet, the model proposes the new table first, then the calculation. Both wait, and one yes saves the table before the link.

## Where the arithmetic runs

**Intended:** the stored formula and its input mapping are sent to the screen with the rows, and the screen works out and draws the result. The chart changes when the data or the formula changes, with no model call.

**Today:** one engine, `calculation-run.ts`, runs stored calculations on the server and sends the points. The chat card and the full page both draw those points. A number field with values on two or more days is a line as well, added up or the latest value that day from its field type. Field aggregates for a single number are still worked out on the screen in `public/legos/stats.js`.

Rules that hold in both cases:

1. One engine. Do not write a second place that knows how to work out a calculation. To move work to the screen, share `calculation-run.ts`; do not rewrite it.
2. The engine reads only the stored calculation, rows and profile values.
3. The model is never in the path that produces a number.

Moving stored calculations to the screen is open work. See "Known gaps".

## Rules for anyone changing this code

1. **No subject in code.** No table name, field name, food, unit of a subject, or formula constant in any condition, list, map, regular expression, default or prompt.
2. **No word lists that decide what the code does.** The model states what it did in a structured field. The server checks that against the tools that ran.
3. **Use the field type, the field's unit and the stored record.** Never guess from a field's name or its position. If the type is not enough, add a setting to the stored record that the person approves.
4. **A new behaviour for one table is a new setting for every table.** Add it to the schema in `table-settings.ts`, have chat propose it, store it after yes.
5. **A new formula is data.** Add it to `calculation-starters.json`, or let it be looked up. Never add a function for it.
6. **A new drawing is a block.** Add it to `blocks.json` and `public/legos/`. It takes rows and options. It knows no subject.
7. **A new source of outside values is a registered source.** See `field-fill.ts`. The source file may know its subject. The registry and the chat loop may not.
8. **Nothing stored without yes.** Every create, change, delete and undo is staged, shown, then saved.
9. **Never guess a number.** Name what is missing and ask.
10. **A thing the person names is a row value, not a column.** A column is added only for a new kind of measurement.
11. **Tests use a table that is not about health or money.** The usual one has `on_date`, `pages`, `shelf`.
12. **Keep the guard passing.** `tests/no-subject-in-generic-code.test.ts` fails when a subject word appears in the generic files. Do not add to its exception list. Do not weaken it.

## Before you finish a change

| Check | Command |
|---|---|
| Types | `corepack pnpm exec tsc --noEmit --pretty false --incremental false` |
| Guard | `corepack pnpm exec vitest run tests/no-subject-in-generic-code.test.ts` |
| Scripted chat | `corepack pnpm verify:conversation` |
| Tests you touched | `corepack pnpm exec vitest run <files>`; run database tests one file at a time |

Do not run a live-model suite, commit, push or release unless asked.

## Ask yourself

- Would this still work for a table about reading, plants or car fuel, with different field names?
- If the person renamed a field, would this break?
- Is there a number or a word here that came from a subject?
- Could the person have changed this through chat? If not, it is in the wrong place.

If any answer is wrong, stop and move the knowledge into stored data.

## Known gaps

These exist today and go against this document. Do not copy them. Fix them when you work nearby.

| Gap | Where |
|---|---|
| A unit column is recognised by the name or label "unit" | `page-from-settings.ts`, `unitBeside` |
| The older page composer and its catalog routes still list sources named for subjects | `composer-agent.ts`, `server.ts` |
| Sources marked `legacy` in the catalog are named for subjects; kept only so saved pages load | `page-spec.ts`, `store-adapter.ts` |
| Copying older stored rows into tables uses three readers and eight fixed conversions | `journal-to-tracker.ts` |
| The older food and weight stores and their routes still exist for the older dashboard | `server.ts`, `food-resolve.ts` |
| The profile has five fixed fields | `profile-read.ts` |
