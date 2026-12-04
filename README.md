# ESP Flasher

Cluster-wide USB, Browser Web Serial (esptool-js) & Wi-Fi OTA ESP8266/ESP32 Firmware Flasher & Serial Monitor

Part of the [Pocket Cloud](https://github.com/tekjanson/pocket-cloud-public) heterogeneous cluster ecosystem. Runs both **standalone** (via vendored `vendor/pocket-cloud-sdk` or `@pocket-cloud/sdk`) and **cluster-hosted** via Pocket Cloud (`./scripts/clusterctl apps deploy esp-flasher`).

## Quick Start (Standalone)

```bash
# Optional runtime overrides:
# export POCKET_CLOUD_SDK_DIR=/path/to/pocket-cloud-public/shared
# export POCKET_CLOUD_DATA_DIR=~/.cluster/data
# export POCKET_CLOUD_SITE_CONFIG=none
# export CLUSTER_AGENT_URL=http://127.0.0.1:8080

npm start
```

- Default port: `3800` (base path `/esp-flasher`)
- Health endpoint: `GET /esp-flasher/api/health`

## Verification

```bash
npm test
```
