# Journaled saves

`openStore({ journaledSave })` is opt-in. The server enables it with
`RS3_JOURNALED_SAVE=1`. `true` uses the defaults; an object may set any of
`{ idleMs: 30000, maxRecords: 256, maxBytes: 16 MiB }`.

Without the journal, every ordinary command writes two full files before it is
acknowledged: the gzip backup of the previous state and the new `state.json`.
With the journal, it appends one record to `state.journal` and syncs it.
`state.json` stays the last full checkpoint.

## Record format

The code is in `app/storage/store-journal.mjs`. Each frame is
`RJ1 <length> <sha256>\n<payload>\n`. The first frame is the header:
`{"kind":"base","version":1,"base":<sha256 of the state.json bytes>,"revision":R}`.
Each commit record carries:

- `base` and `seq`;
- `from` and `revision`;
- the byte length of the complete document;
- the reference to the previous state's backup (`id`, `at`, optional sidecar evidence);
- `ops`.

The ops replace raw JSON for each changed top-level, `state` or member field,
and append to arrays. Replay applies the ops to the parsed checkpoint. The
result is byte-identical to the document a full save would have written. Hooks
and randomness never run again, because the record holds their results.

## What still writes a full checkpoint

These operations still rewrite `state.json` in full:

- replace, catalogue refresh and labelled backups;
- action-session openings, startup observations and other direct writes;
- any command that changes the save envelope (`format`, `schemaVersion`, `storage`);
- any provenance change other than plugin currency facts;
- any change to member count or IDs.

These fields are read straight from `state.json` by plugin item capture, the
registry roster migration and owned-serving checks, so they never live only in
the journal. A full checkpoint first publishes any owed backups. It then
replaces `state.json` and removes the journal. If the checkpoint's directory
sync is uncertain, journaling stays off until a durable checkpoint succeeds.

Compaction writes the current document as a checkpoint. It runs:

- on the command queue after `maxRecords` records or `maxBytes`;
- after `idleMs` of quiet (the timer is unref'd);
- synchronously in `freeze` and `close`;
- at a writable open that recovered records.

## Hooks, backups and budgets

`beforeCommit`, `beforeMemberNameChange` and the owned-format-2 dependency
publication all finish before the record is appended. If any of them refuses,
the journal is unchanged.

The previous state's backup is captured in memory at commit time. Its gzip and
publication run after the response, on the maintenance queue. These read paths
publish owed backups first:

- `listBackups`, `readBackup`, `backup` and `exportBackup`;
- retention and checkpoints.

After a crash, the journal still holds each owed backup's exact preimage, so
recovery publishes it with its recorded ID and time.

Appends are budgeted together with their owed backup estimates. To avoid
walking the store on every command, an append may reuse the last walk plus every
output admitted since. That figure is rescanned after 10 seconds, or whenever it
would refuse. Compaction is budgeted like any full write. If compaction is
refused, the journal stays authoritative.

## Recovery

Every opener replays the journal: writers, read-only standbys, import workers
and live-swap activation. A read-only opener rereads when `state.json` changes
underneath it.

| Case | Result |
| --- | --- |
| Torn final record (partial header, short payload, zero fill, bad final checksum) | Ignored. A writer truncates it. |
| Bad checksum or broken sequence before the final record | Open fails with `STORE_JOURNAL_CORRUPT`. |
| Header does not match `state.json`, and `state.json` is not ahead | Open fails with `STORE_JOURNAL_CORRUPT`. |
| Header does not match, and `state.json` already contains every record | Stale journal from an interrupted checkpoint. Discarded. |
| Append fails | The file is truncated back to the previous record. If that also fails, writes stop with `STORE_JOURNAL_UNCERTAIN` until reopen. |

Store snapshots, service checkpoints and owned captures copy `state.journal`
in the same generation-checked capture as `state.json`. Owned rebase refuses
while a journal exists.

## Evidence

`tests/store-journal.test.mjs` compares journaled and full-checkpoint stores
across simulated power cuts and covers every crash case above. Its benchmark
stores a 4 MiB synthetic save and sends commands at a brisk pace. It prints
median, p95 and max command latency for both modes.
