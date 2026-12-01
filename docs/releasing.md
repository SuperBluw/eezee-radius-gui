# Releasing

Releases are built by GitHub Actions ([release.yml](../.github/workflows/release.yml))
when a version tag is pushed. Users install and update from what it publishes:

- `ghcr.io/superbluw/eezee-radius-app:<version>`
- `ghcr.io/superbluw/eezee-radius-freeradius:<version>`
- a GitHub release with `docker-compose.yml` attached, so installing is
  "download one file, `docker compose up -d`".

Both images are built for `linux/amd64` and `linux/arm64`, so they run on a
PC, a NAS or a Raspberry Pi 4/5. Each image is tagged with the full version
(`0.2.0`), the minor version (`0.2`) and `latest`.

## Cutting a release

1. Make sure `main` is green in Actions.
2. Bump the version. This updates `package.json` and `package-lock.json`
   without making a commit or tag:

   ```sh
   npm version 0.2.0 --no-git-tag-version
   ```

3. Commit it, tag it, and push both:

   ```sh
   git commit -am "Release 0.2.0"
   git tag v0.2.0
   git push origin main v0.2.0
   ```

4. Watch **Actions → Release**. It:
   1. checks the tag (`v0.2.0`) matches `package.json` (`0.2.0`), and stops
      if not;
   2. runs the full CI: unit tests on Node 22 and 24, then the Docker
      end-to-end smoke test;
   3. builds and pushes both images (about 5–10 minutes: the arm64 build
      runs under emulation);
   4. creates the GitHub release with install and update instructions plus
      auto-generated notes from the merged PRs and commits.

   Edit the release notes on GitHub afterwards if you want to highlight
   anything.

## First release only: make the images public

GitHub creates new container packages as **private**. Until you change that,
`docker compose pull` fails for everyone else with "denied" or "unauthorized".
After the first release:

1. Go to your GitHub profile → **Packages**.
2. For **eezee-radius-app** and then **eezee-radius-freeradius**, open
   **Package settings** → **Change visibility** → **Public**.

The packages are already linked to this repo, through the image's
`org.opencontainers.image.source` label, so they appear on the repo's front
page under "Packages".

## Versions

Use [semantic versioning](https://semver.org):

| Change | Example |
| --- | --- |
| Bug fixes only | `0.2.0` → `0.2.1` |
| New features, existing installs keep working | `0.2.1` → `0.3.0` |
| Anything that needs users to do something when updating | `0.x` → `1.0.0`, and say what in the release notes |

**Pre-releases.** A tag with a suffix, like `v0.3.0-rc.1`, publishes images
tagged `0.3.0-rc.1` only. It doesn't move `latest` or `0.3`, and the GitHub
release is marked as a pre-release. Testers opt in with
`EEZEE_VERSION=0.3.0-rc.1` in their `.env`.

## If a release fails

Nothing reaches users until the images job succeeds, because the GitHub
release is created last. Fix the problem, then move the tag to the fixed
commit:

```sh
git tag -d v0.2.0
git push --delete origin v0.2.0
# ...commit the fix...
git tag v0.2.0
git push origin main v0.2.0
```

If the images were already pushed but the release step failed, re-run just
the failed job from the Actions page instead.
