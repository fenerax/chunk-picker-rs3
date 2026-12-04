# Journaled saves

`openStore({ journaledSave })` is opt-in programmatically. The server
(`app/picker-context.mjs`) enables it by default; set `RS3_JOURNALED_SAVE=0`
to disable it and write full checkpoints on every command. `true` uses the
defaults; an object may set any of
`{ idleMs: 30000, maxRecords: 256, maxBytes: 16 MiB }`.

Without the journal, every ordinary command writes two full files before it is
acknowledged: the gzip backup of the previous state and the new `state.json`.
With the journal, it appends one record to `state.journal` and syncs it.
`state.json` stays the last full checkpoint.

## Record format

The code is in `app/storage/store-journal.mjs`. Each frame is
`RJ1 <length> <sha256> <header digest>\n<payload><terminator>`:

- `<sha256>` covers the payload.
- `<header digest>` is the first 16 hex digits of the sha256 of
  `RJ1 <length> <sha256>`. A damaged length cannot pass for a torn final append.
- The terminator is `\n`. A commit frame is first written ending in a NUL byte
  and synced. Only then is the NUL replaced by `\n` and synced again so snapshot
  and read-only readers observe every acknowledged revision even after a power
  loss (if that second sync fails, the already-synced commit may already be
  visible to readers and writes latch `STORE_JOURNAL_UNCERTAIN` until reopen).

The first frame is the header:
`{"kind":"base","version":1,"id":<32 hex>,"base":<sha256 of the state.json bytes>,"revision":R}`.
The `id` is random per journal. A journal is created (header written, file
synced, then its directory synced) before any hook of the command that needs
it. If any step fails, including a directory sync failure such as `EIO`, the
file is removed and that command takes a full checkpoint instead.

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
the journal. A full checkpoint first publishes any owed backups. While a
journal with records exists, it then appends and syncs a checkpoint marker
`{"kind":"checkpoint","id":<journal id>,"next":<sha256 of the new state.json>}`.
Only then does it replace `state.json` and remove the journal. If the
checkpoint fails after its marker and `state.json` may already have changed,
writes stop with `STORE_JOURNAL_UNCERTAIN` until reopen. If the checkpoint's
directory sync is uncertain, journaling stays off until a durable checkpoint
succeeds.

Compaction writes the current document as a checkpoint. It runs:

- on the command queue after `maxRecords` records or `maxBytes`;
- after `idleMs` of quiet (the timer is unref'd);
- synchronously in `freeze` and `close`;
- at a writable open that recovered records.

## Close, freeze and rollback

`freeze` and `close` must hand over a clean `state.json` with no journal
beside it. If compaction is refused (for example by the storage budget) or the
journal cannot be removed, both fail with `STORE_JOURNAL_NOT_COMPACTED` (503).
`close` still closes the journal, runs `beforeUnlock` and releases the lock
before it rejects. The journal stays authoritative and the next open with this
release replays it.

A release without journal support ignores `state.journal` and opens the last
checkpoint, losing every record only in the journal. Roll back only after a
`freeze` or `close` with this release succeeded and no `state.journal` remains
in the data directory. A rejected close is not a clean checkpoint.

## Hooks, backups and budgets

`beforeCommit`, `beforeMemberNameChange` and the owned-format-2 dependency
publication all finish before the record is appended. If any of them refuses,
the journal is unchanged.

The previous state's backup is captured in memory at commit time. Its gzip and
publication run after the response, on the maintenance queue. Compression
holds no lock. Publication takes the store write lock and then the budget
gate, the same order as every checkpoint, and it is idempotent. A checkpoint
that already holds both (a restore, for example) publishes an owed backup
itself rather than waiting for the background job, so neither waits on the
other.

Before they read, `listBackups`, `readBackup`, `backup` and `exportBackup` try
to publish owed backups. A publication that fails is logged and stays owed. It
does not block the read, and later reads and checkpoints retry it. Retention
and checkpoints require every owed backup to be published first.

After a crash, the journal still holds each owed backup's exact preimage, so
recovery publishes it with its recorded ID and time.

Appends are budgeted together with their owed backup estimates. To avoid
walking the store on every command, an append may reuse the last walk plus every
output admitted since. That figure is rescanned after 10 seconds, or whenever it
would refuse. A save the budget refused publishes nothing, not even its
preimage backup. A save that was admitted but refused by a hook keeps its
preimage backup, as a full checkpoint does. Compaction is budgeted like any
full write. If compaction is refused, the journal stays authoritative.

## Recovery

Every opener replays the journal: writers, read-only standbys, import workers
and live-swap activation. A read-only opener rereads when `state.json` changes
underneath it.

A final frame that still ends in NUL may belong to a sync that is still
running, or one that will fail and be truncated away. Read-only openers,
import and export workers and other processes treat it as absent. Only the
exclusive writer's recovery, with no live writer left to roll it back, adopts
it and writes its newline. A NUL terminator followed by later frames only lost
its newline in a crash; it counts as committed.

| Case | Result |
| --- | --- |
| Torn final record (partial header, short payload, zero fill, bad checksum on an unsynced NUL-terminated frame) with no intact frame header after it | Ignored. A writer truncates it. |
| Final commit frame still ending in NUL | Ignored by readers. A recovering writer adopts and terminates it. |
| A complete frame header whose digest fails, or a torn region followed by an intact frame header | Open fails with `STORE_JOURNAL_CORRUPT`. Nothing is truncated. |
| Bad checksum on a published (newline-terminated) frame, or bad checksum/sequence before the final record | Open fails with `STORE_JOURNAL_CORRUPT`. Nothing is truncated. |
| Header does not match `state.json`, and a checkpoint marker after the last commit names the exact `state.json` bytes | Stale journal from an interrupted checkpoint. Discarded. |
| Header does not match, and the journal has no commit records | Nothing was acknowledged against it. Discarded. |
| Any other header mismatch (another save's journal, a restored or edited `state.json`), even at the same or a later revision | Open fails with `STORE_JOURNAL_CORRUPT`. |
| Append or its payload sync fails | The file is truncated back to the previous record. If truncation fails, or if syncing the trailing newline fails after the newline write, writes stop with `STORE_JOURNAL_UNCERTAIN` until reopen. |
| `state.journal` exists but `state.json` does not | Open fails with `SAVED_STATE_MISSING`. No fresh save is created. |

Store snapshots, service checkpoints and owned captures copy `state.journal`
in the same generation-checked capture as `state.json`. Owned rebase and
format-1 inflation both refuse while a journal exists.

## Evidence

`tests/store-journal.test.mjs` compares journaled and full-checkpoint stores
across simulated power cuts and covers every crash case above. Fault
injection covers:

- directory sync `EIO` at journal creation;
- a held and then failed commit sync, observed by a reader in another process;
- damaged and forged middle frame lengths;
- another save's journal at the same revision;
- a journal that could not be removed after its checkpoint;
- a restore racing an owed backup's background publication;
- a failing deferred backup during reads;
- budget-refused saves. Its benchmark
stores a 4 MiB synthetic save and sends commands at a brisk pace. It prints
median, p95 and max command latency for both modes.
