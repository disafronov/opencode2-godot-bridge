# semantic-npm-template

Template for npm packages: semantic releases plus OIDC trusted publishing.

## What is included

- `.github/workflows/semantic.yml` - validates pull requests and runs
  semantic-release on pushes to `main`/`rc` (shared with
  `semantic-basic-template`).
- `.github/workflows/assign-pr.yml` - assigns the repository maintainer to new
  pull requests (shared with `semantic-basic-template`).
- `.github/workflows/publish-npm.yml` - publishes the tagged version to npm.

The package manifest, the lock file and tests are intentionally not part of
this template: every project brings its own.

## Using the template

1. Create a repository from this template and mark it as a template again if
   needed.
2. Add `package.json`, `package-lock.json` and tests. Run `npm install` after
   editing the manifest so the lock file stays in sync (`npm ci` requires it).
3. On npmjs.com configure the trusted publisher of the package: GitHub
   Actions, this repository, workflow file `publish-npm.yml`.
4. Set the `SEMANTIC_RELEASE_TOKEN` secret with a personal access token.
   semantic-release pushes tags with it, and only tags pushed by a token
   (not by `GITHUB_TOKEN`) trigger the publish workflow.

## Release behaviour

- `vX.Y.Z` publishes with the `latest` dist-tag.
- `vX.Y.Z-rc.N` publishes with the `next` dist-tag and never moves `latest`.
- Tags are validated strictly (`vMAJOR.MINOR.PATCH` with an optional
  `-rc.N`) before anything is installed or published.
- `npm run build` runs only when the package defines it
  (`npm run build --if-present`).
- Repositories without `package.json` are skipped, so the template itself
  never publishes.
