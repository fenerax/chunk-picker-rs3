# Private usage counts

The picker counts which windows and controls people use to help Player 1 decide
where to put them. Counts stay on this picker and are only seen by the
administrator. There is no analytics service or third-party destination.

## Finding slow or confusing actions during a test

Open **Admin → Live timings → Player actions** on the private administrator
connection. Start with the last 24 hours. Use the 7-day view for infrequent
actions. Both windows include the current hour.

- Start with the largest counts of failed, interrupted or slow attempts.
  Check the sample size. One slow attempt out of one tells very little about
  a typical session.
- **Over 500 ms** counts completed actions that missed the target. Failed and
  interrupted attempts stay out of that denominator, median, 90th percentile
  and maximum. Percentiles use approximate histogram buckets. The count over
  the target uses the measured duration directly.
- **Retries / repeats** includes another press of the same opening button
  within 1.5 seconds or a retry of a search, preview or chunk task list. Zoom and filter changes
  never count as repeats. Repeats can overlap any outcome. A hidden tab,
  replaced view or five-minute timeout can interrupt an action.
- Search reports count completed nonempty queries that returned no matches.
  Someone may still be typing. Repeats, interruptions and empty searches are
  clues. Ask what the tester expected to see before drawing conclusions.

For a slow roll, compare **command**, **tasks-play** and **roll-pool** in
Server timings. For a slow unlock preview, check **preview-first** and
**calculator-wake**. The summaries cannot reconstruct a session or link
an individual request to a click.

The browser times a save from command submission through the current task list
for that revision and player, including group results in group view. It excludes
time spent reading a confirmation. Preview, chunk planning and search wait for
current results. Search includes its input delay but excludes later map
highlighting. Map buttons, filters and opening other windows measure the first
paint opportunity, so later content may still load. The browser approximates
paint with animation frames. These samples cover selected actions only.

The same **Count which windows I use** switch controls these action reports.
They run in writable picker sessions, outside Sandbox, guest, gallery and silent
benchmarks. Every sample has a fixed action family, elapsed milliseconds,
outcome and repeat flag. No control text, query, task, chunk, player, device,
session or event time is included. This is separate from the daily counts by
person below. Disabling the switch discards unsent actions. Existing technical
metrics for browser loads and server requests continue to work.

The browser sends batches to the same picker via `POST /api/client-timings`
about every 30 seconds, when the buffer nears capacity or when the tab hides.
Busy or offline browsers can lose samples. The server retains only hourly
aggregates in `live-timings.json` for up to 168 hours. For a signed-in login that
switched counting off, the server also drops player-action samples from any of
its tabs; technical timings are kept. Player actions never
enter the timestamped recent-event list or the Usage JSON export. The report
is server-wide, so it can combine multiple pickers. To clear these reports,
stop the server and remove `live-timings.json` from its data directory.
This also clears the other timing statistics.

## What is recorded in Usage

Each stored row has only a fixed UI event id, person, device class, UTC day and
count. Dialogs, dock panels, the picker page and Helper sections count opens;
top bar, map toolbar, phone tabs and task sidebar controls count uses. A committed
change in a text or search control counts using that control; individual
keystrokes do not generate counts.
Repeated task and goal controls count as UI families rather than specific tasks.
The fixed catalogue is `app/web/usage-catalogue.mjs`, using the ids from
`docs/research/ui-map-2026-10-13.json` where possible. Other task list controls
share one fallback family, and unrecognised tool titles share a tool-dialog family.

No free text, queries, chunk ids, task or item names, goal text, URLs, invitation
tokens or typed values are recorded. An event id such as `tasks:row-name` means
the task-details button family; it contains no task name. There are no individual
event records, session identifiers, precise times or device identifiers in the
usage file. OBS overlay pages and the gallery do not run the counter. Managing
OBS links in the main picker is an ordinary tool dialog.

The server determines the person from the authenticated invitation. A linked
player or administrator counts under that member id. The private master link
and unlinked invitations count under the first member, normally Player 1. Link
Player 2's invitation to Player 2 in **Admin → Invite links** for correct attribution.
Changing the displayed map does not change the person being counted. View-only
invitations count under `viewer`, together, rather than a named person.

A phone is any viewport under 768 pixels wide; everything else is desktop.
Resizing may put counts from one browser in both classes. Days use UTC, including
the current partial day.

## Turn counting off

Open **More → Settings → Panels** and switch off **Count which windows I use**.
You can also find it by searching Settings for “count”. View-only users have the
same switch under **More → Usage settings**, without gameplay editing controls.

Counting is on by default. The default is the single constant
`USAGE_COUNTING_DEFAULT` in `app/web/usage-client.mjs`, shared by the browser
and the server. Changing it affects people who never chose; saved choices stay.

Where the choice is kept depends on how the person signed in:

- **Signed-in logins on a multi-picker site** keep the choice on the server,
  per login. It follows the person to every character and group, to other
  browsers and devices, through sign-out, session expiry and new releases.
  The server discards counts that a browser still sends for a login that
  switched counting off. Until a page has loaded the login's choice it counts
  nothing and sends nothing.
- **Invitation links, the single-picker site and other sessions without such a
  login** keep the choice in one browser-wide key outside any picker's storage
  scope. Signing out, switching character or group, and clearing a picker's
  stored data leave it in place. Clearing the browser's site data removes it,
  and the default applies again.

Turning it off immediately stops collection and discards unsent counts; it does
not remove counts already delivered. A request already in flight can still finish.
Turning it on resumes from that point. The choice also applies to other tabs on
the same origin.

If the server cannot be reached when a signed-in person switches counting off,
the browser keeps the unsent “off” under a key that sign-out does not clear,
applies it on the next page load and retries the save about once a minute.
An unsent “on” is not kept past the page: the login's choice on the server may
be a newer “off” from another device, so the next load follows the server.
While a choice is being saved, counts wait, so a reply about the previous choice
cannot switch counting off again; a save that stalls gives up after 15 seconds.
An open page, including an open Settings switch, also follows a choice made on
another device at its next session check.

Earlier releases kept the choice under each character's storage scope. Before a
page clears an old scope it notes which logins had switched counting off there.
The first load signed in as one of those logins saves that “off” to the server,
then removes the old copies. Only character scopes, which name their login, are
carried; an “on” is not copied. An old “off” under a scope without a login, such
as an invitation link, is copied to the browser-wide key before that scope is
cleared. Sessions without a login copy an old “off” to the browser-wide key once, then remove the old copies, so switching counting
back on later sticks.

## View and export

Administrators can open **Admin → Usage**. Choose a person, the last 7 or 30 UTC
days, and phone, desktop or both. The table lists the 30 highest counts and shows
both device totals. **No counts in this period** lists the registered UI families
with zero counts for the chosen person/device/period. A zero may mean counting
was off, the control was unavailable, or the feature has only just been installed;
it does not prove that the person has never used it.

**Export JSON** downloads all retained daily aggregate rows, for every person and
both device classes. It contains the same five fields as the usage file, with a
schema version. Usage is not included in gameplay exports or backups.

## Storage and deletion

Usage lives in `usage.json` next to `state.json`, normally
`.local/duo/usage.json`, or the directory supplied with `--data-dir`. The server
keeps today and the previous 179 UTC days. Older rows are pruned when it opens,
reads or writes usage. It queues atomic writes to this sidecar; it never changes
the save revision, History, Undo, live gameplay sync or gameplay backups.

To delete all counts, stop the picker, delete only `usage.json` in its save
directory, then restart. Leave `state.json` and the other save files in place.
A new usage file is created when an enabled device next sends counts. Turn the
switch off first if you want counting to stay off: once per login, or on each
browser for invitation links.

Signed-in choices live in `usage-preferences.json` in the multi-picker registry
directory. Each row holds only the internal login ID and on/off. Rows for
deleted logins are removed when the login is deleted, when deletions are
reconciled and when the server starts. The file is not part of service
checkpoints, so a restore from a checkpoint returns everyone to the default. Delete any
downloaded usage JSON exports separately if you want to remove those copies too.

## Delivery and limits

One delegated control handler and shared dialog/panel hooks feed a bounded
memory buffer. The client sends aggregate counts to same-origin `POST /api/usage`
about every 60 seconds and uses `sendBeacon` on `pagehide`, falling back to a
keepalive request if the beacon cannot be queued. The existing CSP is
unchanged. The endpoint requires a valid picker session; only administrators can
read `GET /api/usage`. Its viewer POST exception grants no gameplay permissions.
Signed-in logins save the switch with `POST /api/usage/preference` and a body of
exactly `{ "enabled": true }` or `{ "enabled": false }`. It is the only other
viewer POST exception, changes only the caller's own login and answers 404 for
sessions without a registry login. The page reads the saved value from
`usageCounting` in `GET /api/session`.

The server accepts only catalogue ids, known member/viewer actors, phone/desktop,
valid retained UTC days and integer increments from 1 to 1,000. Payloads allow at
most 200 rows and 32 KiB, with no extra fields. Admission is limited to 12 POSTs
per minute per invitation and 600 globally, with bounded identity buckets.
The server overwrites the actor with the authenticated person.

These are practical usage counts. A failed connection or rejected beacon can
lose unsent counts. Retries after a lost acknowledgement can duplicate increments.
The buffer caps each increment at 1,000 and keeps at most 200 daily buckets.
It adds no persistent client queue or individual delivery identifiers.
