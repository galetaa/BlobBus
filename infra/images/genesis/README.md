# BlobBus Electra genesis generator

The generator uses the shell entry point, default values, chain specifications, allocation templates and system contracts of upstream ethereum-genesis-generator v4.0.4. It accepts the same el, cl and all commands as the image qualified with ethereum-package 5.0.1. The Linux amd64 image includes the Go validator utility and HD wallet CLI used by the upstream distribution.

The Dockerfile and build-tools.sh are the build instructions. The latter identifies the exact public source repository and commit of each component. The three dependency patches apply to those corresponding sources and pin the Go module changes and checksums. The beacon state generator comes from ethpandaops/eth-beacon-genesis (GPL-3.0). The templates, eth2-val-tools and geth-hdwallet are MIT licensed. Go components retain their module metadata in each executable. Copyright and license notices are installed under /usr/share/licenses.

Build from the checkout root and run the Electra regression using an isolated temporary Docker volume.

```sh
docker build --platform linux/amd64 -t blobbus-genesis:local infra/images/genesis
infra/images/genesis/smoke.sh blobbus-genesis:local
```

The regression uses the generator's public devnet test mnemonic, 64 validators, chain ID 4311928, a fixed timestamp and six-second slots. Its expected execution block hash, SSZ digest and validator root were obtained by running ethpandaops/ethereum-genesis-generator@sha256:ed2db86935eadd9727e56b2bf3849a01791e13271758955c69254709989bb98b with the same inputs.
