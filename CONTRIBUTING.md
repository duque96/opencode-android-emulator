# Contributing

Thanks for taking a look at `opencode-android-emulator`! Contributions,
bug reports and workflow feedback are welcome.

## Ground rules

- All repository content, docs, comments and commit messages are in English.
- Never commit secrets, tokens, private keys, personal filesystem paths, or
  machine-specific config. Use generic examples (`/path/to/...`, `Pixel_8`).
- Keep device-specific assumptions out of generic code: the plugin targets
  emulators and physical Android devices through `adb` and OpenCode's Desktop
  contract.
- Be respectful and follow the [Contributor Covenant](https://www.contributor-covenant.org/version/2/1/code_of_conduct/).

## Local setup

Requires Node.js 22+.

```sh
git clone https://github.com/duque96/opencode-android-emulator.git
cd opencode-android-emulator
npm install
npm run check
```

`npm run check` runs the server TypeScript check, the GUI `checkJs` strict
check and Vitest. CI requires this check to pass on `main` and pull requests.

To try the plugin in OpenCode Desktop:

```sh
npm run setup
npm run setup -- --dry-run          # preview config changes
npm run setup -- --avd Pixel_8      # set default AVD
```

## Spec-driven workflow

Read [`docs/specs/README.md`](docs/specs/README.md) first.

- Existing behavior is captured in baseline specs (`spec-as-is`) under
  `docs/specs/`.
- For a new feature or behavior change, start a new spec from
  `docs/specs/template.md` with goals, non-goals, numbered requirements
  (`R1`, `R2`…), acceptance scenarios and test traceability.
- Architectural decisions get an ADR under `docs/adr/` using the existing
  format (Context / Decision / Consequences / Alternatives considered).
- Update the spec and its test traceability in the same change as the code.

Small fixes (typos, test-only changes, dependency patches) do not need a new
spec, but must keep existing specs accurate.

## Testing

```sh
npm run check
npm test
```

Live tests are gated by environment flags and require a real emulator/device
and `adb` (see README for details):

```sh
ANDROID_EMULATOR_LIVE=1 npx vitest run test/live.integration.test.ts
ANDROID_EMULATOR_LIVE_BOOT=1 ANDROID_EMULATOR_LIVE_AVD=Pixel_8 npx vitest run test/live.integration.test.ts
ANDROID_EMULATOR_LIVE_CANCEL=1 ANDROID_EMULATOR_LIVE_AVD=Pixel_8 npx vitest run test/live.integration.test.ts
ANDROID_EMULATOR_LIVE_STREAM=1 npx vitest run test/stream-live.integration.test.ts
```

The live emulator boot/cancel tests use POSIX shell scripts, so the automated
suite targets macOS and Linux.

## Sending a pull request

1. Create a focused branch and keep unrelated changes out.
2. Update or add specs, ADRs and tests for the behavior you change.
3. Run `npm run check` (and relevant live tests when touching `adb`, emulator,
   GUI streaming or RPC code).
4. Fill in the pull request template, including spec/ADR impact and
   verification steps.
5. Confirm no personal paths, device serials, logs, tokens or other secrets
   are included in code, fixtures, screenshots or commit messages.

By contributing, you agree that your contributions are licensed under the
project's [MIT License](LICENSE).
