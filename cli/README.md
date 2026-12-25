# hledit

`hledit` is a small hash-anchored editor for coding agents. It has one structured protocol: read contiguous source with `read-range` or multiple same-snapshot windows with `read-windows`, find locations with `search`, and submit all changes for a file in one atomic `batch`.

Every source row contains a stable `LN#HHH` anchor. A batch validates its anchors and optional snapshot proof against one original file state before it can write. Stale or incomplete requests are rejected without partial changes.

## Install and develop

From this directory:

```bash
cargo install --path . --locked
# or build locally:
make build
make check
```

`rust-toolchain.toml` selects the `stable` channel with `rustfmt` and `clippy`. It does not pin a compiler version. `Cargo.lock` pins the dependencies.

Make uses an explicit `TARGET` (the Rust host triple by default) and `TARGET_DIR` (`target` by default) for builds, checks, installation, and cleanup. Override these Make variables rather than Cargo's `CARGO_BUILD_TARGET` or `CARGO_TARGET_DIR`; `make install` copies the executable from that same target/output pair. Windows metadata preservation uses `windows-sys`. Read-only commands borrow lines from a single UTF-8 buffer; batch sorting and file reconstruction each run once.

Build or verify the bundled Windows x64 CLI from the repository root:

```powershell
pwsh -NoProfile -File cli/build-bundle.ps1
pwsh -NoProfile -File cli/build-bundle.ps1 -VerifyOnly
```

The bundle explicitly builds `x86_64-pc-windows-msvc` under `cli/target` and packages from that same output path, independent of Cargo target/output configuration. It uses a static CRT and includes dependency licenses plus a source/artifact fingerprint. Fingerprints detect stale artifacts; they are not a reproducible-build or authenticity proof. CI validates both the tracked and rebuilt binaries against the plugin contract.

## Commands

```text
hledit capabilities
hledit version
hledit help
hledit read-range <file> [--offset N] [--limit M]
hledit read-windows <file>
hledit search <file> <pattern> [--offset N] [--limit M] [--literal] [--context N] [--ignore-case]
hledit batch [--check] <file>
```

`read-range`, `read-windows`, `search`, and `batch` are JSON-only. There are no unstructured read, single-edit, ANSI, or compatibility command paths.

### Read a contiguous window

```bash
hledit read-range main.rs --offset 40 --limit 1
```

```json
{
  "ok": true,
  "revision": "sha256:<digest>",
  "totalLines": 120,
  "lines": [{"line":40,"anchor":"40#aB3","text":"fn main() {"}],
  "truncated": true,
  "nextOffset": 41
}
```

The `nextOffset` field appears when another page is needed. A `textTruncated:true` row is too long for an empty 50 KiB JSON page and must not be used as edit proof.

### Read multiple windows

```bash
printf '%s' '{"windows":[{"offset":40,"limit":8},{"offset":200,"limit":12}]}' | hledit read-windows main.rs
```

Up to eight windows share one snapshot, a 2,000-line limit and a 96 KiB JSON budget. Windows starting past EOF are skipped unless all starts are out of range, in which case the command returns `range`. Overlapping or adjacent windows merge after EOF clipping; each returned segment lists its original 1-based `requestedWindows` indices. More than 2,000 merged lines returns `windows_budget_exceeded` without content.

`truncated` is relative to the requested segment, not the rest of the file. Incomplete segments include `nextOffset`; a text-truncated row remains the next offset. For one merged segment, Pi can use complete lines on a byte-limited page and continue with the missing lines. For disjoint segments, an incomplete result is preview-only: reread the required ranges in smaller calls.

### Search anchors

```bash
hledit search main.rs 'fn\s+main' --context 2
hledit search main.rs 'println!' --literal --ignore-case
```

The required pattern uses RE2-compatible syntax unless `--literal` is given. Perl character classes and word boundaries remain ASCII; Unicode categories and case folding use Unicode 15.0. Search pagination uses a physical source-line cursor, so a returned `nextOffset` can be passed directly as `--offset`. `totalMatches` counts matching lines in the entire file before context expansion, independently of the requested offset. Empty patterns and whole-file patterns such as `.*` are rejected; use `read-range` to read source contiguously.

### Apply an atomic batch

`batch` reads one strict JSON document from stdin:

```bash
cat <<'JSON' | hledit batch main.rs
{
  "edits": [
    {"op":"replace","pos":"12#aB3","lines":["new line"]},
    {"op":"insert","pos":"22#Qw_","after":true,"lines":["// inserted"]}
  ],
  "proof": {
    "revision":"sha256:<digest>",
    "anchors":["12#aB3","22#Qw_"]
  }
}
JSON
```

Use `batch --check main.rs` with the same request to validate without writing. Batch wire v3 is exact:

- `replace` consumes an inclusive range (`pos` to optional `end_pos`, defaults to `pos`). An empty `lines` array or omitted `lines` deletes the range.
- `insert` requires non-empty `lines`; only `insert` may use `"after": true`.
- All anchors are exact `LN#HHH` tokens; annotations and whitespace are rejected.

The optional proof is required by the Pi extension. Its revision and strictly increasing anchors must cover every consumed range line and each insert attachment anchor. Missing proof is `insufficient_read_proof`; an older snapshot is `stale`.

## Output and safety

A successful batch includes `revision`, `contentChanged`, edit counts, `editDeltas`, and `updatedAnchorSpans`: one bounded span per edit that produced lines, covering exactly its produced range. `--check` adds `checked:true` and never writes. A no-op reports `contentChanged:false` without changing the target.

Confirmed zero-write failures return JSON on stdout with exit code `0`; malformed command-line usage exits `2`. Unknown write outcomes exit `1` with recovery diagnostics on stderr and must not be retried without inspection. Read paths reject binary or invalid UTF-8 files, and replacement line-array elements reject NUL and embedded LF. Revisions hash original bytes, including BOM, line endings, and trailing newline. Writes preserve logical text, existing BOM metadata, and local terminators; a final blank line gains a terminator when needed to exist physically. Windows replacements preserve DACLs and alternate streams, restore the original without overwriting after a partial failure, and retain recovery files when that is impossible. See [SPEC.md](./SPEC.md#5-hashes-revisions-and-writes) for the full encoding and failure contract.

## Pi extension

[`../pi-hledit-diff`](../pi-hledit-diff/) bundles this CLI and exposes `read`, `read_windows`, `hledit_search_anchors`, and `edit`. It requires CLI 3.x with all capabilities in [`SPEC.md`](./SPEC.md), including `searchIgnoreCase`, `searchRegex`, `searchLiteral`, and `search`; `contentReplaceOnce` must be absent.

## Further reference

- [`SPEC.md`](./SPEC.md) — complete machine protocol
