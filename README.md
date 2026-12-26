# PoolFuse Ephemeral VM Lease Action (`poolfuse/lease`)

Pool every cloud. Fuse every dollar.

This GitHub Action creates an expiring multi-cloud or GPU VM lease through [PoolFuse](https://poolfuse.com), pinned by default to `poolfuse@0.1.5`.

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
          plan: cpx22          # Human slug across clouds (e.g. cpx22, s-2vcpu-4gb, g6-standard-2)
          region: fsn1         # e.g. fsn1, nyc3, us-east
          image: debian-13     # e.g. debian-13, ubuntu-24.04
          ttl: 30m             # 5m to 30d (300 to 2592000 seconds)
          max-usd: "0.25"
          ssh-public-key: ${{ secrets.CI_SSH_PUBLIC_KEY }}

      - name: Run remote workload
        run: ssh "root@${{ steps.vm.outputs.ipv4 }}" "uname -a"

      - name: Delete lease early
        if: always() && steps.vm.outputs.lease-id != ''
        env:
          POOLFUSE_API_KEY_ID: ${{ secrets.POOLFUSE_API_KEY_ID }}
          POOLFUSE_API_SECRET: ${{ secrets.POOLFUSE_API_SECRET }}
        run: npx -y poolfuse@0.1.5 lease delete "${{ steps.vm.outputs.lease-id }}" --wait --for deleted
```

## Billing Floors and TTL

- **TTL bounds:** `5m` to `30d` (`300` to `2,592,000` seconds). Even if the job crashes, the lease deadline deletes the VM automatically.
- **DigitalOcean minimum billing floor:** DigitalOcean prorates hourly rates per second and enforces a minimum reservation of `max(60s, $0.01)` per lease.
- **Multi-cloud human slugs:** Pass catalog slugs like `cpx22`, `s-2vcpu-4gb`, `debian-13`, or `ubuntu-24.04`, or native provider IDs.

PoolFuse is a product of MonoVPS, LLC.
