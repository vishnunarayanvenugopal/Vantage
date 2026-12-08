# Vantage: what we built, and what is still a plan

Written 30 Nov 2026. This is the personal copy on this laptop. The longer rule for anyone changing the code is `governance/data-driven-design.md`. The cheap-host note is `prototypes/LATER_HOST.md`. Neither of those is repeated here in full.

Vantage is one web app. You make a table, log rows, set a line you want to stay under or over, and the page draws itself from what is stored. Food, blood pressure and training are rows you chose to keep. The code does not contain a special case for any of them.

## The rule

Code knows shapes. Your stored data knows the subject.

| The code may know | The code may not know |
| --- | --- |
| A table, a field, a field type, a unit | The name of one of your tables |
| A row and its date | What a good target is for you |
| A stored sum, latest value, or other total | A formula copied out of a subject |
| A drawing that takes rows and a target | Which drawing belongs to which subject |

A number on screen comes from a stored formula or a stored field, worked out by one engine. The chat model proposes. It does not do the arithmetic that gets saved. Nothing is stored until you say yes, except when you tell Cursor to add it directly.

## How a turn runs

```
you type
  → chat looks for a chart question, then "how much is left", then one message that names several tables
  → otherwise the model proposes tools
  → the server checks the proposal and shows every line
  → one yes saves every waiting change
  → the page is drawn again from the stored rows
```

A question does not save. "Which meal was that?" stays a question. "Log my weight and add these two" can stage more than one table, and one yes writes all of them. An earlier unanswered question is not copied into the new proposal.

## Where your data lives

One Postgres database on this laptop, one account.

| What you see | What is stored |
| --- | --- |
| A tracker, its fields, and each change of those fields | `tracker_contracts` |
| The rows | `tracker_entries` |
| A line to stay under or over | `table_goals`, or a limit on the field |
| The blocks on that tracker's page, and any calculation | `table_settings` |
| A change waiting for yes | `conversation_pending` |

A calculation is the link between tables. There is no separate link object. A meals page can show the latest reading from another table because a stored calculation says so, and the page draws that number as a bar when the block asks for a goal bar.

The drawing catalog is `blocks.json` plus the files under `public/legos/`. A new kind of picture is a new drawing that takes rows. It is not a new branch for one subject.

## What is on the laptop today

The site is `http://127.0.0.1:4180/`. It starts after you log in to the Mac. It opens Docker, waits until Postgres answers, then runs the current release. It does not start on the lock screen.

The chat model name in this install is `configured-model`. The app runs OpenCode, and OpenCode sends that name to the AIHub gateway. This install does not name the model behind the gateway.

Chat limits in this install: a message up to 4000 characters, 8 steps, 4 tools at once, 90 seconds for the model, a reply up to 2000 characters, 20 earlier turns, and up to 40 rows proposed in one turn.

### Logging

- The clock is stored as 24-hour `HH:MM` and shown as 12-hour, such as `1:30 PM`. A row with an empty time gets the time it was saved.
- Two rows on the same day stay two rows when they do not share a name. Blood pressure uses date plus time, so a morning reading and an evening reading both stay.
- One message can fill more than one table. Only the values in that message are staged.
- A food row scales from a stored row when the name matches, including raw and cooked when that token matches. A similar name is a question. It does not copy the other row's numbers.
- An online product fills numbers only when one product matches. Several matches, or none, leave the numbers empty and ask. Fiber is one of the numbers. The model does not invent them.

### Pages

- A chart type follows the shape of the rows. A block you already saved is kept.
- You can ask which rows, or which week, and the chart follows that.
- "How much can I still have" reads the stored line and the rows already logged. It does not invent a target.
- A goal block draws a bar: the value, the bar, and the line. A calculation that is the latest value of one field on another table can be that bar. That is how systolic and diastolic sit on the meals page.
- The meals lines stored for you are protein at least 170, energy at most 2400, carbs at most 272.5, fiber at least 30, fat at most 70. The blood pressure lines stored with that page are the usual upper lines, systolic 120 and diastolic 80. Change them if you want different lines.

### Body building

The page shows one licensed muscle drawing, front and back of the same person. Both are on the page together. Front and Back zoom into one view. The right half of each figure is a mirror of the left half. That mirror link has to be a normal `href`, or the browser draws only one side.

Colour comes from the rows in the period you pick: today, 7 days, 30, 90, or a custom range. Grey is none. Then light yellow, yellow, orange, and red as the working load rises. A warm-up, a low effort number under 5, counts as a quarter. A row marked not done counts as zero. Left and right colour separately when the row says a side.

Click a muscle for working sets, lighter sets, times trained, last date, days since, exercises, volume, and average load. Volume is reps times load. The drawing is credited to OpenStax, Tomáš Kebert, and umimeto.org, CC BY-SA. The plate has a front and a back. It has no side view. The right half of each figure is a mirror of the left, so a click on the right half cannot pick a different muscle from the left half. Left and right counts stay separate only when a row itself names a side.

### How a muscle number is worked out

| Word | Meaning |
| --- | --- |
| Working set | One saved row that was done. A row marked not done counts as nothing. |
| Full set | The row's stored share is 1. That is the usual case when the row names the muscle. |
| Partial set | The stored share is under 1. A light effort number under 5 counts as 0.25. A row marked indirect counts as 0.5. A stored effectiveness between 0 and 1 is used as written. |
| Effective sets | The shares added up. A partial set is not counted as a full set. |
| Session | A distinct day. There is no separate session id on the row. |
| Volume load | Weight times reps, times the share. Counted only when both numbers are present and the weight is above zero. A blank or a zero is not treated as a lift of 0 kg. |
| Average weight | The mean recorded weight inside one exercise. Weights are not averaged across exercises. |
| Last trained | The latest day in the period with a share above zero. |
| Trend | Effective sets in the second half of the period compared with the first half. Up, down, or flat. |
| Estimated one-rep max | For one exercise only: the weight when the reps are 1, otherwise weight times (1 + reps / 30). It is an estimate. It is not compared with another exercise. |
| Colour | Grey, light yellow, yellow, orange, red from the effective sets against the weekly target. The default target is 10 effective sets a week, scaled to the length of the period. A stored per-muscle target replaces that for the named muscle. Red means very high volume. It does not mean overtrained. A muscle with no sets is "not trained", not underdeveloped. |

The warning "43 extra rows" on Body building is the sample sets from 28–30 Nov 2026. There are 66 saved entries and 23 different combinations of day and numbers. The other 43 are further sets of the same exercise, muscle, reps and weight, each with its own id. They are not an import and not a drawing error. Each one is counted. Nothing was deleted. They look repeated because a set has no number of its own.

The old Body training table and the Workouts table were removed. They had no rows. The remaining table is Body building, under Health. Sample sets for 28, 29 and 30 Nov 2026 are in that table so the figure has something to colour. They are dummy rows. Delete them when you want only real sessions. Adductors were left empty on purpose, so one muscle stays grey.

### Blood pressure

The tracker is under Health. Fields are date, time, systolic, diastolic, and optional pulse and notes. Several readings a day each keep their own time. The meals page shows the latest reading that day as two bars. The tracker's own page uses the latest reading against the same usual upper lines, so two readings are not added together.

### Ambitions, goals, actions, milestones

Four tables sit under Life: Dreams, Goals and projects, Actions, and Milestones. A dream has a date field so the table has a time column, and that date is not required. There is no deadline on a dream.

There is still no field type that points at another row. The parent link is a text field. The text is the other row's name. Calculations stay the numeric link between tables. They do not identify a row. Renaming one side breaks the match until both sides use the same text. There is no special dream-to-goal table.

A choice list can now be replaced after the table exists. The chat stages the new list and waits for yes. Life areas, horizons, and statuses are the stored choices on those fields. Add, edit, or remove them there. They are not constants in the code.

The matrix drawing groups any table by two fields. The row field, the column field, and the card name are settings on the block. Empty cells stay when the order lists names that no row uses. A search box filters the cards. Selecting a card lists rows from another table whose text field equals the card name. The same drawing was checked with lane names north, south, and east, and column names soon and later.

Three pages are saved as drafts: Life overview, Dreams and ambitions, and Goals and execution. They are not the page that opens on login. Switch to one when you want it. They do not invent a progress percent. Minutes are the number stored on an action, counted once. Life overview also reads the last 7 days of the Body building table as a count, and the last 7 days of Spending as a sum. Those rows stay where they are. They are not copied, and the minutes on an action are not added to them.

The logging form on a page still has to name one of the two old save actions, so it is not on these drafts. Adding a row still goes through chat, and one yes stores it.

## What is written down and not built

| Plan | State |
| --- | --- |
| A cheap host for other people: one small server, one HTTPS address, one database, a nightly encrypted dump | Written in `prototypes/LATER_HOST.md`. Not built. Do not copy these personal rows onto that machine. |
| A phone app on the same server | Not built. The phone would be another client, signing in with `POST /api/v1/login`. The same pages, the same tables. |
| Daily samples from the phone's health store | Not built. A stored map would say which phone source writes which field. One yes saves the map. A source with no map is listed and not written. |
| Xcode on this Mac | Installed. The license was not accepted, so there is no phone build. |
| This laptop on the same Wi-Fi | The page loads from the laptop's address. Sending a chat message from the phone still fails. |
| Voice, a second account, store release | On the older roadmap. Not this personal copy. |

## How a change reaches the site

Source edits are not on port 4180 until a release is built and the login service is pointed at that release. The release id is the one the build prints. Do not pick a folder by name order.

The guard `tests/no-subject-in-generic-code.test.ts` fails if a subject word is hardcoded into the generic files. Tests use a reading table, with pages and a shelf, not a health table. Do not put test rows in this personal account.
