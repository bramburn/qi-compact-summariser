# ADR 0002: Distribution channel

Status: accepted

## Context

`qi install <source>` accepts, per `packages/coding-agent/src/core/package-manager.ts`:

- `npm:<name>[@version]`
- git URLs (`https://github.com/owner/repo`, `git:...`, `ssh://...`), optionally
  pinned to a ref
- local filesystem paths (`./path`), stored as absolute paths in settings

The package is not in qi's extension compatibility manifest, so an install
warns that it is unlisted and resolves `latest` / HEAD.

Publishing to npm requires the package to exist on the registry and a per-package
trusted publisher entry on npmjs.com bound to a workflow file, environment, and
`npm publish` action. A missing entry fails with `ENEEDAUTH`.

## Decision

- **Git URL** is the primary supported channel:
  `qi install https://github.com/bramburn/qi-compact-summariser`.
- **Local path** is supported for development: `qi install ./qi-compact-summariser`.
- **npm** is a documented follow-up, blocked on creating the npm package and its
  trusted publisher entry, not on any code change.
- The package has no runtime dependencies, so no install-time dependency
  resolution or lifecycle scripts are required.

## Consequences

- Users can install immediately, with no publish step.
- The repository is private, so git installs require the user's GitHub
  credentials. That is acceptable for the intended audience; npm is the path to
  a credential-free install.
- An unlisted package produces a compatibility warning on every install. Adding
  a compatibility-manifest entry is a qi-side change and is out of scope for
  this repository.

## Alternatives considered

- **Publish to npm first** - blocks all usage on a manual browser step and a
  release workflow this repository does not have yet. Rejected as the primary
  channel.
- **Require manual copying into `~/.qi/agent/extensions/`** - works, and is
  documented as a fallback, but skips `qi install`'s settings bookkeeping.
  Rejected as the primary channel.

## Compliance

- `README.md` documents all three channels and marks npm as pending.
- `package.json` pins every dependency to an exact version and declares no
  runtime `dependencies`.