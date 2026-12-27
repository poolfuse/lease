# PoolFuse Ephemeral VM Lease Action (`poolfuse/lease`)

Pool every cloud. Fuse every dollar.

Create an expiring multi-cloud or GPU VM lease (`5m` to `30d` TTL) in your own cloud account via a
PoolFuse BYOC relay or Vault key, or Managed Burst, wait for the lease to reach `running`, and
automatically delete it in a native `node24` `post:` step when the job finishes (success, failure,
or mid-job cancellation).

The action is self-contained with zero external runtime dependencies: it ships `action.yml`,
`main.mjs`, `post.mjs`, `cleanup.mjs`, `lease.mjs`, `cleanup/action.yml`, `profile/profile.mjs`,
`profile/guest-profile.sh`, and `LICENSE`, so this directory is the single canonical source exported
to `github.com/poolfuse/lease`.

## Usage

```yaml
jobs:
  e2e:
    runs-on: ubuntu-latest
    steps:
      - name: Lease ephemeral cloud VM
        id: vm
        uses: poolfuse/lease@v1
        with:
          api-key-id: ${{ secrets.POOLFUSE_API_KEY_ID }}
          api-secret: ${{ secrets.POOLFUSE_API_SECRET }}
          credential-id: ${{ secrets.POOLFUSE_CREDENTIAL_ID }}
          plan: cpx22          # Catalog slug (e.g. cpx22, s-2vcpu-4gb, g6-standard-2) or native ID
          region: fsn1         # Provider region or location slug
          image: ubuntu-24.04  # Catalog slug or native image ID
          ttl: 30m             # 5m to 30d (300 to 2592000 seconds)
          max-usd: "0.25"
          ssh-public-key: ${{ secrets.CI_SSH_PUBLIC_KEY }}

      - name: Run remote workload
        run: ${{ steps.vm.outputs.ssh-command }} "uname -a"
```

No manual delete step is required for single-job workflows: the native `post:` step runs with
`post-if: always()` and deletes the lease when the job ends, fails, or is cancelled. Set
`keep: "true"` when passing `lease-id` across jobs, and delete it explicitly in the final job
with `poolfuse/lease/cleanup@v1` or `poolfuse lease delete`.

## Inputs

| Input | Required | Default | Description |
| --- | --- | --- | --- |
| `api-key-id` | Yes | | PoolFuse API key ID (GitHub Secret). |
| `api-secret` | Yes* | | PoolFuse API key secret (GitHub Secret). |
| `api-key-secret` | No | | Alias for `api-secret` kept for existing workflows. |
| `api-url` | No | `https://api.poolfuse.com` | PoolFuse API origin. Ambient `POOLFUSE_*` and `MONOVPS_*` env vars are ignored. |
| `credential-id` | Yes* | | BYOC connection ID (UUID) for a lease-capable credential. |
| `connection` | No | | Alias for `credential-id` kept for existing workflows. |
| `plan` | Yes | | Catalog plan slug or native plan ID. |
| `region` | Yes | | Provider region or location slug. |
| `image` | Yes | | Catalog image slug (for example `ubuntu-24.04`) or native image ID. |
| `ttl` | No | `30m` | Lease TTL between `5m` and `30d` (`300` to `2592000` seconds). |
| `max-usd` | No | `""` | Per-lease USD ceiling. Leave empty to use the key's enforced budget. A key without a budget requires this input. |
| `ssh-public-key` | No** | `""` | One OpenSSH public key installed on the VM. |
| `ssh-key-id` | No** | `""` | ID of a public key saved in PoolFuse (requires SSH key read permission). |
| `password` | No** | `""` | Root password from a GitHub Secret, piped via stdin and masked. |
| `fallback` | No | `""` | Optional fallback placements, one per line (`region=<r>,plan=<p>[,max-hourly-usd=<n>]`). |
| `wait-timeout` | No | `5m` | Maximum time to wait for `running` state. |
| `keep` | No | `false` | Set to `'true'` to skip automatic deletion in the `post:` step. |
| `cli-version` | No | `0.1.6` | Exact npm version of `poolfuse` to run. |
| `poolfuse-version` | No | `""` | Alias for `cli-version`. When set, overrides the default `cli-version`. |
| `cli-bundle` | No | `""` | Absolute path to a trusted local `poolfuse.mjs` bundle. Overrides `cli-version` and `poolfuse-version`. |

\* Pass either `api-secret` or `api-key-secret`, and either `credential-id` or `connection`.
\*\* Pass exactly one of `ssh-public-key`, `ssh-key-id`, or `password`.

## Outputs

| Output | Description |
| --- | --- |
| `lease-id` | Created PoolFuse lease ID (saved to `GITHUB_STATE` and emitted before waiting for readiness). |
| `ipv4` | Primary IPv4 address of the leased VM (when assigned). |
| `ipv6` | Primary IPv6 address of the leased VM (when assigned). |
| `ssh-port` | SSH port (defaults to `22` when not returned). |
| `ssh-user` | SSH login user (defaults to `root` when not returned). |
| `ssh-command` | Ready-to-run SSH command when an IP address is assigned. |
| `provider` | Upstream cloud provider slug. |
| `region` | Cloud region serving the lease. |
| `plan` | Served catalog plan slug when available, otherwise the native plan ID. |
| `billing-source` | Billing source (`byoc_relay`, `byoc_vault`, or `managed_burst`). |
| `expires-at` | Expiration deadline in ISO 8601 / RFC 3339 format. |
| `receipt` | Compact JSON lease receipt (or signed deletion receipt when present), excluding credentials. |

## Cleanup, Cancellation, and Security

- **Early state persistence:** `leaseId` is saved to `GITHUB_STATE` as soon as `lease create`
  returns, before waiting for `running`. If the job is cancelled during readiness polling, `post:`
  still deletes the lease.
- **No blind retries:** If the job fails or is cancelled before `lease create` returns an ID,
  `post:` makes zero create/delete calls. The lease TTL remains the backstop.
- **Idempotent delete:** `404`, `not_found`, already-deleted, and already-terminated responses exit
  `0`, so pairing the action with an explicit `poolfuse/lease/cleanup` step or manual delete
  remains safe.
- **Secret masking and env allowlist:** `api-key-id`, `api-secret`/`api-key-secret`, and `password`
  are masked via `::add-mask::` before any child process starts. The CLI child process receives only
  an explicit allowlist of standard runner/system environment variables plus `POOLFUSE_API_KEY_ID`,
  `POOLFUSE_API_SECRET`, and `POOLFUSE_API_URL` from `api-url`.

## Optional Sub-Actions

### Profile a workload

Add this optional step after creating the lease on a Linux guest with Bash and verified host keys:

```yaml
- name: Run and profile the workload
  uses: poolfuse/lease/profile@v1
  with:
    host: ${{ steps.vm.outputs.ipv4 }}
    ssh-key: ${{ runner.temp }}/lease-ssh-key
    known-hosts: ${{ runner.temp }}/lease-known-hosts
    workload-script: ./ci/run-on-lease.sh
    report-file: ${{ runner.temp }}/lease-profile.json
    lease-id: ${{ steps.vm.outputs.lease-id }}
    workload-revision: ${{ github.sha }}
```

### Explicit cleanup (multi-job workflows)

Use `poolfuse/lease/cleanup@v1` when `keep: "true"` is set on the creating job:

```yaml
- name: Delete lease
  if: always()
  uses: poolfuse/lease/cleanup@v1
  with:
    api-key-id: ${{ secrets.POOLFUSE_API_KEY_ID }}
    api-secret: ${{ secrets.POOLFUSE_API_SECRET }}
    lease-id: ${{ needs.provision.outputs.lease-id }}
```

## Billing Floors and TTL

- **TTL bounds:** `5m` to `30d` (`300` to `2,592,000` seconds). Even if the runner dies, the lease
  deadline deletes the VM automatically.
- **DigitalOcean minimum billing floor:** DigitalOcean prorates hourly rates per second and enforces
  a minimum reservation of `max(60s, $0.01)` per lease.
- **Multi-cloud human slugs:** Pass catalog slugs like `cpx22`, `s-2vcpu-4gb`, or `ubuntu-24.04`,
  or native provider IDs.

See the [example workflow](examples/poolfuse-lease.example.yml).

PoolFuse is a product of MonoVPS, LLC.
