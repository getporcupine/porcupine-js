# Release the browser SDK

The SDK version lives in `package.json` and is independent of the Porcupine
server version. Use Node.js 24 for development and releases. Keep the lockfile
in sync when changing the version.

## Create the GitHub release

For the first release, use the existing version `0.49.0`. For later releases,
run `npm version patch --no-git-tag-version` or select the appropriate SemVer
bump. Commit both package manifests.

```sh
npm ci
npm test
npm run release:assets
version="$(node -p "require('./package.json').version")"
git tag -a "v$version" -m "Release v$version"
git push origin main
git push origin "v$version"
```

The tag must match the package version. The check workflow runs the SDK tests
and installs the packed SDK in a temporary project. It checks the ESM import,
TypeScript declarations, and classic-script global. On tags it creates the
GitHub release with the tested tarball, classic script, and its SRI value.

## Publish the first npm version

Use an npm account with publish access to the `getporcupine` scope. Download
the tested GitHub tarball and publish it in an authenticated npm session.

```sh
gh release download v0.49.0 --repo getporcupine/porcupine-js --pattern porcupine-browser-0.49.0.tgz
npm publish ./porcupine-browser-0.49.0.tgz --access public --ignore-scripts
```

Once the package exists, open its settings on npmjs.com and add a GitHub
Actions trusted publisher. Choose **Allow npm publish** and enter these values.

| Field | Value |
| --- | --- |
| Organization or user | `getporcupine` |
| Repository | `porcupine-js` |
| Workflow filename | `publish.yml` |
| Environment | `npm` |

The `npm` environment belongs to the GitHub repository. The publish workflow
uses short-lived OIDC credentials. [npm trusted publishing](https://docs.npmjs.com/trusted-publishers/)

## Publish later versions

After the GitHub release is live, run **Publish to npm** against the release
tag. The workflow downloads and publishes the tarball attached to that release.

```sh
gh workflow run publish.yml --repo getporcupine/porcupine-js --ref "v$version"
```
