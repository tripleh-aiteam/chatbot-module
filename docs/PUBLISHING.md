# Publishing to a registry (separate decision, not done)

Today the packages are distributed as **tarballs** built from this repository (`npm run pack:check`). Both
`package.json` files keep `"private": true` and `"license": "UNLICENSED"`, so `npm publish` refuses them. Removing
`private` alone would not make them ready: the decisions below come first, and they belong to the owner.

## Decisions needed

| Decision | Options | Notes |
|---|---|---|
| Licence | proprietary (keep `UNLICENSED`, private registry only), or an open licence (MIT, Apache-2.0, …) | The repository is public on GitHub, but has no licence file, so nobody else may use it. Pick a licence before any public package. Check third-party licences in `npm ls --all` (all current runtime dependencies are MIT, ISC or BSD-style; re-check at publish time). |
| Registry | npmjs.com (public or a paid private scope), GitHub Packages (`npm.pkg.github.com`), or an internal registry (Verdaccio, Artifactory) | The private registries suit an internal product. |
| Scope ownership | Who owns the `@triple-h` scope / organisation on the chosen registry; at least two maintainers with 2FA | The scope must be claimed before the first publish, or someone else can take it. |
| Package names | `@triple-h/chatbot` and `@triple-h/chatbot-server` (current) | Renaming after publishing breaks consumers. |
| Versioning | semver; the wire protocol version (`v2`) changes only with a major release | CHANGELOG.md is the release notes. |
| Publishing process | from CI on a tag, with npm provenance; never from a developer machine | Run `npm run verify` and `npm run external:check` before each release. |
| What ships | `@triple-h/chatbot` currently ships `src/` next to `dist/` (for the `source` export condition used inside the repository) | Decide whether to keep it. Removing it needs the `source` conditions removed from the published manifest. |
| Server distribution | npm package (`npx chatbot-server`), a container image, or both | A container image (with Node and the package) is the usual way to deploy the backend. It is not built yet. |
| Support policy | which Node, React and browser versions are supported, and for how long | Tested today: Node 24.13, React 19, Chrome. Declared: Node ≥ 20.11, React 18 or 19. |

## When decided

1. Add the `LICENSE` file and set `license` in both package files.
2. Set `publishConfig` (registry, `access`) in both package files; remove `"private": true`.
3. Publish `@triple-h/chatbot` first, then `@triple-h/chatbot-server` (it depends on the exact same version).
4. Repeat the external-consumer check against the registry instead of the tarballs.
