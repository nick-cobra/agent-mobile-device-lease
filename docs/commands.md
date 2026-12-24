# Command reference

After installation, invoke commands with `pnpm exec`, `npm exec --`, or their
direct bin names on PATH. During development in this repository, use the package
aliases or `node scripts/<entry>.mjs`.

## Device allocation

```sh
device-lease acquire --platform android
device-lease acquire --platform ios
device-lease list
device-lease list --platform ios --json
```

| Option | Effect |
| --- | --- |
| `--platform android\|ios` | Select the device platform |
| `--device <serial-or-udid>` | Request an exact available identity without accepting another device |
| `--owner <identity>` | Override the caller's checkout identity |
| `--label <text>` | Attach a human-readable task label to metadata |
| `--ttl-minutes <number>` | Lease lifetime; default 240, minimum 1 |
| `--wait-seconds <number>` | Acquisition capacity wait; default 1800; 0 disables queuing |
| `--no-boot` | Avoid attempting to boot spare Android pool AVDs |
| `--exclusive` | Refuse acquisition if this owner already has a live lease on the platform |
| `--ios-family iphone\|ipad\|all` | iOS discovery family; default iphone |
| `--avd-prefix <name>` | Android pool prefix; overrides `MOBILE_AVD_POOL_PREFIX` |
| `--json` | Return acquisition identity and token as JSON instead of shell exports |
| `--token <uuid>` | Fence an operation to a particular acquisition generation |
| `--allow-physical` | Explicitly opt physical Android devices into allocation |

Normal repeated acquisition renews and reuses the same owner's available device.
One owner holds at most one device on each platform. A requested device
conflicting with that owner's existing lease fails rather than silently moving
the session.

`acquire` writes exports or JSON to stdout and diagnostics to stderr. A failed
acquisition returns nonzero and emits `false`, so shell evaluation cannot silently
succeed with an empty pin. `list` writes its human-readable inventory to stderr.
`renew` prints the renewed device ID.

Release without `--platform` considers both platforms and normally removes only
this owner's leases. Supplying or inheriting a token restricts release to that
generation. A privileged `--force` release option exists for manual recovery;
agents should not use it to take another task's device.

Capacity polling and Android boot attempts have separate budgets. An on-demand
boot attempt can take up to 180 seconds, so `--wait-seconds` is not a strict
overall wall-clock limit. Use `--no-boot` with zero wait for an immediate capacity
decision. Each registry mutation has a 60-second mutex wait.

## Installed-package smoke test

```sh
device-lease-smoke --live --platform android --device '<dedicated-emulator-serial>' --json
device-lease-smoke --live --platform ios --device '<dedicated-simulator-uuid>' --json
```

Requires explicit mode, platform and already-ready dedicated virtual device.
Default overall budget is 120 seconds; `--timeout-seconds` permits 1–300.
`--stubbed` is a developer fixture mode and never claims live SDK validation.
See [safe preparation, checks, cleanup and release evidence](installed-smoke.md)
before invoking. It refuses occupied records and unsafe unrelated expiry;
it neither provisions nor boots devices or releases other tasks' leases.

## Lease status and idle renewal

`device-lease list` shows each recorded lease's owner, remaining TTL, expiry,
last renewal and observed device state. Use `--platform android|ios` to narrow
the inventory and `--json` for structured stdout. Text inventory uses stderr.
New leases show `not-yet` before their first renewal; pre-0.1.4 records without
a renewal timestamp show `unknown-legacy`. Expired records stay visible with
zero remaining TTL; invalid expiry information is reported as unknown.
If an older client renews a newer record without updating its renewal field,
status also reports that timestamp as unknown. Stored expiry is still shown.

Status reads metadata and runs bounded SDK inventory queries. It does not claim,
renew, release, boot or reclaim devices. JSON distinguishes `present`, `absent`
from a successful inventory, and `unavailable` when a query fails or is invalid.
Failure details remain in `observations`. A shut-down virtual device can still
have a valid lease after a restart. Device state does not prove its owner has
finished; stored ownership and expiry remain authoritative.

Acquiring a lease does **not** start a background renewer. `exec` renews only
before and during its child. For a manual session, keep the lease during user
testing and feedback across replies, and renew before its stored deadline:

```sh
device-lease renew --platform android --token '<captured-token>'
```

Use `--platform ios` for iOS. Pass the same `--ttl-minutes` on renew/exec when
using a custom lifetime; otherwise those commands use the default 240 minutes.
Claim automatic idle renewal only after starting and verifying a real renewer.
Otherwise report the actual expiry and arrange renewal before it. If ownership
expires or is lost, stop device commands and resolve ownership before continuing.

**Only when the user finishes testing, requests release or switches devices**,
and all device commands finish, release the captured acquisition generation:

```sh
device-lease release --platform android --token '<captured-token>'
```

Installation, a screenshot and the end of an agent turn do not meet that release
condition. A finite unattended session can release when its complete device work
finishes. See [standing agent rules](agent-instructions.md).

## Keep a manual session renewed

Available since v0.1.6.

After `device-lease acquire --platform android --json`, retain its owner, device
and token. Start the explicit renewer in a terminal that stays open or an
agent-managed persistent process session:

```sh
device-lease keep-alive --platform android --owner '<captured-owner>' \
  --device '<captured-device>' --token '<captured-token>' \
  --duration-minutes 60 --json
```

Project installations use `pnpm exec device-lease`; iOS uses `--platform ios`.
No new lease is acquired. The captured token is required, either with `--token`
or `MOBILE_DEVICE_TOKEN`. A mismatching device/token, expired lease or
unverifiable ownership stops the operation. It never adopts a successor.

The default renewal duration is **60 minutes**, with a maximum of **1440 minutes**.
This is the renewer's lifetime, not an immediate-expiry or release deadline for
the lease. A renewal already waiting for the registry mutex is cancelled when
the duration ends or the process receives SIGINT/SIGTERM. Each write checks
cancellation before updating the record. Duration completion before the first
successful renewal is a failure.

Without `--ttl-minutes`, keep-alive preserves the current stored TTL using the
record's expiry and `acquiredAt` renewal stamp. If that interval is unknown or
invalid, supply an explicit TTL; no renewal is attempted. An explicit
`--ttl-minutes` sets the renewal TTL, with the existing minimum of one minute.
Keep the same intended TTL in concurrent `exec` calls. Renewal runs initially
and at a quarter of that TTL, with timers capped at one day. Ownership is checked
every second independently of a pending renewal. These are event-loop schedules,
not hard real-time guarantees.

Text progress goes to stderr. `--json` emits **one JSON object per line**:
`started` after a successful initial renewal, `renewed` after later renewals,
and `stopped` after renewal activity has ended. Events include `pid`, captured
owner/device/platform, `renewalEndsAt`, `expiresAt`, `lastRenewedAt` and
`renewalHealthy`. A lost/unverifiable lease has `expiresAt: null`;
`lastConfirmedExpiresAt` is diagnostic history, not a current ownership claim.
The acquisition token is not printed by this command.

Verify that the reported process is alive and its `started` event confirms the
captured session before claiming idle renewal. Keep its process session/logs and
finite deadline visible across replies; a CLI installation or completed command
does not establish a running renewer. Use `device-lease list --json` for current
lease freshness. If renewal stops while testing continues, arrange another
explicit bounded renewer before expiry; do not assume it restarted itself.

Stop it with Ctrl-C in its terminal, or SIGTERM to its verified own PID. With a
package-manager launcher, use the CLI PID reported in `started`, not an assumed
parent PID. Wait for process exit/`stopped`. Exit status is 0 for completed
duration, 130/143 for SIGINT/SIGTERM, and 1 for ownership or renewal failure.
No status implies that a renewer survived a force-kill or machine restart.

The lease remains held with its actual stored expiry after renewal stops.
**Only once manual testing has finished or the user requests release/switches
devices, and all SDK commands and the renewer have stopped**, release it:

```sh
device-lease release --platform android --token '<captured-token>'
```

Neither `acquire`, installation, upgrades nor `device-session` implicitly starts
this idle renewer. It executes no SDK commands, launches no background daemon and
does not occupy a build slot.

## Execute against an existing lease

```sh
device-lease exec --platform android -- adb shell input tap 540 1200
device-lease exec --platform ios -- xcrun simctl io MOBILE_DEVICE screenshot shot.png
```

The wrapper renews before starting the command and heartbeats at a quarter of
its configured TTL. Use the same `--ttl-minutes` when intentionally using a
custom lifetime. The heartbeat ends when the child finishes; the lease remains
recorded until release or expiry. It propagates the child command's exit status.
For adapters, `exec --device <captured-id>` also requires the owner's current
device to match before renewal or child startup; combine it with `--token` to
fence both identity and generation.

`MOBILE_DEVICE` can appear as a whole argument or a placeholder in a value such
as `target=MOBILE_DEVICE`. Variable names such as `MOBILE_DEVICE_LEASE_DIR` are
left intact. Direct wrapped `adb` rejects a conflicting `-s`, alternate global
selectors (`-d`, `-e`, `-t`) and server/global operations. A matching `-s` is
accepted. Command-specific flags after the adb verb, such as `install -t`, are
preserved. Direct `simctl` / `xcrun simctl` requires the captured UDID for device
commands and refuses `all`, `booted`, conflicting devices and unrecognised global
operations. Read-only `list` and `help` are allowed. Launch/spawn options are
validated before the device operand; unsupported options fail closed. Arbitrary
scripts or shells must honour the pin internally; the wrapper cannot inspect
their SDK calls. [ADB's selector rules](https://android.googlesource.com/platform/packages/modules/adb/+/HEAD/docs/user/adb.1.md).

The running command is fenced to the owner, device and acquisition token captured
at startup, even when `--token` was omitted. A separate read-only monitor checks
that identity and stored expiry every **one second**, independently of renewal
and its mutex wait. Missing/unreadable metadata, expiry, a changed owner or a
changed token stops execution. A final check rejects success from a fast command
that finishes before the first monitor tick.

On loss, the wrapper captures its command's descendant process groups with the
host's `ps`, sends `SIGTERM`, then sends `SIGKILL` after **750 ms**. Escalation
continues if the root exits first, so a descendant ignoring `SIGTERM` is stopped.
The wrapper returns nonzero, preserves successor metadata and does not release
the task lease. Nested wrappers' separate groups are included when their ancestry
can still be observed. `ps` has **10 seconds** to answer, because it can take
seconds on a busy host; the command is signalled once it answers, normally within
milliseconds. `SIGINT`/`SIGTERM` received by the wrapper follows the same
cleanup and returns 130/143 respectively.

These intervals are scheduled on the local event loop, not a hard real-time
guarantee. SDK work already accepted by a device cannot be undone. Host process
inspection must be permitted to find detached descendant groups. If `ps` fails or
misses its 10-second limit, the wrapper reports it and stops only the command's
own process group, so nested groups may still be running. It also says so when
the host hides other users' processes. A group that refuses
the final `SIGKILL` is reported if it is still running or its state cannot be
read, and the other groups are still stopped. The wrapper then returns nonzero
without waiting for a command it could not stop. Processes that have
already daemonised/reparented beyond observable ancestry and a wrapper forcibly
killed with `SIGKILL` cannot be reliably cleaned up. Keep device work supervised
and finish it before the launcher returns. Unwrapped SDK access remains outside
the protocol. Do not release or force-transfer a device during active work.

## Run an automatic device session

Use this only for finite unattended work whose whole device lifecycle finishes
inside the child. For installation followed by human testing, use persistent
`acquire` + `exec` and the [manual-session rule](../README.md#manual-testing-and-session-lifetime).

```sh
device-session --platform android -- adb shell getprop sys.boot_completed
```

The session wrapper accepts `--device`, `--owner`, `--label`, `--ttl-minutes`,
`--wait-seconds`, `--ios-family` and `--no-boot`. It acquires exclusively, keeps
the child under the execution heartbeat and releases using the captured token.
An existing same-owner lease is left untouched. Child failure still triggers
cleanup. Abrupt process termination can leave a lease until expiry.
Automatic release follows child exit; it does not wait for later user feedback.

## Serialise a heavy build

```sh
mobile-build-slot --label Android -- ./gradlew assembleDebug
mobile-build-slot --label iOS -- xcodebuild -project Example.xcodeproj -scheme Example build
```

The wrapper holds a loopback TCP listener during the child command. Default port
is 46781 and default wait is 900 seconds. Use the same configured port across
all participating projects. The diagnostic metadata file is not the lock.
This command does not allocate a device; acquire a device separately when the
build and subsequent installation form a device session.

## Provision Android capacity

```sh
android-device-pool --size 3
android-device-pool --list
android-device-pool --package 'system-images;android-36;google_apis_playstore;x86_64'
```

`--size` defaults to 3 and `--device-profile` defaults to `pixel_6`.
The pool prefix is `mobile-agent`; configure `MOBILE_AVD_POOL_PREFIX` / `--avd-prefix` if managing a different
pool. Use the same prefix for provisioning and allocation. The lease manager boots only stopped AVDs with
that prefix. The provisioner creates missing AVDs and enables their hardware
keyboard. Existing AVDs are not recreated or reconfigured.

SDK discovery uses `ANDROID_SDK_ROOT`, then `ANDROID_HOME`, then the macOS SDK
location. Set an SDK variable on other hosts. Put `adb` on PATH. SDK image and
profile availability are local prerequisites, not downloaded dependencies.

## Diagnose prerequisites and capacity

```sh
device-lease doctor --platform android
device-lease doctor --platform ios --ios-family all
device-lease doctor --platform android --json
```

The doctor reports the registry, owner, SDK executable discovery and visible
capacity. Android checks `adb` on PATH and `emulator` / `avdmanager` in the
configured SDK root or PATH. iOS queries available simulators with
`xcrun simctl`. It reads lease metadata without renewing, acquiring or releasing,
and never boots devices, creates AVDs, changes SDKs or creates the registry.
An Android inventory query can start the usual ADB server. Executable discovery
does not prove Java/profile/system-image readiness; stopped devices are not
boot-tested. Capacity is an observational snapshot, not a reservation, and
Android AVD/ready-emulator counts can overlap.

The Android check covers allocation and pool provisioning; an existing pool can
still be leased without `avdmanager`. Missing prerequisites or no visible
capacity return nonzero. Held capacity is
reported separately; waiting for a lease is normal. The provisioner names a
missing `avdmanager` executable rather than suggesting a device-profile error.

Failed SDK probes include bounded stderr/stdout, exit status and a diagnostic
kind in text/JSON output. `missing-executable` identifies installation/PATH
problems; `permission-restriction` requires explicit permission-denied evidence.
An ambiguous service error stays `sdk-failure`, not a guessed sandbox diagnosis.
Timeout and output-limit failures are identified separately. Check the SDK's
actual error and the environment's service access before changing installation.

## Print the installed version

```sh
device-lease --version
device-lease version
```

Both forms print the running package's own `package.json` version and a newline
to stdout and exit 0. They need no `--platform`, never read or create the lease
registry and never resolve an owner, so they work before any registry exists.
For installation paths, registry agreement and guidance revisions, use
`adoption-check` below.

## Inspect adoption

```sh
device-lease adoption-check --scope personal
pnpm exec device-lease adoption-check --scope project --json
device-lease adoption-check --scope personal --config ./adoption.json
```

Run from the application's worktree root. Scope is required. The report shows
the running package's version, installation and CLI paths, Node version, caller,
resolved owner, registry and Android pool prefix. This identifies the installation
actually invoked; it does not inventory every version on PATH or another agent's
environment. Compare reports from each participant to check registry agreement.

The optional JSON configuration describes instruction and launcher locations for
inspection; it does **not** set the registry, install rules or configure launchers:

```json
{
  "version": 1,
  "instructions": ["~/.codex/AGENTS.md", "~/.agents/skills/mobile-device-lease/SKILL.md"],
  "launchers": [
    {"platform": "android", "path": "~/.local/share/mobile-device-lease/android-personal-task.mjs"},
    {"platform": "ios", "path": "~/.local/share/mobile-device-lease/ios-personal-task.mjs"}
  ]
}
```

Personal default: `$XDG_CONFIG_HOME/agent-mobile-device-lease/adoption.json`, or
`~/.config/agent-mobile-device-lease/adoption.json` when unset. Project default:
`.mobile-device-lease.json` in the current directory. `--config` overrides the
location. Relative entries resolve against that file's directory; `~/` expands
to the current user's home. Other environment variables and shell syntax are not
expanded. Use `instructions: ["AGENTS.md"]` and project launcher paths for a shared
project configuration. No configuration file is required for either scope.

Without an `instructions` array, personal candidates include Codex home's
`AGENTS.md`, `AGENTS.override.md`, `~/.agents/skills/mobile-device-lease/SKILL.md`
and the older Codex-home skill location. Codex home means `CODEX_HOME` or
`~/.codex`. Project candidates include current-directory `AGENTS.md`,
`AGENTS.override.md` and `.agents/skills/mobile-device-lease/SKILL.md`. These are
candidate paths, not an exhaustive client discovery or precedence calculation.
Declare custom client files explicitly. An empty array intentionally declares no
locations. Launchers are reported only when declared; direct wrapped SDK use
needs no adapter, so absent declarations mean integration is unknown.

Each location reports `present`, `missing`, `not-file` or `unreadable`. String
instruction paths and candidate paths remain presence-only: their contents are
not read. Explicit guidance-marker inspection is described below. No instruction
contents are printed; file presence does not establish rule content, skill
invocation or active agent loading. Launcher targeting always
remains `unverified`: inspect internal selection and perform a captured-device
integration test. The check never executes launchers or SDK tools, scans the home
directory, changes configuration or touches the lease registry. It reads only
its own package metadata, the selected configuration, file metadata/access and
bounded marker bytes only from explicitly opted-in instruction files.
Owner resolution may run Git to identify the caller's checkout.

Text uses stderr; `--json` emits structured stdout. Exit 0 means inspection
completed without configuration/file errors, **not** that adoption is proven.
A missing default config or candidate file is normal. An explicitly requested
missing config, malformed/oversized config, missing declared file, unreadable
file or non-file location returns 1. Config files are limited to 64 KiB and
64 paths per array; unknown fields are rejected. No configuration values beyond
the documented paths/platforms are reported.

Use [doctor](#diagnose-prerequisites-and-capacity) separately for SDK/capacity
checks, the [personal skill](personal-skill.md) for reusable guidance and the
[standing rules](agent-instructions.md) to make participation an ongoing rule.

### Inspect copied guidance revisions

Available since v0.1.6; v0.1.5 accepts only string instruction paths.
The copyable personal/project rules and personal skill carry a shared guidance
revision marker:

```md
<!-- agent-mobile-device-lease-guidance: 1 -->
```

Keep that line when merging the complete rule into an instruction file. The
revision identifies the shipped guidance contract independently of the CLI
version. Guidance changes update the expected revision and all three template
markers together; CLI-only releases leave it unchanged. Formatting or local
customisations do not prove compliance with the guidance contract.

To inspect a copied rule, opt that path into a bounded marker read:

```json
{
  "version": 1,
  "instructions": [
    {"path": "AGENTS.md", "inspectGuidance": true},
    "CLAUDE.md"
  ]
}
```

Use personal paths in the personal configuration for personal adoption. String
entries and objects with `inspectGuidance: false` stay presence-only; default
candidates are never read. No configuration or user instruction file is updated
automatically. A configured marker read is limited to a regular file of at most
64 KiB; oversized or detected incomplete/changing reads and unreadable files cannot claim a
matching revision. File text is never printed or executed.

The running installation reports `guidanceRevision`. Each instruction reports
`guidance.expectedRevision`, `declaredRevision`, `status` and any limited reason:

| Status | Meaning |
| --- | --- |
| `matching` | One well-formed marker declares the expected numeric revision |
| `outdated` | The declared numeric revision is lower than expected |
| `newer` | The declaration is newer than this installation; compatibility is unverified |
| `missing` | An opted-in file/marker is absent |
| `unknown` | Inspection was not enabled, or the marker/file could not be interpreted completely |
| `ambiguous` | Multiple marker lines occur, including duplicate or conflicting declarations |

Markers use one complete comment line with a non-negative safe integer. A
malformed declaration is unknown, not a guessed version. Multiple copied rules
in one file need one current marker for this guidance set; do not stamp it as
current until the relevant guidance has actually been reviewed and merged.

Revision results are **advisory** and do not change existing exit status: an
outdated/unversioned readable file can still produce exit 0 for completed
inspection. Missing/unreadable explicitly configured files remain ordinary
inspection errors. A matching marker proves only a declaration, not complete
rule content, customisation correctness, active agent loading or launcher
targeting. Review and merge stale guidance while preserving other personal or
project instructions, then refresh the agent session as described in
[Adoption](adoption.md#personal-your-agents-on-your-mac).

## Recover the owned virtual device

```sh
device-lease recover --platform android --app-packages com.example.app,com.example.app.debug
device-lease recover --platform ios
device-lease recover --platform android --reboot --app-packages com.example.app,com.example.app.debug
```

Recovery requires a live lease and refuses physical hardware. It holds the
platform mutation mutex during destructive recovery. Android checks boot health,
package service and the focused error window. Configured application crashes
and ANRs are preserved. If a blocking dialog cannot be identified, or application
packages have not been configured, recovery stops before dismissing it.

A known unrelated package's blocking dialog may be cleared with `am force-stop`.
Runtime recovery can restart the owned emulator once. Host process recovery
requires `lsof`, `ps` and a provable SDK emulator executable; ambiguity stops the
operation. iOS settles the owned simulator and can perform one requested reboot.
Recovery uses no global shutdown or reset command.

Application families can be protected with `MOBILE_APP_PACKAGE_PREFIXES` or
`--app-package-prefixes`. For example, `com.example.club` protects that exact
package and its dot-separated variants; it does not match `com.example.clubevil`.

For migration from a different environment interface, set
`MOBILE_DEVICE_COMPAT_PREFIX=LEGACY_DEVICE`. Acquisition and wrapped child
commands then also receive `LEGACY_DEVICE_ID`, `LEGACY_DEVICE_PLATFORM` and
the available name/token exports. `LEGACY_DEVICE` becomes an additional device
operand placeholder. Neutral exports remain available. Compatibility prefixes
must start with an uppercase letter and contain only uppercase letters, digits
or underscores. This setting does not translate incoming legacy variables;
an application adapter must map its inputs to the neutral variables explicitly.

## Environment variables

| Variable | Purpose |
| --- | --- |
| `MOBILE_DEVICE_LEASE_DIR` | Override the shared registry root |
| `XDG_STATE_HOME` | Base for default registry and diagnostic metadata |
| `MOBILE_DEVICE_OWNER` | Override the default caller checkout identity |
| `MOBILE_DEVICE_PLATFORM` | Default platform for commands other than unrestricted release |
| `MOBILE_DEVICE_TOKEN` | Optional acquisition-generation fence |
| `MOBILE_DEVICE_ADAPTER_MODULE` | Installed adapter helper module URL supplied to wrapped children |
| `MOBILE_DEVICE_TTL_MINUTES` | Configured TTL supplied to wrapped children for nested adapter operations |
| `MOBILE_APP_PACKAGES` | Comma-separated Android application package IDs to preserve during recovery |
| `MOBILE_APP_PACKAGE_PREFIXES` | Comma-separated protected Android application package families |
| `MOBILE_AVD_POOL_PREFIX` | Android pool prefix shared by provisioning and allocation |
| `MOBILE_DEVICE_COMPAT_PREFIX` | Optional legacy device export and operand prefix |
| `MOBILE_ANDROID_SYSTEM_IMAGE` | Default image for the Android provisioner |
| `MOBILE_BUILD_LOCK_PORT` | Shared loopback build-slot port |
| `MOBILE_BUILD_LOCK` | Build-holder diagnostic metadata path |
| `MOBILE_BUILD_LOCK_DISABLED` | Set to 1 to bypass build serialisation for an intentional manual use |
| `ANDROID_HOME` or `ANDROID_SDK_ROOT` | Android SDK location |

Acquisition exports `MOBILE_DEVICE_ID`, `MOBILE_DEVICE_NAME`,
`MOBILE_DEVICE_PLATFORM` and `MOBILE_DEVICE_TOKEN`; Android also exports
`ANDROID_SERIAL` / `ADB_DEVICE_SERIAL`, and iOS exports `IOS_SIMULATOR`. Wrapped children also receive the captured
`MOBILE_DEVICE_OWNER`, so nested adapters retain explicit owner overrides.
`MOBILE_DEVICE_FAKE_CAPACITY` and `MOBILE_DEVICE_TEST_*` are test seams; do not
configure them in real agent sessions.

Use a short local registry path: Unix socket path lengths are limited by the
host operating system. Do not store the registry on a remote/shared filesystem.
