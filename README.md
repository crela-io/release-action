# Crela Release

Submit a finished build to [Crela](https://crela.io?ref=gh-marketplace) as a new version of your software, straight from your release workflow.

Crela is a marketplace for reviewed desktop software. It accepts portable builds only and no built-in updaters, so every new version reaches your buyers through a new upload. This action does that upload: it takes the build folder your workflow produced, runs the Crela precheck and submits the build as a new version. It is the same action for every framework, because it only uploads what you built.

## Usage

```yaml
name: Release to Crela

on:
  release:
    types: [published]

jobs:
  crela:
    runs-on: windows-latest
    steps:
      - uses: actions/checkout@v7

      # Your own build. It has to produce a portable build folder:
      # no installer, no built-in updater, and the files Crela requires
      # for your framework (for example Cargo.lock for Tauri).
      - run: npm ci && npm run build:portable

      - uses: crela-io/release-action@v1
        with:
          tool-id: ${{ vars.CRELA_TOOL_ID }}
          api-key: ${{ secrets.CRELA_API_KEY }}
          path: dist/portable
          version: ${{ github.event.release.tag_name }}
          os: windows
          arch: x86_64
          # Plain text, at most 2000 characters
          change-message: ${{ github.event.release.name }}
          # Your confirmation for every release this workflow submits
          confirm-build-declarations: true
```

Set it up once:

1. Submit your software to Crela the usual way (web form, REST API or the MCP server `@crela/mcp`). The action adds versions to a tool that exists.
2. Create an Agent API key in the Developer dashboard and store it as the repository secret `CRELA_API_KEY`.
3. Store the id of your tool as the repository variable `CRELA_TOOL_ID`.

## What to know before you use it

- **It does not build or change anything.** The action zips your build folder exactly as it is, or uploads your own ZIP unchanged. A portable build without an installer and without a built-in updater stays your job. Crela never patches, repacks or adds anything to a build.
- **Lockfiles go along for the review only.** With a build folder, the action adds the lockfiles from your repository root and src-tauri/ under crela-sbom/ in the ZIP (input lockfiles). The review reads them for the SBOM and CVE check; Crela splits them off and never ships them to buyers. A ZIP you created yourself is uploaded as it is: put lockfiles into its crela-sbom/ folder.
- **Every release starts a review.** Each submitted version goes through the same review as a new submission before buyers get it. It counts toward the update limit (5 per tool in 24 hours) and the daily review budget; beyond them the step fails with the reason. A tool that is already on sale keeps selling its current version until the new one is approved.
- **The confirmation counts for every release.** confirm-build-declarations: true is your confirmation of the Crela build declarations (Developer Terms § 3 (5)). In a workflow it stands for every release the workflow submits, not only the first one. Read the declarations before you set it, and read them again when your app changes.
- **The update text is plain text.** change-message appears as plain text in the changelog on the product page, at most 2000 characters. Markdown is not rendered, and a longer text fails before anything is uploaded.
- **The first submission is not automated.** Title, description, price, network declaration and terms are set once when you or your coding agent submit the tool. The action only adds versions to a tool that exists.
- **A version is uploaded once.** If the version was already uploaded for the same system, architecture and channel, the action skips it and the step succeeds. A rejected version needs a new version number.

The build declarations you confirm are listed at https://crela.io/docs?ref=gh-marketplace#github-action.

## Inputs

| Input | Required | Description |
| --- | --- | --- |
| `tool-id` | to submit | Id of your software on Crela. The software must already exist. |
| `api-key` | yes | Agent API key of the Crela account that owns the software. Use a repository secret. |
| `path` | yes | The build to submit: a folder with your portable build (zipped as it is) or a .zip file you created yourself (uploaded as it is). |
| `version` | yes | Version number of this build, for example 1.4.0. A leading "v" from a Git tag is removed. |
| `os` | to submit | `windows` or `linux`. macOS builds are not accepted yet. |
| `arch` | no | `x86_64` (default) or `aarch64`. |
| `confirm-build-declarations` | to submit | Set to `true` to confirm the Crela build declarations for every release this workflow submits. Without it nothing is submitted. |
| `change-message` | no | What changed in this version. Plain text, at most 2000 characters. |
| `entrypoint` | no | Path of the main executable inside the build, only when Crela cannot tell which one it is. |
| `channel` | no | `release` (default) or `demo`. |
| `precheck-only` | no | Set to `true` to only run the precheck. Nothing is submitted and no review starts. |
| `lockfiles` | no | Lockfiles from your repository for the review, added under `crela-sbom/` in the ZIP and never shipped to buyers. `auto` (default) takes those in the repository root and in `src-tauri/`, `none` takes none, or list repository paths, one per line. Only for a build folder. |
| `api-base` | no | Address of the Crela API. Leave the default. |
| `mode` | no | `release` (default) submits the build. `check` runs a free Crela Check instead, see below. |
| `project-name` | for `check` | Name of the project shown in the check report, plain text, at most 80 characters. |
| `repo-url` | no | Only for `check`: `https://github.com/owner/repo`. The badge of a published report then says "not reviewed" as soon as a newer release appears there. Leave it empty for a private repository. |
| `wait-minutes` | no | Only for `check`: how long to wait for the report, 1 to 60 minutes (default 30). |

## Outputs

| Output | Description |
| --- | --- |
| `status` | `submitted`, `skipped` (this version had already been uploaded) or `prechecked` (precheck-only). |
| `skipped` | `true` when this version had already been uploaded. |
| `version` | The version number that was used, without a leading "v". |
| `build-id` | Id of the submitted build. |
| `tool-review-id` | Id of the review that was started. |
| `outcome` | Only for `check`: `passed`, `needs_full_review` or `needs_portable_build`. On `not_passed` the step fails. |
| `check-id` | Only for `check`: id of the Crela Check. |
| `report-url` | Only for `check`: address of the report. |

## Check a build without submitting it

With `precheck-only: true` the action runs the Crela precheck and stops. Nothing is submitted, no review starts and no confirmation is needed. The precheck covers the format rules (portable build, required files for your framework, copy protection marker for paid tools). It is not the review.

```yaml
      - uses: crela-io/release-action@v1
        with:
          tool-id: ${{ vars.CRELA_TOOL_ID }}
          api-key: ${{ secrets.CRELA_API_KEY }}
          path: dist/portable
          version: 0.0.0
          os: windows
          precheck-only: true
```

A pull request from a fork has no access to your secrets, so run this on pushes to your own branches.

## Run a free Crela Check

With `mode: check` the action uploads the build for a [Crela Check](https://crela.io/check?ref=gh-marketplace) and waits for the report. No listing is created, no review starts and no software on Crela is needed. The check runs the static review phases only (malware scan, binary analysis, known vulnerabilities in the detected components, secrets). The program is not run and no AI looks at it, so it is not the full review a submission gets. Crela deletes the build after the check.

```yaml
      - uses: crela-io/release-action@v1
        with:
          mode: check
          api-key: ${{ secrets.CRELA_API_KEY }}
          path: dist/portable
          version: ${{ github.ref_name }}
          project-name: My App
          repo-url: https://github.com/me/my-app
```

- The first check needs the Crela Check Terms. Accept them once at https://crela.io/check, signed in with the account the API key belongs to.
- One check runs at a time per account. A review of software on Crela always goes first, so a check can wait in line.
- The step fails when the build does not pass and names the reasons. `needs_full_review` and `needs_portable_build` are warnings; the step succeeds.
- The report stays private until you publish it at `report-url`; a published, passed report gets a badge for your README.

## How it works

1. It asks Crela which versions of the tool were already uploaded. If this one is among them, it stops successfully.
2. It zips the folder at `path`. Every file goes into the archive with its relative path and its exact bytes. No file of the build is added, skipped, renamed or rewritten, and your folder is not touched. Next to the build it adds your lockfiles under `crela-sbom/` (see `lockfiles`); Crela splits them off before the build is stored. A folder with symbolic links is refused; pass your own .zip in that case.
3. It uploads the ZIP straight to Crela storage through a signed address. Your API key is sent to crela.io only, never to the storage address, and it is never printed.
4. It runs the precheck for this tool. If the build is rejected, the step fails with the reason Crela gives.
5. It submits the version. The review starts, and you follow it in the Developer dashboard or through the API.

The action has no dependencies: it is a few hundred lines of JavaScript that use Node.js built-ins only, so you can read all of it.

## Security

If you find a vulnerability in this action, please report it as described at https://crela.io/security?ref=gh-marketplace instead of opening a public issue.

## License

MIT
