# Linux service and recovery kit

This kit prepares a single Linux writer for a future VPS. It installs nothing
when checked out. Provisioning, public/private ingress acceptance, off-host
delivery and a private-data rehearsal remain cutover work.

## Prepare a rollback while the service is online

After a compatible multi-picker deployment, run `operator.mjs prepare-rollback`
with the usual operator configuration. The remote wrapper also accepts
`prepare-rollback` with the same host and tool options as `rollback`, without
`--go-live`. The default target is the recorded previous release. Use the
same target for both commands. Preparation holds the operator lock while it
rehearses all four loads on disposable copies. It leaves the writer online,
does not switch releases and never authorizes a later activation.

The normal rollback command can reuse that rehearsal for 30 minutes if both
release identities, tools, active gameplay files and dataset bindings still
match. The supervisor checks the digest again after writer shutdown before
activating the standby. A stopped deployment checks each store again under
exclusive ownership. A stale or missing rehearsal takes the ordinary path.
An uncompacted save journal also triggers fresh online checks before handover
because freezing the writer rewrites the checkpoint and removes the journal.
Binding changes and quarantined stores are ineligible. A compatible supervisor
can also hold one non-writing standby for up to 30 minutes. Low memory or a
discarded standby requires a fresh boot. Read the phase receipt to distinguish preparation, handover
and actual downtime. Never restore an older save to speed up a rollback.

## Files and Windows equivalents

| Linux file | Responsibility | Existing Windows piece |
| --- | --- | --- |
| `scripts/linux/systemd/chunk-picker.service`, `serve.mjs`, `start-check.mjs` | Foreground writer, dedicated service account, pinned selection, graceful signals and guarded starts | Managed Start/Stop and runtime ownership |
| `chunk-picker-health.service` and `.timer`, `operator.mjs health` | Five-minute health checks, startup grace, worker recovery before writer recovery | Watchdog task and serialized tick |
| `chunk-picker-backup.service` and `.timer`, `operator.mjs backup` | Daily online recovery snapshot, portable export and UI status | Daily backup task and backup script |
| `recovery.mjs` | Full snapshot, hashes, restore and final stopped-save compatibility function | Backup/export helpers and the missing final Quick Release check |
| `operator.mjs deploy` | Online compatibility check, stopped byte comparison, binding/pointer selection, private readiness, guarded rollback | Quick Release handover portion |

Private-source Git bundles stay on the builder PC. The VPS recovery job does
not back up a source repository that is absent from the VPS.

## Local installation layout

Use Node 24.20.0 or a newer reviewed 24.x version, systemd, procps and util-linux (`flock`). Pin the
exact Node binary/version in the machine's deployment record. The examples use
`/usr/bin/node`; adjust every unit together if Node lives elsewhere.

Create a dedicated, non-login system account named `chunk-picker`. This is the
generic service identity in the templates. Keep tools and immutable release
trees owned by root and readable by that account. The service account must not
be able to change tools, releases, selected configuration, or the current
pointer. Restrict who can invoke the root operator commands.

| Location | Owner and use |
| --- | --- |
| `/opt/chunk-picker/tools` | Root-owned copy of this core's operator tooling |
| `/opt/chunk-picker/releases/<release>` | Root-owned immutable core, packs, profile and addon |
| `/etc/chunk-picker/runtime.env` | Root-owned environment file, readable by the service group |
| `/etc/chunk-picker/signin.env` | Optional local sign-in environment; protect provider secrets in separate secret files |
| `/etc/chunk-picker/operator.json` | Root-owned operator settings, readable by the service group |
| `/var/lib/chunk-picker/current.json` | Root-owned selected config pointer; parent owned by root |
| `/var/lib/chunk-picker/data/game` | Service-owned complete store; parent allows binding/status reads |
| `/var/lib/chunk-picker/data/game.dataset.json` | Sibling dataset binding, readable by the service |
| `/var/lib/chunk-picker/control` | Root-only transaction locks, maintenance evidence and activation journal |
| `/var/lib/chunk-picker/scratch` | Root-only disposable probe copies |
| `/var/backups/chunk-picker` | Root-only recovery snapshots, containing credentials |

Set `RS3_OPERATOR_CONFIG=/etc/chunk-picker/operator.json` in `runtime.env`.
The units name environment **files** only; host values and credentials belong
in local configuration. Optional sign-in environment uses the app's existing
`RS3_SIGNIN` and provider client ID/secret-file settings, plus the optional data
notice settings `RS3_OPERATOR_CONTACT`, `RS3_STATUS_URL` and `RS3_DATA_LOCATION`
(see [sharing](sharing.md#data-notice-and-operator-contact)). Worker mode is always
`process`, matching the current Windows model rather than Linux's thread default.
Game plugin reports stay held as beta-world data unless `runtime.env` sets
`RS3_PLUGIN_LIVE_WORLDS=1`. Set it only once the plugin is approved for live
worlds; see [Held until the plugin is approved for live worlds](plugin-api.md#held-until-the-plugin-is-approved-for-live-worlds).

An operator settings file has this shape. Replace placeholders locally:

```json
{
  "service": "chunk-picker.service",
  "current": "/var/lib/chunk-picker/current.json",
  "dataDir": "/var/lib/chunk-picker/data/game",
  "controlDir": "/var/lib/chunk-picker/control",
  "scratchRoot": "/var/lib/chunk-picker/scratch",
  "backupDir": "/var/backups/chunk-picker",
  "keep": 30,
  "minFreeBytes": 16106127360
}
```

`current.json` and candidate pointer files use the existing pointer shape:

```json
{
  "config": {
    "path": "/opt/chunk-picker/releases/<release>/config.json",
    "sha256": "<config-file-sha256>"
  }
}
```

Release configs retain the existing `coreRoot`, `dataDir`, `packsDir`,
`selection`, `packs`, `profile`, `addons`, `host`, `port`, `loopbackPort`,
`publicOriginFile` and `runtimeOptions` fields. Each selection/pack/profile/addon
pin contains an absolute Linux `path` and `sha256`. Set `datasetId` explicitly
(`duo-legacy` for the private packed dataset). Set `host` to the restricted
private listener address and use distinct explicit listener ports. The additional
loopback listener always receives `loopbackRole: public`. Store the exact HTTPS
origin in `publicOriginFile`. No origin or credential is printed by this kit.

Optional top-level `backupRetentionMs` must be identical in the pinned release
config and `operator.json`, including whether it is present. It is a positive
integer in milliseconds, at most `316224000000` (ten 366-day years). For example,
`2592000000` discloses a 30-day period in the deletion review shown before
confirmation. Startup and operator agreement checks reject invalid or mismatched
values. Individual recovery probes receive the same disclosure setting.

This setting describes an independently enforced backup expiry policy; it does
not schedule deletion or change the local `keep` count, gameplay retention, or
restic daily/weekly/monthly policies. Set it only if every retained copy is
guaranteed to expire within that period. Count-based snapshots and calendar-based
restic retention alone do not guarantee a maximum age. Otherwise omit it from
both configurations: deletion review explicitly says the retention period is
not configured and makes no hard expiry claim. In either case, retained backups
are not erased immediately when a character, group or login is deleted.

Generate target config bytes and pins after rebasing paths. A Windows receipt
does not attest a modified Linux config. Reject unverified uploads, symlinks and
hard links. Keep source runtime state outside immutable release roots. Source
identity scans exclude `.git`, `.local`, `var` and `node_modules`; these excluded
directories must contain no release code or required inputs. Configured input
pins are still verified separately.

Copy the five unit/timer files to the local systemd unit directory, review
paths and access, then run `systemd-analyze verify` on those files on the VPS.
After a staging rehearsal, reload systemd and enable the service and both
timers. Nothing in this repository enables a unit or changes the desktop tasks.
The daily timer runs at **04:00 Atlantic time** (`America/Moncton`), catches missed runs, without stopping
the writer. Rehearse the online path before enabling it.

## Shutdown and health recovery

Owned storage-2 rollback has a separate, explicit stopped-service tool:
tools package contract version 3 ships `scripts/linux/inflate-owned-format-1.mjs`
and its shared frozen-release harness. Packaged releases contain no Git history.
Install Git and provision a separate operator-owned local repository before
conversion (these are provisioning instructions, not an automatic host change):

```sh
git init /opt/chunk-picker/frozen-repository
git -C /opt/chunk-picker/frozen-repository remote add origin https://github.com/fenerax/chunk-picker-rs3.git
git -C /opt/chunk-picker/frozen-repository fetch --no-tags --depth=1 origin 06e15939dbf73ecd1a0e7bc9c29088e0281ca11e
git -C /opt/chunk-picker/frozen-repository cat-file -e '06e15939dbf73ecd1a0e7bc9c29088e0281ca11e^{commit}'
node /opt/chunk-picker/tools/scripts/linux/inflate-owned-format-1.mjs /absolute/path/inflater.json --frozen-repository /opt/chunk-picker/frozen-repository
```

The repository path can instead be `frozenRepository` in the config JSON or
`RS3_FROZEN_REPOSITORY` in the operator environment; the CLI flag takes precedence.
Keep the repository available on resume, even if a frozen cache exists. Missing
provisioning, an unavailable exact pin or a dirty frozen cache refuses. The
harness fetches only from this local repository and loads the frozen modules
from its exact-SHA checkout. They are never added to the tools package.

The private JSON contains `{ "settings": { ...operatorSettings },
"ownedFormat2": { "pickerId": "owned-operation", "catalogueRoot": "/external/catalogue",
"dataset": { ...retainedDatasetPin }, "manifest": { ...retainedBaseManifest },
"retainedManifests": [] } }`; supply every retained release pin independently.
Stop the writer and timers first and keep manual starts fenced. The command
does not stop/start services or select a release. It stages every owned current,
retained and packed save, verifies logical/History hashes and actual frozen
`06e15939` loading, then installs under a resumable journal. It also re-encodes
the inflated state against the pinned base and runs full state validation.
Staged source/output trees and parent links are synced before installation.
Disk admission retains a 64 MiB reserve and checks each disposable probe,
including on resume. Standalone timestamps and packed duplicate sizes stay
consistent for format-1 retention. A partial run leaves
`maintenance.json` saying **DO NOT START THE OLD RELEASE**. Rerun the same command
to resume; never clear the marker to bypass it. Source/output copies remain in
`control/inflate-owned-format-1`; retain them until a later GC decision. See
[the inflater contract](owned-inflater-contract.md) for limits and refusal recovery.
Nothing in startup, deployment or backup jobs runs this tool automatically.

`Restart=always` restarts the writer after any exit, including a clean
`/api/shutdown` or an unexpected exit code 0. A restart waits 15 seconds, and
the start rate is bounded. `systemctl stop` is the only way to keep the writer
stopped: systemd never undoes an explicit stop. After repeated start failures
the unit stays `failed` and needs inspection. The health timer does not start
an inactive service. Boot startup comes from the
enabled writer unit.

`KillMode=mixed` sends SIGTERM to the main Node process so its close path can
drain accepted writes, close authentication/plugin/overlay sidecars, stop its
workers and release the store. `SendSIGKILL=no` prevents systemd from forcibly
killing a writer after the 120-second stop deadline. A stuck drain needs
inspection. The operator requires an inactive/failed unit, zero main PID, an
empty cgroup or zero tasks, and absence of both store ownership files before
starting a replacement. It never deletes those files to make a stop pass.

Health allows five minutes for startup. It makes three health attempts, 15
seconds apart, then requests `/api/worker-restart` on the private listener and
waits up to 30 seconds. Only then does it stop the writer, verify release and
ownership, start the same service, and wait for private readiness. Credentials
are read from the store, sent only in an authorization header, and never put
in command arguments or diagnostics. Redirects are refused.

Health, backups, restores, deploys and VPS additions reviews share
`control/operation.lock`. Each new Linux lock records the PID, process start
identity and boot ID. Only an owner proven gone (missing process, reused PID or
previous boot) permits automatic recovery: the lock is retained as
`stale-operation.lock.<timestamp>-pid<n>` before continuing. A live owner, an
unreadable record or a legacy record without process identity stays busy.
A recent busy health tick exits quietly. After 30 minutes, measured from the
lock's modification time, health exits non-zero with the static line
"Operator lock held for over 30 minutes; inspect privately." Other concurrent
commands refuse with a static lock-busy reason.

`maintenance.json` survives failed transactions; health refuses while it remains.
Recovering a dead owner's lock does not clear maintenance or activation evidence.
Before clearing evidence, stop the timers, inspect the service/cgroup, ownership
files, selected pointer and `activation.json`, and reconcile the operation.
The persistent `operation.lock.recovery` file serializes stale-lock moves and
new lock creation with Linux `flock`, so recovery can never move a lock that
replaced the one it checked. The kernel releases that guard on process death.
Do not unlink that coordination file while commands may be running. If `flock`
is unavailable, acquisition and recovery refuse conservatively and the lock
stays busy. Do not run
manual service starts during an operator transaction. There is no crash-journal
replay.

The root `ExecStartPre` check also blocks boot/manual starts while transaction
evidence remains. An active operator can authorize one start with a short-lived
permit tied to its Linux process start identity, lock bytes and selected pointer.
The permit is consumed before startup. A crashed operator cannot authorize a
later start. The writer also requires existing state, credentials and binding;
it cannot silently initialize a replacement game.

## Backup and restore

Run root operator commands with the local `RS3_OPERATOR_CONFIG` environment
loaded, using this command shape:

```sh
node /opt/chunk-picker/tools/scripts/linux/operator.mjs backup
node /opt/chunk-picker/tools/scripts/linux/operator.mjs restore <recovery-directory>
node /opt/chunk-picker/tools/scripts/linux/operator.mjs deploy <candidate-pointer-file>
```

Backup stops an active service and verifies ownership release. It copies the
**whole store**, including access credentials, invitation/session records,
accounts and sign-in sidecars, plugin keys, overlays, action receipts,
feedback, usage, retained backups, archives, static blobs and empty directories.
It also copies the sibling binding. Ownership files cause refusal rather than
being copied or removed. Unknown future regular sidecars are preserved too.

A second disposable copy is opened with the selected release, without a
listener. Its own storage decoder creates and validates `portable.json`.
The recovery copy remains byte-for-byte unchanged. Every file gets a size and
SHA-256 in `manifest.json`; publication uses a directory rename on the backup
filesystem. Recovery snapshots are directories rather than ZIP archives, so
off-host transport must preserve the complete directory. Hashes detect damage;
they do not replace trusted storage or authenticated off-host transport.

Retention keeps `keep` completed snapshots by count. It prunes only matching,
fully verified recovery directories after a new snapshot passes. Unrelated or
incomplete snapshots are left for inspection. Free-space checks cover the backup
and scratch filesystems before copying, plus the backup reserve before
publication. The estimate reserves three times the store size for copying and
portable export; unusually large decoded exports can exceed that estimate.
Health reports a low-space warning independently of writer recovery.

`backup-status.json` and the nonsecret `backup-destination` marker are written
beside the data directory. Their permissions allow the service to read them.
The existing UI reads success/failure, size and last successful time unchanged.
Health warns when the last successful backup is missing or over two days old.
The UI's success means a verified **local** snapshot, not successful off-host
delivery. Route failed systemd jobs and age/disk warnings to an operator alert
channel before cutover; this kit only reports through the journal.

Restore requires a deliberately stopped unit and an empty data directory with
no sibling binding. Directory paths are normalized lexically, as in the app:
`/save`, `/save/` and `/save/.` all use `/save.dataset.json`. An existing
canonical sibling binding causes refusal before probing or copying, even if
the target directory is empty or absent. Linked paths remain refused.
It verifies the manifest, tests a disposable copy with the
selected release, then creates the binding and files exclusively and checks
every restored byte. It refuses existing games. A partial restore remains
stopped with maintenance evidence; inspect it and choose a new empty target.
The root command gives the verified store and binding back to the dedicated
service account. No restore automatically starts the writer.

Recovery backups contain reusable credentials. Keep directories private,
encrypt off-host copies, verify delivery separately, and rehearse a download
and restore. The local retained count is not an off-host retention policy.

## Monitor thresholds

The root-owned `/etc/chunk-picker/monitor.json` accepts the settings below;
`scripts/linux/monitor.example.json` shows their defaults. The monitor finds
the legacy store and configured `multiPicker.pickerRoot` from explicit `dataDir`
(and optional `multiPicker`) in monitor settings, else from explicit
`operatorConfig`, else from `RS3_OPERATOR_CONFIG` in `runtime.env`, and finally
from the documented default `/etc/chunk-picker/operator.json`.

| Setting | Default | Validation and behavior |
| --- | --- | --- |
| `backupWarningAgeMs` | `129600000` (36 hours) | Positive integer milliseconds, at most `31622400000` (366 days) |
| `backupCriticalAgeMs` | `172800000` (48 hours) | Same bound, strictly greater than the warning age |
| `pluginKeyWarningRecords` | `800` (80% of 1,000) | Integer 1–999; warning at or above this count, critical at 1,000 |

Both backup ages apply to the local source snapshot, delivered source snapshot,
and last successful off-host delivery. Equality triggers the respective level;
missing, invalid or implausibly future timestamps remain critical. Invalid
threshold settings fail monitoring rather than silently using defaults.

Plugin key counts include active and revoked records in every legacy and owned
picker file, including dormant pickers. Collection reads bounded chunks and
discards record strings before JSON decoding; it never opens a credential store
or authenticates a key. `monitor.mjs --storage` prints counts alongside existing
group storage usage. Missing key files count as zero; unreadable or malformed
files fail collection and raise the existing monitoring-evidence alert. Alerts
contain fixed text only, without key material, labels, player identities or paths.
On a key-count alert, inspect that private count report and review key retention
before further key creation. Revoking a key does not free a record; do not delete
live credentials or remove revoked records without a reviewed retention procedure.

## Final stopped-save compatibility and activation

Evidence-only legacy dataset changes now use the same proof as owned picker
startup. The stopped check rejects a stamped format-1 save unless the candidate
can reconstruct its old digest with identical input records and configuration.
Probe copies receive evidence records from the pinned current/candidate pack
manifests. Source saves stay untouched during compatibility checks. Before
activation the operator durably retains those records in `dataset-evidence.json`;
multi-picker deployment retains them for every active, non-quarantined store
after all stores pass. The former blanket service pack-change refusal allows
only this proven transition; art pack changes, adding/removing the private
addon, or changing its enabled feature set still use sequential recovery.
In-place addon payload updates that preserve the exact enabled feature set and
pass full manifest and file-hash verification are admitted.
Both hash-pinned selections are checked against their declared data, rules-text
and art manifest pins, including id, version and the path runtime will select.
The actual art choices must stay identical: retaining an art manifest pin while
selecting `art: null` is refused. A changed selection is admitted only after the
data/rules-text manifests prove the evidence-only transition.

Keep historical manifests for pickers whose stamp predates the current release.
Newly created bindings carry an evidence witness, so the pre-open gate can
verify those receipts without opening gameplay files or requiring retained
release history. Existing proofless bindings still need that history after a
digest change. Older runtimes that reject the new optional receipt field are
also incompatible receivers; the stopped probes must pass before rollback.
Unknown stamps fail closed. The first deployment of this support has a rollback
boundary: once a picker is re-stamped, an older receiver without this support
cannot open it. The reverse stopped check detects that case and leaves the
service stopped instead of starting an incompatible writer. Plan a compatible
rollback receiver before approving production activation. Ordinary backup
restore authorization and the explicit format-2 rebase procedure are unchanged.

`checkStoppedCompatibility()` in `scripts/linux/recovery.mjs` is the deployer
interface. Call it under the shared operation lock **after** graceful stop and
ownership verification, immediately before changing binding/pointer. Supply
the current and candidate `readRelease()` objects, `dataDir`, `scratchRoot`,
`minFreeBytes`, and an `assertStopped` callback that verifies service ownership.
An optional `candidateBinding` byte buffer supports an explicitly reviewed
binding transition; the command-line deploy currently keeps the binding.

The function opens four successive disposable copies: old, candidate, old,
candidate. Each uses its release's binding and storage decoder. It compares
canonical full portable documents, including progress, identities, history and
revision. Equal pack descriptors still run every probe. It rechecks the final
source store, binding, release code and input pins, and stopped ownership before
returning. The live save is never opened by a probe.

This is deliberately conservative. A migration that changes the logical
portable document is refused even if a human might approve it. Such transitions
need a separately reviewed preservation policy. The probes validate startup
and decoding, not HTTP task serving, browser behavior or external clients.

`deployStopped()` integrates this check with a stopped activation transaction.
It retains exact pointer/binding bytes in a root-only activation journal,
checks the expected current pointer before replacement, starts the selected
service, and verifies private readiness. A failed final check restarts the old
release with the save and pointer untouched. A failure after candidate startup
stops the candidate and rechecks reverse compatibility against the **latest**
save before restoring the old selection. If reverse compatibility or shutdown
fails, it leaves maintenance evidence and refuses to start another writer.
It never restores an older gameplay snapshot as an automatic rollback.

### Optional plugin evidence during rollback

The installed `scripts/linux/start-check.mjs` ExecStartPre enforces transaction
permits and service access. It does not read picker checkpoints or reconcile
plugin evidence. Plugin failures never veto service startup, restore or export.
There is no plugin reconciliation refusal marker or manual lowering step.
The frozen rollback release predates the
[plugin hold](plugin-api.md#held-until-the-plugin-is-approved-for-live-worlds)
and treats reports flagged live as live, whatever `RS3_PLUGIN_LIVE_WORLDS` says.

The runtime and automatic operator stopped checks share the same owner protocol.
They recover only provably stale lock/recovery markers under kernel ownership;
live, foreign and unverifiable owners remain refused. Snapshot/recovery release
checks remain strict. These ownership rules are independent of plugin evidence.

The accepted emergency rollback limit is documented in
[save-schema.md](save-schema.md#game-plugin-item-provenance): chunks, task ticks,
History and Undo survive frozen release `06e15939`. Optional plugin decisions,
handled lists and review rows may return and require dismissing or undoing again.
The current runtime logs and omits unusable optional evidence, while keeping
valid atomic replay decisions outside gameplay Undo. It does not require
sidecar reconciliation or a plugin-specific recovery gate before serving.

The pointer replacement uses expected-byte checks under the shared operator
lock. Binding and pointer are two writes with a recovery journal, not a single
filesystem transaction. The kit assumes all selection writers honor that lock.
After a process/machine crash, reconcile the journal manually with the service
stopped. A full upload verifier, acceptance receipt and automatic journal
recovery are outside this kit.

The same function could close the Windows Quick Release ordering gap if called
after its managed Stop and store-release checks, under its existing locks, and
before binding/pointer writes. That integration needs a Windows stopped-owner
adapter. This change does not edit the Windows operator or Quick Release.

## Rehearsal and remaining cutover work

Run only the focused synthetic tests:

```sh
node --test --test-timeout=60000 tests/linux-operator.test.mjs
```

They use `.local/linux-operator-tests` in the worktree and remove their scratch
directories. The recovery drill backs up, wipes, restores and verifies real
synthetic storage bytes. Compatibility tests use the real storage/server
decoder through tiny synthetic release adapters, including a candidate that
accepts an earlier revision and refuses the final stopped revision. Controller
tests simulate systemd to exercise worker-first recovery, stop refusal,
exclusion and failed reverse compatibility. They do not control a live service.

Before cutover, provision and validate the Linux units, permissions, actual
private dataset and artifacts; measure cgroup/worker RAM and graceful stop;
rehearse reboot, worker failure, backup, off-host recovery and rollback on Linux.
Configure the separate public/private ingress, TLS, origin, firewall, domain
and game-plugin endpoint; verify invitation, sign-in, OBS, plugin and browser
workflows. Select an off-host destination and alert channel. Add protected
current/previous/transition release pruning, candidate cleanup and journal/log
size limits in the host's operator configuration. This kit bounds backup count
and checks space; it does not prune release directories or configure journald.
Approve a cutover window and keep exactly one production writer throughout.


## Online backup and short deployments

`operator.mjs backup` requires an active writer with the private master-only
`POST /api/operator/snapshot` endpoint. Public ingress refuses it even with a
master credential; private admin invitations and cookie-only requests also
refuse it. The operator supplies a fresh UUID, never a caller-selected file
path. Credentials are read privately and sent only in an Authorization header.

Before enabling online operations, create the spool alongside the store. Its
parent stays root-owned; do not give the service write access to that parent:

```sh
sudo install -d -o chunk-picker -g chunk-picker -m 0700 /var/lib/chunk-picker/data/game.snapshots
```

Gameplay, retention, accounts, invitations, usage, feedback, plugin sidecars and
server mutation transactions share a write barrier. Shutdown-only retention and
plugin metadata flush before capture, while requests continue. Capture waits for
in-flight writes and pins all regular files and the sibling binding with open
file descriptors. New writes wait rather than fail. The default capture budget
is 1 second including drain, with at most 4096 files. Directory/file operations
are checked against the deadline; an individual stalled filesystem call cannot
be preempted. A timeout releases the barrier and fails the snapshot. It never
abandons an active commit. Reads continue throughout.

[Retained save budgets](storage-budgets.md) cap each group's accumulated file
bytes/count before gameplay publication, reserve shared disk headroom, and
warn through the existing monitor before capture's descriptor ceiling. Install
the updated monitor unit so it reads the shared limits from `runtime.env`.

On Linux, replacement and unlink do not change a pinned inode. Windows retains
the write barrier until copying closes the descriptors, with the same cooperative
deadline, so queued writes never run into a pinned-file rename refusal. Bytes are copied
after releasing the write barrier, with a 1 MiB buffer and a 64 MiB spool
free-space floor. The operator takes ownership and copies to root-only scratch;
all subsequent hashes and decoder/portable probes run there. Backup publication,
`picker-recovery-v1`, pruning of verified older recoveries, and
`backup-status.json` remain unchanged. An online failure records failure, keeps
old recoveries and leaves the writer serving. There is **no automatic stopped
fallback**. Incomplete/timed-out spool directories are private evidence; inspect
and remove only confirmed completed/abandoned operation-owned directories.
Do not recursively clear the spool while a snapshot is running.

`backup --stopped` explicitly selects the previous stop/copy/probe/start path.
`deploy POINTER [VERIFIED_RECEIPT]` performs all four current/candidate/current/
candidate probes on an online snapshot before stopping. It then hashes the
complete stopped store plus binding and compares that exact identity with the
checked copy. If anything changed, it runs all four probes again while stopped.
Pointer CAS, immutable release checks, activation breadcrumb and reverse probes
against the latest candidate-written save are unchanged. It never restores an
old recovery after candidate startup. A failed online preparation causes no
start/stop. A failed stopped probe restarts the unchanged old selection. A failed
reverse check stays stopped with evidence.

The short path therefore applies to an unchanged final store. Active gameplay,
late ACKs, account/usage timestamps, pending plugin state or retention changes
can still select the conservative longer path. Never claim every deployment is
15 seconds. Measure graceful stop, byte comparison, release scans and readiness
on the actual VPS. `StartLimitBurst=3` over 300 seconds is unchanged: preparation
uses no starts, activation uses one, and a readiness rollback uses at most one
more. Readiness aborts on an exited writer before the 15-second automatic
restart delay can spend that rollback budget. Space repeated rehearsals by at least five minutes; never reset limits to
force a drill through.

### First installation and proxy

An older running release has no snapshot endpoint. The first feature release
must use the explicit bootstrap command `deploy POINTER VERIFIED_RECEIPT
--stopped` (or `deploy POINTER --stopped` without a staged receipt), after a
reviewed staging rehearsal. This one deployment retains the old stopped-probe
window. Subsequent releases and scheduled backups can use the online path.
Do not silently detect a 404 and stop production.

`docs/linux-Caddyfile.example` contains the proposed generic proxy config. The
host-specific operator kit must retain its real host names. The added directives
are inside the existing reverse_proxy block:

```caddyfile
lb_try_duration 30s
lb_try_interval 250ms
lb_retry_match {
    method GET HEAD
}
```

This holds connection failures across a normal restart. It does not turn an
upstream 503 response into an automatic proxy replay. Warm-up navigation receives
a script-free HTML page with a two-second automatic refresh, no-store, strict
CSP and Retry-After. API reads retry connection failures, interrupted response
bodies and short 503 delays, at most thirty attempts within a 45-second retry budget; aborts and long Retry-After
values remain bounded. SSE already reopens terminally closed streams. Saves
continue through the existing durable action-session outbox with the same
request ID, original revision and receipt; no mutation is replayed by the read
helper. Existing retry exhaustion keeps the pending save for explicit recovery.
SSE flush, indefinite streams and redacted logging stay intact.

Validate with Caddy 2.11.7 before installation. Keep the master listener private.
The game plugin's existing HTTP implementation retries 503 and connection
refusals with exponential delays (2 seconds up to 300 seconds); task reads have
a separate retry clock. No plugin changes are needed. An extended fallback
window can still exhaust a proxy/browser timeout; pending saves remain retained.

## Built PC release to VPS

The release transport never copies the PC store, bindings, tokens or operator
state. It uses the existing built immutable core/packs/profile/addons, validates
Quick Release's commit/pins locally, creates a manifest and tar, uploads to a
new directory, checks transfer hashes and archive entries, extracts to a new
root-owned release, verifies every file, rebases pins, and reads the Linux
candidate through `readRelease`. Linux listener/store/origin settings come from
the existing pinned current config. No origin-file contents are read or printed.
The `verified.json` receipt binds the candidate identity and previous pointer.
Activation checks that receipt again under the operator lock.

Example PowerShell (replace release, repo and output paths locally):

```powershell
node scripts/release/vps/release.mjs prepare --repo <core-repo> --release-dir <built-release> --out <new-private-output-dir>
node scripts/release/vps/release.mjs stage --out <private-output-dir> --host <ssh-alias> --upload /var/tmp/picker-upload-<release> --target /opt/chunk-picker/releases/<release> --operator-config /etc/chunk-picker/operator.json --tools-root /opt/chunk-picker/tools --node /opt/node/bin/node
```

Stage uploads and verifies only; it never starts/stops a service or changes the
selected pointer. PC Quick Release continues deriving additions from the PC save
for PC deployments. Those additions are not accepted for the VPS: its save may
already contain them. Install the reviewed operator tools, then derive the VPS
list from a copy of the newest verified recovery backup:

```powershell
node scripts/release/vps/release.mjs derive --host <ssh-alias> --upload /var/tmp/picker-upload-<release> --target /opt/chunk-picker/releases/<release> --operator-config /etc/chunk-picker/operator.json --tools-root /opt/chunk-picker/tools --node /opt/node/bin/node
```

This runs on the VPS under the operator lock. It verifies backup manifests,
ignores incomplete/corrupt recoveries, and refuses if no verified backup exists.
Only disposable copies are opened, through `checkStoppedCompatibility`'s four
current/candidate/current/candidate probes, with the candidate binding when its
pack changes. The live store and recovery backup are never opened by a probe.
The command prints the proposed list and its SHA-256 digest privately; keep
that output out of public logs. Review the entire list, including an empty list,
then repeat the same `derive` command with `--accept-additions <reviewed-digest>`.
Acceptance re-derives from the newest verified backup and requires the exact
digest. It binds the accepted list to the staged receipt. Nothing is accepted
by staging or by deriving without that flag.

For multi-picker services, review every entry in the private `pickerAdditions`
array. Each initialized picker in the verified backup gets its own four probes.
One save may already contain entries from an earlier deployment while another
still needs them. The digest covers picker IDs and their respective lists,
including empty lists. Activation checks each save against its own list, both
online and whenever a changed save requires another check after shutdown.
If a new picker has been initialized or a list differs, take a fresh online
backup, wait for the backup uploader to release the operator lock, and repeat
the review and acceptance. Never combine the lists or edit a receipt.

An owned picker can retain an earlier dataset digest after an evidence-only
update. Review accepts that digest only when the binding carries evidence
that reproduces it against both releases' pinned game inputs. The four probes
still run. Legacy and single-store backups require the exact current digest.

Before activation, rehearse every release with a new data pack on a disposable
backup copy rebound to the candidate's pack. Keep the immutable backup unchanged;
its old binding must not be used to claim a successful candidate-pack rehearsal.
Follow the isolated staging/service checks below as well.

After review and rehearsal, explicitly activate:

```powershell
node scripts/release/vps/release.mjs activate --go-live --host <ssh-alias> --upload /var/tmp/picker-upload-<release> --target /opt/chunk-picker/releases/<release> --operator-config /etc/chunk-picker/operator.json --tools-root /opt/chunk-picker/tools --node /opt/node/bin/node
```

Activation re-derives the list on a fresh online snapshot and refuses any
difference from the accepted list before stopping. If the final stopped store
changed, all four probes run again against it before pointer/binding writes.
An unreviewed staged receipt refuses activation, including `stage --go-live`;
legacy receipts must be restaged to fresh paths and reviewed with the new tools.
Use the separate stage, derive, accept and activate steps. There is no default
host, credential or production destination. Uploads and failed candidate directories
are deliberately retained for review; do not overwrite/reuse their paths.
Quick Release's PC `-GoLive` now refuses an existing `picker-paused` marker before
candidate load or stop. Keep the paused rollback copy untouched; do not remove
that marker to ship a VPS release.

### Reviewed install and rehearsal order

These are future operator commands, not actions performed by this change.
Stage the release first. Use a disposable staging VPS with its own installed service/config, an immutable complete recovery copy and ports 8900–8999.
Never use production store paths for the staging rehearsal. Install the reviewed
operator tools before using the new commands; preserve old tools for rollback.
The selected writer code comes from the candidate release, not the tools tree.

1. Validate the candidate file/pin receipt; run CI's full Linux/Windows, private
   companion, release/recovery and coverage gates. Check real-dataset memory on
   staging with one workload at a time.
2. Run `scripts/linux/rehearse.mjs` as documented below on the isolated copy.
   Prove online backup/public refusal, unchanged and changed final-store paths,
   candidate-start failure, latest-save rollback, spool exhaustion and response
   loss. Measure hold/down times, not only total operator time.
3. Install tools and the backup unit on staging; preserve `/opt/node/bin/node`
   in unit substitutions. `systemd-analyze verify` all installed units. Test the
   root/service ownership handoff, start permits and start-limit behavior.
4. On production, after approval, stop/wait only the health and backup timers/
   oneshots before replacing tools. Do not stop the writer to install tools.
   Install the reviewed Caddyfile, validate as caddy, then reload Caddy. Preserve
   the existing credential redaction and SSE settings. Create the private spool.
5. Perform the one explicit stopped bootstrap deployment with its staged receipt.
   Check private ready/savesReady, public admin refusal, browser pending-command
   recovery, plugin and SSE recovery. Then run online backup and verify its
   recovery/export/status plus the existing off-host pull. Re-enable the timers
   only after those pass. Do not clear transaction evidence after a refusal.

The rehearsal helper accepts an immutable copied store and pointer and never
uses systemctl. Its fake controller closes and opens exactly one scratch writer;
ports must be free in 8900–8999. It measures online backup and same-release
prechecked deployment with real probes, then removes scratch in finally:

```sh
/opt/node/bin/node /opt/chunk-picker/tools/scripts/linux/rehearse.mjs --pointer /path/to/reviewed/pointer.json --source /path/to/immutable-recovery/store --scratch /path/to/new-private-scratch --port 8956
```

The helper does not prove systemd/Caddy timing or a real version transition.
Repeat the full operator commands on staging under its isolated systemd owner
before production approval. Neither command starts the paused PC picker.

## Optional multi-picker service operations (MP8)

### Invite-only beta admission

Whenever `multiPicker` is configured, `multiPicker.admission` defaults to
`"invite-only"`; its only other value is `"open"`. The operator and pinned
release configs must agree (omitted and explicit `"invite-only"` agree).
Public sign-up still needs the owner's approval before selecting `"open"`.
Single-picker sign-in is unchanged. Existing logins, provider linking, valid
group invitations and operator relink codes remain usable. A group invitation
admits at most one new login; a second new person who opens it is asked to get
a new invitation from the person who invited them. The binding is kept in
`group-invite-admissions.json` beside the registry, so the registry format and
rollback targets are unchanged: earlier releases ignore the file. Invitations
issued before the upgrade, or by an earlier release during a rollback, can be
accepted by existing logins but cannot create a new one; issue a new
invitation, or a beta link, for a new person. A sanitized restore clears the
file together with the invitations it revokes.

While a rollback target from before this rule is running, it ignores the file,
so an invitation still pending can again create more than one new login. Group
owners can revoke pending invitations they no longer need before a rollback.
When `service-operator rollback` or `deploy` activates such a release, it
deletes `group-invite-admissions.json` and reports `"groupInviteAdmissions":
"cleared"` (or `"failed"`; then delete the file before upgrading again). After
a later upgrade, invitations still pending admit existing logins only, so
nobody gains a second new login through an invitation the earlier release
already used. A rollback made without these tools, such as editing the release
pointer by hand, keeps the file; delete it before upgrading again. Restore
tools from those releases also refuse a registry directory that still holds
`group-invite-admissions.json`; restore with the current release's tools, or
move the file aside before retrying with older ones.

A registry restored in place from a raw copy older than the file keeps the
newer file. An invitation that was being admitted when the copy was taken, and
whose new login the copy lacks, becomes usable again for one new login. Use the
release's restore command, which clears the file, rather than raw copies.

Issue a single-use beta link for each person starting a group, including a
plugin reviewer. These synthetic commands work against the active private
operator endpoint or a deliberately stopped registry under its writer lock:

```sh
node scripts/linux/operator.mjs beta-link-issue "Synthetic group"
node scripts/linux/operator.mjs beta-link-issue "Synthetic plugin reviewer" 7
node scripts/linux/operator.mjs beta-link-list
node scripts/linux/operator.mjs beta-link-revoke 00000000-0000-4000-8000-000000000001
```

The optional final number is a positive whole number of days; the default is
14 days. Issue prints JSON with the full `link` **once, to stdout only**.
Copy it privately; avoid terminal recording, log redirection and shared
transcripts. List and revoke return metadata without tokens or hashes. A lost
link cannot be recovered: revoke its listed ID and issue another. Labels are
optional private operator notes, limited to 120 characters.

A full link looks like `https://picker.example/auth/beta#<secret>`.
The fragment stays out of HTTP request URLs; the browser removes it before a
same-origin POST exchanges it for a ten-minute pre-auth continuation. OAuth
state carries no beta token. Expiry and revocation are rechecked at login
creation. Opening a link does not consume it; a new login consumes it once.
Existing logins neither need nor consume beta links. Issuance reserves no
picker capacity; redemption still obeys `betaPickerCap` and ordinary quotas.
A full beta refuses redemption without consuming the link.

Treat `registryDir/beta-links.json` as credential material even though it stores
only hashes. Sanitized service checkpoints and off-host backups exclude it.
Restore invalidates outstanding links in the destination before publishing the
restored registry, including on interrupted retries. Reissue links afterward;
restored logins use the existing relink-code procedure. This does not change
the credential-bearing legacy single-store backup format.

`beta-link-list` also shows `accountId` for a consumed link: the registry
account that link admitted. It is operator-only output; previews, issue and
revoke responses never include it. Use it with the login controls below.

#### Login controls

These synthetic commands act on one registry login by its account ID (from
`beta-link-list`, `list` or `inspect`). They need the running service, because
they revoke live sessions; with the service stopped they refuse and change
nothing. Each prints JSON.

```sh
node scripts/linux/operator.mjs login-revoke-sessions 00000000-0000-4000-8000-000000000001
node scripts/linux/operator.mjs login-suspend 00000000-0000-4000-8000-000000000001
node scripts/linux/operator.mjs login-unsuspend 00000000-0000-4000-8000-000000000001
```

They forward to `POST /api/operator/logins` on the private operator listener
with `{ "action": "revoke-sessions" | "suspend" | "unsuspend", "accountId" }`;
the public listener refuses it. The service runs these actions one at a time,
so an unsuspend sent while a suspension is still revoking sessions waits for it.

- `login-revoke-sessions` signs the login out everywhere: every browser
  session of that login ends, and open map pages stop receiving updates. The
  person can sign in again straight away. Plugin keys are not affected.
- `login-suspend` records the suspension, then revokes every session as above.
  A sign-in already in progress finishes first and its new session is then
  revoked; a later one is refused before it changes anything.
  The login keeps its characters, groups, maps and plugin keys. While
  suspended it cannot sign in with any linked provider, an existing session
  cannot be used, relink codes cannot be issued for it or claimed into or out
  of it, and its plugin keys are refused, so the game plugin cannot report.
  Account changes it started before the suspension, such as creating a group
  or invitation, revoking an invitation, joining, leaving or handing over a
  group, adding or deleting a character, or linking a provider, are refused if
  they have not been saved yet. Its group's other players are
  not affected.
- `login-unsuspend` lifts the suspension. The person signs in again as usual
  and the kept plugin keys report again. Sessions revoked by the suspension
  stay revoked; if the suspension was interrupted before its sessions were
  revoked, unsuspending revokes them first. Unsuspending a login that is not
  suspended changes nothing.

A suspended person who signs in, or whose plugin reports, sees: "This login is
suspended. Its characters and maps are kept, but it cannot sign in or report
from the game plugin. Contact the person who runs this beta if you think this
is a mistake." An open page loses its live connection and shows the signed-out
state on the next request.

Suspensions are kept in `registryDir/login-suspensions.json`, beside the
registry rather than inside it, so the registry format and rollback targets
are unchanged. Releases before this control ignore the file: rolling back to
one lifts every suspension until the newer release runs again. An in-place
service restore keeps the file and its suspensions. Service checkpoints and
off-host backups do not include it, so after `restore-clean` on a new host,
suspend those logins again. Restore tools from releases before this control
refuse a registry directory that still holds the file; restore with the current
release's tools, or move the file aside first and suspend those logins again
afterwards.

Suspension applies to registry logins and to the plugin keys they created,
including keys a login created in the legacy shared group. Older legacy keys
that belong only to the group's member slot, not to a login, are unchanged;
revoke them from that group's plugin settings if needed.

#### Multi-picker runtime limits for beta

Compiled defaults in `app/picker-router.mjs` and `app/security/picker-limits.mjs`
are sized for single-duo development rather than multi-group beta hosting:

| `multiPicker` key | Compiled default | Beta trial profile (`docs/perf/beta-load-trial.md`) | Notes |
| --- | --- | --- | --- |
| `maxOpenContexts` | `7` (6 owned + legacy) | `128` | Active groups above `maxOpenContexts - 1` evict a resident group and cold-reopen. Eviction picks the least recently used group with no open page (event stream); a group with its page open goes only when every evictable group has one, again least recently used first. Size to available RAM (~78–257 MiB per resident context; see `docs/perf/picker-footprint.md`). |
| `streamsGlobal` | `64` | `512` | Total live SSE connections across all logins/groups. |
| `coldStartsGlobal` | `1` | `4` | Concurrent cold picker opens; `1` serializes every cold open globally. |
| `pluginRequestsGlobal` | `128` | `256` | Global companion-plugin requests per 1-second window. |
| `coldOpenAdmission` | `{ maxPending: 64, perAccount: 2, deadlineMs: 2000 }` | `{ maxPending: 256, perAccount: 2, deadlineMs: 30000 }` | Queue depth and wait deadline for cold opens. |
| `maxCalculators` | `2` | host-sized (~1 GiB each) | Shared foreground/background calculator worker cap. |
| `betaPickerCap` | unset | Wave 1: e.g. `40–60` (for ~5–10 groups) | Counts **pickers**, not groups. Because every invited login first provisions a solo picker before joining a group, 10 multi-player groups can use 30–50+ pickers (including retired/pending solos until deleted). |

`scripts/linux/runtime.mjs` forwards `config.multiPicker` from the pinned release
configuration into `app/server.mjs`. At startup, `app/server.mjs` emits a
non-fatal `[multi-picker]` warning on stderr (and exposes `getRuntimeWarnings()`):

- `compiled-defaults`, whenever any of `maxOpenContexts`, `coldStartsGlobal`,
  `streamsGlobal`, `pluginRequestsGlobal` or `coldOpenAdmission.deadlineMs` is
  still at its compiled default, whether or not `betaPickerCap` is set. The
  message names each such setting and its value.
- `beta-cap-exceeds-residency`, whenever `betaPickerCap` exceeds `maxOpenContexts`.
- `beta-defaults-tight`, when a beta-sized configuration (`betaPickerCap > 7`
  or `maxOpenContexts > 7`) still leaves `coldStartsGlobal` at `1` or
  `streamsGlobal` at or below `64`.

The private operator health view (`GET /api/health` on the private listener
with operator credentials) prints the limits the service actually runs with,
defaults included, next to the resident and dormant counts in `service`:

```json
"limits": { "maxOpenContexts": 7, "coldStartsGlobal": 1, "streamsGlobal": 64,
  "pluginRequestsGlobal": 128, "coldOpenDeadlineMs": 2000, "betaPickerCap": null },
"limitWarnings": ["compiled-defaults"]
```

`betaPickerCap` is `null` when unset. `limitWarnings` lists the codes of the
startup warnings above. Players' own health responses never include either field. Verify the chosen
settings against the host's RAM budget and `docs/perf/beta-load-trial.md` before
expanding past Wave 1.

The default single-duo configuration and backup format are unchanged. To operate
MP4's opt-in service, put identical `multiPicker` roots in the pinned release
configuration and `RS3_OPERATOR_CONFIG`: `registryDir`, `pickerRoot` and
`tombstoneDir`. Keep those roots, legacy data, snapshot spool, control, scratch
and backups disjoint. Release configuration passes the option to the live server;
individual recovery probes always open one disposable store without it.

With that option:

- `health` reads registry and resident/dormant counts without opening dormant games.
- `backup` makes a private, consistent service checkpoint online; it never falls
  back to stopping. `backup --stopped` explicitly uses stopped ownership checks.
  Stopped capture validates/reconciles disposable registry/ledger copies first;
  a stale pair refuses without changing either authoritative file.
- `list` and `inspect PICKER_ID` print picker IDs, status, counts and byte sizes.
- `restore BACKUP` records progress and resumes the same backup/release/targets.
  It preflights legacy in scratch before changing live targets; incompatible
  legacy refuses the whole restore with a clear error and nonzero exit. Owned
  failures are quarantined while unrelated restores continue. Keep the external live tombstone ledger.
- `restore-clean BACKUP` explicitly initializes a missing ledger from a v2
  service capture. All service destination roots must be empty, with no legacy
  binding. An existing ledger is retained and checked, never replaced.
- `quarantine-release PICKER_ID` explicitly checks and reinstalls a quarantined
  picker while stopped; it cannot silently initialize a replacement game.
- `deploy POINTER [VERIFIED_RECEIPT]` checks every initialized picker sequentially
  while stopped. Changed dataset/pack/profile/add-on pins require the service
  recovery workflow and are refused by in-place deployment.

Service restore and quarantine release reconcile MP5 tombstones against the
target ledger before opening restored stores. Normal restore refuses a missing
ledger. A v2 restore also requires that the live ledger structurally covers the
capture's document; missing records or changed values/version refuse before
probing. Preserve both copies and obtain a verified covering replica or a fresh
matching capture. The transport never merges documents or guesses which changed
record is newer. The selected runtime validates ledger semantics. Legacy is
preflighted before live purge or credential cleanup. Tombstoned owned pickers
remain excluded, including on resume, and cannot be released from quarantine.
Existing issuer sessions, claimed invitations and retired account rows are
revoked through MP5's cleanup; no service-backup credentials are imported.
Reconciliation locks and re-reads the authoritative ledger for each phase, then
advances purge bookkeeping on a disposable ledger copy. This leaves the live
ledger bytes unchanged across interrupted/resumed recovery. Native service
startup can later advance its cleanup progress. Purges and revocations remain
idempotent and newer independent deletion decisions still win.

The single-source `rehearse.mjs` still refuses service configuration. Use the
service rehearsal below for a downloaded complete capture.

The service format excludes sign-in identities, sessions, invitations, tokens,
plugin keys and capabilities. It preserves pseudonymous account membership rows,
gameplay, bindings and complete selected pack payloads. Re-establish sign-in
through private administration after recovery. The existing single-duo raw format
still includes credentials; keep those recoveries private. Ordinary service v2
captures now use the existing off-host restic uploader, encryption, retention,
deadline, free-space and status/deadman rules. Delivery restores the exact remote
snapshot without cache, then verifies its full service inventory, ledger digest
and rebuild inventory/payload closure before reporting success. An already
delivered point gets the same read-back checks on retry. No credentials enter
the gameplay capture; the encrypted rebuild still contains private configuration
and operator secrets, just as for single-store delivery.

### Clean-host service recovery and timed rehearsal

Use the newest verified off-site point. Stop timers and the service throughout
production recovery; preserve every existing ledger and uncertain payload. The
embedded ledger covers decisions through its final queued capture read, never
later decisions that were not delivered. If a newer independent ledger survives,
retain it and use normal restore. A v1 service capture has no embedded ledger and
cannot recover a lost host by itself.

1. On a throwaway host, supply the operator's restic repository credential and
   password through the existing private secret files. Restore a specific full
   snapshot with `restic restore SNAPSHOT_ID --target /path/to/private-download
   --verify`. Locate the sibling `snapshot/` and `rebuild/` directories below
   the restored absolute staging path; do not mix points. Record the remote ID,
   capture time and download elapsed time privately.
2. Run the downloaded tools' `scripts/linux/rehearse.mjs --service-source` (or a reviewed
   compatible installed copy) with an absent scratch directory:

   ```sh
   node /path/to/reviewed-tools/scripts/linux/rehearse.mjs --service-source /path/to/downloaded/stage --scratch /path/to/new-private-rehearsal
   ```

   It verifies the capture and rebuild release pointer, copies runtime code and
   all input payloads, rebuilds the pack id/version layout, repins every service
   root and binds listeners only to loopback on ephemeral ports. It exclusively
   creates the scratch root and rejects overlap with the capture or source live
   roots. It never controls systemd, opens original roots, or deletes scratch.
   It restores with the real sequential decoders and journal, starts and closes
   the isolated service, then exercises account reclaim with synthetic identities.
3. Keep `restore-receipt.json` and its private scratch tree. The receipt names
   source/ledger digests, verified picker IDs/member rosters, revisions and History
   event counts, Past map count, input closure, excluded/quarantined scopes,
   credential policy, fresh plugin-key authentication/revocation checks, native
   tombstone reconciliation results, failures, gameplay elapsed time and separate local reclaim
   time. A failure retains its journal and payloads. Any quarantine fails the
   rehearsal. Synthetic local reclaim does not time an OAuth provider, human
   identity checks, DNS/TLS, host installation or network download. Add those
   elapsed times and fresh plugin-key issuance/revocation observations to the
   private operator receipt before accepting the launch gate. Never promote the
   rehearsal registry with its synthetic identities to production.
4. For production recovery, verify the downloaded `rebuild-manifest.json` and
   `snapshot/manifest.json` with the same verifier. Install `rebuild/release`,
   `tools`, `units`, private `etc` files and each `pins[].file` at their reviewed
   destinations. The rebuild manifest records the original selected release,
   tools root and input paths; repin configuration/pointer bytes if paths change,
   as described under configuration above. Keep all new service roots disjoint
   and empty; restore no gameplay or ledger by hand. With the dedicated account,
   units, operator settings and matching release in place, run:

   ```sh
   node /path/to/reviewed-tools/scripts/linux/operator.mjs restore-clean /path/to/downloaded/stage/snapshot
   ```

   The operator journals before exclusively installing the captured ledger,
   validates/reconciles it, preflights legacy and restores each group. Retry the
   same command/point/roots/release after an interruption. A missing, corrupt,
   stale or mismatched ledger refuses; preserve the evidence and inspect the
   reported path privately. Ownership repair hands restored files, the ledger
   and its writable root back to the service account. Start only after the journal
   is complete, then
   verify private readiness, several groups and History. Use `relink-code` after
   private identity verification, and issue fresh invites/plugin/overlay keys.

This helper currently covers ordinary service storage. An owned Format 2 capture
still requires explicit isolated catalogue roots and its existing closure workflow;
the rehearsal refuses it rather than guessing live catalogue destinations.

Service capture briefly queues global admission for the registry/account and
roster checkpoint, then copies one picker at a time under its own barrier. New
pickers are left out; deleted pickers are recorded absent. Review
`globalBarrierMs`, request-wait max/total and `pickerBarriers[].heldMs` along with
disk capacity before scheduling large backups. Interrupted operations retain
maintenance/progress evidence. A provably dead local recovery operator can resume
under the kernel guard; live or unverifiable ownership is refused. Partial restore
blocks service startup. Legacy is never quarantined; incompatible legacy is
refused before changing live data. The full format, file boundaries,
recovery journal and MP5 call site are documented in
[multi-picker-contract.md](multi-picker-contract.md#mp8-operator-tooling).

Service backups refuse active quarantined pickers. Their live initialization
fence and private quarantine payload remain intact; release with compatible
inputs or explicitly delete the owned picker before retrying backup. The
unprivileged server never reads the root-only control directory; the privileged
ExecStartPre gate checks incomplete restore state.
